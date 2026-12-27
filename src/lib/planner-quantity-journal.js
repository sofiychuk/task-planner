import { quantityHttpRejection } from './planner.js'
import { isJournalUuid, journalId } from './command-identity.js'

export const quantityCreateGroup = 'quantity:create'
export const quantityMutationGroup = taskId => `quantity:task:${journalId(taskId)}`
export const isHistoricalBooleanCorrection = row => row?.kind === 'mutation'
  && row.command?.action === 'correct_execution' && row.base?.metric === 'binary'

export function staleActionBlock(action, item) {
  if (item.metric !== 'count' && !['configure', 'correct_execution'].includes(action)) {
    return 'Метрика завдання змінилася. Відкрийте нову дію для актуального завдання.'
  }
  if (!['archive', 'restore', 'correct_execution'].includes(action) && item.lifecycle?.week_closed) {
    return 'Плановий тиждень закрито. Цю дію вже не можна застосувати.'
  }
  if (!['archive', 'restore', 'correct_execution', 'reopen'].includes(action) && item.lifecycle?.state === 'completed_manual') {
    return 'Завдання завершено. Цю дію зараз не можна застосувати.'
  }
  if (item.archived_at && !['archive', 'restore', 'delete', 'correct_execution'].includes(action)) {
    return 'Завдання в архіві. Застосувати цю дію зараз не можна.'
  }
  return ''
}

export function quantityCreateEntry(draft) {
  return {
    id: draft.id, kind: 'create', group: quantityCreateGroup,
    draft: { id: draft.id, title: draft.title, day: draft.day, protocol: 2, quantity: draft.quantity },
    command: { action: 'create', taskId: draft.id, id: draft.id,
      payload: { ...draft.quantity, title: draft.title, day: draft.day } },
    postponed: Boolean(draft.postponed),
  }
}

export function readLegacyQuantity(storage, accountId) {
  const creates = `planner:quantity-create:${accountId}:`
  const mutations = `planner:quantity-attempt:${accountId}:`
  const entries = [], keys = Array.from({ length: storage.length ?? 0 }, (_, i) => storage.key(i))
  for (const key of keys) {
    if (!key || (!key.startsWith(creates) && !key.startsWith(mutations))) continue
    const raw = storage.getItem(key)
    let old
    try { old = JSON.parse(raw) } catch { continue }
    if (!old || typeof old.id !== 'string') continue
    const id = journalId(old.id)
    const ancestors = list => Array.isArray(list)
      ? list.filter(value => typeof value === 'string').map(journalId) : []
    if (key.startsWith(creates) && journalId(key.slice(creates.length)) === id
      && old.protocol === 2 && typeof old.title === 'string' && old.quantity) {
      entries.push({ key, raw, invalid: !isJournalUuid(id),
        row: { ...quantityCreateEntry(old), id, ancestors: ancestors(old.replacedIds) } })
    } else if (key.startsWith(mutations) && journalId(key.slice(mutations.length)) === id
      && typeof old.taskId === 'string' && typeof old.action === 'string' && old.payload) {
      const { action, version, payload, base, taskId } = old
      entries.push({ key, raw, invalid: !isJournalUuid(id) || !isJournalUuid(journalId(taskId)),
        row: { id, kind: 'mutation', group: quantityMutationGroup(taskId),
        command: { id: old.id, taskId, action, version, payload }, base, ancestors: ancestors(old.replaces) } })
    }
  }
  return entries
}

export function quantityOutcome(command, result, missing = false, deleteReconciled = false) {
  const decision = (state, reason, final = false) => ({ type: 'decision', state, reason, final })
  if (['applied', 'unchanged', 'replayed'].includes(result)) return { type: 'confirmed', result }
  if (command.action !== 'create' && result === 'stale_version') return { type: 'stale_version' }
  if (command.action === 'delete' && result === 'unavailable' && deleteReconciled) return { type: 'reconciled' }
  if (result === quantityHttpRejection || result === 'invalid') return decision('rejected', 'invalid')
  // Server checks the immutable command's receipt under the calendar lock
  // before refusing the closed week. A transport rejection never proves this.
  if (result === 'week_closed') return decision(command.action === 'create' ? 'rejected' : 'review', result, true)
  if (['manual_completed', 'not_historical'].includes(result)) return decision('review', result)
  if (typeof result === 'string' && result.startsWith('choose_day:')) return decision('rejected', result)
  // The server's creation receipt permanently consumes this task UUID.
  if (command.action === 'create' && result === 'creation_consumed') return decision('recovery', result, true)
  if (command.action !== 'create' && (['conflict', 'request_conflict', 'incompatible_snapshot', 'metric_has_history',
    'unit_has_history', 'confirm_unit_rename', 'confirm_unit_replace', 'execution_consumed'].includes(result)
    || (result === 'unavailable' && missing && command.action !== 'delete'))) return decision('review', result)
  return { type: 'unknown' }
}
