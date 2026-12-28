import { createAuthClient, inspectImplicit, isolatedAuth, resolveIncoming } from './incoming-session.js'
import { AuthStorageError } from './session-storage.js'

const sdkTick = 30_000
const refreshMargin = 90_000
const failure = error => ({ data: { session: null }, error })
const fault = code => new AuthStorageError(code)
const conflict = error => ['STALE_INTENT', 'STALE_GENERATION', 'STALE_REVISION'].includes(error?.code)
const friendly = error => (conflict(error) || error?.name === 'AuthRefreshDiscardedError') ? fault('account_changed') :
  error?.code === 'CANCELLED' ? fault('auth_callback_cancelled') :
  error?.code === 'BAD_SESSION' ? fault('otp_expired') : error
const storageFault = error => [
  'BLOCKED', 'OPEN_TIMEOUT', 'OPEN_ERROR', 'VERSION', 'CONNECTION', 'CLOSED', 'STATE_MISSING', 'TX_ABORT', 'TX_TIMEOUT',
].includes(error?.code)

// Let the SDK manage rotation. This lease controls its network and the
// adapter's ability to start/commit a write, not token selection or rotation.
function lease(config, signal) {
  return {
    ...config,
    fetchImpl(input, init) {
      signal.throwIfAborted()
      return (config.fetchImpl ?? globalThis.fetch)(input, {
        ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      })
    },
  }
}

export function bindAuthRevision(storage, key, snapshot, { signal, changed = () => {} } = {}) {
  return {
    async getItem(name) {
      if (name !== key) return null
      const current = await storage.read({ signal })
      return current.revision === snapshot.revision && current.generation === snapshot.generation
        ? JSON.stringify(current.session) : null
    },
    async setItem(name, value) {
      if (name !== key) throw fault('OPEN_ERROR')
      await storage.rotate(snapshot, JSON.parse(value), { signal })
      changed()
    },
    async removeItem(name) {
      // Optional PKCE/user storage does not exist in this implicit client.
      if (name !== key) return
      await storage.remove(snapshot, { signal })
      changed()
    },
  }
}

