import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { IDBFactory } from 'fake-indexeddb'
import { effectScope, reactive, ref, watch } from 'vue'
import { usePlanner } from '../src/composables/usePlanner.js'
import { createCommandJournal, indexedCommandStore } from '../src/lib/command-journal.js'
import { createPlannerTransport, isPlannerNotSent } from '../src/lib/planner-transport.js'
import { completionChoices, createDraftFingerprint, createPlannerRepository, duplicateTaskDraft, isCalendarDay, quantityHttpRejection } from '../src/lib/planner.js'
import * as plannerText from '../src/lib/planner-text.js'
import { plannerTextView } from '../src/lib/planner-text-input.js'
import { staleActionBlock } from '../src/lib/planner-quantity-journal.js'
import * as quantity from '../src/lib/planner-quantity.js'
import { deferred, flush as flushVue, mountSfc } from './auth-test-utils.mjs'
import { memoryStorage } from './planner-test-utils.mjs'

const {
  quantityDecimal, quantityBounds, quantityConfig, quantityStatus, quantityIdeal, displayQuantity, shiftQuantity,
} = quantity
const today = '2026-12-08'
const past = '2026-12-05'
const config = { metric: 'count', unit_label: 'сторінки', step: '0.1', target_min: '0.1', target_max: '0.3' }
const ready = state => state.ready.value && !state.busy.value && !state.journalChecking.value ? Promise.resolve() : new Promise(resolve => {
  const stop = watch([state.ready, state.busy, state.journalChecking], ([loaded, busy, checking]) => {
    if (loaded && !busy && !checking) { stop(); resolve() }
  })
})
const singlePost = rpc => (...args) => {
  const result = rpc(...args)
  return Object.assign(result, { retry: enabled => { assert.equal(enabled, false); return result } })
}
async function flush() {
  await new Promise(setImmediate)
  await flushVue()
}

test('Quantity keeps canonical decimals, validates precision before parsing and uses exact button steps', () => {
  assert.equal(quantityDecimal(' 0002,3400 '), '2.34')
  assert.equal(quantityDecimal('0'), '0')
  assert.equal(quantityDecimal('', { optional: true }), null)
  assert.equal(quantityDecimal('9223372036854775807.9999'), '9223372036854775807.9999')
  for (const invalid of [
    '', '-0', '+1', '0.00001', '0.00000', '1.2.3', '1,000.2', '1e1', 'NaN',
    '9223372036854775808', '1,', '1 000', 1, null,
  ]) assert.throws(() => quantityDecimal(invalid), Error, String(invalid))
  assert.equal(shiftQuantity('0,1', '0.2', 1), '0.3')
  assert.equal(shiftQuantity('0.0001', '0.1', -1), '0')
  assert.equal(shiftQuantity('', '0.5', -1), '0')
  assert.equal(shiftQuantity('9223372036854775807.9998', '0.0001', 1), '9223372036854775807.9999')
  assert.throws(() => shiftQuantity('9223372036854775807.9999', '0.0001', 1), /межу/)
  assert.equal(displayQuantity('0.3'), '0,3')
  assert.equal(quantityIdeal(quantityBounds('range', '0.0001', '0.0002')), '0.00015')
})

test('Quantity completion warning uses missing facts and the actual minimum, never an invented goal', () => {
  const item = {
    occurrence: { target_min: '1.0001', goal_override: { target_min: '1.0002', target_max: '2' } },
    execution_count: '1', result_total: '1.0001',
  }
  assert.equal(quantity.confirmQuantityCompletion(item), true)
  assert.equal(quantity.confirmQuantityCompletion({ ...item, result_total: '1.0002' }), false)
  assert.equal(quantity.confirmQuantityCompletion({ ...item, result_total: '3' }), false)
  const noMinimum = { ...item, occurrence: { target_min: null, target_max: '9' } }
  assert.equal(quantity.confirmQuantityCompletion({ ...noMinimum, execution_count: '0', result_total: null }), true)
  assert.equal(quantity.confirmQuantityCompletion({ ...noMinimum, result_total: '0' }), false)
})

test('All goal shapes and zero color policy are derived from records, not stored statuses', () => {
  const bounds = (type, min = '', max = '') => quantityBounds(type, min, max)
  const cases = [
    [bounds('none'), '0', null, 'gray'],
    [bounds('none'), '1', '0', 'gray'],
    [bounds('none'), '2', '1', 'gray'],
    [bounds('max', '', '1'), '0', null, 'red'],
    [bounds('max', '', '1'), '1', '0', 'red'],
    [bounds('max', '', '1'), '1', '0.1', 'green'],
    [bounds('max', '', '1'), '1', '2', 'orange'],
    [bounds('min', '1'), '1', '0.1', 'orange'],
    [bounds('min', '1'), '1', '9223372036854775808.0001', 'green'],
    [bounds('exact', '2'), '1', '2', 'green'],
    [bounds('exact', '2'), '1', '3', 'orange'],
    [bounds('range', '1', '2'), '1', '1', 'green'],
    [bounds('range', '1', '2'), '1', '2', 'green'],
  ]
  for (const [goal, n, total, tone] of cases) assert.equal(quantityStatus(goal, n, total).tone, tone)
  assert.throws(() => bounds('range', '2', '1'), /Мінімум/)
  assert.throws(() => bounds('max', '', '0'), /більше за нуль/)
  assert.throws(() => quantityConfig({ unit: '  ', step: '1', mode: 'none' }), /одиниці/)
  assert.deepEqual(quantity.effectiveQuantityGoal({ ...config, goal_override: bounds('none') }), bounds('none'))
})

test('Supabase SDK sends Quantity decimals and versions as JSON strings with owner-scoped RPCs', async () => {
  const requests = []
  const client = createClient('https://planner.example', 'synthetic-publishable-key', {
    accessToken: async () => 'synthetic-token',
    global: { fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      const name = new URL(url).pathname.split('/').at(-1)
      requests.push({ url: String(url), body, token: new Headers(init.headers).get('authorization') })
      const result = name === 'planner_load_v2' ? { items: [], logical_day: today }
        : name === 'planner_quantity_history' ? null
          : name === 'planner_set_quantity_history_mode' ? 'invalid'
            : body.p_task_id ? 'applied' : 'unavailable'
      return new Response(JSON.stringify(result),
        { headers: { 'content-type': 'application/json' } })
    } },
  })
  const repo = createPlannerRepository(client, 'A', { quantity: true })
  await repo.load()
  assert.equal(repo.quantityAvailable(), true)
  await repo.quantityCommand({ action: 'add_execution', taskId: 'task', version: '9007199254740993', id: 'attempt',
    payload: { execution_id: 'entry', amount: '9223372036854775807.9999', day: past } })
  assert.match(requests[0].url, /\/planner_load_v2$/)
  const write = requests.find(r => r.body.p_task_id === 'task')
  assert.match(write.url, /\/planner_mutate_v2$/)
  assert.equal(write.body.p_version, '9007199254740993')
  assert.equal(write.body.p_payload.amount, '9223372036854775807.9999')
  assert.equal(write.body.p_request_id, 'attempt')
  const plan_goal = { target_min: null, target_max: '8' }
  await repo.quantityCommand({ action: 'configure', taskId: 'task', version: '3', id: 'two-goals',
    payload: { ...config, plan_goal } })
  assert.equal(requests.at(-1).body.p_action, 'configure_plan_goal')
  assert.deepEqual(requests.at(-1).body.p_payload.plan_goal, plan_goal)
  assert.ok(requests.every(r => r.body.p_account === 'A' && r.token === 'Bearer synthetic-token'))

  const names = []
  const unconfirmed = createPlannerRepository({ rpc: async name => {
    names.push(name)
    return { error: { message: 'Network failure' } }
  } }, 'A', { quantity: true })
  await assert.rejects(unconfirmed.load(), { message: 'Network failure' })
  assert.deepEqual(names, ['planner_load_v2'])
})

test('Quantity is opt-in; partial RPC rollout falls back and recovers, but authorization/network errors do not fall back', async () => {
  let missing = 'planner_quantity_history'
  let unexpected
  const calls = []
  const result = { logical_day: today, items: [], settings: {} }
  const client = { rpc: async (name, args) => {
    calls.push([name, args])
    if (name === missing) return { error: { code: 'PGRST202' } }
    if (name === 'planner_set_quantity_history_mode' && unexpected) return { error: unexpected }
    return { data: name === 'planner_mutate_v2' ? 'unavailable' : name === 'planner_quantity_history' ? null
      : name === 'planner_set_quantity_history_mode' ? 'invalid' : result }
  } }
  const off = createPlannerRepository(client, 'A')
  await off.load()
  assert.deepEqual(calls.splice(0).map(([name]) => name), ['planner_load'])
  const repo = createPlannerRepository(client, 'A', { quantity: true })
  await repo.load()
  assert.equal(repo.quantityAvailable(), false)
  const readiness = [
    ['planner_load_v2', { p_account: 'A' }],
    ['planner_mutate_v2', { p_account: 'A', p_task_id: null, p_request_id: null, p_action: null, p_version: null, p_payload: {} }],
    ['planner_quantity_history', { p_account: 'A', p_task_id: null, p_version: null, p_offset: 0, p_execution_id: null }],
    ['planner_set_quantity_history_mode', { p_account: 'A', p_mode: null, p_version: null }],
  ]
  assert.deepEqual(calls.splice(0), [...readiness, ['planner_load', { p_account: 'A' }]])
  missing = null
  await repo.load()
  assert.deepEqual(calls.splice(0), readiness)
  assert.equal(repo.quantityAvailable(), true)
  missing = 'planner_quantity_history'
  await repo.load({ probe: true })
  assert.deepEqual(calls.splice(0), [...readiness, ['planner_load', { p_account: 'A' }]])
  assert.equal(repo.quantityAvailable(), false)
  missing = null
  await repo.load({ probe: true })
  assert.deepEqual(calls.splice(0), readiness)
  assert.equal(repo.quantityAvailable(), true)
  missing = 'planner_quantity_history'
  await assert.rejects(repo.quantityHistory({ id: 'task', planner_version: '1' }), { code: 'PGRST202' })
  assert.equal(repo.quantityAvailable(), false)
  for (const error of [{ code: '42501' }, { message: 'Network lost' }]) {
    unexpected = error
    calls.length = 0
    await assert.rejects(repo.load(), error)
    assert.ok(!calls.some(([name]) => name === 'planner_load'))
  }
})

