import { quantityHttpRejection } from './planner.js'

export const quantityCreateGroup = 'quantity:create'
export const quantityMutationGroup = taskId => `quantity:task:${taskId}`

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
    const ancestors = list => Array.isArray(list) ? list.filter(id => typeof id === 'string' && id !== old.id) : []
    if (key === creates + old.id && old.protocol === 2 && typeof old.title === 'string' && old.quantity) {
      entries.push({ key, raw, row: { ...quantityCreateEntry(old), ancestors: ancestors(old.replacedIds) } })
    } else if (key === mutations + old.id && typeof old.taskId === 'string' && typeof old.action === 'string' && old.payload) {
      const { id, taskId, action, version, payload, base } = old
      entries.push({ key, raw, row: { id, kind: 'mutation', group: quantityMutationGroup(taskId),
        command: { id, taskId, action, version, payload }, base, ancestors: ancestors(old.replaces) } })
    }
  }
  return entries
}

export function quantityOutcome(command, result, missing = false, deleteReconciled = false) {
  const decision = (state, reason, final = false) => ({ type: 'decision', state, reason, final })
  if (['applied', 'unchanged', 'replayed'].includes(result)) return { type: 'confirmed' }
  if (command.action === 'delete' && result === 'unavailable' && deleteReconciled) return { type: 'reconciled' }
  if (result === quantityHttpRejection || result === 'invalid') return decision('rejected', 'invalid')
  if (typeof result === 'string' && result.startsWith('choose_day:')) return decision('rejected', result)
  // The server's creation receipt permanently consumes this task UUID.
  if (command.action === 'create' && result === 'creation_consumed') return decision('recovery', result, true)
  if (command.action !== 'create' && (['conflict', 'request_conflict', 'incompatible_snapshot', 'metric_has_history',
    'unit_has_history', 'confirm_unit_rename', 'confirm_unit_replace', 'execution_consumed'].includes(result)
    || (result === 'unavailable' && missing && command.action !== 'delete'))) return decision('review', result)
  return { type: 'unknown' }
}
