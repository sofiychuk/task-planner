import { isBooleanCreate } from './planner-boolean-journal.js'
import { booleanDecision, evidence, stable, terminal, union, withEvidence } from './command-evidence.js'
import { canonicalRow, claimedIds, conflictKey, journalId, rowIntent } from './command-identity.js'

const sourceCopy = ({ identityTags, ...copy }) => copy
const intent = ({ group, command } = {}) => command && [group, {
  ...command, id: journalId(command.id), taskId: journalId(command.taskId),
}]

function sameIntent(a, b) {
  const left = intent(a), right = intent(b)
  if (!left || !right) return false
  // The legacy resume source predates its versioned admission; it does not
  // replace or edit the version already present on the durable command.
  if (left[1].action === 'resume_create' && right[1].action === 'resume_create'
    && (!Object.hasOwn(left[1], 'version') || !Object.hasOwn(right[1], 'version'))) {
    delete left[1].version
    delete right[1].version
  }
  return stable(left) === stable(right)
}

export function recordedIntent(row) {
  const archive = rowIntent(row)
  if (archive.command) return archive
  const tag = row.intentTag || row.legacyTag
  const sources = (row.legacySources ?? []).filter(copy => !copy.invalid && copy.row?.command
    && journalId(copy.row.id) === row.id && claimedIds(copy.row).every(id => id === row.id)
    && (!row.kind || row.kind === copy.row.kind) && (!row.group || row.group === copy.row.group))
  // For a compacted dispatch, only a source linked to its saved fingerprint
  // identifies the command. A legacy-only ancestor has no dispatch receipt:
  // its accepted, mutually consistent sources identify the claimed intent.
  const candidates = tag ? sources.filter(copy => copy.tag === tag || copy.previousTag === tag)
    : row.state === 'replaced' && (row.legacyRetired || row.legacySuccessors?.length) ? sources : []
  const first = candidates[0]?.row
  return first && candidates.every(copy => sameIntent(first, copy.row)) ? first : null
}

function recordedBooleanDecision(old, intent) {
  if (!isBooleanCreate(intent) || intent.command?.action !== 'create') return null
  const facts = evidence(old)
  const sources = (old.legacySources ?? []).filter(copy => !copy.invalid && sameIntent(intent, copy.row))
  return booleanDecision(withEvidence(old, {
    ...facts, observations: union(facts.observations, consumedObservations(sources)),
  })).state
}

