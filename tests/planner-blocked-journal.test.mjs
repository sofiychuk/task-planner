import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { IDBFactory } from 'fake-indexeddb'
import { effectScope, reactive } from 'vue'
import { usePlanner } from '../src/composables/usePlanner.js'
import { commandJournalDatabase, createCommandJournal, indexedCommandStore } from '../src/lib/command-journal.js'
import { createPlannerTransport } from '../src/lib/planner-transport.js'
import { memoryStorage } from './planner-test-utils.mjs'

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'bbbbbbbb-0000-4000-8000-000000000002'
const task = 'cccccccc-0000-4000-8000-000000000003'
const archived = 'dddddddd-0000-4000-8000-000000000004'
const neverSent = 'eeeeeeee-0000-4000-8000-000000000005'
const day = '2026-12-24'
const proof = { attempts: [{ token: 'saved-stale', result: { type: 'stale_version', response: 'stale_version' } }],
  inherited: [], observations: [] }
const archival = { accountId: A, id: archived, kind: 'mutation', state: 'discarded', evidence: proof,
  archivedIntent: { command: { id: archived, taskId: task, action: 'correct_execution', version: '1',
    payload: { reason: 'D1 evidence' } } } }

async function until(check) {
  const start = Date.now()
  while (!check()) {
    assert.ok(Date.now() - start < 2000, 'condition did not arrive')
    await delay(5)
  }
}

