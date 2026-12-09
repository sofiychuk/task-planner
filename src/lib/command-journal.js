// Durable, origin-local command state. Only this module can admit a dispatch,
// settle it, or supersede its intent. No network work runs in a transaction.
export const commandJournalDatabase = 'planner-command-journal'
const storeName = 'commands'
const terminal = row => ['confirmed', 'reconciled', 'replaced', 'discarded'].includes(row?.state)
const editable = row => ['rejected', 'review', 'recovery'].includes(row?.state)
class TransitionError extends Error {}
export const isCommandJournalConflict = error => error instanceof TransitionError
const blocked = () => new TransitionError('Спершу звірте попередню збережену дію або оновіть список. Введення не надіслано.')
const unavailable = () => new Error('Не вдалося записати або прочитати журнал у цьому браузері. Введення залишено у формі; перевірте сховище й повторіть.')

export function indexedCommandStore(options = {}) {
  let connection
  function open() {
    if (!connection) {
      connection = new Promise((resolve, reject) => {
        const factory = Object.hasOwn(options, 'indexedDB') ? options.indexedDB : globalThis.indexedDB
        const request = factory.open(options.name ?? commandJournalDatabase, 1)
        let blocked = false
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore(storeName, { keyPath: ['accountId', 'id'] })
          store.createIndex('account', 'accountId')
        }
        request.onerror = () => reject(unavailable())
        request.onblocked = () => { blocked = true; reject(unavailable()) }
        request.onsuccess = () => {
          const db = request.result
          if (blocked) { db.close(); return }
          db.onversionchange = () => { db.close(); connection = undefined }
          db.onclose = () => { connection = undefined }
          resolve(db)
        }
      }).catch(() => { connection = undefined; throw unavailable() })
    }
    return connection
  }

  return {
    async transact(accountId, decide, write = true) {
      const db = await open()
      return new Promise((resolve, reject) => {
        let tx, result, cause
        try {
          tx = db.transaction(storeName, write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : undefined)
          tx.oncomplete = () => resolve(result)
          tx.onabort = () => reject(cause ?? unavailable())
          const store = tx.objectStore(storeName)
          const request = store.index('account').getAll(accountId)
          request.onsuccess = () => {
            try {
              result = decide(request.result, row => store.put(row))
            } catch (error) {
              cause = error instanceof TransitionError ? error : unavailable()
              tx.abort()
            }
          }
        } catch {
          reject(unavailable())
        }
      })
    },
  }
}

// terminal rows retain only the compound key and state. No TTL: a stale tab or
// a repeated legacy import must never recreate an ID that this origin retired.
export function createCommandJournal({ store = indexedCommandStore(), id = () => crypto.randomUUID() } = {}) {
  function transact(accountId, decide, write) {
    return store.transact(accountId, (all, put) => {
      const rows = new Map(all.map(row => [row.id, row]))
      const save = row => {
        const next = terminal(row) ? row : { ...row, journalVersion: (rows.get(row.id)?.journalVersion ?? 0) + 1 }
        rows.set(next.id, next)
        put(next)
        return next
      }
      const mark = (key, state) => save({ accountId, id: key, state })
      return decide(rows, save, mark)
    }, write)
  }

  function dispatch(save, row) {
    const dispatchId = id()
    const next = save({ ...row, flights: [...row.flights, dispatchId] })
    return { row: next, dispatchId }
  }

  return {
    list: accountId => transact(accountId, rows => [...rows.values()].filter(row => !terminal(row)), false),
    importLegacy(accountId, candidates) {
      let snapshot
      try { snapshot = structuredClone(candidates) } catch { return Promise.reject(unavailable()) }
      return transact(accountId, (rows, save, mark) => {
        const superseded = new Set(snapshot.flatMap(row => row.ancestors ?? []))
        for (const key of superseded) {
          if (!rows.has(key)) mark(key, 'replaced')
        }
        for (const { ancestors, ...row } of snapshot) {
          if (row.id !== row.command?.id) throw blocked()
          if (!rows.has(row.id)) save({ ...row, accountId, state: 'pending', flights: [], uncertain: true })
        }
      })
    },
    begin(accountId, { command, group, kind, draft, base, replaces = null, expectedVersion, allowedStates = [] }) {
      let snapshot
      try { snapshot = structuredClone({ command, draft, base, allowedStates }) } catch { return Promise.reject(unavailable()) }
      const { id: key } = snapshot.command
      const { allowedStates: permitted, ...intent } = snapshot
      return transact(accountId, (rows, save, mark) => {
        const old = rows.get(replaces)
        if (replaces && (!editable(old) || old.postponed || old.group !== group
          || old.journalVersion !== expectedVersion || !permitted.includes(old.state))) throw blocked()
        if (rows.has(key) || [...rows.values()].some(row => row.id !== replaces
          && row.group === group && !terminal(row) && !row.postponed)) throw blocked()
        if (old) mark(old.id, 'replaced')
        return dispatch(save, {
          accountId, id: key, group, kind, ...intent, state: 'pending', flights: [], uncertain: false,
        })
      })
    },
    retry(accountId, key, group, matches = () => true) {
      return transact(accountId, (rows, save) => {
        const row = rows.get(key)
        if (row?.state !== 'pending' || row.postponed || row.group !== group || !matches(row)) throw blocked()
        return dispatch(save, row)
      })
    },
    settle(accountId, key, dispatchId, { type, state, reason, final }, canReconcile = () => true) {
      return transact(accountId, (rows, save, mark) => {
        const row = rows.get(key)
        if (row?.state !== 'pending' || !row.flights.includes(dispatchId)) return row?.state ?? null
        if (type === 'confirmed' || (type === 'reconciled' && canReconcile())) return mark(key, type).state
        const next = { ...row, flights: row.flights.filter(flight => flight !== dispatchId) }
        // Only a proof that also covers *other* dispatches can bypass uncertainty
        // (e.g. a server tombstone that permanently consumes the task UUID).
        if (type === 'decision' && (final || (!next.uncertain && !next.flights.length))) {
          return save({ ...next, state, reason, flights: [], uncertain: false }).state
        }
        next.uncertain ||= type !== 'decision'
        return save(next).state
      })
    },
    manage(accountId, key, action) {
      return transact(accountId, (rows, save, mark) => {
        const row = rows.get(key)
        if (!row || terminal(row)) return false
        if (action === 'discard') {
          if (!editable(row)) throw new TransitionError('Результат ще не підтверджено. Спершу повторіть збережену команду.')
          mark(key, 'discarded')
        } else {
          if (row.kind !== 'create' || (action === 'resume' && [...rows.values()].some(other =>
            other.id !== key && other.group === row.group && !terminal(other) && !other.postponed))) throw blocked()
          save({ ...row, postponed: action === 'postpone' })
        }
        return true
      })
    },
  }
}