function fixture() {
  const rows = new Map()
  const executions = new Map()
  const receipts = new Map()
  const deleted = new Set()
  const calls = []
  let loss
  let loadFailure = false
  let barrier
  let taskReadBarrier
  let nextTaskRead
  let rejected
  let httpRejection
  let logicalDay = today
  let missing
  const client = { rpc: singlePost(async (name, args) => {
    calls.push({ name, args: structuredClone(args) })
    const owner = args.p_account
    if (name === missing) return { error: { code: 'PGRST202' } }
    if (name === 'planner_load_v2' || name === 'planner_load') {
      if (loadFailure) return { error: { message: 'Load failed' } }
      return { status: 200, data: { logical_day: logicalDay, settings: {}, items: [...rows.values()]
        .filter(row => row.owner === owner && row.kind !== 'recurring'
          && (row.metric === 'binary' || (name === 'planner_load_v2' && row.metric === 'count')))
        .map(row => structuredClone(row)) } }
    }
    if (name === 'planner_quantity_history') {
      if (args.p_task_id === null) return { data: null }
      const row = rows.get(args.p_task_id)
      if (row?.owner !== owner) return { data: null }
      if (row.planner_version !== args.p_version) return { data: { status: 'conflict' } }
      return { data: { status: 'ok', rows: [] } }
    }
    if (name === 'planner_set_quantity_history_mode' && args.p_mode === null) return { data: 'invalid' }
    assert.equal(name, 'planner_mutate_v2')
    const { p_action: action, p_payload: payload, p_task_id: id, p_request_id: req, p_version: version } = args
    if (id === null) return { data: 'unavailable' }
    if (barrier) { const wait = barrier; barrier = null; wait.entered.resolve(); await wait.promise }
    // Both faults happen before RPC/receipt lookup, even for a committed command.
    if (httpRejection?.action === action) {
      const error = httpRejection.error
      httpRejection = null
      return { error }
    }
    if (loss?.action === action && !loss.commit) { loss = null; return { error: { message: 'Request lost' } } }
    const old = rows.get(id)
    if (deleted.has(id)) return { data: action === 'create' ? 'creation_consumed' : 'unavailable' }
    if (old?.owner && old.owner !== owner) return { data: 'unavailable' }
    const key = `${id}:${req}`
    const intent = JSON.stringify([action, version, payload])
    if (receipts.has(key)) return { data: receipts.get(key) === intent ? 'replayed' : 'request_conflict' }
    if (rejected?.action === action) { const result = rejected.result; rejected = null; return { data: result } }
    if (action === 'delete') {
      if (!old || old.metric === 'duration' || old.kind === 'recurring') return { data: 'unavailable' }
      if (old.planner_version !== version) return { data: 'conflict' }
      rows.delete(id)
      deleted.add(id)
      for (const receipt of receipts.keys()) if (receipt.startsWith(`${id}:`)) receipts.delete(receipt)
      if (loss?.action === action) { loss = null; return { error: { message: 'Lost response' } } }
      return { data: 'applied' }
    }
    if (action === 'create') {
      rows.set(id, {
        id, title: payload.title, owner, planner_version: '0', snapshot_compatible: true, metric: 'count',
        archived_at: null, occurrence: { id, planned_day: payload.day }, execution_count: '0', result_total: null,
        quantity_unit_id: 'unit', quantity_unit_label: payload.unit_label, quantity_step: payload.step,
        target_min: payload.target_min, target_max: payload.target_max,
      })
    } else {
      if (old.planner_version !== version) return { data: 'conflict' }
      if (['add_execution', 'edit_execution'].includes(action) && !payload.day_intent && payload.day > logicalDay) {
        return { data: `choose_day:${logicalDay}` }
      }
      old.planner_version = String(BigInt(version) + 1n)
      if (action === 'rename') old.title = payload.title
      if (action === 'add_execution') {
        assert.ok(!executions.has(payload.execution_id), 'execution IDs cannot be reused')
        executions.set(payload.execution_id, { taskId: id, ...payload })
        Object.assign(old, { execution_count: '1', result_total: payload.amount, single_execution_id: payload.execution_id })
      }
      if (action === 'delete_execution') Object.assign(old, {
        execution_count: '0', result_total: null, single_execution_id: null,
      })
      if (action === 'delete_execution') executions.delete(payload.execution_id)
    }
    receipts.set(key, intent)
    if (loss?.action === action) { loss = null; return { error: { message: 'Lost response' } } }
    return { data: 'applied' }
  }) }
  let sessionOwner = 'A', verifiedOwner
  client.auth = {
    getSession: async () => ({ data: { session: { user: { id: sessionOwner }, access_token: `token-${sessionOwner}` } } }),
    getUser: async token => ({ data: { user: { id: verifiedOwner ?? token.slice('token-'.length) } } }),
  }
  client.proofTransport = (accountId, isCurrent) => createPlannerTransport({
    supabaseUrl: 'https://planner.example', publishableKey: 'synthetic-key', auth: client.auth, accountId, isCurrent,
    verifyUser: client.auth.getUser,
    async fetchImpl(input, init) {
      const url = new URL(input)
      const id = url.searchParams.get('id').slice(3)
      assert.equal(url.pathname, '/rest/v1/tasks')
      assert.deepEqual(Object.fromEntries(url.searchParams), { select: 'id', user_id: `eq.${accountId}`, id: `eq.${id}` })
      assert.equal(init.headers.get('Authorization'), `Bearer token-${accountId}`)
      if (taskReadBarrier) {
        const wait = taskReadBarrier
        taskReadBarrier = null
        wait.entered.resolve()
        await wait.promise
      }
      const reply = nextTaskRead ?? { status: 200, data: rows.get(id)?.owner === accountId ? [{ id }] : [] }
      nextTaskRead = null
      return new Response(JSON.stringify(reply.error ?? reply.data), { status: reply.status })
    },
  })
  return {
    rows, calls, client, deleted, executions,
    lose(action, commit) { loss = { action, commit } },
    failLoad(fail) { loadFailure = fail },
    replyToNextTaskRead(reply) { nextTaskRead = reply },
    setSessionOwner(owner) { sessionOwner = owner },
    setVerifiedOwner(owner) { verifiedOwner = owner },
    reject(action, result = 'invalid') { rejected = { action, result } },
    rejectHttp(action, error) { httpRejection = { action, error } },
    hold(wait) { const entered = deferred(); barrier = { ...wait, entered }; return entered.promise },
    holdTaskRead(wait) { const entered = deferred(); taskReadBarrier = { ...wait, entered }; return entered.promise },
    setDay(day) { logicalDay = day },
    missing(name) { missing = name },
  }
}

const factories = new WeakMap()
async function page(db, storage = memoryStorage(), auth = reactive({ user: { id: 'A' } }), journal = null) {
  if (!factories.has(storage)) factories.set(storage, new IDBFactory())
  journal ??= createCommandJournal({ store: indexedCommandStore({ indexedDB: factories.get(storage) }) })
  const scope = effectScope()
  const createTransport = (account, isCurrent) => ({ ...db.client,
    quantityTaskAbsent: db.client.proofTransport?.(account, isCurrent).quantityTaskAbsent })
  const state = scope.run(() => usePlanner({ createTransport, storage, auth, enableQuantity: true, journal }))
  await ready(state)
  return { state, storage, journal, auth, stop: () => scope.stop() }
}

test('D1: old RPC keeps the attempt blocked; after a fresh proof only reviewed input can admit a successor', async t => {
  const db = fixture(), a = await page(db)
  t.after(a.stop)
  const task = crypto.randomUUID()
  db.rows.set(task, { id: task, title: 'Original', owner: 'A', metric: 'count',
    planner_version: '0', snapshot_compatible: true, occurrence: { id: task }, quantity_unit_id: 'unit' })
  assert.equal(await a.state.reload(), true)
  const mutations = () => db.calls.filter(c => c.args.p_request_id)
  db.lose('rename', false)
  assert.equal(await a.state.rename(a.state.items.value[0], 'Preserved'), false)
  const original = mutations().at(-1).args
  db.rows.get(task).planner_version = '1'
  assert.equal(await a.state.retryQuantityAttempt(original.p_request_id), false)
  assert.deepEqual(mutations().at(-1).args, original)
  assert.equal(a.state.quantityAttempts.value[0].status, undefined)
  const b = await page(db, a.storage)
  t.after(b.stop)
  assert.equal(b.state.quantityAttempts.value[0].status, undefined)
  db.reject('rename', 'stale_version')
  assert.equal(await b.state.retryQuantityAttempt(original.p_request_id), false)
  assert.deepEqual(mutations().at(-1).args, original)
  const [reviewed] = b.state.quantityAttempts.value
  assert.equal(reviewed.status, 'stale')
  const fresh = b.state.items.value[0], before = mutations().length
  assert.equal(await b.state.changeQuantity('rename', fresh, reviewed.payload, reviewed.id), false)
  assert.equal(await b.state.changeQuantity('rename', fresh, reviewed.payload, reviewed.id,
    undefined, undefined, { ...reviewed, accountId: 'B' }), false)
  assert.equal(mutations().length, before)
  const journalBefore = await b.journal.snapshot('A')
  const callCount = db.calls.length
  assert.equal(await b.state.changeQuantity('rename', fresh, { title: '📚'.repeat(256) }, reviewed.id,
    undefined, undefined, reviewed), false)
  assert.match(b.state.error.value, /255/)
  assert.equal(db.calls.length, callCount)
  assert.deepEqual(await b.journal.snapshot('A'), journalBefore)
  assert.equal(await b.state.changeQuantity('rename', fresh, reviewed.payload, reviewed.id, undefined, undefined, reviewed), true)
  assert.equal(mutations().length, before + 1)
  const sent = mutations().at(-1).args
  assert.notEqual(sent.p_request_id, original.p_request_id)
  assert.equal(sent.p_version, '1')
  assert.deepEqual(sent.p_payload, original.p_payload)
  const [{ row }] = b.state.staleAttemptHistory.value
  assert.equal(row.state, 'replaced')
  assert.equal(row.successor, sent.p_request_id)
  assert.deepEqual(row.command.payload, original.p_payload)
})

