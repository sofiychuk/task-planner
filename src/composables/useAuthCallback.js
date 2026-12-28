import { onBeforeUnmount, ref } from 'vue'
import { getAuthErrorMessage } from '../lib/auth-errors.js'

export function useAuthCallback(auth, { isActive, accepted, failed, cancelled }) {
  const switchAccounts = ref(null)
  const committing = ref(false)
  let finished = false
  const controller = new AbortController()
  const { signal } = controller
  const abort = () => controller.abort()
  function discard() {
    abort()
    switchAccounts.value = null
  }
  function restore(event) {
    if (event.persisted && signal.aborted && !finished && isActive()) {
      failed(getAuthErrorMessage({ code: 'otp_expired' }))
    }
  }
  globalThis.addEventListener?.('pagehide', discard)
  globalThis.addEventListener?.('pageshow', restore)
  onBeforeUnmount(() => {
    globalThis.removeEventListener?.('pagehide', discard)
    globalThis.removeEventListener?.('pageshow', restore)
    discard()
  })

  async function commit(approved = false) {
    if (signal.aborted || !isActive() || committing.value) return
    committing.value = true
    try {
      const result = await auth.commitCallback(signal, approved)
      if (signal.aborted || !isActive()) return
      switchAccounts.value = null
      if (!result.ok) failed(result.message)
      else {
        await accepted(result.userId, result.generation)
        finished = true
      }
    } catch (error) {
      if (isActive() && !signal.aborted) failed(getAuthErrorMessage(error))
    } finally {
      committing.value = false
    }
  }

  async function prepare(attempt, recovery) {
    try {
      if (!isActive() || signal.aborted) return
      if (attempt.errorCode || attempt.errorDescription) {
        throw { code: attempt.errorCode, message: attempt.errorDescription }
      }
      if (attempt.invalidAttempt || !attempt.explicitAttempt || (!attempt.credentials && !attempt.tokenHash)) {
        throw { code: 'otp_expired' }
      }
      const type = attempt.type || 'signup'
      if (attempt.tokenHash && !(recovery ? type === 'recovery' :
        ['signup', 'email', 'email_change', 'invite', 'magiclink'].includes(type))) {
        throw { code: 'otp_expired' }
      }
      const prepared = await auth.prepareCallback({ ...attempt, type }, signal)
      if (!isActive() || signal.aborted) return
      if (!prepared.ok) failed(prepared.message)
      else if (prepared.requiresConfirmation) switchAccounts.value = prepared
      else await commit()
    } catch (error) {
      if (isActive() && !signal.aborted) failed(getAuthErrorMessage(error))
    }
  }
  function cancel() {
    if (committing.value || signal.aborted) return
    discard()
    cancelled()
  }
  return { prepare, commit, cancel, discard, switchAccounts, committing }
}
