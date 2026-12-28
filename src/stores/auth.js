import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

import { getSupabase, updatePasswordForAccount, verifyPasswordAccount } from '../lib/supabase'
import { getAuthErrorMessage, isAccountExistenceError } from '../lib/auth-errors'
import { logAuthError } from '../lib/auth-diagnostics'
import { buildEmailRedirectTo, buildPasswordResetRedirectTo } from '../lib/auth-redirect'

export const useAuthStore = defineStore('auth', () => {
  const authority = ref({ session: null, generation: undefined })
  const session = computed({
    get: () => authority.value.session,
    set: value => { authority.value = { ...authority.value, session: value } },
  })
  const isReady = ref(false)
  const pendingAction = ref(null)
  const initializationError = ref('')
  const storageError = ref('')
  const sessionGeneration = computed(() => authority.value.generation)
  const callbackSupported = computed(() => getSupabase().auth.callbackSupported())
  const candidates = new WeakMap()

  let initPromise = null
  let subscription = null
  let identityVersion = 0
  let signOutVersion = 0
  let passwordRequest = null
  let supabase = null

  const user = computed(() => session.value?.user ?? null)
  const isAuthenticated = computed(() => Boolean(user.value))
  const isBusy = computed(() => pendingAction.value !== null)

  /**
   * Restores the persisted session and subscribes to auth changes.
   * The returned promise is shared, so guards and the app shell wait for
   * the exact same initialization.
   */
  function initialize() {
    if (initPromise) return initPromise

    initPromise = (async () => {
      try {
        supabase = getSupabase()
        const { data } = supabase.auth.onAuthStateChange((event, nextSession, error, generation) => {
          // Runtime notifications come from the authoritative record, not an SDK payload.
          if (event === 'STORAGE_ERROR') {
            storageError.value = getAuthErrorMessage(error)
            return
          }
          storageError.value = ''
          if (event === 'SIGNED_OUT') signOutVersion += 1
          if (session.value?.user?.id !== nextSession?.user?.id || sessionGeneration.value !== generation) {
            identityVersion += 1
            passwordRequest?.abort()
          }
          authority.value = { session: nextSession, generation }
        })
        subscription = data.subscription
        const result = await supabase.auth.initialize()
        if (result.error && !initializationError.value) initializationError.value = getAuthErrorMessage(result.error)
        const version = identityVersion
        const { data: sessionData, error } = await supabase.auth.getSession()

        if (error) {
          if (!initializationError.value) initializationError.value = getAuthErrorMessage(error)
          if (error.name === 'AuthStorageError') storageError.value = getAuthErrorMessage(error)
          logAuthError('initialize', error)
        } else if (version === identityVersion) {
          authority.value = { session: sessionData.session ?? null, generation: sessionData.generation }
        }
      } catch (error) {
        initializationError.value = getAuthErrorMessage(error)
        logAuthError('initialize', error)
        if (error.name === 'AuthStorageError') storageError.value = initializationError.value
      } finally {
        isReady.value = true
      }
    })()

    return initPromise
  }

  async function runAction(action, task) {
    if (pendingAction.value) {
      return { ok: false, message: 'Зачекайте завершення поточної дії.' }
    }

    pendingAction.value = action

    try {
      if (!isReady.value) await initialize()
      return await task()
    } catch (error) {
      logAuthError(action, error)
      return { ok: false, code: error?.code, message: getAuthErrorMessage(error) }
    } finally {
      pendingAction.value = null
    }
  }

  async function signIn({ email, password }) {
    return runAction('signIn', async () => {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: String(email || '').trim(),
        password,
      })

      if (error) {
        if (isAccountExistenceError(error)) return {
          ok: false, message: getAuthErrorMessage({ code: 'invalid_credentials' }), code: 'invalid_credentials',
        }
        return { ok: false, message: getAuthErrorMessage(error), code: error.code || '' }
      }

      if (user.value?.id !== data.session?.user?.id || !user.value ||
          (data.generation !== undefined && data.generation !== sessionGeneration.value)) {
        return { ok: false, code: 'account_changed', message: getAuthErrorMessage({ code: 'account_changed' }) }
      }
      return { ok: true }
    })
  }

  async function signUp({ email, password, redirectTo }) {
    return runAction('signUp', async () => {
      const normalizedEmail = String(email || '').trim()
      const { data, error } = await supabase.auth.signUp({
        email: normalizedEmail,
        password,
        options: {
          emailRedirectTo: buildEmailRedirectTo(redirectTo),
        },
      })

      if (error) {
        if (isAccountExistenceError(error)) {
          return { ok: true, email: normalizedEmail, needsConfirmation: true }
        }
        return { ok: false, message: getAuthErrorMessage(error), code: error.code || '' }
      }

      if (data.session && (user.value?.id !== data.session.user.id ||
          (data.generation !== undefined && data.generation !== sessionGeneration.value))) {
        return { ok: false, code: 'account_changed', message: getAuthErrorMessage({ code: 'account_changed' }) }
      }

      // Neutral presentation does not hide distinguishable backend responses.
      return {
        ok: true,
        email: normalizedEmail,
        needsConfirmation: !data.session,
      }
    })
  }

  async function resendConfirmation({ email, redirectTo }) {
    return runAction('resend', async () => {
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: String(email || '').trim(),
        options: {
          emailRedirectTo: buildEmailRedirectTo(redirectTo),
        },
      })

      if (error) {
        if (isAccountExistenceError(error)) return { ok: true }
        return { ok: false, message: getAuthErrorMessage(error), code: error.code || '' }
      }

      return { ok: true }
    })
  }

  async function requestPasswordReset({ email, redirectTo }) {
    return runAction('resetPassword', async () => {
      const { error } = await supabase.auth.resetPasswordForEmail(String(email || '').trim(), {
        redirectTo: buildPasswordResetRedirectTo(redirectTo),
      })
      if (error) {
        if (isAccountExistenceError(error)) return { ok: true }
        return { ok: false, message: getAuthErrorMessage(error), code: error.code || '' }
      }
      return { ok: true }
    })
  }

  async function updatePassword({ password, expectedUserId }) {
    return runAction('updatePassword', async () => {
      const changed = () => ({
        ok: false, code: 'account_changed',
        message: getAuthErrorMessage({ code: 'account_changed' }),
      })
      const failure = (error) => {
        const sessionMissing = error.name === 'AuthSessionMissingError' || error.status === 401 ||
          ['bad_jwt', 'session_not_found', 'session_expired'].includes(error.code)
        return {
          ok: false, code: error.code || '', sessionMissing,
          message: getAuthErrorMessage(sessionMissing ? { code: 'session_expired' } : error),
        }
      }
      if (!expectedUserId || user.value?.id !== expectedUserId) return changed()
      const version = identityVersion
      const generation = sessionGeneration.value
      const controller = new AbortController()
      passwordRequest = controller
      const isCurrent = () => !controller.signal.aborted &&
        identityVersion === version && user.value?.id === expectedUserId
      try {
        // A fresh storage read detects a tab switch whose broadcast is delayed.
        const { data, error: sessionError } = await supabase.auth.getSession()
        if (!isCurrent()) return changed()
        if (sessionError) return failure(sessionError)
        const snapshot = data.session
        if (generation !== undefined && data.generation !== generation) return changed()
        const accessToken = snapshot?.access_token
        if (snapshot?.user?.id !== expectedUserId || !accessToken) return changed()
        // Verify this exact token with the server, not the local user object.
        const verified = await verifyPasswordAccount({ accessToken, signal: controller.signal })
        if (!isCurrent()) return changed()
        if (verified.error) return failure(verified.error)
        if (verified.data.user?.id !== expectedUserId) return changed()
        if (generation !== undefined) {
          const latest = await supabase.auth.getSession()
          if (!isCurrent()) return changed()
          if (latest.error) return failure(latest.error)
          if (latest.data.generation !== generation || latest.data.session?.user?.id !== expectedUserId) return changed()
        }
        const { error } = await updatePasswordForAccount({
          accessToken,
          password, expectedUserId, signal: controller.signal,
        })
        if (!isCurrent()) return changed()
        if (error) return failure(error)
        // Password changes need no cached-user mutation. Never merge a late
        // response into another account or write an old session over a new one.
        return { ok: true }
      } catch (error) {
        if (!isCurrent()) return changed()
        throw error
      } finally {
        if (passwordRequest === controller) passwordRequest = null
      }
    })
  }

  function prepareCallback(attempt, signal) {
    return runAction('prepareCallback', async () => {
      const candidate = await supabase.auth.verifyIncoming(attempt, signal)
      if (signal.aborted) throw { code: 'auth_callback_cancelled' }
      const before = candidate.before.session?.user
      const requiresConfirmation = Boolean(before && before.id !== candidate.user.id)
      candidates.set(signal, { candidate, requiresConfirmation })
      signal.addEventListener('abort', () => candidates.delete(signal), { once: true })
      return {
        ok: true, requiresConfirmation,
        current: before?.email || before?.id || '',
        incoming: candidate.user.email || candidate.user.id,
      }
    })
  }

  function commitCallback(signal, approved = false) {
    return runAction('commitCallback', async () => {
      const entry = candidates.get(signal)
      candidates.delete(signal)
      if (!entry || signal.aborted || (entry.requiresConfirmation && !approved)) {
        throw { code: 'auth_callback_cancelled' }
      }
      const { userId, generation } = await supabase.auth.acceptIncoming(entry.candidate, signal)
      if (user.value?.id !== userId || sessionGeneration.value !== generation) throw { code: 'account_changed' }
      return { ok: true, userId, generation }
    })
  }

  async function signOut() {
    return runAction('signOut', async () => {
      const localSignOutAtStart = signOutVersion
      const identityAtStart = identityVersion
      const options = { scope: 'local' }
      if (sessionGeneration.value !== undefined) options.expectedGeneration = sessionGeneration.value
      const { error } = await supabase.auth.signOut(options)

      if (error) {
        // A local removal is enough. Do not inspect/refresh a newer session
        // just because revocation of the old one failed.
        if (signOutVersion !== localSignOutAtStart) return { ok: true }
        if (identityVersion === identityAtStart) {
          const { data, error: sessionError } = await supabase.auth.getSession()
          if (!sessionError && !data.session) {
            if (identityVersion === identityAtStart) session.value = null
            return { ok: true }
          }
        }

        return { ok: false, message: getAuthErrorMessage(error), code: error.code || '' }
      }

      // The SDK emitted local SIGNED_OUT before revocation. The user may
      // already have signed in again by the time that request completes.
      return { ok: true }
    })
  }

  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      subscription?.unsubscribe()
      subscription = null
    })
  }

  async function retryStorage() {
    const { error } = await getSupabase().auth.initialize()
    if (error) storageError.value = getAuthErrorMessage(error)
  }

  return {
    session,
    user,
    isReady,
    pendingAction,
    initializationError,
    storageError,
    sessionGeneration,
    callbackSupported,
    isAuthenticated,
    isBusy,
    initialize,
    retryStorage,
    signIn,
    signUp,
    resendConfirmation,
    requestPasswordReset,
    updatePassword,
    prepareCallback,
    commitCallback,
    signOut,
  }
})
