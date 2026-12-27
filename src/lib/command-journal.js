import { booleanCreateGroup, isBooleanCreate } from './planner-boolean-journal.js'
import { isCalendarDay } from './planner.js'
import { canonicalRow, conflictKey, isJournalUuid, journalGroup, journalId } from './command-identity.js'
import { booleanDecision, contradictsStale, evidence, recordReply, stable, staleProof, staleView, terminal, union, verifierStates, withEvidence } from './command-evidence.js'
import { hydrateVariant, migrateCommands, variant } from './command-journal-upgrade.js'
import { importCandidates, recordedIntent } from './command-journal-import.js'
import { isHistoricalBooleanCorrection, quantityCreateGroup, quantityMutationGroup } from './planner-quantity-journal.js'

// Durable, origin-local command state. Only this module can admit a dispatch,
// settle it, or supersede its intent. No network work runs in a transaction.
export const commandJournalDatabase = 'planner-command-journal'
const storeName = 'commands'
const editable = row => ['rejected', 'review', 'recovery'].includes(row?.state)
const verification = row => isBooleanCreate(row) && verifierStates.includes(row.state)
const frozen = (rows, key) => Boolean(rows.get(conflictKey(key))?.blocksDispatch || rows.get(key)?.importBlocked)
const visible = row => !terminal(row) && !row.importBlocked && !verification(row)
  && !['quarantined', 'reserved', 'inactive', 'acknowledged'].includes(row.state)
const occupied = (rows, group, except, visibleCreateGroups) => [...rows.values()].some(row =>
  (row.state === 'quarantined' && row.copies.some(copy => copy.row?.kind === 'mutation'
    && copy.row.group === group && !terminal(copy.row)))
  || (row.id !== except && (row.kind === 'mutation' && !terminal(row) && row.group === group
    || (visible(row) && !frozen(rows, row.id) && !row.postponed
      && (row.group === group || (row.kind === 'create' && visibleCreateGroups?.includes(row.group)))))))
class TransitionError extends Error {}
class StaleCorrection extends TransitionError {}
class JournalUnavailable extends Error {
  constructor(reason) {
    super(reason === 'blocked'
      ? 'Журнал Planner заблоковано. Закрийте або оновіть старі вкладки та перевірте журнал.'
      : 'Не вдалося записати або прочитати журнал у цьому браузері. Введення залишено у формі; перевірте сховище й повторіть.')
    this.openFailure = reason
  }
}
export const isCommandJournalConflict = error => error instanceof TransitionError
export const isStaleJournalCorrection = error => error instanceof StaleCorrection
export const isCommandJournalUnavailable = error => error instanceof JournalUnavailable
const blocked = () => new TransitionError('Спершу звірте попередню збережену дію або оновіть список. Введення не надіслано.')
const unavailable = reason => new JournalUnavailable(reason)
const plannerVersion = value => typeof value === 'string' && /^[0-9]+$/.test(value) ? BigInt(value) : null

function staleCorrection(rows, command) {
  if (command.action !== 'correct_execution') return false
  const version = plannerVersion(command.version)
  if (version === null) return false
  return [...rows.values()].some(row => {
    if (row.state !== 'confirmed') return false
    const prior = recordedIntent(row)?.command
    if (prior?.action !== 'correct_execution'
      || journalId(prior.taskId) !== journalId(command.taskId)) return false
    const used = plannerVersion(prior.version)
    // Lifecycle increments the task-wide version when applying a correction.
    // `replayed` is the receipt of that same increment, not a second write.
    return used !== null && version <= used && evidence(row).attempts.some(attempt =>
      attempt.result?.type === 'confirmed' && ['applied', 'replayed'].includes(attempt.result.result))
  })
}