export function importCandidates({ rows, save, accountId, candidates, retired, eligible, occupied, project }) {
  const incoming = new Map(), edges = new Map(), links = new Map(), bad = new Map()
  const quarantine = key => rows.get(conflictKey(key))
  const connect = (a, b) => {
    if (!links.has(a)) links.set(a, new Set())
    if (!links.has(b)) links.set(b, new Set())
    links.get(a).add(b)
    links.get(b).add(a)
  }
  const edge = (ancestor, child) => {
    connect(ancestor, child)
    if (!edges.has(ancestor)) edges.set(ancestor, new Set())
    edges.get(ancestor).add(child)
  }
  const markBad = (key, reason) => {
    if (!bad.has(key)) bad.set(key, new Set())
    bad.get(key).add(reason)
  }
  const lineage = copy => {
    const { row } = copy
    if (!row) return
    for (const ancestor of copy.ancestors ?? row.ancestors ?? []) edge(journalId(ancestor), row.id)
  }
  const original = new Map(rows)
  for (const row of original.values()) {
    if (row.state === 'quarantined') {
      const key = journalId(row.id.slice('boolean-import:'.length))
      for (const member of row.members ?? []) connect(key, member)
      for (const copy of row.copies) {
        if (copy.row) connect(key, copy.row.id)
        lineage(copy)
      }
      markBad(key, 'prior_quarantine')
      continue
    }
    if (row.successor) edge(row.id, row.successor)
    for (const child of row.legacySuccessors ?? []) edge(row.id, child)
    if (row.importBlocked) markBad(row.id, 'prior_quarantine')
    for (const copy of row.legacySources ?? []) lineage(copy)
    if (row.state === 'inactive' && row.legacySources?.length) incoming.set(row.id, [])
  }
  for (const candidate of candidates) {
    const row = canonicalRow(candidate.row)
    const copy = { ...candidate, row, ancestors: [...new Set((candidate.ancestors ?? row.ancestors ?? []).map(journalId))] }
    if (!incoming.has(row.id)) incoming.set(row.id, [])
    incoming.get(row.id).push(copy)
    const claims = claimedIds(row)
    for (const claim of claims) connect(row.id, claim)
    if (claims.length > 1 || candidate.invalid) markBad(row.id, 'invalid_identity_or_intent')
    lineage(copy)
  }

  for (const [key, copies] of incoming) {
    const old = original.get(key)
    if (copies.some(copy => !sameIntent(copies[0].row, copy.row))) markBad(key, 'legacy_intent_conflict')
    if (!old) continue
    const oldIntent = recordedIntent(old)
    for (const copy of copies) {
      const alreadyRecorded = old.legacySources?.some(known => stable(known) === stable(sourceCopy(copy)))
      const exact = oldIntent ? sameIntent(oldIntent, copy.row)
        : [copy.tag, ...(copy.identityTags ?? [])].some(tag => tag && (tag === old.intentTag || tag === old.legacyTag))
      // A retired intent that already had this exact consumption proof does
      // not gain a competing successor just because legacy attests it again.
      const prior = exact && copy.proof ? recordedBooleanDecision(old, oldIntent ?? copy.row) : null
      const agrees = ['replaced', 'discarded'].includes(old.state) && prior === 'recovery'
      if (terminal(old) && copy.proof && !agrees && (!alreadyRecorded || prior === 'disputed')) {
        markBad(key, 'late_consumed')
      }
      // An ancestor previously retired from this exact source is harmless;
      // a new variant under a minimal v1 reservation is not assumed identical.
      if (!exact && !(old.legacyRetired && !copy.proof && !old.legacySources?.length
        && isBooleanCreate(copy.row))) markBad(key, (oldIntent?.kind ?? old.kind) && isBooleanCreate(oldIntent ?? old) !== isBooleanCreate(copy.row)
        ? 'protocol_collision' : 'reserved_or_conflicting_intent')
    }
  }
  for (const key of retired) {
    const old = original.get(key)
    if (old && !terminal(old)) markBad(key, 'late_retirement')
    if (terminal(old) && !old.legacyRetired && (!isBooleanCreate(recordedIntent(old) ?? old) || old.state !== 'replaced')) {
      markBad(key, 'late_retirement')
    }
    if (incoming.get(key)?.some(copy => !isBooleanCreate(copy.row))) markBad(key, 'protocol_collision')
  }

  const closure = new Map()
  for (const [root, children] of edges) {
    const descendants = new Set(children)
    for (const child of descendants) for (const next of edges.get(child) ?? []) descendants.add(next)
    closure.set(root, descendants)
    if (descendants.has(root)) markBad(root, 'replacement_cycle')
  }
  for (const [root, children] of edges) {
    const branches = [...children]
    if (branches.some((a, i) => branches.slice(i + 1).some(b => !closure.get(a)?.has(b)
      && !closure.get(b)?.has(a)))) markBad(root, 'replacement_fork')
    const old = original.get(root)
    if (old && !terminal(old) && old.state !== 'inactive') markBad(root, 'late_replacement')
    if (old && terminal(old) && old.state !== 'replaced') markBad(root, 'terminal_lineage_collision')
    if (old?.state === 'replaced' && !old.successor && !old.legacySuccessors?.length && !old.legacyRetired) {
      markBad(root, 'unattributed_replacement')
    }
    const parent = (old && (recordedIntent(old) ?? old)) ?? incoming.get(root)?.[0]?.row ?? {}
    for (const child of children) {
      const childRow = original.get(child)
      const descendant = (childRow && (recordedIntent(childRow) ?? childRow)) ?? incoming.get(child)?.[0]?.row ?? {}
      if (parent.kind && descendant.kind && (parent.kind !== descendant.kind || parent.group !== descendant.group)) {
        markBad(root, 'protocol_collision')
      }
    }
  }

  const blocked = new Set()
  for (const root of bad.keys()) {
    if (blocked.has(root)) continue
    const component = new Set([root])
    for (const key of component) for (const next of links.get(key) ?? []) component.add(next)
    const members = [...component].sort()
    const reasons = [...new Set(members.flatMap(key => [...(bad.get(key) ?? [])]))].sort()
    for (const key of members) {
      blocked.add(key)
      const old = original.get(key)
      const previous = quarantine(key)
      const copies = union(previous?.copies, [
        ...(incoming.get(key) ?? []).map(sourceCopy),
        ...(retired.has(key) ? [{ marker: 'retired-closed', id: key }] : []),
        ...(old?.legacySources ?? []),
      ])
      // Committed rows are projected live from members, not snapshotted on
      // each import (which would duplicate old replies and misattribute them).
      const fields = { accountId, id: conflictKey(key), state: 'quarantined', blocksDispatch: true,
        members, reasons: union(previous?.reasons, reasons.filter(reason => reason !== 'prior_quarantine')), copies }
      if (!previous || Object.keys(fields).some(field => stable(fields[field]) !== stable(previous[field]))) save(fields)
    }
  }

  for (const key of new Set([...retired, ...edges.keys(), ...incoming.keys()])) {
    if (blocked.has(key)) continue
    const old = rows.get(key)
    const sources = union(old?.legacySources, incoming.get(key)?.map(sourceCopy))
    const first = sources[0]
    const children = [...(edges.get(key) ?? [])]
    if (terminal(old)) {
      const known = recordedIntent(old)
      if (sources.length !== (old.legacySources?.length ?? 0) || children.some(child => !old.legacySuccessors?.includes(child))
        || (retired.has(key) && !old.legacyRetired)) {
        const facts = evidence(old)
        save(withEvidence({ ...old, legacySources: sources, legacySuccessors: union(old.legacySuccessors, children),
          ...(retired.has(key) && { legacyRetired: true }) }, {
          ...facts, observations: isBooleanCreate(known ?? old)
            ? union(facts.observations, consumedObservations(sources)) : facts.observations,
        }))
      }
      continue
    }
    if (children.length || retired.has(key)) {
      save(withEvidence({ accountId, id: key, state: 'replaced', legacySources: sources, legacySuccessors: children,
        ...(first && { kind: first.row.kind, group: first.row.group }),
        ...(retired.has(key) && { legacyRetired: true }) }, {
        attempts: [], inherited: [], observations: isBooleanCreate(first?.row) ? consumedObservations(sources) : [],
      }))
      continue
    }
    if (!first) continue
    const { ancestors, ...intent } = first.row
    const proof = sources.some(copy => copy.proof)
    if (old && old.state !== 'inactive' && sources.length === (old.legacySources?.length ?? 0)) continue
    const row = old && old.state !== 'inactive' ? { ...old, legacySources: sources } : withEvidence({
      ...intent, accountId, state: eligible(intent) ? 'pending' : 'inactive', legacySources: sources,
      postponed: intent.kind === 'create' && Boolean(first.postponed || intent.postponed || occupied(intent)),
      uncertain: !proof, legacyImported: true, intentTag: first.tag, legacyTag: first.previousTag ?? first.tag,
    })
    if (row.state === 'inactive' && old?.state === 'inactive'
      && sources.length === old.legacySources?.length) continue
    if (proof && isBooleanCreate(row)) {
      const facts = evidence(row)
      project(withEvidence(row, { ...facts, observations: union(facts.observations,
        consumedObservations(sources)) }))
    } else save(row)
  }
}

const consumedObservations = sources => sources.filter(copy => copy.proof)
  .map(copy => ({ kind: 'legacy_consumed', key: copy.key, raw: copy.raw }))
