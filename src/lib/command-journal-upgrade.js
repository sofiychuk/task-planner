import { evidence, terminal, union, withEvidence } from './command-evidence.js'
import { canonicalRow, claimedIds, conflictKey, isJournalUuid, journalId, rowIntent } from './command-identity.js'
import { importCandidates } from './command-journal-import.js'
import { isBooleanCreate } from './planner-boolean-journal.js'

export function variant(row) {
  const intent = rowIntent(row)
  return {
    row: intent, origin: row.originalId ?? intent.command?.id ?? row.id, evidence: evidence(row),
    ...(!intent.command && (terminal(row) || row.reservedState) && { intentAvailability: 'unavailable_legacy' }),
  }
}

// Also used on read for variants that were already upgraded by an older v2
// client. Their old fields remain sufficient to expose the ledger immediately.
export function hydrateVariant(copy) {
  if (!copy.row) return copy
  const row = withEvidence(canonicalRow(copy.row), copy.row.evidence ?? copy.evidence ?? evidence(copy.row))
  return { ...variant(row), ...copy, row: rowIntent(row), evidence: row.evidence }
}

// The versionchange transaction owns the whole old store. Clear and rewrite
// there, never delete an alias in a separate transaction from its reservation.
export function migrateCommands(store) {
  const request = store.getAll()
  request.onsuccess = () => {
    try {
      const accounts = new Map()
      for (const row of request.result) {
        const accountId = journalId(row.accountId)
        if (!accounts.has(accountId)) accounts.set(accountId, [])
        accounts.get(accountId).push({ ...row, accountId })
      }
      store.clear()
      for (const [accountId, records] of accounts) {
        const buckets = new Map(), conflicts = new Map()
        const freeze = (key, copies, members = [key]) => {
          const id = conflictKey(key)
          const old = conflicts.get(id)
          conflicts.set(id, { accountId, id, state: 'quarantined', blocksDispatch: true,
            members: union(old?.members, members), copies: union(old?.copies, copies) })
        }
        for (const raw of records) {
          if (raw.state === 'quarantined' && raw.id.startsWith('boolean-import:')) {
            const key = journalId(raw.id.slice('boolean-import:'.length))
            freeze(key, (raw.copies ?? []).map(copy => hydrateVariant({
              ...copy,
              ...(copy.id && { id: journalId(copy.id) }),
              ...(copy.ancestors && { ancestors: copy.ancestors.map(journalId) }),
            })))
            continue
          }
          const normalized = withEvidence(canonicalRow(raw))
          const row = isBooleanCreate(normalized) && normalized.state === 'recovery' && normalized.reason === 'draft_missing'
            ? { ...normalized, state: 'needs_review', draftRevision: (normalized.draftRevision ?? 0) + 1 }
            : normalized
          const keys = claimedIds(row)
          for (const key of keys) {
            if (!buckets.has(key)) buckets.set(key, [])
            buckets.get(key).push(row)
          }
        }
        const migrated = new Map()
        for (const [key, rows] of buckets) {
          if (rows.length > 1 || rows.some(row => claimedIds(row).length > 1 || !isJournalUuid(key)
            || (!terminal(row) && (!row.command || !isJournalUuid(journalId(row.command.taskId)))))) {
            const members = [...new Set(rows.flatMap(claimedIds))]
            freeze(key, rows.map(row => ({ ...variant(row), reason: 'canonical_identity_collision' })), members)
            migrated.set(key, { accountId, id: key, state: 'reserved', reservedState: rows.find(terminal)?.state })
          } else {
            const [row] = rows
            if (row.importBlocked) freeze(key, [{ ...variant(row), reason: 'prior_quarantine' }])
            migrated.set(key, row)
          }
        }
        for (const [key, row] of conflicts) migrated.set(key, row)
        // Restore blocking for the entire old component before any v2 caller
        // can admit an RPC, even if no legacy key survives to the first reload.
        importCandidates({ rows: migrated, save: row => migrated.set(row.id, row), accountId,
          candidates: [], retired: new Set(), eligible: () => false, occupied: () => false, project: () => {} })
        for (const row of migrated.values()) store.put(row)
      }
    } catch {
      try { store.transaction.abort() } catch { /* the transaction may already be aborting */ }
    }
  }
}