function v1(factory, rows = []) {
  return new Promise((resolve, reject) => {
    const request = factory.open(commandJournalDatabase, 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('commands', { keyPath: ['accountId', 'id'] })
      store.createIndex('account', 'accountId')
      rows.forEach(row => store.put(row))
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

function trace(factory) {
  const events = []
  let opens = 0
  const indexedDB = { open(...args) {
    const request = factory.open(...args)
    const n = ++opens
    events.push(`${n}:open`)
    for (const event of ['blocked', 'upgradeneeded', 'error', 'success']) {
      request.addEventListener(event, () => events.push(`${n}:${event}`))
    }
    return request
  } }
  return { events, indexedDB }
}

test('D2: concurrent and repeated callers do not queue another open behind blocked v1', async () => {
  const factory = new IDBFactory()
  const old = await v1(factory, [archival])
  const { indexedDB, events } = trace(factory)
  const journal = createCommandJournal({ store: indexedCommandStore({ indexedDB }) })
  let decisions = 0
  const begin = () => journal.begin(A, { command: { id: neverSent, taskId: task, action: 'rename', version: '1', payload: {} },
    group: `quantity:task:${task}`, kind: 'mutation' }).then(() => { decisions++ })
  const captures = () => [journal.snapshot(A), journal.snapshot(B), begin()]
  for (let i = 0; i < 3; i++) await Promise.all(captures().map(p => assert.rejects(p, { openFailure: 'blocked' })))
  assert.deepEqual(events, ['1:open', '1:blocked'])
  old.close()
  await until(() => events.includes('1:success'))
  assert.deepEqual(events, ['1:open', '1:blocked', '1:upgradeneeded', '1:success'])
  const a = await journal.snapshot(A)
  assert.deepEqual(a.ids, [archived])
  assert.deepEqual(a.staleHistory[0].evidence, proof)
  assert.deepEqual(a.staleHistory[0].row.archivedIntent, archival.archivedIntent)
  assert.deepEqual((await journal.snapshot(B)).ids, [])
  assert.equal(decisions, 0)
})

test('D2: timeout stops waiters without dropping a late success, and stale handlers cannot evict the new connection', async () => {
  const requests = []
  const store = indexedCommandStore({ indexedDB: { open() { const request = {}; requests.push(request); return request } }, openTimeout: 20 })
  const read = () => store.transact(A, rows => rows, false)
  const connection = () => ({
    closed: 0, transactions: 0,
    close() { this.closed++ },
    transaction() {
      this.transactions++
      assert.equal(this.closed, 0)
      const tx = {}, db = this
      tx.objectStore = () => ({
        put(row) { db.written = row },
        index: () => ({ getAll() {
          const request = { result: [] }
          queueMicrotask(() => { request.onsuccess(); tx.oncomplete() })
          return request
        } }),
      })
      return tx
    },
  })
  await Promise.all([read(), read()].map(p => assert.rejects(p, { openFailure: 'timeout' })))
  await assert.rejects(read(), { openFailure: 'timeout' })
  const [first] = requests
  assert.equal(requests.length, 1)
  first.onblocked()
  await assert.rejects(read(), { openFailure: 'blocked' })
  first.result = connection()
  first.onsuccess()
  assert.equal(first.result.transactions, 0, 'no expired waiter started a transaction')
  assert.deepEqual(await read(), [])
  first.result.onversionchange()
  assert.equal(first.result.closed, 1)

  // A later open may fail after its caller timed out; the next explicit
  // attempt must be able to replace it, and stale callbacks stay harmless.
  await assert.rejects(read(), { openFailure: 'timeout' })
  requests[1].onerror()
  const readNew = read()
  const current = requests[2].result = connection()
  requests[2].onsuccess()
  await readNew
  first.result.onclose()
  requests[1].result = connection()
  requests[1].onsuccess()
  assert.equal(requests[1].result.closed, 1)
  assert.deepEqual(await read(), [])
  assert.equal(requests.length, 3)
  assert.equal(current.transactions, 2)

  const finalRead = read()
  store.release()
  assert.equal(current.closed, 0)
  await finalRead
  assert.equal(current.closed, 1, 'release waits for active transactions')
  await assert.rejects(read(), { openFailure: 'timeout' })
  const unused = requests[3].result = connection()
  requests[3].onsuccess()
  assert.equal(unused.closed, 1, 'late connection has no remaining owner or waiter')
  assert.equal(unused.transactions, 0)

  const row = { accountId: A, id: archived, evidence: proof }
  const lateSettlement = store.transact(A, (_rows, put) => put(row))
  const temporary = requests[4].result = connection()
  requests[4].onsuccess()
  await lateSettlement
  assert.equal(temporary.transactions, 1, 'release still permits owner-scoped late settlement')
  assert.deepEqual(temporary.written, row)
  assert.equal(temporary.closed, 1)
})

test('D2 P1: a remounted Planner uses the document request without inheriting the disposed view', async t => {
  const factory = new IDBFactory()
  const old = await v1(factory, [archival])
  t.after(() => old.close())
  const { indexedDB, events } = trace(factory)
  const open = indexedDB.open
  let closes = 0
  indexedDB.open = (...args) => {
    const request = open(...args)
    request.addEventListener('success', () => {
      const db = request.result, close = db.close.bind(db)
      db.close = () => { closes++; close() }
    })
    return request
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', { value: indexedDB, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original)
    else delete globalThis.indexedDB
  })
  const auth = reactive({ user: { id: A } })
  const client = { rpc(name, args) {
    assert.equal(name, 'planner_load')
    assert.equal(args.p_account, auth.user.id)
    return Promise.resolve({ data: { logical_day: day, items: [] } })
  } }
  const mount = () => {
    const scope = effectScope()
    t.after(() => scope.stop())
    const p = scope.run(() => usePlanner({ auth, client, storage: memoryStorage(), enableQuantity: false }))
    return { p, stop: () => scope.stop() }
  }
  const first = mount()
  await until(() => first.p.ready.value && first.p.journalStatus.value === 'blocked')
  first.p.title.value = 'only the disposed view'
  first.stop()
  auth.user = { id: B }
  const second = mount()
  await until(() => second.p.ready.value && second.p.journalStatus.value === 'blocked')
  assert.equal(second.p.title.value, '')
  assert.deepEqual(events, ['1:open', '1:blocked'])
  second.p.title.value = 'current form'
  old.close()
  await until(() => events.includes('1:success'))
  const recovery = second.p.checkJournal()
  assert.equal(second.p.checkJournal(), recovery)
  assert.equal(await recovery, true)
  assert.equal(second.p.title.value, 'current form')
  assert.deepEqual(second.p.journalEntries.value, [])
  assert.deepEqual(events, ['1:open', '1:blocked', '1:upgradeneeded', '1:success'])
  assert.equal(closes, 0, 'the remounted view still leases the recovered connection')
  second.stop()
  assert.equal(closes, 1, 'leaving the last view closes the idle connection')
})

for (const enableQuantity of [false, true]) {
  test(`D2: reload refuses split identities, then uses the synchronized session (Quantity ${enableQuantity})`, async t => {
    const session = id => ({ user: { id }, access_token: id, expires_at: Math.floor(Date.now() / 1000) + 1 })
    const auth = reactive({ session: session(A), get user() { return this.session?.user } })
    const journal = createCommandJournal({ store: indexedCommandStore({ indexedDB: new IDBFactory() }) })
    const scope = effectScope()
    t.after(() => { scope.stop(); journal.release() })
    const loads = []
    let hold
    let sdkSession = session(A)
    const createTransport = (accountId, isCurrent) => createPlannerTransport({
      supabaseUrl: 'https://planner.example', publishableKey: 'synthetic', accountId, isCurrent,
      auth: { getSession: async () => ({ data: { session: sdkSession } }) },
      async fetchImpl(input, init) {
        const name = new URL(input).pathname.split('/').at(-1), args = JSON.parse(init.body)
        const authorization = init.headers.get('Authorization').slice('Bearer '.length)
        assert.equal(authorization, args.p_account, name)
        let data
        if (name.startsWith('planner_load')) {
          loads.push(authorization)
          if (hold) await hold
          data = { logical_day: day, items: [{ id: task, title: authorization }] }
        } else {
          assert.equal(args.p_task_id ?? null, null, 'only non-mutating availability probes are allowed')
          data = name === 'planner_mutate_v2' ? 'unavailable' : name === 'planner_set_quantity_history_mode' ? 'invalid' : null
        }
        return new Response(JSON.stringify(data))
      },
    })
    const p = scope.run(() => usePlanner({ auth, createTransport, storage: memoryStorage(), journal, enableQuantity }))
    await until(() => p.ready.value && !p.busy.value)
    auth.session = session(B)
    await until(() => !p.busy.value && p.needsReload.value)
    assert.equal(await p.reload(), false)
    assert.deepEqual(loads, [A])
    sdkSession = session(B)
    assert.equal(await p.reload(), true)
    await until(() => p.ready.value && !p.busy.value && p.items.value[0]?.title === B)
    assert.equal(await p.reload(), true)
    assert.deepEqual(loads, [A, B, B])

    let release
    hold = new Promise(resolve => { release = resolve })
    const late = p.reload()
    await until(() => loads.length === 4)
    auth.session = null
    release()
    assert.equal(await late, false)
    assert.deepEqual(p.items.value, [])
    assert.equal(p.ready.value, false)
  })

  test(`D2: independent Planner load, account swap and explicit recovery (Quantity ${enableQuantity})`, async t => {
    const factory = new IDBFactory()
    const old = await v1(factory, [archival,
      { accountId: B, id: archived, state: 'confirmed' }])
    const { indexedDB, events } = trace(factory)
    const journal = createCommandJournal({ store: indexedCommandStore({ indexedDB }) })
    const auth = reactive({ user: { id: A } })
    const scope = effectScope()
    t.after(() => { scope.stop(); old.close() })
    const calls = []
    let title = 'A task'
    const client = { rpc(name, args) {
      calls.push([name, structuredClone(args)])
      let data = 'applied'
      if (name.startsWith('planner_load')) data = { logical_day: day, oldest_open_week: '2026-12-21', settings: {},
        items: args.p_account === A ? [{ id: task, title, metric: 'binary', planner_version: '1',
          occurrence: { id: task }, snapshot_compatible: true }] : [] }
      if (name === 'planner_execution_history') data = { status: 'ok', rows: [] }
      if (name === 'planner_quantity_history') data = null
      if (name === 'planner_set_quantity_history_mode') data = 'invalid'
      if (name === 'planner_mutate_v2' && !args.p_task_id) data = 'unavailable'
      if (args.p_action === 'rename') title = args.p_title
      const reply = Promise.resolve({ data })
      reply.retry = () => reply
      return reply
    } }
    const storage = memoryStorage()
    const p = scope.run(() => usePlanner({ auth, client, storage, journal, enableQuantity }))
    const writes = () => calls.filter(([name, args]) => name.startsWith('planner_mutate') && args.p_task_id)
    await until(() => p.ready.value && !p.busy.value && p.journalStatus.value === 'blocked')
    assert.match(p.journalMessage.value, /старі вкладки/)
    assert.deepEqual(events, ['1:open', '1:blocked'])
    assert.equal((await p.readQuantityHistory(p.items.value[0])).status, 'ok')
    assert.equal(await p.rename(p.items.value[0], 'Allowed Boolean'), true)
    assert.equal(p.items.value[0].title, 'Allowed Boolean')
    assert.equal(await p.correctExecution(p.items.value[0], { reason: 'keep me' }), false)
    p.title.value = 'unsent A'
    assert.equal(await p.create(), false)
    assert.equal(p.title.value, 'unsent A')
    assert.equal(writes().length, 1)

    const oldCheck = p.checkJournal()
    auth.user = { id: B }
    assert.equal(await oldCheck, false)
    await until(() => p.ready.value && !p.busy.value && p.journalStatus.value === 'blocked')
    assert.deepEqual(p.items.value, [])
    assert.equal(p.title.value, '')
    assert.deepEqual(p.journalEntries.value, [])
    p.title.value = 'unsent B'
    old.close()
    await until(() => events.includes('1:success'))
    assert.equal(await p.create(), false, 'late success is not an automatic recovery or replay')
    assert.equal(p.title.value, 'unsent B')
    const recovery = p.checkJournal()
    assert.equal(p.checkJournal(), recovery)
    assert.equal(await recovery, true)
    assert.equal(p.journalStatus.value, 'ready')
    assert.equal(p.title.value, 'unsent B')
    assert.equal(writes().length, 1)
    assert.deepEqual((await journal.snapshot(A)).ids, [archived])
    assert.deepEqual((await journal.snapshot(B)).ids, [archived])
    assert.equal(storage.length, 0)
    assert.deepEqual(events, ['1:open', '1:blocked', '1:upgradeneeded', '1:success'])
  })
}