test('Quantity creation drafts survive acknowledgement loss, remount, defer and explicit recovery without downgrading to Boolean', async () => {
  const db = fixture()
  const before = await page(db)
  before.state.title.value = 'Книга'
  db.lose('create', true)
  assert.equal(await before.state.create(past, config), false)
  const draft = before.state.pending.value
  assert.equal(draft.protocol, 2)
  assert.deepEqual(draft.quantity, config)
  assert.equal((await before.journal.list('A'))[0].id, draft.id)
  assert.equal(before.storage.getItem(`planner:pending:A:${draft.id}`), null, 'old frontend cannot misread a Quantity draft')
  assert.equal(await before.state.postponeDraft(), true)
  before.stop()
  const after = await page(db, before.storage)
  assert.equal(after.state.pending.value, null)
  assert.equal(await after.state.resumeDraft(draft.id), true)
  assert.equal(await after.state.create(), true)
  assert.equal(db.rows.size, 1)
  assert.equal(after.state.pending.value, null)

  after.state.title.value = 'Нова книга'
  db.lose('create', true)
  assert.equal(await after.state.create(past, config), false)
  const consumed = after.state.pending.value.id
  db.rows.delete(consumed)
  db.deleted.add(consumed)
  assert.equal(await after.state.create(), false)
  assert.equal(after.state.draftNeedsRecovery.value, true)
  assert.equal(await after.state.recoverDraft(), true)
  const writes = db.calls.filter(call => call.args.p_action === 'create')
  assert.notEqual(writes.at(-1).args.p_task_id, consumed)
  assert.deepEqual(writes.at(-1).args.p_payload, { ...config, title: 'Нова книга', day: past })
  after.stop()
})

test('Ambiguous execution retries use the same command, version and execution ID across remount and account switches', async () => {
  const db = fixture()
  const before = await page(db)
  before.state.title.value = 'Книга'
  assert.equal(await before.state.create(past, config), true)
  const item = before.state.items.value[0]
  db.lose('add_execution', true)
  assert.equal(await before.state.saveQuantityExecution(item, '0,0000', past), false)
  assert.equal(before.state.items.value[0].result_total, '0')
  const attempt = before.state.quantityAttempts.value[0]
  assert.equal(attempt.payload.amount, '0')
  assert.equal(await before.state.saveQuantityExecution(item, '1', past), false)
  before.stop()

  const after = await page(db, before.storage)
  assert.equal(after.state.quantityAttempts.value[0].id, attempt.id)
  after.auth.user = { id: 'B' }
  await ready(after.state)
  assert.deepEqual(after.state.quantityAttempts.value, [])
  assert.deepEqual(after.state.items.value, [])
  assert.equal(await after.state.retryQuantityAttempt(attempt.id), false)
  after.auth.user = { id: 'A' }
  await ready(after.state)
  assert.equal(await after.state.retryQuantityAttempt(attempt.id), true)
  const adds = db.calls.filter(call => call.args.p_action === 'add_execution')
  assert.equal(adds.length, 2)
  assert.deepEqual(adds[0].args, adds[1].args)
  assert.deepEqual(after.state.quantityAttempts.value, [])
  assert.equal(after.state.items.value[0].execution_count, '1')
  await after.state.deleteQuantityExecution(after.state.items.value[0], attempt.payload.execution_id)
  assert.equal(after.state.items.value[0].result_total, null)
  after.stop()
})

test('A late write response cannot touch another account and stale conflicts are not rebased silently', async () => {
  const db = fixture()
  const ctx = await page(db)
  ctx.state.title.value = 'Книга'
  await ctx.state.create(past, config)
  const before = ctx.state.items.value[0]
  const gate = deferred()
  const entered = db.hold(gate)
  const write = ctx.state.saveQuantityExecution(before, '1', today)
  await entered
  ctx.auth.user = { id: 'B' }
  await ready(ctx.state)
  gate.resolve()
  assert.equal(await write, false)
  assert.equal(ctx.state.quantityAcknowledged.value, null)
  assert.deepEqual(ctx.state.quantityAttempts.value, [])
  ctx.auth.user = { id: 'A' }
  await ready(ctx.state)
  assert.deepEqual(ctx.state.quantityAttempts.value, [], 'late success settles A without touching B')
  assert.equal(await ctx.state.saveQuantityExecution(before, '2', today), false)
  assert.match(ctx.state.error.value, /Дані змінилися/)
  assert.equal(ctx.state.items.value[0].result_total, '1')
  assert.equal(ctx.state.quantityAttempts.value[0].status, 'review')
  ctx.stop()
})

test('A conflicted saved action survives reload/account changes and requires a new explicit command', async () => {
  const db = fixture()
  const shared = memoryStorage()
  const before = await page(db, shared)
  before.state.title.value = 'Читання'
  await before.state.create(past, config)
  const item = before.state.items.value[0]
  db.rows.get(item.id).planner_version = '1'
  assert.equal(await before.state.saveQuantityExecution(item, '2,3456', past), false)
  const original = before.state.quantityAttempts.value[0]
  before.stop()
  const after = await page(db, shared)
  assert.equal(await after.state.retryQuantityAttempt(original.id), false)
  const conflict = after.state.quantityAttempts.value[0]
  assert.equal(conflict.status, 'review')
  assert.deepEqual(conflict.payload, original.payload)
  assert.equal(conflict.version, '0')
  after.stop()
  const auth = reactive({ user: { id: 'B' } })
  const restored = await page(db, shared, auth)
  assert.deepEqual(restored.state.quantityAttempts.value, [])
  auth.user = { id: 'A' }
  await ready(restored.state)
  assert.deepEqual(restored.state.quantityAttempts.value[0], conflict)
  const writes = () => db.calls.filter(call => call.args.p_action === 'add_execution')
  assert.equal(await restored.state.retryQuantityAttempt(original.id), false)
  assert.equal(writes().length, 1)
  assert.equal(await restored.state.changeQuantity(original.action, item, original.payload, original.id), false)
  assert.equal(writes().length, 1, 'a review pinned to an old version cannot send')
  assert.equal(await restored.state.changeQuantity(original.action, restored.state.items.value[0], original.payload, original.id), true)
  assert.equal(writes().length, 2)
  const applied = writes().at(-1).args
  assert.equal(applied.p_version, '1')
  assert.notEqual(applied.p_request_id, original.id)
  assert.deepEqual(applied.p_payload, original.payload)
  assert.equal(restored.state.items.value[0].result_total, '2.3456')
  assert.equal(restored.state.quantityAttempts.value.length, 0)
  restored.stop()
})

test('An unavailable non-delete retry keeps the input even if the target was deleted', async () => {
  const db = fixture()
  const ctx = await page(db)
  ctx.state.title.value = 'Книга'
  await ctx.state.create(past, config)
  const item = ctx.state.items.value[0]
  db.lose('add_execution', false)
  await ctx.state.saveQuantityExecution(item, '3.5', past)
  const attempt = ctx.state.quantityAttempts.value[0]
  db.rows.delete(item.id)
  db.deleted.add(item.id)
  assert.equal(await ctx.state.retryQuantityAttempt(attempt.id), false)
  assert.equal(ctx.state.quantityAttempts.value[0].status, undefined)
  assert.deepEqual(ctx.state.quantityAttempts.value[0].payload, attempt.payload)
  assert.equal(await ctx.state.changeQuantity(attempt.action, item, attempt.payload, attempt.id), false)
  ctx.stop()
})

test('Create submission keeps the form account, kind, and draft ID when storage changes before submit', async t => {
  for (const quantity of [false, true]) {
    const db = fixture()
    const context = await page(db)
    t.after(context.stop)
    const { state, storage, auth } = context
    const bound = { accountId: 'A', id: null, mode: 'new', quantity, title: 'Typed intent' }
    const draft = { id: crypto.randomUUID(), title: 'Other tab', day: past, protocol: quantity ? 1 : 2 }
    if (quantity) storage.setItem(`planner:pending:A:${draft.id}`, JSON.stringify(draft))
    else {
      await context.journal.importLegacy('A', [{
        id: draft.id, group: 'quantity:create', kind: 'create',
        draft: { ...draft, quantity: config }, command: { id: draft.id, action: 'create', taskId: draft.id, payload: config },
      }])
    }
    const countWrites = () => db.calls.filter(call => call.args.p_task_id != null).length
    assert.equal(await state.create(past, quantity ? config : null, bound), false)
    assert.match(state.error.value, /звірте/i)
    assert.equal(countWrites(), 0)
    auth.user = { id: 'B' }
    await ready(state)
    assert.equal(await state.create(past, quantity ? config : null, bound), false)
    assert.equal(countWrites(), 0)
    assert.deepEqual(await context.journal.list('B'), [])
  }
})

