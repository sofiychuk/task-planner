export const plannerReturnDatabase = 'planner-r1-return'
export const plannerReturnStore = 'returns'
export const plannerProfileKey = '@profile'

// Only R1 admission metadata lives here. Auth and the command journal have
// different schemas and lifecycles; neither exposes a reusable raw store.
export function createPlannerReturnStorage({
  factory = () => globalThis.indexedDB, name = plannerReturnDatabase,
  openTimeout = 2000, transactionTimeout = 2000,
} = {}) {
  let connection, opening
  const failure = reason => new Error(`R1 IndexedDB: ${reason}`)

  function open() {
    if (connection) return Promise.resolve(connection)
    // A failed wait doesn't cancel a native open request. Do not pile up
    // requests behind it. The next genuine check may retry once it drains.
    if (opening) return opening.wait
    let resolve, reject
    const wait = new Promise((yes, no) => { resolve = yes; reject = no })
    const attempt = opening = { wait, expired: false }
    const fail = reason => {
      attempt.expired = true
      clearTimeout(timer)
      reject(failure(reason))
    }
    const timer = setTimeout(() => fail('open timeout'), openTimeout)
    const finish = () => {
      clearTimeout(timer)
      opening = undefined
    }
    try {
      const request = factory().open(name, 1)
      request.onblocked = () => fail('blocked')
      request.onupgradeneeded = () => {
        if (attempt.expired) request.transaction.abort()
        else request.result.createObjectStore(plannerReturnStore)
      }
      request.onerror = () => { finish(); fail('open error') }
      request.onsuccess = () => {
        finish()
        const db = request.result
        if (attempt.expired) { db.close(); return }
        connection = db
        const forget = () => { if (connection === db) connection = undefined }
        db.onversionchange = () => { forget(); db.close() }
        db.onclose = forget
        resolve(db)
      }
    } catch {
      finish()
      fail('unavailable')
    }
    return wait
  }

  async function operate(key, decide, { write = true, includeProfile = false } = {}) {
    const db = await open()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(plannerReturnStore, write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : undefined)
      let value, fault
      const timer = setTimeout(() => {
        // Even if commit is already in progress, a timed-out caller never
        // receives permission. Any late commit remains a conservative fence.
        reject(failure('transaction timeout'))
        try { tx.abort() } catch { /* Already finished or committing. */ }
      }, transactionTimeout)
      tx.oncomplete = () => { clearTimeout(timer); resolve(value) }
      tx.onabort = () => { clearTimeout(timer); reject(fault ?? failure('transaction aborted')) }
      const store = tx.objectStore(plannerReturnStore)
      const get = store.get(key)
      const finish = profile => {
        try {
          // The decision is synchronous. Do not await or perform I/O here.
          const outcome = decide(get.result, profile)
          value = outcome.value
          if (outcome.next) store.put(outcome.next, key)
        } catch (cause) {
          fault = cause
          tx.abort()
        }
      }
      get.onsuccess = () => {
        if (!includeProfile) { finish(); return }
        const profile = store.get(plannerProfileKey)
        profile.onsuccess = () => finish(profile.result)
      }
    })
  }
  return {
    profile: () => operate(plannerProfileKey, id => ({ value: id }), { write: false }),
    ensureProfile: makeId => operate(plannerProfileKey, id => {
      if (id) return { value: id }
      const next = makeId()
      return { next, value: next }
    }),
    transact: (account, decide) => operate(account, decide, { includeProfile: true }),
  }
}

export const plannerReturnStorage = createPlannerReturnStorage()