export function createAuthRuntime({
  context = globalThis, storage, config, refreshDeadline = 12_000,
  networkDeadline = 15_000, background = true, onOpened,
}) {
  const key = config.storageKey
  const listeners = new Set()
  const flights = new Map()
  let channel, boot, timer, closed = false, stamp, oldSession, unavailable = false
  let readNumber = 0, published = 0, cleaned = false

  function announce(event, session, error, generation) {
    if (!closed) for (const listener of listeners) listener(event, session, error, generation)
  }
  async function read({ publish = false, signal } = {}) {
    const number = ++readNumber
    try {
      const current = await storage.read({ signal })
      if (!cleaned) {
        cleaned = true
        onOpened?.()
      }
      if (publish && number >= published) {
        published = number
        const next = `${current.generation}:${current.revision}`
        if (next !== stamp || unavailable) {
          const out = oldSession && !current.session
          unavailable = false
          stamp = next
          oldSession = current.session
          announce(out ? 'SIGNED_OUT' : 'SESSION_CHANGED', current.session, null, current.generation)
        }
      }
      return current
    } catch (error) {
      if (storageFault(error) && number >= published) {
        published = number
        unavailable = true
        announce('STORAGE_ERROR', null, error)
      }
      throw error
    }
  }
  const reconcile = () => read({ publish: true })
  const hint = () => { void reconcile().catch(() => {}) }
  function changed() {
    try { channel?.postMessage('read') } catch { /* advisory only */ }
    hint()
  }
  async function sync() {
    if (closed) return
    await reconcile().catch(() => {})
    if (context.document?.visibilityState !== 'hidden') await getSession()
  }
  function initialize() {
    if (!boot) {
      if (typeof context.BroadcastChannel === 'function') {
        try {
          channel = new context.BroadcastChannel(`planner:auth-hints:${key}`)
          channel.onmessage = hint
        } catch { /* focus and the foreground tick also reconcile */ }
      }
      context.addEventListener?.('focus', sync)
      context.document?.addEventListener?.('visibilitychange', sync)
      if (background) {
        timer = setInterval(() => {
          if (context.document?.visibilityState !== 'hidden') void sync()
        }, sdkTick)
        timer.unref?.()
      }
      boot = Promise.resolve()
    }
    // Never cache a blocked/open failure as the final initialization result.
    return reconcile().then(() => ({ error: null }), error => ({ error }))
  }

  async function network(action, external) {
    const controller = new AbortController()
    let deadline
    let cancel
    const interrupted = new Promise((_, reject) => {
      const stop = error => {
        controller.abort(error)
        reject(error)
      }
      deadline = setTimeout(() => stop(fault('auth_network_timeout')), networkDeadline)
      cancel = () => stop(fault('auth_callback_cancelled'))
      if (external?.aborted) cancel()
      else external?.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([
        interrupted,
        Promise.resolve().then(() => {
          controller.signal.throwIfAborted()
          return action(lease(config, controller.signal), controller.signal)
        }),
      ])
    } finally {
      clearTimeout(deadline)
      external?.removeEventListener('abort', cancel)
    }
  }

  function refresh(before, nearExpiry) {
    const stamp = `${before.generation}:${before.revision}`
    if (flights.has(stamp)) return flights.get(stamp).result
    const controller = new AbortController()
    const sdkKey = `${key}:revision:${stamp}:${crypto.randomUUID()}`
    const sdk = createAuthClient({
      ...lease(config, controller.signal), storageKey: sdkKey, persistSession: true,
      autoRefreshToken: false, skipAutoInitialize: true,
      storage: bindAuthRevision(storage, sdkKey, before, { signal: controller.signal, changed }),
    })
    let timeout
    const deadline = new Promise(resolve => {
      timeout = setTimeout(() => {
        const error = fault('auth_network_timeout')
        controller.abort(error)
        resolve(failure(error))
      }, refreshDeadline)
    })
    const call = nearExpiry ? sdk.getSession() : sdk.refreshSession()
    // The facade owns single-flight, including foreground and background
    // calls. No consumer can join auth-js's unresolved deferred on a failed
    // removeItem. SDK timers and listeners are not enabled on this client.
    const result = Promise.race([call.catch(failure), deadline]).finally(async () => {
      clearTimeout(timeout)
      flights.delete(stamp)
      await sdk.dispose()
    })
    flights.set(stamp, { result, controller })
    return result
  }

  async function getSession({ refresh: force = false } = {}) {
    const packet = row => ({ data: { session: row.session, generation: row.generation }, error: null })
    try {
      const before = await read()
      if (!before.session) return packet(before)
      const nearExpiry = before.session.expires_at * 1000 - Date.now() < refreshMargin
      if (!force && !nearExpiry) return packet(before)
      const result = await refresh(before, nearExpiry)
      // A timeout can race with a completed transaction. Reconcile from the
      // database even on errors; never replay the operation or clear storage.
      const after = await reconcile()
      if (force && (result.error || after.generation !== before.generation)) {
        return failure(friendly(result.error ?? fault('account_changed')))
      }
      if (!after.session) return packet(after)
      if (result.error && after.generation === before.generation && after.revision === before.revision) {
        return failure(friendly(result.error))
      }
      if (after.session.expires_at * 1000 > Date.now()) return packet(after)
      return failure(friendly(result.error ?? fault('session_expired')))
    } catch (error) { return failure(friendly(error)) }
  }

  async function withIntent(kind, task, options = {}) {
    let ticket
    try {
      // Reserve before any network which could activate a new session.
      ticket = await storage.register(kind, options)
      return await task(ticket)
    } catch (error) {
      // CAS makes this a no-op if another intent won or this ticket already
      // committed. A failed exact-session replay can still own the pending row.
      if (ticket) await storage.fail(ticket).catch(() => {})
      await reconcile().catch(() => {})
      throw friendly(error)
    }
  }
  async function confirmed(committed) {
    changed()
    const actual = await reconcile()
    if (actual.generation !== committed.generation) throw fault('account_changed')
    return actual
  }
  function credentialsAction(method, credentials) {
    return withIntent(method, async ticket => {
      const result = await network(scoped => isolatedAuth(scoped, sdk => sdk[method](credentials)))
      if (result.error || !result.data.session) {
        await storage.fail(ticket)
        return result
      }
      const actual = await confirmed(await storage.publish(ticket, result.data.session))
      return { data: { ...result.data, session: actual.session, generation: actual.generation }, error: null }
    })
  }
  async function verifyIncoming(attempt, signal) {
    const before = await read({ signal })
    if (attempt.tokenHash) {
      const { data, error } = await network(scoped => isolatedAuth(scoped, sdk =>
        sdk.verifyOtp({ token_hash: attempt.tokenHash, type: attempt.type })), signal)
      if (error) throw error
      if (!data.session?.user?.id) throw fault('otp_expired')
      return { before, user: data.session.user, session: data.session }
    }
    return { before, ...await network((scoped, cancel) => inspectImplicit(scoped, attempt.credentials, cancel), signal) }
  }
  function acceptIncoming(candidate, signal) {
    return withIntent('callback', async ticket => {
      const session = await network(scoped => resolveIncoming(scoped, candidate, ticket.session), signal)
      const committed = session === ticket.session
        ? await storage.keepSession(ticket, { signal })
        : await storage.publish(ticket, session, { signal })
      const actual = await confirmed(committed)
      return { userId: actual.session.user.id, generation: actual.generation }
    }, { expectedGeneration: candidate.before.generation, signal })
  }
  async function signOut({ expectedGeneration } = {}) {
    let out
    try {
      const before = await read()
      out = await storage.register('out', { expectedGeneration: expectedGeneration ?? before.generation })
      changed()
      await reconcile()
      if (out.previousSession) {
        // Revoke only the captured server session, outside IndexedDB.
        await network(scoped => isolatedAuth(scoped, sdk => sdk.admin.signOut(out.previousSession.access_token, 'local')))
      }
      return { error: null }
    } catch (error) {
      await reconcile().catch(() => {})
      if (out) return { error: null } // local exit has already committed
      throw friendly(error)
    }
  }
  async function emailAction(method, ...args) {
    await read()
    return network(scoped => isolatedAuth(scoped, sdk => sdk[method](...args)))
  }

  return {
    initialize, getSession, signOut, verifyIncoming, acceptIncoming,
    callbackSupported: () => typeof context.indexedDB?.open === 'function',
    refreshSession: () => getSession({ refresh: true }),
    signInWithPassword: credentials => credentialsAction('signInWithPassword', credentials),
    signUp: credentials => credentialsAction('signUp', credentials),
    resend: options => emailAction('resend', options),
    resetPasswordForEmail: (...args) => emailAction('resetPasswordForEmail', ...args),
    onAuthStateChange(listener) {
      listeners.add(listener)
      return { data: { subscription: { unsubscribe: () => listeners.delete(listener) } } }
    },
    dispose() {
      closed = true
      clearInterval(timer)
      context.removeEventListener?.('focus', sync)
      context.document?.removeEventListener?.('visibilitychange', sync)
      channel?.close()
      for (const { controller } of flights.values()) controller.abort()
      listeners.clear()
      storage.close()
    },
  }
}