test('A Boolean form cannot replay an altered localStorage payload under the same draft UUID', async t => {
  const db = fixture()
  const storage = memoryStorage()
  const draft = { id: crypto.randomUUID(), title: 'Original', protocol: 1, day: past }
  const key = `planner:pending:A:${draft.id}`
  storage.setItem(key, JSON.stringify(draft))
  const { state, stop } = await page(db, storage)
  t.after(stop)
  const bound = { accountId: 'A', ...draft, quantity: false, mode: 'retry', draftRevision: 0, fingerprint: createDraftFingerprint(draft) }
  storage.setItem(key, JSON.stringify({ ...draft, title: 'Changed elsewhere' }))
  assert.equal(await state.create(past, null, bound), false)
  assert.match(state.error.value, /звірте/i)
  assert.equal(db.calls.some(call => call.args.p_task_id === draft.id), false)
})

test('Exact Quantity create retry checks the displayed intent and the current journal row before dispatch', async t => {
  const db = fixture()
  const { state, journal, stop } = await page(db)
  t.after(stop)
  state.title.value = 'Original input'
  db.lose('create', false)
  assert.equal(await state.create(past, config), false)
  const draft = state.pending.value
  const bound = { accountId: 'A', id: draft.id, title: draft.title, day: draft.day,
    mode: 'retry', quantity: true, fingerprint: createDraftFingerprint(draft) }
  const writes = () => db.calls.filter(call => call.args.p_task_id != null)
  assert.equal(await state.create(past, null, { ...bound, title: 'Edited input' }), false)
  assert.equal(await state.create(past, null, { ...bound, quantity: false }), false)
  assert.equal(await journal.manage('A', draft.id, 'postpone'), true)
  assert.equal(await state.create(past, null, bound), false, 'stale UI cannot register a postponed retry')
  assert.equal(writes().length, 1)
  assert.equal(await journal.manage('A', draft.id, 'resume'), true)
  assert.equal(await state.create(past, null, bound), true)
  assert.deepEqual(writes(), [writes()[0], writes()[0]])
})

test('Lost hard delete is reconciled only by an exact unavailable replay and a direct owner read', async t => {
  const db = fixture()
  const before = await page(db)
  t.after(before.stop)
  before.state.title.value = 'To delete'
  assert.equal(await before.state.create(past, config), true)
  const item = before.state.items.value[0]
  db.rows.set('other', { ...structuredClone(db.rows.get(item.id)), id: 'other', title: 'Another task' })
  db.lose('delete', true)
  assert.equal(await before.state.remove(item), false)
  const [original] = before.state.quantityAttempts.value
  assert.equal(db.rows.has(item.id), false)
  before.stop()

  const { state, auth, journal, stop } = await page(db, before.storage)
  t.after(stop)
  const retry = () => state.retryQuantityAttempt(original.id)
  const pending = async () => {
    assert.equal((await journal.list('A'))[0].state, 'pending')
    assert.equal(state.quantityNotice.value, '')
  }
  db.rejectHttp('delete', { message: 'Network failure' })
  assert.equal(await retry(), false, 'a failed command request plus empty list is not evidence')
  await pending()
  db.setSessionOwner('B')
  assert.equal(await retry(), false)
  await pending()
  db.setSessionOwner('A')
  db.setVerifiedOwner('B')
  assert.equal(await retry(), false, 'session metadata alone is not evidence of the JWT owner')
  await pending()
  db.setVerifiedOwner(undefined)
  for (const response of [
    { error: { code: '42501' }, status: 403 },
    { error: { message: 'Load failed' }, status: 503 },
    { data: null, status: 200 },
    { data: [], status: 206 },
    { data: [null], status: 200 },
    { data: [{ id: item.id }], status: 200 },
  ]) {
    db.replyToNextTaskRead(response)
    assert.equal(await retry(), false)
    await pending()
  }
  const gate = deferred()
  const entered = db.holdTaskRead(gate)
  const stale = retry()
  await entered
  auth.user = { id: 'B' }
  await ready(state)
  gate.resolve()
  assert.equal(await stale, false)
  assert.deepEqual(state.quantityAttempts.value, [])
  await pending()
  auth.user = { id: 'A' }
  await ready(state)
  assert.equal(await retry(), true)
  assert.match(state.quantityNotice.value, /завдання відсутнє.*не підтверджено/)
  assert.deepEqual(state.items.value.map(row => row.id), ['other'])
  assert.equal(state.quantityAcknowledged.value, null)
  assert.deepEqual(await journal.list('A'), [])
  const writes = db.calls.filter(call => call.args.p_action === 'delete')
  assert.ok(writes.length > 2)
  assert.ok(writes.every(call => JSON.stringify(call.args) === JSON.stringify(writes[0].args)))
  await state.reload()
  assert.deepEqual(state.quantityAttempts.value, [])
})

test('A task outside the Planner list or archived still prevents delete reconciliation', async t => {
  const db = fixture()
  const { state, journal, stop } = await page(db)
  t.after(stop)
  state.title.value = 'Still exists'
  assert.equal(await state.create(past, config), true)
  const [target] = state.items.value
  db.lose('delete', false)
  assert.equal(await state.remove(target), false)
  const [attempt] = state.quantityAttempts.value
  for (const changes of [
    { metric: 'duration', kind: 'once', archived_at: null },
    { metric: 'count', kind: 'recurring', archived_at: null },
    { metric: 'count', kind: 'once', archived_at: `${today}T10:00:00Z` },
  ]) {
    Object.assign(db.rows.get(target.id), changes)
    // The archived case also needs an unavailable replay, but must return a row.
    if (changes.archived_at) db.reject('delete', 'unavailable')
    assert.equal(await state.retryQuantityAttempt(attempt.id), false)
    assert.equal((await journal.list('A'))[0].state, 'pending')
    assert.equal(state.quantityNotice.value, '')
    assert.equal(db.rows.has(target.id), true)
    assert.equal(state.items.value.some(row => row.id === target.id), Boolean(changes.archived_at))
  }
})

