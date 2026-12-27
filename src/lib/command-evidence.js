// Journal-local facts only. Neither admission order nor delivery order tells
// us when PostgreSQL evaluated two calls.
export const terminal = row => ['confirmed', 'reconciled', 'replaced', 'discarded'].includes(row?.state)
export const verifierStates = ['acknowledged', 'observed', 'needs_review', 'disputed']

export const stable = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)

export function union(list = [], additions = []) {
  const items = new Map(list.map(item => [stable(item), item]))
  for (const item of additions) {
    const key = stable(item)
    if (!items.has(key)) items.set(key, item)
  }
  return [...items.values()]
}

export function evidence(row) {
  if (row.evidence) return row.evidence
  const inherited = []
  if (row.uncertain) inherited.push('unknown')
  if (row.ackEvidence) inherited.push(row.ackEvidence)
  else if (row.state === 'acknowledged') inherited.push('unverified')
  if (row.observed) inherited.push(row.state === 'needs_review' ? 'mismatch' : 'observed')
  if (row.state === 'observed') inherited.push('occupied')
  if (row.state === 'disputed') inherited.push('disputed')
  if (row.reason) inherited.push(row.reason)
  if (row.state === 'confirmed') inherited.push('legacy_confirmed')
  if (row.state === 'reconciled') inherited.push('legacy_reconciled')
  return { attempts: (row.flights ?? []).map(token => ({ token })), inherited, observations: [],
    ...(row.importEvidence?.length && { priorImport: row.importEvidence }) }
}

export const withEvidence = (row, facts = evidence(row)) => ({
  ...row, evidence: facts,
  flights: facts.attempts.filter(attempt => attempt.result === undefined).map(attempt => attempt.token),
})

export function recordReply(row, token, result) {
  const facts = evidence(row)
  if (!facts.attempts.some(attempt => attempt.token === token && attempt.result === undefined)) return null
  return withEvidence(row, { ...facts, attempts: facts.attempts.map(attempt =>
    attempt.token === token ? { ...attempt, result } : attempt) })
}

export const staleProof = row => row?.kind === 'mutation'
  && evidence(row).attempts.some(({ result }) => result?.type === 'stale_version')

export const contradictsStale = replies => replies.some(reply => reply.reason === 'request_conflict'
  || (reply.type === 'confirmed' && ['applied', 'replayed'].includes(reply.result)))

// A pre-D1 tab may settle a late response without projecting a proof that a
// newer tab already recorded. Use the ledger, not that tab's cached state.
export function staleView(row) {
  if (!staleProof(row) || terminal(row)) return row
  return { ...row, state: 'stale', reason: 'stale_version',
    ...(contradictsStale(evidence(row).attempts.map(a => a.result).filter(Boolean)) && { reviewRequired: true }) }
}

export function booleanDecision(row) {
  const facts = evidence(row)
  const results = new Set([...facts.inherited, ...(facts.priorImport ?? []), ...facts.attempts.map(a => a.result?.kind ?? a.result)])
  const unknown = facts.inherited.includes('unknown') || results.has('unknown')
  const open = facts.attempts.some(a => a.result === undefined)
  const applied = results.has('success') || results.has('applied')
  const matched = facts.observations.some(o => o.match) || results.has('snapshot')
  const mismatch = facts.observations.some(o => !o.match) || results.has('mismatch')
  const consumed = results.has('creation_consumed') || facts.observations.some(o => o.kind === 'legacy_consumed')
  const closed = results.has('week_closed')
  const occupied = results.has('occupied')
  if (results.has('disputed') || (closed && (applied || occupied || matched || consumed))) {
    return { state: 'disputed', reason: 'contradictory_create', uncertain: unknown || open }
  }
  if (consumed) return { state: 'recovery', reason: 'creation_consumed', uncertain: unknown || open }
  if (results.has('draft_missing')) return { state: 'needs_review', reason: 'draft_missing', uncertain: unknown || open }
  if (closed) return { state: 'rejected', reason: 'week_closed', uncertain: unknown || open }
  if (mismatch) return { state: 'needs_review', reason: 'observed_different_intent', uncertain: unknown || open }
  if (applied || matched || results.has('unverified')) {
    const ackEvidence = applied ? 'applied' : matched ? 'snapshot' : 'unverified'
    if (!unknown && !open && ackEvidence !== 'unverified') {
      return { state: applied ? 'confirmed' : 'reconciled', uncertain: false, ackEvidence }
    }
    return { state: 'acknowledged', uncertain: unknown || open, ackEvidence }
  }
  if (occupied) return { state: 'observed', reason: 'uuid_occupied', uncertain: unknown || open }
  return { state: 'pending', uncertain: unknown || open }
}
