/** @typedef {{zone: bigint | null}} Scope */
/**
 * @typedef {(
 *   {kind: 'evaluated' | 'failed' | 'superseded' | 'detached', scope: Scope, reason: string, ok: boolean}
 *   | {kind: 'context-ended'}
 * )} CheckOutcome
 */

export const evaluated = (scope, reason, ok = false) => ({ kind: 'evaluated', scope, reason, ok })
export const failed = (scope, reason) => ({ kind: 'failed', scope, reason, ok: false })
export const superseded = (scope, reason) => ({ kind: 'superseded', scope, reason, ok: false })

/**
 * Context identity includes the account and session generation. The owner
 * must present the active demand, never the separately queued newer event.
 * @param {{outcome: CheckOutcome, sameContext: boolean, ownsDemand: boolean,
 * currentScope: Scope, visible: boolean, detached: boolean}} input
 * @returns {'ack' | 'carry' | 'drop' | 'ignore'}
 */
export function settleCheck({ outcome, sameContext, ownsDemand, currentScope, visible, detached }) {
  if (!ownsDemand) return 'ignore'
  if (!sameContext || outcome.kind === 'context-ended') return 'drop'
  if ((outcome.kind === 'evaluated' || outcome.kind === 'failed') && outcome.scope === currentScope) return 'ack'
  if (!visible) return 'drop'
  const progressed = currentScope.zone !== null
    && (outcome.scope.zone === null || currentScope.zone > outcome.scope.zone)
  if (progressed || (outcome.kind === 'detached' && detached && outcome.scope === currentScope)) return 'carry'
  return 'drop'
}