test('Direct absence check pins the verified owner token on the actual PostgREST request', async () => {
  const headers = []
  const client = createPlannerTransport({
    supabaseUrl: 'https://planner.example', publishableKey: 'synthetic-key', accountId: 'A', isCurrent: () => true,
    auth: { getSession: async () => ({ data: { session: { access_token: 'owner-token', user: { id: 'A' } } } }) },
    verifyUser: async token => {
      assert.equal(token, 'owner-token')
      return { data: { user: { id: 'A' } } }
    },
    fetchImpl: async (url, request) => {
      assert.equal(new URL(url).pathname, '/rest/v1/tasks')
      assert.deepEqual(Object.fromEntries(new URL(url).searchParams), { select: 'id', user_id: 'eq.A', id: 'eq.task' })
      headers.push(new Headers(request.headers).get('authorization'))
      return new Response('[]', { headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(await createPlannerRepository(client, 'A', { quantity: true }).quantityTaskAbsent('task'), true)
  assert.deepEqual(headers, ['Bearer owner-token'])
})

test('Initial unavailable delete does not reconcile until the saved command is explicitly retried', async t => {
  const db = fixture()
  const { state, stop } = await page(db)
  t.after(stop)
  state.title.value = 'Already deleted elsewhere'
  assert.equal(await state.create(past, config), true)
  const item = state.items.value[0]
  db.rows.delete(item.id)
  db.deleted.add(item.id)
  assert.equal(await state.remove(item), false)
  assert.equal(state.quantityNotice.value, '')
  const [attempt] = state.quantityAttempts.value
  assert.equal(attempt.action, 'delete')
  assert.equal(await state.reload(), true)
  assert.equal(state.quantityAttempts.value[0].id, attempt.id)
  assert.equal(await state.retryQuantityAttempt(attempt.id), true)
})

for (const { action, metric = 'count', fact, reason: expected } of [
  ...['edit_execution', 'delete_execution'].flatMap(action => [
    { action, fact: { historical: true, voided: false }, reason: /захищено як історичне/ },
    { action, fact: { historical: false, voided: true }, reason: /анульовано/ },
    { action, fact: { historical: false, voided: false } },
  ]),
  { action: 'correct_execution', metric: 'binary', fact: { historical: true, voided: false } },
  { action: 'correct_execution', fact: { historical: true, voided: false } },
]) {
  test(`P2: ${action} ${metric} historical=${fact.historical} voided=${fact.voided}`, async t => {
    const item = { id: 'task', planner_version: '2', metric, occurrence: { id: 'occurrence' } }
    const payload = { execution_id: 'fact', ...(action === 'edit_execution' && { amount: '3', day: past }),
      ...(action === 'correct_execution' && { change_kind: 'amount', amount: '0', reason: 'Збережене пояснення' }) }
    const confirmed = []
    const result = deferred()
    const props = {
      item, today, command: { id: 'original', status: 'stale', action, payload, base: item },
      history: (...args) => {
        assert.deepEqual(args, [item, 0, 'fact'])
        return result.promise
      },
      confirm: (...args) => { confirmed.push(args); return true },
    }
    let mount
    const dialog = await mountSfc('../src/components/PlannerQuantityAttemptDialog.vue', {}, ['dialog', 'submit', 'blocked', 'stopReason'], {
      ...quantity, ...plannerText, plannerTextView, isCalendarDay, staleActionBlock, defineProps: () => props, defineEmits: () => () => {},
      onMounted: callback => { mount = callback },
    })
    t.after(dialog.unmount)
    dialog.state.dialog.value = { showModal() {} }
    const loading = mount()
    assert.equal(dialog.state.blocked.value, true)
    await dialog.state.submit()
    assert.deepEqual(confirmed, [])
    result.resolve({ status: 'ok', rows: [{ id: 'fact', ...fact }] })
    await loading
    assert.equal(Boolean(dialog.state.blocked.value), Boolean(expected))
    if (expected) assert.match(dialog.state.stopReason.value, expected)
    await dialog.state.submit()
    assert.deepEqual(confirmed, expected ? [] : [['original', action, item, payload]])
  })
}

for (const rejection of ['choose_day', 'invalid']) {
  test(`Restored ${rejection} preserves input; an explicit correction creates a new request on the reviewed version`, async t => {
    const db = fixture()
    const before = await page(db)
    before.state.title.value = 'Книга'
    await before.state.create(past, config)
    db.setDay(past)
    if (rejection === 'invalid') db.reject('add_execution')
    assert.equal(await before.state.saveQuantityExecution(before.state.items.value[0], '3.5', today), false)
    const original = before.state.quantityAttempts.value[0]
    before.stop()
    const after = await page(db, before.storage)
    t.after(after.stop)
    assert.equal(await after.state.retryQuantityAttempt(original.id), false)
    const saved = after.state.quantityAttempts.value[0]
    assert.equal(saved.status, 'rejected')
    assert.equal(saved.reason, rejection === 'invalid' ? 'invalid' : `choose_day:${past}`)
    assert.deepEqual(saved.payload, original.payload)
    assert.deepEqual(saved.base, original.base)
    assert.equal(await after.state.retryQuantityAttempt(saved.id), false)
    const props = reactive({ command: saved, item: after.state.items.value[0], today: past,
      confirm: (id, action, item, payload) => after.state.changeQuantity(action, item, payload, id) })
    const dialog = await mountSfc('../src/components/PlannerQuantityAttemptDialog.vue', {}, ['amount', 'day', 'submit', 'blocked'], {
      ...quantity, ...plannerText, plannerTextView, isCalendarDay, defineProps: () => props, defineEmits: () => () => {}, onMounted: () => {},
    })
    t.after(dialog.unmount)
    assert.equal(dialog.state.amount.value, '3,5')
    assert.equal(dialog.state.day.value, today)
    assert.equal(dialog.state.blocked.value, true)
    dialog.state.day.value = past
    await dialog.state.submit()
    const writes = db.calls.filter(c => c.args.p_action === 'add_execution').map(c => c.args)
    assert.equal(writes.length, 2)
    assert.notEqual(writes[1].p_request_id, writes[0].p_request_id)
    assert.equal(writes[1].p_version, original.version)
    assert.deepEqual(writes[1].p_payload, { ...original.payload, day: past })
    assert.deepEqual(after.state.quantityAttempts.value, [])
    assert.equal(after.state.items.value[0].result_total, '3.5')
  })
}

test('An unrecognized mutation reply does not clear or unlock a sent attempt', async t => {
  const db = fixture()
  const ctx = await page(db)
  t.after(ctx.stop)
  ctx.state.title.value = 'Книга'
  await ctx.state.create(past, config)
  db.reject('add_execution', null)
  assert.equal(await ctx.state.saveQuantityExecution(ctx.state.items.value[0], '2', past), false)
  const [saved] = ctx.state.quantityAttempts.value
  assert.equal(saved.status, undefined)
  assert.equal(await ctx.state.retryQuantityAttempt(saved.id), true)
  const writes = db.calls.filter(c => c.args.p_action === 'add_execution').map(c => c.args)
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[1], writes[0])
})

test('An unseen commit after review causes a second conflict, and a replacement unit cannot reuse rejected values', async t => {
  const db = fixture()
  const ctx = await page(db)
  t.after(ctx.stop)
  ctx.state.title.value = 'Книга'
  await ctx.state.create(past, config)
  const item = ctx.state.items.value[0]
  db.rows.get(item.id).planner_version = '1'
  assert.equal(await ctx.state.saveQuantityExecution(item, '2', past), false)
  const saved = ctx.state.quantityAttempts.value[0]
  const reviewed = ctx.state.items.value[0]
  assert.equal(reviewed.planner_version, '1')
  db.rows.get(item.id).planner_version = '2' // Commit after review without reloading the client.
  assert.equal(await ctx.state.changeQuantity(saved.action, reviewed, saved.payload, saved.id), false)
  const writes = () => db.calls.filter(c => c.args.p_action === 'add_execution').map(c => c.args)
  assert.deepEqual(writes().map(c => c.p_version), ['0', '1'])
  assert.notEqual(writes()[0].p_request_id, writes()[1].p_request_id)
  const successor = ctx.state.quantityAttempts.value[0]
  assert.equal(successor.status, 'review')
  assert.deepEqual(successor.payload, saved.payload)
  Object.assign(db.rows.get(item.id), { quantity_unit_id: 'other', planner_version: '3' })
  await ctx.state.reload()
  assert.equal(await ctx.state.changeQuantity(successor.action, ctx.state.items.value[0], successor.payload, successor.id), false)
  assert.equal(writes().length, 2)
})

test('Planner reflects a live PGRST202 and explicit reload restores v2 without dropping either draft type', async t => {
  const db = fixture()
  const ctx = await page(db)
  t.after(ctx.stop)
  ctx.state.title.value = 'Original'
  await ctx.state.create(past, config)
  const item = ctx.state.items.value[0]
  db.lose('add_execution', false)
  await ctx.state.saveQuantityExecution(item, '3', past)
  const attempt = ctx.state.quantityAttempts.value[0]
  ctx.state.title.value = 'Pending'
  db.lose('create', false)
  await ctx.state.create(past, config)
  const pending = ctx.state.pending.value
  db.missing('planner_quantity_history')
  await assert.rejects(ctx.state.readQuantityHistory(item), { code: 'PGRST202' })
  assert.equal(ctx.state.quantityAvailable.value, false)
  assert.equal(ctx.state.needsReload.value, true)
  await ctx.state.reload()
  assert.equal(ctx.state.quantityAvailable.value, false)
  assert.deepEqual(ctx.state.items.value, [])
  assert.equal(ctx.state.pending.value.id, pending.id)
  assert.equal(ctx.state.quantityAttempts.value[0].id, attempt.id)
  db.missing(null)
  await ctx.state.reload()
  assert.equal(ctx.state.quantityAvailable.value, true)
  assert.equal(await ctx.state.retryQuantityAttempt(attempt.id), true)
  assert.equal(await ctx.state.create(), true)
  assert.equal(db.rows.size, 2)
})

test('UTF-8 payload limits are independent of title length; only a definitively rejected create is editable', async () => {
  const db = fixture()
  const ctx = await page(db)
  const creates = () => db.calls.filter(call => call.args.p_action === 'create')
  const payload = { ...config, title: '', day: past }
  const safe = 'ж'.repeat(8150)
  assert.ok(JSON.stringify({ ...payload, title: safe }).length < 16384)
  assert.throws(() => quantity.checkQuantityPayload({ ...payload, title: 'ж'.repeat(8192) }), /завеликий/)
  const bare = { a: 'ж'.repeat(8187) + 'x' }
  assert.doesNotThrow(() => quantity.checkQuantityPayload(bare)) // 16,384 bytes including the separator space
  assert.throws(() => quantity.checkQuantityPayload({ a: bare.a + 'x' }), /завеликий/)
  ctx.state.title.value = 'Книга'
  const journalBefore = await ctx.journal.snapshot('A')
  const callsBefore = db.calls.length
  assert.equal(await ctx.state.create(past, { ...config, padding: 'ж'.repeat(8192) }), false)
  assert.match(ctx.state.error.value, /завеликий/)
  assert.equal(db.calls.length, callsBefore)
  assert.deepEqual(await ctx.journal.snapshot('A'), journalBefore)
  ctx.state.title.value = 'До виправлення'
  db.reject('create')
  assert.equal(await ctx.state.create(past, config), false)
  const invalid = ctx.state.pending.value
  assert.equal(invalid.rejected, true)
  ctx.state.title.value = 'Після виправлення'
  db.lose('create', true)
  assert.equal(await ctx.state.create(today, config), false)
  assert.notEqual(ctx.state.pending.value.id, invalid.id)
  assert.equal(ctx.state.pending.value.rejected, undefined)
  ctx.state.title.value = 'Не замінювати неоднозначний запит'
  assert.equal(await ctx.state.create(past, { ...config, step: '999' }), true)
  assert.deepEqual(creates()[2].args, creates()[1].args)
  assert.equal(ctx.storage.length, 0)
  ctx.stop()
})

const countItem = extra => ({
  id: 'item', title: 'Книга', metric: 'count', quantity_unit_id: 'u', quantity_unit_label: 'кг', quantity_step: '1',
  target_min: '1', target_max: '2', planner_version: '1', execution_count: '0',
  occurrence: { id: 'o', target_min: '1', target_max: '2' }, ...extra,
})

test('Unicode preflight rejects PostgreSQL-incompatible strings but accepts emoji before draft creation', async t => {
  const db = fixture()
  const ctx = await page(db)
  t.after(ctx.stop)
  const before = await ctx.journal.snapshot('A')
  const callCount = db.calls.length
  for (const char of ['\u0000', '\ud800', '\udc00']) {
    ctx.state.title.value = `A${char}B`
    assert.equal(await ctx.state.create(past, config), false)
    assert.match(ctx.state.error.value, /символ/)
    assert.equal(ctx.state.title.value, `A${char}B`)
    assert.throws(() => quantity.checkQuantityPayload({ [char]: 'valid' }), /символ/)
  }
  ctx.state.title.value = '📚'
  assert.equal(await ctx.state.create(past, { ...config, unit_label: '📚'.repeat(121) }), false)
  assert.match(ctx.state.error.value, /одиниці.*120/)
  assert.equal(db.calls.length, callCount)
  assert.deepEqual(await ctx.journal.snapshot('A'), before)
  assert.equal(await ctx.state.create(past, config), true)
  const [item] = ctx.state.items.value
  const after = await ctx.journal.snapshot('A')
  const afterCalls = db.calls.length
  assert.equal(await ctx.state.rename(item, 'x\0y'), false)
  assert.equal(await ctx.state.correctExecution(item, { reason: '📚'.repeat(2001) }), false)
  assert.match(ctx.state.error.value, /Причина.*2000/)
  assert.equal(db.calls.length, afterCalls)
  assert.deepEqual(await ctx.journal.snapshot('A'), after)
  assert.equal(await ctx.state.rename(item, '  日本語 📚  '), true)
  assert.equal(db.rows.get(item.id).title, '日本語 📚')
  const nextPlan = { ...config, unit_label: '  Сторінки 📚  ', plan_goal: { target_min: '1', target_max: null } }
  assert.equal(await ctx.state.configureMetric(ctx.state.items.value[0], reactive(nextPlan)), true)
  assert.deepEqual(db.calls.find(c => c.args.p_action === 'configure_plan_goal').args.p_payload,
    { ...nextPlan, unit_label: 'Сторінки 📚' })
})

test('D4: imported Quantity titles repeat unchanged, even if the new-command validator would refuse them', async t => {
  for (const title of ['📚'.repeat(256), 'Старий\0 запис\uDC00']) {
    const db = fixture(), storage = memoryStorage()
    const id = crypto.randomUUID()
    const legacy = { id, protocol: 2, title, day: past, quantity: config }
    storage.setItem(`planner:quantity-create:A:${id}`, JSON.stringify(legacy))
    const ctx = await page(db, storage)
    t.after(ctx.stop)
    const [original] = await ctx.journal.list('A')
    assert.deepEqual(original.command.payload, { ...config, title, day: past })
    if (title.includes('\0')) db.lose('create', false)
    assert.equal(await ctx.state.create(), !title.includes('\0'))
    const sent = db.calls.find(c => c.args.p_action === 'create').args
    assert.equal(sent.p_request_id, id)
    assert.equal(sent.p_task_id, id)
    assert.deepEqual(sent.p_payload, original.command.payload)
    if (title.includes('\0')) {
      const [preserved] = await ctx.journal.list('A')
      assert.deepEqual(preserved.command, original.command)
      assert.equal(ctx.state.pending.value.rejected, undefined)
    }
  }
})

test('D4: creating anew from a consumed Quantity command validates before admission', async t => {
  const db = fixture(), storage = memoryStorage()
  const id = crypto.randomUUID(), title = '📚'.repeat(256)
  const key = `planner:quantity-create:A:${id}`
  const raw = JSON.stringify({ id, protocol: 2, title, day: past, quantity: config })
  storage.setItem(key, raw)
  const ctx = await page(db, storage)
  t.after(ctx.stop)
  db.reject('create', 'creation_consumed')
  assert.equal(await ctx.state.create(), false)
  assert.equal(ctx.state.draftNeedsRecovery.value, true)
  const before = await ctx.journal.snapshot('A')
  const callCount = db.calls.length
  assert.equal(await ctx.state.recoverDraft(), false)
  assert.match(ctx.state.error.value, /255/)
  assert.equal(ctx.state.pending.value.id, id)
  assert.equal(ctx.state.pending.value.title, title)
  assert.equal(db.calls.length, callCount)
  assert.deepEqual(await ctx.journal.snapshot('A'), before)
  assert.equal(storage.getItem(key), raw)
})

test('Only known JSON-body/Unicode rejections are definite; status and exceptions alone are not', async () => {
  let reply
  const repo = createPlannerRepository({ rpc: singlePost(async () => {
    if (reply instanceof Error) throw reply
    return reply
  }) }, 'A', { quantity: true })
  const send = () => repo.quantityCommand({ action: 'create', taskId: 't', id: 'r', payload: {} })
  for (const error of [{ code: 'PGRST102' }, { code: '22P05', message: 'unsupported Unicode escape sequence' }]) {
    reply = { error }
    assert.equal(await send(), quantityHttpRejection)
  }
  for (const error of [{ status: 400 }, { status: 413 }, { code: '42501' }, { code: 'PGRST202' }, { message: 'Network failed' }]) {
    reply = { error }
    await assert.rejects(send(), error)
  }
  reply = Object.assign(new Error('SDK exception'), { code: 'PGRST102' })
  await assert.rejects(send(), reply)
  const unknown = createPlannerRepository({ rpc: async () => ({ error: { code: 'PGRST102' } }) }, 'A')
  await assert.rejects(unknown.quantityCommand({ action: 'create', taskId: 't', id: 'r', payload: {} }), { code: 'PGRST102' })
})

test('Actual SDK mutation POST never hides a retry before PGRST102 (network error, 503, 520)', async () => {
  for (const fault of [null, 503, 520]) {
    const calls = []
    const client = createClient('https://planner.example', 'synthetic-key', { accessToken: async () => 'test',
      global: { fetch: async (_url, init) => {
        calls.push(init)
        if (calls.length === 1) {
          if (!fault) throw new Error('response lost')
          return new Response('bad gateway', { status: fault, headers: { 'retry-after': '0' } })
        }
        return new Response(JSON.stringify({ code: 'PGRST102', message: 'bad body' }),
          { status: 400, headers: { 'content-type': 'application/json' } })
      } } })
    const repo = createPlannerRepository(client, 'A')
    const cmd = { action: 'create', taskId: 't', id: 'r', payload: {} }
    await assert.rejects(repo.quantityCommand(cmd))
    assert.equal(calls.length, 1)
    assert.equal(await repo.quantityCommand(cmd), quantityHttpRejection)
    assert.equal(calls.length, 2)
    for (const req of calls) {
      assert.equal(req.method, 'POST')
      assert.equal(new Headers(req.headers).has('x-retry-count'), false)
      assert.equal(req.body, calls[0].body)
    }
  }
})

const requestRejections = [
  { code: 'PGRST102', message: 'Error in $: not enough input' },
  { code: '22P05', message: 'unsupported Unicode escape sequence' },
]

for (const action of ['create', 'add_execution']) {
  const creating = action === 'create'
  const submit = async (state, label = 'Original') => {
    if (!creating) return state.saveQuantityExecution(state.items.value[0], '3,5', past)
    state.title.value = label
    return state.create(past, config)
  }
  const setup = async db => {
    const ctx = await page(db)
    if (!creating) {
      ctx.state.title.value = 'Existing'
      assert.equal(await ctx.state.create(past, config), true)
    }
    return ctx
  }
  const command = state => creating ? state.pending.value : state.quantityAttempts.value[0]
  const count = db => creating ? db.rows.size : db.executions.size
  const writes = db => db.calls.filter(c => c.args.p_action === action).map(c => c.args)
  const slot = cmd => `planner:${creating ? 'quantity-create' : 'quantity-attempt'}:A:${cmd.id}`
  const lookup = async (ctx, cmd) => (await ctx.journal.list('A')).find(row => row.id === cmd.id)
  const replay = (state, cmd) => creating ? state.create(today, { ...config, step: '99' }) : state.retryQuantityAttempt(cmd.id)

  for (const error of requestRejections) {
    for (const committed of [true, false]) {
      test(`${action}: ${error.code} on replay after ${committed ? 'commit' : 'no commit'} and response loss cannot unlock a new command`, async t => {
        const db = fixture()
        const before = await setup(db)
        db.lose(action, committed)
        assert.equal(await submit(before.state), false)
        const original = JSON.parse(JSON.stringify(command(before.state)))
        const row = await lookup(before, original)
        assert.equal(row.uncertain, true, 'lost response is durable across reload')
        assert.equal(count(db), Number(committed))
        before.stop()

        const after = await page(db, before.storage)
        t.after(after.stop)
        after.auth.user = { id: 'B' }
        await ready(after.state)
        assert.equal(command(after.state), creating ? null : undefined)
        assert.deepEqual(await lookup(after, original), row)
        after.auth.user = { id: 'A' }
        await ready(after.state)
        assert.deepEqual(command(after.state), original)

        db.rejectHttp(action, error)
        assert.equal(await replay(after.state, original), false)
        // Another ambiguous dispatch and another HTTP rejection cannot make the
        // original command editable, even if the task was absent from the list.
        db.lose(action, false)
        assert.equal(await replay(after.state, original), false)
        db.rejectHttp(action, error)
        assert.equal(await replay(after.state, original), false)
        const latest = await lookup(after, original)
        assert.ok(latest.journalVersion > row.journalVersion)
        assert.deepEqual({ ...latest, journalVersion: row.journalVersion, evidence: row.evidence }, row)
        assert.deepEqual(latest.evidence.attempts.map(attempt => attempt.result.reason ?? attempt.result.type),
          ['unknown', 'invalid', 'unknown', 'invalid'])
        assert.deepEqual(command(after.state), original)
        assert.equal(count(db), Number(committed))
        if (!creating) {
          const latest = after.state.items.value[0]
          assert.equal(await after.state.changeQuantity(action, latest, original.payload, original.id), false)
          assert.equal(await submit(after.state), false)
        }
        assert.equal(writes(db).length, 4)
        assert.equal(await replay(after.state, original), true)
        assert.equal(writes(db).length, 5)
        assert.ok(writes(db).every(args => JSON.stringify(args) === JSON.stringify(writes(db)[0])),
          'owner, task/request/execution UUIDs, version and payload must be identical')
        assert.equal(count(db), 1)
        assert.equal(await lookup(after, original), undefined)
        assert.equal(command(after.state), creating ? null : undefined)
        if (creating) {
          assert.equal(db.rows.get(original.id).title, original.title)
        } else {
          assert.equal(db.rows.size, 1)
          assert.equal(db.rows.get(original.taskId).planner_version, '1')
          assert.deepEqual(db.executions.get(original.payload.execution_id), { taskId: original.taskId, ...original.payload })
        }
      })
    }

    test(`${action}: ${error.code} on the first dispatch allows an explicit correction`, async t => {
      const db = fixture()
      const ctx = await setup(db)
      db.rejectHttp(action, error)
      assert.equal(await submit(ctx.state), false)
      const rejected = JSON.parse(JSON.stringify(command(ctx.state)))
      assert.equal((await lookup(ctx, rejected)).state, 'rejected')
      assert.equal(creating ? rejected.rejected : rejected.status, creating ? true : 'rejected')
      assert.equal(count(db), 0)
      ctx.stop()

      const restored = await page(db, ctx.storage)
      t.after(restored.stop)
      assert.deepEqual(command(restored.state), rejected)
      if (creating) {
        assert.equal(await submit(restored.state, 'Corrected'), true)
      } else {
        assert.equal(await restored.state.retryQuantityAttempt(rejected.id), false)
        assert.equal(await restored.state.changeQuantity(action, restored.state.items.value[0],
          { ...rejected.payload, amount: '4' }, rejected.id), true)
      }
      const [first, corrected] = writes(db)
      assert.equal(writes(db).length, 2)
      assert.notEqual(corrected.p_request_id, first.p_request_id)
      assert.equal(corrected.p_version, first.p_version)
      if (creating) {
        assert.notEqual(corrected.p_task_id, first.p_task_id)
        assert.deepEqual(corrected.p_payload, { ...first.p_payload, title: 'Corrected' })
      } else {
        assert.equal(corrected.p_task_id, first.p_task_id)
        assert.deepEqual(corrected.p_payload, { ...first.p_payload, amount: '4' })
      }
      assert.equal(count(db), 1)
      assert.equal(await lookup(restored, rejected), undefined)
      assert.equal(command(restored.state), creating ? null : undefined)
    })
  }

  test(`${action}: a legacy ambiguous rejection can only be reconciled by exact replay`, async t => {
    const db = fixture()
    const before = await setup(db)
    db.lose(action, true)
    assert.equal(await submit(before.state), false)
    const original = JSON.parse(JSON.stringify(command(before.state)))
    const legacy = memoryStorage()
    legacy.setItem(slot(original), JSON.stringify({
      ...original, ...(creating ? { rejected: true } : { status: 'rejected', reason: 'invalid' }),
    }))
    before.stop()

    const restored = await page(db, legacy)
    t.after(restored.stop)
    assert.deepEqual(command(restored.state), original)
    assert.equal(await replay(restored.state, original), true)
    assert.deepEqual(writes(db)[1], writes(db)[0])
    assert.equal(count(db), 1)
    assert.equal(restored.storage.getItem(slot(original)), legacy.getItem(slot(original)))
    await restored.state.reload()
    assert.equal(command(restored.state), creating ? null : undefined, 'retained source cannot reopen the terminal intent')
  })

  test(`${action}: a delayed HTTP rejection is not definitive once another tab has retried`, async t => {
    const db = fixture()
    const first = await setup(db)
    t.after(first.stop)
    const gate = deferred()
    const entered = db.hold(gate)
    const firstResponse = submit(first.state)
    await entered
    const original = command(first.state)
    assert.equal((await lookup(first, original)).flights.length, 1)

    const second = await page(db, first.storage)
    t.after(second.stop)
    db.lose(action, true)
    assert.equal(await replay(second.state, original), false)
    assert.equal(count(db), 1)

    db.rejectHttp(action, requestRejections[0])
    gate.resolve()
    assert.equal(await firstResponse, false)
    assert.equal((await lookup(second, original)).uncertain, true)
    assert.equal((await lookup(second, original)).state, 'pending')
    assert.equal(await replay(second.state, original), true)
    assert.deepEqual(writes(db), Array(3).fill(writes(db)[0]))
    assert.equal(count(db), 1)
    assert.equal(await lookup(second, original), undefined)
  })
}

test('Quantity configuration review preserves independent changes and requires choices for overlapping changes', async t => {
  const base = countItem()
  const props = reactive({ item: base, save: (item, payload) => { writes.push([item, payload]); return true } })
  const writes = []
  const dialog = await mountSfc('../src/components/PlannerQuantityConfigDialog.vue', {}, [
    'fields', 'review', 'submit', 'choices', 'comparison', 'localError', 'unitChange',
  ], {
    ...quantity, ...plannerText, defineProps: () => props, defineEmits: () => () => {}, onMounted: () => {},
  })
  t.after(dialog.unmount)
  dialog.state.fields.value.maximum = '4'
  props.item = countItem({ planner_version: '2', quantity_step: '2', target_max: '3' })
  await dialog.state.submit()
  assert.equal(writes.length, 0)
  dialog.state.review()
  const [goal] = dialog.state.comparison.value.merge.conflicts
  assert.deepEqual([goal.base.target_max, goal.latest.target_max, goal.mine.target_max], ['2', '3', '4'])
  await dialog.state.submit()
  assert.equal(writes.length, 0)
  dialog.state.choices.value.goal = 'mine'
  await dialog.state.submit()
  assert.deepEqual(writes[0][1], { metric: 'count', unit_label: 'кг', step: '2', target_min: '1', target_max: '4' })
  assert.equal(writes[0][0].planner_version, '2')
  const sameField = quantity.quantityMerge('configure', base, props.item,
    { metric: 'count', unit_label: 'кг', step: '1', target_min: '1', target_max: '4' })
  assert.equal(sameField.resolve({ goal: 'latest' }), null)
  const latest = countItem({ planner_version: '2', quantity_step: '2' })
  const atomic = quantity.quantityMerge('configure', base, latest,
    { metric: 'count', unit_change: 'replace', unit_label: 'л', step: '1', target_min: null, target_max: null })
  assert.deepEqual(atomic.conflicts.map(field => field.key), ['measurement'])
  assert.ok(quantity.quantityMerge('configure', base, { ...latest, quantity_unit_id: 'different' },
    { metric: 'count', unit_label: 'кг', step: '1', target_min: '5', target_max: '6' }).blocked)
})

test('Replacing a unit in the configuration dialog clears old bounds and forces an explicit goal choice', async t => {
  const writes = []
  const props = { item: countItem({ quantity_step: '2.5' }), save: (...args) => { writes.push(args); return true } }
  const dialog = await mountSfc('../src/components/PlannerQuantityConfigDialog.vue', {}, [
    'fields', 'unitChange', 'submit', 'applyGoal',
  ], {
    ...quantity, ...plannerText, defineProps: () => props, defineEmits: () => () => {}, onMounted: () => {},
  })
  t.after(dialog.unmount)
  dialog.state.fields.value.unit = 'л'
  dialog.state.fields.value.maximum = '9'
  dialog.state.applyGoal.value = true
  await dialog.state.submit()
  assert.equal(writes.length, 0)
  dialog.state.unitChange.value = 'replace'
  await flush()
  assert.equal(dialog.state.fields.value.mode, '')
  assert.equal(dialog.state.fields.value.maximum, '')
  assert.equal(dialog.state.fields.value.step, '1')
  dialog.state.fields.value.step = '4'
  dialog.state.unitChange.value = 'rename'
  assert.equal(dialog.state.fields.value.step, '2,5')
  assert.equal(dialog.state.fields.value.maximum, '9')
  assert.equal(dialog.state.applyGoal.value, true)
  dialog.state.applyGoal.value = false
  await dialog.state.submit()
  assert.equal(writes.pop()[1].step, '2.5')
  dialog.state.unitChange.value = 'replace'
  await dialog.state.submit()
  assert.equal(writes.length, 0)
  dialog.state.fields.value.mode = 'none'
  await dialog.state.submit()
  assert.deepEqual(writes[0][1], {
    metric: 'count', unit_label: 'л', step: '1', target_min: null, target_max: null, unit_change: 'replace',
  })
})

test('Template bounds and occurrence intent merge independently and occurrence-only resolution uses correct_goal', async t => {
  const original = countItem({ target_min: '10', target_max: '10', occurrence: { id: 'o', target_min: '5', target_max: '5' } })
  const active = { ...original, target_min: '20', target_max: '20', planner_version: '2' }
  const writes = []
  const props = reactive({ item: original, save: (...args) => { writes.push(args); return true } })
  const dialog = await mountSfc('../src/components/PlannerQuantityConfigDialog.vue', {}, ['applyGoal', 'review', 'submit'], {
    ...quantity, ...plannerText, defineProps: () => props, defineEmits: () => () => {}, onMounted: () => {},
  })
  t.after(dialog.unmount)
  dialog.state.applyGoal.value = true
  props.item = active
  dialog.state.review()
  await dialog.state.submit()
  assert.deepEqual(writes.map(args => args.slice(0, 3)), [[active, { target_min: '10', target_max: '10' }, 'correct_goal']])
  const plan_goal = { target_min: '10', target_max: '10' }
  const draft = { metric: 'count', unit_label: 'кг', step: '1', target_min: '11', target_max: '11', plan_goal }
  const other = { ...original, occurrence: { ...original.occurrence, goal_override: { target_min: '8', target_max: '8' } } }
  const merge = quantity.quantityMerge('configure', original, other, draft)
  assert.deepEqual(merge.conflicts.map(c => c.key), ['plan'])
  assert.deepEqual(merge.resolve({ plan: 'mine' }), draft)
  const { plan_goal: omitted, ...templateOnly } = draft
  assert.deepEqual(merge.resolve({ plan: 'latest' }), templateOnly)
  assert.deepEqual(quantity.quantityMerge('configure', original, other, templateOnly).resolve({}), templateOnly)
})

test('Confirmed mutations with a failed refresh block writes until an owner-scoped reload', async () => {
  const db = fixture()
  const ctx = await page(db)
  ctx.state.title.value = 'Книга'
  await ctx.state.create(past, config)
  db.failLoad(true)
  assert.equal(await ctx.state.saveQuantityExecution(ctx.state.items.value[0], '0.2', today), true)
  assert.equal(ctx.state.needsReload.value, true)
  assert.equal(await ctx.state.saveQuantityExecution(ctx.state.items.value[0], '0.3', today), false)
  db.failLoad(false)
  assert.equal(await ctx.state.reload(), true)
  assert.equal(ctx.state.items.value[0].result_total, '0.2')
  ctx.stop()
})

test('Dialog buttons change only the draft; submit confirms zero; delete is a separate explicit confirmation', async t => {
  const item = { id: 'item', title: 'Читання', occurrence: { planned_day: past }, quantity_step: '0.1', planner_version: '0' }
  const saves = [], removals = [], events = []
  const props = reactive({ item, today, save: (...args) => { saves.push(args); return true },
    remove: (...args) => { removals.push(args); return true }, readEntry: async () => ({ status: 'ok', rows: [] }) })
  const mount = () => mountSfc('../src/components/PlannerQuantityExecutionDialog.vue', {}, [
    'step', 'amount', 'option', 'otherDay', 'submit', 'localError', 'review', 'stale',
  ], { ...quantity, completionChoices, isCalendarDay, defineProps: () => props, defineEmits: () => (...args) => events.push(args),
    onMounted: () => {} })
  const add = await mount()
  t.after(add.unmount)
  add.state.step(1)
  add.state.step(-1)
  assert.equal(add.state.amount.value, '0')
  assert.deepEqual(saves, [])
  add.state.option.value = 'planned'
  await add.state.submit()
  assert.deepEqual(saves[0].slice(0, 5), [item, '0', past, undefined, false])
  props.today = '2026-12-09'
  add.state.option.value = 'today'
  await add.state.submit()
  assert.deepEqual(saves[1].slice(0, 5), [item, '0', '2026-12-09', undefined, true])
  assert.deepEqual(events[0], ['close'])

  props.entry = { id: 'record', logical_day: past, result_amount: '1' }
  props.removing = true
  const remove = await mount()
  t.after(remove.unmount)
  assert.deepEqual(removals, [])
  await remove.state.submit()
  assert.deepEqual(removals[0].slice(0, 2), [item, 'record'])
})

test('Storage unavailable or an aborted IndexedDB transaction preserves input and launches no command RPC', async () => {
  for (const unavailable of [true, false]) {
    let abort = !unavailable
    const store = indexedCommandStore({ indexedDB: unavailable ? null : new IDBFactory() })
    const journal = createCommandJournal({ store: {
      transact: (account, decide, write) => store.transact(account, (rows, put) => decide(rows, row => {
        put(row)
        if (abort && row.flights?.length) throw new Error('force transaction abort after put')
      }), write),
    } })
    const db = fixture()
    const ctx = await page(db, memoryStorage(), undefined, journal)
    ctx.state.title.value = 'Keep the input'
    assert.equal(await ctx.state.create(past, config), false)
    assert.match(ctx.state.error.value, /журнал/)
    assert.equal(ctx.state.title.value, 'Keep the input')
    assert.equal(ctx.state.pending.value, null)
    assert.equal(db.calls.some(call => call.args.p_action === 'create'), false)
    if (!unavailable) {
      assert.deepEqual(await journal.list('A'), [])
      abort = false
      assert.equal(await ctx.state.create(past, config), true)
      assert.equal(db.rows.size, 1)
    }
    ctx.stop()
  }
})

test('No RPC before dispatch completion is reported; closing in that window permits exact retry after remount', async () => {
  const store = indexedCommandStore({ indexedDB: new IDBFactory() })
  const committing = deferred(), release = deferred()
  let pause = true
  const journal = createCommandJournal({ store: {
    transact: async (account, decide, write) => {
      let admission
      const result = await store.transact(account, (rows, put) => decide(rows, row => {
        put(row)
        if (row.flights?.length) admission = row
      }), write)
      if (pause && admission) {
        pause = false
        committing.resolve(admission)
        await release.promise
      }
      return result
    },
  } })
  const db = fixture()
  const ctx = await page(db, memoryStorage(), undefined, journal)
  ctx.state.title.value = 'Close before posting'
  const submission = ctx.state.create(past, config)
  const admitted = await committing.promise
  assert.equal(db.calls.some(call => call.args.p_action === 'create'), false)
  ctx.stop()
  release.resolve()
  assert.equal(await submission, false)
  assert.equal(db.calls.some(call => call.args.p_action === 'create'), false)
  const restored = await page(db, ctx.storage, undefined, journal)
  assert.equal(restored.state.pending.value.id, admitted.id)
  assert.equal(await restored.state.create(), true)
  const [sent] = db.calls.filter(call => call.args.p_action === 'create')
  assert.equal(sent.args.p_request_id, admitted.id)
  assert.deepEqual(sent.args.p_payload, admitted.command.payload)
  assert.equal(db.rows.size, 1)
  restored.stop()
})

test('Quick-edit chooses the sole record; a multi-record total opens history; presentation mode changes no task data', async t => {
  const calls = []
  const entry = { id: 'entry', result_amount: '1', logical_day: today }
  const props = reactive({
    item: { id: 'task', metric: 'count', planner_version: '0', execution_count: '1', single_execution_id: 'entry',
      snapshot_compatible: true, occurrence: { id: 'occurrence' } },
    controls: { historyMode: 'simple', pending: [], history: async (...args) => { calls.push(args); return { status: 'ok', rows: [entry] } } },
  })
  const panel = await mountSfc('../src/components/PlannerQuantityPanel.vue', {}, ['openTotal', 'editor', 'open'], {
    ...quantity, defineProps: () => props,
  })
  t.after(panel.unmount)
  assert.equal(panel.state.open.value, false)
  await panel.state.openTotal()
  assert.deepEqual(panel.state.editor.value.entry, entry)
  assert.equal(calls[0][2], 'entry')
  panel.state.editor.value = null
  props.item = { ...props.item, planner_version: '1', execution_count: '2', single_execution_id: null }
  await panel.state.openTotal()
  await flush()
  assert.equal(panel.state.open.value, true)
  assert.equal(panel.state.editor.value, null)
  assert.equal(calls.at(-1)[2], undefined)
  props.controls.historyMode = 'detailed'
  await flush()
  props.controls.historyMode = 'simple'
  await flush()
  assert.equal(panel.state.open.value, false)
  assert.equal(props.item.planner_version, '1')
  assert.deepEqual(duplicateTaskDraft({ ...props.item, ...config, target_min: '0.1',
    target_max: '0.3', quantity_unit_id: 'unit', quantity_unit_label: 'сторінки', quantity_step: '0.1', title: 'Книга' }),
  { title: 'Книга (копія)', day: '', quantity: config })
})

test('Settings use owner-scoped CAS and refresh instead of retrying a stale write after response loss', async t => {
  const calls = []
  const auth = reactive({ user: { id: 'A' } })
  let historyMode = 'simple'
  let revision = 0
  let lose = false
  let readPaused
  const client = {
    async rpc(name, args) {
      if (name === 'planner_load_v2') {
        if (readPaused) { const wait = readPaused; readPaused = null; await wait.promise }
        return { data: { logical_day: today, items: [], settings: {
          quantity_history_mode: historyMode, quantity_history_version: String(revision),
        } } }
      }
      if (name === 'planner_quantity_history') return { data: null }
      if (name === 'planner_mutate_v2') return { data: 'unavailable' }
      if (args.p_mode === null) return { data: 'invalid' }
      calls.push([name, args])
      if (args.p_version !== String(revision)) return { data: 'conflict' }
      historyMode = args.p_mode
      revision++
      if (lose) { lose = false; return { error: { message: 'lost response' } } }
      return { data: 'applied' }
    },
  }
  const mount = () => mountSfc('../src/views/SettingsView.vue', auth, ['mode', 'selected', 'save', 'saved'],
    { plannerTransport: () => client, isPlannerNotSent, plannerQuantityEnabled: true, createPlannerRepository })
  const view = await mount()
  t.after(view.unmount)
  await flush()
  assert.equal(view.state.mode.value, 'simple')
  view.state.selected.value = 'detailed'
  const gate = readPaused = deferred()
  lose = true
  const first = view.state.save()
  await flush()
  const other = await mount()
  t.after(other.unmount)
  await flush()
  assert.equal(other.state.mode.value, 'detailed')
  other.state.selected.value = 'simple'
  await other.state.save()
  gate.resolve()
  await first
  assert.deepEqual(calls, [
    ['planner_set_quantity_history_mode', { p_account: 'A', p_mode: 'detailed', p_version: '0' }],
    ['planner_set_quantity_history_mode', { p_account: 'A', p_mode: 'simple', p_version: '1' }],
  ])
  assert.equal(view.state.selected.value, 'simple')
  await view.state.save()
  assert.equal(calls.length, 2)
  assert.equal(historyMode, 'simple')
})