function replacesStale(old, command) {
  const prior = old.command
  const before = plannerVersion(prior?.version), after = plannerVersion(command.version)
  return staleProof(old) && !old.reviewRequired && before !== null && after !== null && after > before
    && journalId(prior.taskId) === journalId(command.taskId)
    && (prior.action === command.action || (prior.action === 'configure' && command.action === 'correct_goal'
      && (prior.payload.apply_goal || prior.payload.plan_goal)))
}
async function legacyTag(row) {
  const bytes = new TextEncoder().encode(stable([row.group, row.command]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function indexedCommandStore(options = {}) {
  let connection, opening
  let retain = options.retainConnection ?? true, leases = 0, users = 0
  function closeIdle() {
    if (retain || leases || users || !connection) return
    const db = connection
    connection = undefined
    db.close()
  }

  function open() {
    if (connection) return Promise.resolve(connection)
    if (opening) return opening.failure ? Promise.reject(opening.failure) : opening.wait

    let resolve, reject
    const wait = new Promise((yes, no) => { resolve = yes; reject = no })
    const attempt = opening = { wait }
    // Ending the wait does not remove this request from IndexedDB's open queue.
    // In particular, a subsequent caller must not queue behind a blocked request.
    const fail = reason => {
      attempt.failure = unavailable(reason)
      clearTimeout(timer)
      reject(attempt.failure)
    }
    const timer = setTimeout(() => fail('timeout'), options.openTimeout ?? 2000)
    const finish = () => {
      clearTimeout(timer)
      if (opening !== attempt) return false
      opening = undefined
      return true
    }
    try {
      const factory = Object.hasOwn(options, 'indexedDB') ? options.indexedDB : globalThis.indexedDB
      const request = factory.open(options.name ?? commandJournalDatabase, 2)
      request.onupgradeneeded = event => {
        if (event.oldVersion === 0) {
          const store = request.result.createObjectStore(storeName, { keyPath: ['accountId', 'id'] })
          store.createIndex('account', 'accountId')
        } else migrateCommands(request.transaction.objectStore(storeName))
      }
      request.onerror = () => { if (finish()) fail('unavailable') }
      request.onblocked = () => { if (opening === attempt) fail('blocked') }
      request.onsuccess = () => {
        const db = request.result
        if (!finish()) { db.close(); return }
        const forget = () => { if (connection === db) connection = undefined }
        db.onversionchange = () => { db.close(); forget() }
        db.onclose = forget
        // A late success is usable by new callers, not by rejected admissions.
        connection = db
        resolve(db)
        closeIdle()
      }
    } catch {
      finish()
      fail('unavailable')
    }
    return wait
  }

  function transaction(db, accountId, decide, write) {
    return new Promise((resolve, reject) => {
      let tx, result, cause
      try {
        tx = db.transaction(storeName, write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : undefined)
        tx.oncomplete = () => resolve(result)
        tx.onabort = () => reject(cause ?? unavailable())
        const store = tx.objectStore(storeName)
        const request = store.index('account').getAll(accountId)
        request.onsuccess = () => {
          try {
            result = decide(request.result, row => store.put(row))
          } catch (error) {
            cause = error instanceof TransitionError ? error : unavailable()
            tx.abort()
          }
        }
      } catch {
        reject(unavailable())
      }
    })
  }

  return {
    acquire() {
      leases++
      let active = true
      return () => {
        if (!active) return
        active = false
        leases--
        closeIdle()
      }
    },
    // A disposed Planner no longer needs an idle connection. An already
    // admitted command may still need to settle for its original account.
    release() { retain = false; closeIdle() },
    async transact(accountId, decide, write = true) {
      users++
      try { return await transaction(await open(), accountId, decide, write) }
      finally { users--; closeIdle() }
    },
  }
}

// The native open queue belongs to the document, not to a Planner route.
// Only storage is shared: snapshots and admissions still take an explicit
// account, while each mounted Planner owns its UI state and its idle lease.
const plannerStore = indexedCommandStore({ retainConnection: false })
const plannerJournal = createCommandJournal({ store: plannerStore })

export function acquirePlannerJournal() {
  return { journal: plannerJournal, release: plannerStore.acquire() }
}

// Terminal reservations and evidence live in the same account transaction as
// admission. An archived command is never an admission source.
export function createCommandJournal({ store = indexedCommandStore(), id = () => crypto.randomUUID() } = {}) {
  function transact(accountId, decide, write) {
    accountId = journalId(accountId)
    return store.transact(accountId, (all, put) => {
      const rows = new Map(all.map(row => [row.id, row]))
      const save = row => {
        const next = { ...row, accountId, journalVersion: (rows.get(row.id)?.journalVersion ?? 0) + 1 }
        rows.set(next.id, next)
        put(next)
        return next
      }
      return decide(rows, save)
    }, write)
  }

  function dispatch(save, row) {
    const dispatchId = id()
    const facts = evidence(row)
    if (facts.attempts.some(attempt => attempt.token === dispatchId)) throw blocked()
    const next = save(withEvidence(row, { ...facts, attempts: [...facts.attempts, { token: dispatchId }] }))
    return { row: next, dispatchId }
  }

  function transition(save, row, state, reason, fields = {}) {
    return save({ ...row, ...fields, state, reason, draftRevision: (row.draftRevision ?? 0) + 1 })
  }

  function close(save, row, state, fields = {}) {
    const { command, draft, base, ...rest } = withEvidence(row)
    // Compact the actionable row, not the intent. A conflict can arrive long
    // after success and a fingerprint cannot reproduce the original payload.
    const archive = row.archivedIntent ?? (command && { command, draft, base })
    return save({ ...rest, ...fields, state, ...(archive && { archivedIntent: archive }) })
  }

  function observe(row, fact) {
    const facts = evidence(row)
    const observations = union(facts.observations, [fact])
    return observations.length === facts.observations.length ? row : withEvidence(row, { ...facts, observations })
  }

  function projectBoolean(rows, save, row, groups) {
    if (frozen(rows, row.id)) { save(row); return 'quarantined' }
    if (terminal(row)) {
      const projected = booleanDecision(row)
      const reviewRequired = row.reviewRequired || projected.state === 'disputed'
        || (Boolean(row.reconciledExplicitly) && ['recovery', 'needs_review'].includes(projected.state))
      return save({ ...row, ...(reviewRequired && { reviewRequired: true }) }).state
    }
    const decision = booleanDecision(row)
    const next = { ...row, ...decision, reason: decision.reason, ackEvidence: decision.ackEvidence,
      ...(decision.state === 'recovery' && { postponed: row.postponed || occupied(rows, row.group, row.id, groups) }) }
    if (terminal(next)) return close(save, next, next.state).state
    return decision.state === row.state && decision.reason === row.reason ? save(next).state
      : transition(save, next, decision.state, decision.reason).state
  }

  // Aliased v1 rows can have the same canonical key. Route a late response
  // by its token, never by choosing a payload under the canonical key.
  function settleCopies(rows, save, key, token, result, matches) {
    const found = [...rows.values()].filter(row => row.state === 'quarantined').flatMap(record =>
      record.copies.map(original => ({ record, original, copy: hydrateVariant(original) }))
        .filter(({ copy }) => copy.row?.id === key && matches(copy.row)
          && copy.evidence.attempts.some(a => a.token === token && a.result === undefined)))
    if (!found.length) return false
    const origins = new Set(found.map(({ copy }) => stable([copy.origin, copy.row.command, copy.row.originalId])))
    for (const record of new Set(found.map(item => item.record))) {
      save({ ...record, copies: record.copies.map(original => {
        const item = found.find(item => item.record === record && item.original === original)
        if (!item) return original
        const { copy } = item
        if (origins.size !== 1) return { ...copy, unassigned: union(copy.unassigned, [{ token, result }]) }
        const row = recordReply(copy.row, token, result)
        return { ...copy, row, evidence: evidence(row) }
      }) })
    }
    return true
  }

  async function importLegacySources(accountId, legacy, groups, correctionTask) {
    let snapshot, scopedGroups
    try { snapshot = structuredClone(legacy); scopedGroups = structuredClone(groups) } catch { throw unavailable() }
    let entries = [...snapshot.entries, ...(snapshot.quantity ?? [])]
    let retired = snapshot.retired.map(journalId)
    if (correctionTask) {
      // Do not make historical correction admission depend on importing
      // unrelated create drafts. Include the same IDs and connected lineage,
      // so a relevant cross-protocol conflict is still visible to the gate.
      const group = quantityMutationGroup(correctionTask)
      const ids = new Set(entries.filter(copy => copy.row.kind === 'mutation' && copy.row.group === group)
        .map(copy => journalId(copy.row.id)))
      const keys = copy => [copy.row.id, ...(copy.ancestors ?? copy.row.ancestors ?? [])].map(journalId)
      for (let count = -1; count !== ids.size;) {
        count = ids.size
        for (const copy of entries) if (keys(copy).some(key => ids.has(key))) keys(copy).forEach(key => ids.add(key))
      }
      entries = entries.filter(copy => ids.has(journalId(copy.row.id)))
      retired = retired.filter(key => ids.has(key))
    }
    const candidates = await Promise.all(entries.map(async copy => {
      const row = canonicalRow(copy.row)
      const command = row.command
      const tag = command && await legacyTag(row)
      // Recognize fingerprints from clients that normalized legacy Quantity
      // RPC UUID strings before import. Do not normalize the saved command.
      const canonicalTag = command && await legacyTag({ ...row, command: {
        ...command, id: journalId(command.id), taskId: journalId(command.taskId),
      } })
      // Old v2 compacted records can have only a wire fingerprint. Compare
      // the normal UUID spellings without inventing the missing wire command.
      const identityTags = new Set(canonicalTag ? [canonicalTag] : [])
      if (command && isBooleanCreate(row) && isJournalUuid(row.id)) {
        const spellings = [row.id, row.id.toUpperCase()]
        await Promise.all(spellings.flatMap(id => spellings.map(async taskId => {
          identityTags.add(await legacyTag({ ...row, command: { ...command, id, taskId } }))
        })))
      }
      return { ...copy, row, tag, identityTags: [...identityTags],
        ...(!isBooleanCreate(row) && canonicalTag && canonicalTag !== tag && { previousTag: canonicalTag }) }
    }))
    return transact(accountId, (rows, save) => importCandidates({
      rows, save, accountId, candidates, retired: new Set(retired),
      eligible: row => correctionTask ? isHistoricalBooleanCorrection(row) && row.group === quantityMutationGroup(correctionTask)
        : isHistoricalBooleanCorrection(row) || !scopedGroups || (row.kind === 'create' ? scopedGroups.includes(row.group)
          : scopedGroups.includes(quantityCreateGroup)),
      occupied: row => occupied(rows, row.group, row.id, scopedGroups),
      project: row => projectBoolean(rows, save, row, scopedGroups),
    }))
  }

  return {
    release: () => store.release?.(),
    list: accountId => transact(accountId, rows => [...rows.values()].filter(row => visible(row) && !frozen(rows, row.id))
      .map(staleView), false),
    snapshot: accountId => transact(accountId, rows => {
      const checks = [], unresolved = [], conflicts = [], staleHistory = []
      for (const row of rows.values()) {
        if (terminal(row) && staleProof(row)) staleHistory.push(variant(row))
        if (row.state === 'quarantined') {
          for (const copy of row.copies) conflicts.push({ ...hydrateVariant(copy), reasons: row.reasons, members: row.members })
          continue
        }
        if (frozen(rows, row.id)) {
          const record = rows.get(conflictKey(row.id))
          conflicts.push({ ...variant(row), reasons: record?.reasons, members: record?.members })
        } else if (verification(row)) {
          checks.push(row)
          unresolved.push(variant(row))
        } else if (row.reviewRequired || !terminal(row) || row.reconciledExplicitly
          || (row.archivedIntent && (row.uncertain || row.flights?.length))) {
          unresolved.push(variant(staleView(row)))
        }
      }
      return {
        ids: [...rows.keys()],
        active: [...rows.values()].filter(row => visible(row) && !frozen(rows, row.id)).map(staleView),
        ...(conflicts.length && { quarantined: true, conflicts: union([], conflicts) }),
        ...(checks.length && { checks }),
        ...(staleHistory.length && { staleHistory }),
        unresolved,
      }
    }, false),
    booleanState: (accountId, key) => transact(accountId, rows => {
      const row = rows.get(journalId(key))
      return terminal(row) ? row.state : frozen(rows, journalId(key)) ? 'quarantined' : row?.state ?? null
    }, false),
    async admitBoolean(accountId, options) {
      let snapshot
      try { snapshot = structuredClone(options) } catch { throw unavailable() }
      const { source, entry, mode, version, groups } = snapshot
      const key = journalId(entry?.id)
      const intentTag = entry && await legacyTag(entry)
      return transact(accountId, (rows, save) => {
        const old = rows.get(journalId(source?.id))
        if (source && (!isBooleanCreate(old) || frozen(rows, old.id)
          || (mode !== 'verify' && old.postponed)
          || (old.draftRevision ?? 0) !== source.draftRevision)) throw blocked()
        if (mode === 'retry' || mode === 'verify') {
          if (mode === 'retry' ? old?.state !== 'pending'
            : !['acknowledged', 'observed'].includes(old?.state)) throw blocked()
          if (old.command.action === 'resume_create' && !Object.hasOwn(old.command, 'version')
            && evidence(old).attempts.length) throw blocked()
          const command = old.command.action === 'resume_create' && !Object.hasOwn(old.command, 'version')
            ? { ...old.command, version: version ?? null } : old.command
          return dispatch(save, { ...old, command,
            ...(command !== old.command && { intentTag: undefined }) })
        }
        if (!isJournalUuid(key) || !isBooleanCreate(entry) || entry.command.action !== 'create'
          || journalId(entry.command.id) !== key || journalId(entry.command.taskId) !== key || rows.has(key)
          || frozen(rows, key)
          || occupied(rows, booleanCreateGroup, old?.id, groups)) throw blocked()
        const { title, day } = entry.command.payload
        if (typeof title !== 'string' || !title.trim() || (day !== null && !isCalendarDay(day))) throw blocked()
        if (mode === 'new') {
          if (source) throw blocked()
        } else {
          if (!old || old.journalVersion !== source.journalVersion) throw blocked()
          if (mode === 'correct') {
            if (old.state !== 'rejected' || old.reason !== 'week_closed' || old.command.payload.day === day) throw blocked()
          } else if (mode !== 'recover' || old.state !== 'recovery' || old.reason !== 'creation_consumed'
            || old.command.payload.title.trim() !== title || old.command.payload.day !== day) throw blocked()
        }
        if (old) close(save, old, 'replaced', { successor: key })
        return dispatch(save, { ...canonicalRow(entry), accountId, intentTag, predecessor: old?.id,
          state: 'pending', flights: [], uncertain: false })
      })
    },
    settleBoolean(accountId, key, dispatchId, outcome, groups) {
      key = journalId(key)
      const status = structuredClone(outcome)
      const scopedGroups = structuredClone(groups)
      return transact(accountId, (rows, save) => {
        const row = rows.get(key)
        const next = isBooleanCreate(row) && recordReply(row, dispatchId, status)
        if (next) return projectBoolean(rows, save, next, scopedGroups)
        if (settleCopies(rows, save, key, dispatchId, status, isBooleanCreate) || frozen(rows, key)) return 'quarantined'
        return row?.state ?? null
      })
    },
    reconcileBoolean(accountId, observations) {
      const matches = structuredClone(observations)
      return transact(accountId, (rows, save) => {
        let changed = false
        for (const { id, title, day, compatible, expectedVersion, explicit = false } of matches) {
          const row = rows.get(journalId(id))
          if (!isBooleanCreate(row) || !row.command || frozen(rows, row.id)
            || !['pending', 'observed', 'acknowledged', 'needs_review'].includes(row.state)
            || row.journalVersion !== expectedVersion) continue
          const saved = row.command.payload
          const match = compatible && saved.title.trim() === title && saved.day === day
          const next = observe(row, { kind: 'snapshot', title, day, compatible, match })
          if (explicit && match) close(save, next, 'reconciled', { reconciledExplicitly: {
            revision: expectedVersion, covered: evidence(row).attempts.map(a => a.token), snapshot: { title, day, compatible },
          } })
          else if (next !== row) projectBoolean(rows, save, { ...next, ...(!match && { observed: { title, day, compatible } }) })
          else continue
          changed = true
        }
        return changed
      })
    },
    manageBoolean(accountId, key, action, expected, groups) {
      key = journalId(key)
      return transact(accountId, (rows, save) => {
        const row = rows.get(key)
        if (!isBooleanCreate(row) || !visible(row) || frozen(rows, key) || row.journalVersion !== expected) throw blocked()
        if (action === 'discard') {
          if (!['recovery', 'rejected'].includes(row.state) || (row.state === 'recovery' && row.reason !== 'creation_consumed')) {
            throw new TransitionError('Результат ще не підтверджено. Спершу звірте збережену чернетку.')
          }
          close(save, row, 'discarded')
        } else {
          if (action === 'resume' ? !row.postponed || occupied(rows, row.group, key, groups)
            : action !== 'postpone' || row.postponed) throw blocked()
          transition(save, row, row.state, row.reason, { postponed: action === 'postpone' })
        }
        return true
      })
    },
    importLegacyBoolean: (accountId, legacy, groups) => importLegacySources(accountId, legacy, groups),
    importLegacyCorrections: (accountId, legacy, taskId) => importLegacySources(accountId, legacy, undefined, taskId),
    importLegacy: (accountId, candidates) => importLegacySources(accountId, {
      entries: candidates.map(row => ({ row })), retired: [],
    }),
    async begin(accountId, { command, group, kind, draft, base, replaces = null, expectedVersion, allowedStates = [], visibleCreateGroups }) {
      let snapshot
      try { snapshot = structuredClone({ command, draft, base, allowedStates, visibleCreateGroups }) } catch { throw unavailable() }
      const key = journalId(snapshot.command.id)
      replaces = journalId(replaces)
      group = journalGroup(group)
      const { allowedStates: permitted, ...intent } = snapshot
      delete intent.visibleCreateGroups
      const intentTag = await legacyTag({ group, command: snapshot.command })
      return transact(accountId, (rows, save) => {
        const old = staleView(rows.get(replaces))
        if (replaces && (!old || frozen(rows, replaces) || old.postponed || old.group !== group
          || old.journalVersion !== expectedVersion || !permitted.includes(old.state)
          || (old.state === 'stale' ? kind !== 'mutation' || !replacesStale(old, snapshot.command)
            : !editable(old) || staleProof(old)))) throw blocked()
        if (group === booleanCreateGroup || typeof key !== 'string' || !key || key.startsWith('boolean-import:') || rows.has(key) || frozen(rows, key)
          || (kind === 'create' && journalId(snapshot.command.taskId) !== key)
          || occupied(rows, group, replaces, snapshot.visibleCreateGroups)) throw blocked()
        if (staleCorrection(rows, snapshot.command)) {
          throw new StaleCorrection('Версія завдання вже застаріла. Оновіть список і відкрийте корекцію заново.')
        }
        if (old) close(save, old, 'replaced', { successor: key })
        return dispatch(save, {
          accountId, id: key, group, kind, ...intent, intentTag, predecessor: old?.id, state: 'pending', flights: [], uncertain: false,
        })
      })
    },
    retry(accountId, key, group, matches = () => true) {
      key = journalId(key)
      group = journalGroup(group)
      return transact(accountId, (rows, save) => {
        const row = rows.get(key)
        if (row?.state !== 'pending' || staleProof(row) || frozen(rows, key) || row.postponed || row.group !== group
          || isBooleanCreate(row) || !matches(row)) throw blocked()
        return dispatch(save, row)
      })
    },
    settle(accountId, key, dispatchId, outcome, canReconcile = () => true) {
      key = journalId(key)
      const offered = structuredClone(outcome)
      return transact(accountId, (rows, save) => {
        const decision = offered.type === 'reconciled' && !canReconcile()
          ? { type: 'unknown', response: offered.response, reconciliationAccepted: false } : offered
        const row = rows.get(key)
        const next = row && !isBooleanCreate(row) && recordReply(row, dispatchId, decision)
        if (!next) {
          return settleCopies(rows, save, key, dispatchId, decision, candidate => !isBooleanCreate(candidate))
            || frozen(rows, key) ? 'quarantined' : row?.state ?? null
        }
        if (frozen(rows, key)) { save(next); return 'quarantined' }
        const facts = evidence(next)
        const replies = facts.attempts.map(a => a.result).filter(Boolean)
        const confirmed = replies.some(reply => reply.type === 'confirmed')
        const consumed = replies.find(reply => reply.reason === 'creation_consumed' && reply.final)
        const unknown = facts.inherited.includes('unknown') || replies.some(reply => reply.type === 'unknown')
        const final = replies.find(reply => reply.type === 'decision' && reply.final)
        const stale = staleProof(next)
        // `unchanged` can legitimately precede a stale proof: it wrote
        // neither a receipt nor a new version. A durable success cannot.
        const reviewRequired = row.reviewRequired || (confirmed && Boolean(final) && !consumed)
          || (stale && contradictsStale(replies))
        if (terminal(row)) {
          const review = reviewRequired || ((row.state === 'confirmed' || row.state === 'reconciled') && Boolean(consumed))
          return save({ ...next, uncertain: unknown, ...(review && { reviewRequired: true }) }).state
        }
        if (consumed) return transition(save, next, 'recovery', consumed.reason, { uncertain: unknown }).state
        if (confirmed && row.kind === 'create' && next.flights.length) {
          return save({ ...next, state: 'acknowledged', uncertain: unknown }).state
        }
        if (confirmed || (!stale && replies.some(reply => reply.type === 'reconciled'))) {
          const status = confirmed ? 'confirmed' : 'reconciled'
          return close(save, { ...next, uncertain: unknown }, status, reviewRequired ? { reviewRequired } : {}).state
        }
        if (stale) {
          const fields = { uncertain: unknown, ...(reviewRequired && { reviewRequired: true }) }
          return row.state === 'stale' ? save({ ...next, ...fields }).state
            : transition(save, next, 'stale', 'stale_version', fields).state
        }
        const decisions = union([], replies.filter(reply => reply.type === 'decision')
          .map(({ state, reason }) => ({ state, reason })))
        if (final || (!unknown && !next.flights.length && decisions.length === 1)) {
          const { state, reason } = final ?? decisions[0]
          return transition(save, next, state, reason, { uncertain: unknown }).state
        }
        return save({ ...next, uncertain: unknown }).state
      })
    },
    archiveStale(accountId, key, expectedVersion) {
      key = journalId(key)
      return transact(accountId, (rows, save) => {
        const row = staleView(rows.get(key))
        if (row?.state !== 'stale' || frozen(rows, key) || row.journalVersion !== expectedVersion
          || !staleProof(row) || row.reviewRequired) throw blocked()
        close(save, row, 'discarded')
        return true
      })
    },
    manage(accountId, key, action, visibleCreateGroups) {
      key = journalId(key)
      return transact(accountId, (rows, save) => {
        const row = rows.get(key)
        if (!row || !visible(row) || frozen(rows, key) || isBooleanCreate(row)) return false
        if (action === 'discard') {
          if (!editable(row) || staleProof(row)) throw new TransitionError('Результат ще не підтверджено. Спершу повторіть збережену команду.')
          close(save, row, 'discarded')
        } else {
          if (row.kind !== 'create' || (action === 'resume' ? !row.postponed
            || occupied(rows, row.group, key, visibleCreateGroups) : action !== 'postpone' || row.postponed)) throw blocked()
          save({ ...row, postponed: action === 'postpone' })
        }
        return true
      })
    },
  }
}
