import { isCalendarDay } from './planner.js'
import { isJournalUuid as isUuid, journalId } from './command-identity.js'

// Keep the original group key so existing corrected/recovery rows need no rewrite.
export const booleanCreateGroup = 'boolean:closed-create'
export const isBooleanCreate = row => row?.kind === 'create' && row.group === booleanCreateGroup

export function booleanCreateEntry(id, title, day, action = 'create') {
  return { id, kind: 'create', group: booleanCreateGroup, command: {
    id, taskId: id, action, payload: { title, day },
  } }
}

export function booleanCreateOutcome(action, result) {
  if (result === 'applied') return 'success'
  if (result === 'unchanged') return 'occupied'
  if (action === 'create' && result === 'creation_consumed') return result
  if (action === 'create' && result === 'week_closed') return result
  if (action === 'resume_create' && result === 'draft_missing') return result
  return 'unknown'
}

export const sameBooleanIntent = (a, b) => a.action === b.action
  && a.payload.title === b.payload.title && a.payload.day === b.payload.day

export function readLegacyBoolean(storage, accountId) {
  const base = `planner:pending:${accountId}`
  const entries = [], retired = []
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i))
    .filter(key => key?.startsWith(`${base}:`)).sort()
  for (const key of [...keys, base]) {
    const raw = storage.getItem(key)
    const suffix = key.slice(base.length + 1)
    if (suffix.startsWith('retired-closed:')) {
      const id = suffix.slice('retired-closed:'.length)
      if (raw === '1' && isUuid(id)) retired.push(id.toLowerCase())
      continue
    }
    let saved
    try { saved = JSON.parse(raw) } catch { continue }
    if (!isUuid(saved?.id) || typeof saved.title !== 'string'
      || (saved.protocol != null && ![1, 2].includes(saved.protocol)) || saved.protocol === 2) continue
    const id = journalId(saved.id)
    const proof = saved.protocol === 1 && suffix.startsWith('consumed:') && journalId(suffix.slice(9)) === id
    if (key !== base && journalId(suffix) !== id && !proof) continue
    const day = saved.day || null
    const title = saved.protocol === 1 ? saved.title.trim() : saved.title
    const row = { ...booleanCreateEntry(saved.id, title, day, saved.protocol === 1 ? 'create' : 'resume_create'), id }
    const invalid = (row.command.action === 'create' && !title) || (day != null && !isCalendarDay(day))
      || (saved.day != null && saved.day !== '' && typeof saved.day !== 'string')
    entries.push({ key, raw, row, proof, invalid, postponed: Boolean(saved.postponed),
      ancestors: saved.protocol === 1 && Array.isArray(saved.replacedIds)
        ? [...new Set(saved.replacedIds.filter(isUuid).map(value => value.toLowerCase()))] : [] })
  }
  return { entries, retired }
}
