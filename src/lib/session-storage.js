export class AuthStorageError extends Error {
  constructor(code) {
    super(code)
    this.name = 'AuthStorageError'
    this.code = code
  }
}
const error = code => new AuthStorageError(code)
const rowKey = 'active'
const valid = s => s?.user?.id && s.access_token && s.refresh_token && Number.isFinite(s.expires_at)

export function createSessionStorage(name, {
  factory = globalThis.indexedDB, version = 1, timeout = 2500, blockedFast = true,
  newGeneration = () => globalThis.crypto.randomUUID(),
} = {}) {
  const blank = () => ({ session: null, generation: newGeneration(), revision: 0, intent: { seq: 0, phase: 'done' } })
  let db, opening
  function close() {
    if (opening) opening.fail('CLOSED')
    const prior = db
    db = undefined
    prior?.close()
  }
  function open() {
    if (db) return Promise.resolve(db)
    if (opening) return opening.promise
    const attempt = {}
    opening = attempt
    attempt.promise = new Promise((resolve, reject) => {
      let expired = false
      const cleanup = () => {
        clearTimeout(timer)
        if (opening === attempt) opening = undefined
      }
      attempt.fail = code => {
        expired = true
        clearTimeout(timer)
        reject(error(code))
      }
      const timer = setTimeout(() => attempt.fail('OPEN_TIMEOUT'), timeout)
      try {
        const request = factory.open(name, version)
        request.onblocked = () => { if (blockedFast) attempt.fail('BLOCKED') }
        request.onerror = () => {
          cleanup()
          attempt.fail(request.error?.name === 'VersionError' ? 'VERSION' : 'OPEN_ERROR')
        }
        request.onupgradeneeded = event => {
          if (expired) { request.transaction.abort(); return }
          if (event.oldVersion === 0) request.result.createObjectStore('auth').add(blank(), rowKey)
        }
        request.onsuccess = () => {
          cleanup()
          const connection = request.result
          if (expired) { connection.close(); return }
          db = connection
          const forget = () => { if (db === connection) db = undefined }
          connection.onversionchange = () => { forget(); connection.close() }
          connection.onclose = forget
          resolve(connection)
        }
      } catch {
        cleanup()
        attempt.fail('OPEN_ERROR')
      }
    })
    return attempt.promise
  }
  async function transaction(decide, { write = false, signal, deadline = 2500, forceAbort = false } = {}) {
    if (signal?.aborted) throw error('CANCELLED')
    const connection = await open()
    if (signal?.aborted) throw error('CANCELLED')
    return new Promise((resolve, reject) => {
      let result, fault, tx
      try { tx = connection.transaction('auth', write ? 'readwrite' : 'readonly') }
      catch { reject(error('CONNECTION')); return }
      const abort = cause => {
        try {
          tx.abort()
          fault = cause
          // Some engines deliver onabort only when an earlier writer releases
          // the store. A successful abort() has already made commit impossible.
          done()
          reject(cause)
        } catch {
          // Already committing or complete: trust oncomplete/onabort, not a timer.
        }
      }
      const interrupt = () => abort(error('CANCELLED'))
      const timer = setTimeout(() => abort(error('TX_TIMEOUT')), deadline)
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', interrupt)
      }
      signal?.addEventListener('abort', interrupt, { once: true })
      tx.oncomplete = () => { done(); resolve(result) }
      tx.onabort = () => { done(); reject(fault ?? error('TX_ABORT')) }
      tx.onerror = () => {} // allow IndexedDB to abort; onabort is authoritative
      const store = tx.objectStore('auth')
      const get = store.get(rowKey)
      get.onsuccess = () => {
        try {
          if (!get.result) throw error('STATE_MISSING')
          const { next, value } = decide(get.result)
          result = value
          if (next) {
            const put = store.put(next, rowKey)
            if (forceAbort) put.onsuccess = () => abort(error('TX_ABORT'))
          }
        } catch (cause) { abort(cause) }
      }
    })
  }
  const write = (decide, options) => transaction(decide, { ...options, write: true })
  const put = next => ({ next, value: next })
  const requireRevision = (current, expected) => {
    if (current.generation !== expected.generation || current.revision !== expected.revision) throw error('STALE_REVISION')
  }
  function register(kind, { expectedGeneration, ...options } = {}) {
    return write(current => {
      if (expectedGeneration !== undefined && current.generation !== expectedGeneration) throw error('STALE_GENERATION')
      // Native writer serialization assigns a unique sequence: no ties.
      const seq = current.intent.seq + 1
      const exit = kind === 'out'
      const next = {
        session: exit ? null : current.session,
        generation: exit ? newGeneration() : current.generation,
        revision: current.revision + Number(exit),
        intent: exit ? { seq, kind, phase: 'done' } : {
          seq, kind, phase: 'pending',
          admittedGeneration: current.generation,
          publishGeneration: current.generation,
        },
      }
      // The caller may revoke the exact predecessor, including credentials
      // rotated between its initial read and the logout transaction.
      return { next, value: exit ? { ...next, previousSession: current.session } : next }
    }, options)
  }
  function requireIntent(current, ticket) {
    if (current.intent.seq !== ticket.intent.seq || current.intent.phase !== 'pending') throw error('STALE_INTENT')
    if (current.intent.admittedGeneration !== ticket.generation ||
        current.intent.publishGeneration !== current.generation) throw error('STALE_GENERATION')
  }
  function publish(ticket, session, options) {
    return write(current => {
      requireIntent(current, ticket)
      if (!valid(session) || session.expires_at * 1000 <= Date.now()) throw error('BAD_SESSION')
      return put({ ...current, session, generation: newGeneration(), revision: current.revision + 1,
        intent: { ...current.intent, phase: 'done' } })
    }, options)
  }
  function keepSession(ticket, options) {
    return write(current => {
      requireIntent(current, ticket)
      // An exact implicit-session replay uses the refreshed credentials, never
      // the captured copy, and cannot resurrect a session cleared in flight.
      if (current.generation !== ticket.generation || !current.session ||
          current.session.expires_at * 1000 <= Date.now()) throw error('STALE_GENERATION')
      return put({ ...current, intent: { ...current.intent, phase: 'done' } })
    }, options)
  }
  function fail(ticket) {
    return write(current => current.intent.seq === ticket.intent.seq && current.intent.phase === 'pending' &&
      current.intent.admittedGeneration === ticket.generation
      ? put({ ...current, intent: { ...current.intent, phase: 'failed' } }) : { value: current })
  }
  function rotate(expected, session, options) {
    return write(current => {
      requireRevision(current, expected)
      if (!valid(session) || session.user.id !== current.session?.user?.id) throw error('BAD_SESSION')
      return put({ ...current, session, revision: current.revision + 1 })
    }, options)
  }
  function remove(expected, options) {
    return write(current => {
      requireRevision(current, expected)
      const generation = newGeneration()
      // Only this exact revision expired. Retire it, but do not register a
      // user exit. Carry forward only the still-pending, already-admitted
      // intent; a callback arriving with the old generation still fails register().
      const intent = current.intent.phase === 'pending' && current.intent.publishGeneration === current.generation
        ? { ...current.intent, publishGeneration: generation } : current.intent
      return put({ ...current, session: null, generation, revision: current.revision + 1, intent })
    }, options)
  }
  return {
    open, close, read: options => transaction(value => ({ value }), options),
    register, publish, keepSession, fail, rotate, remove,
  }
}
