const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const isJournalUuid = value => typeof value === 'string' && uuid.test(value)
export function journalId(value) {
  if (isJournalUuid(value)) return value.toLowerCase()
  if (typeof value !== 'string') return value
  const unwrapped = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value
  // PostgreSQL also accepts optional braces and hyphens after groups of four.
  if (!/^(?:[0-9a-f]{4}-?){7}[0-9a-f]{4}$/i.test(unwrapped)) return value
  return unwrapped.replaceAll('-', '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}
export const journalGroup = group => typeof group === 'string' && group.startsWith('quantity:task:')
  ? `quantity:task:${journalId(group.slice('quantity:task:'.length))}` : group
export const conflictKey = key => `boolean-import:${journalId(key)}`
export const rowIntent = row => row.command ? row : { ...row, ...row.archivedIntent }

export function canonicalRow(row) {
  const key = journalId(row.id)
  const group = journalGroup(row.group)
  return {
    ...row, id: key,
    ...(group !== undefined && { group }),
    ...(row.id !== key && { originalId: row.originalId ?? row.id }),
    ...(row.group !== group && { originalGroup: row.originalGroup ?? row.group }),
    ...(row.successor && { successor: journalId(row.successor) }),
    ...(row.ancestors && { ancestors: [...new Set(row.ancestors.map(journalId))] }),
  }
}

export function claimedIds(row) {
  const { command } = rowIntent(row)
  return [...new Set([row.id, command?.id, ...(row.kind === 'create' ? [command?.taskId] : [])]
    .filter(id => typeof id === 'string').map(journalId))]
}
