import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { effectScope, reactive, ref } from 'vue'
import { usePlanner } from '../src/composables/usePlanner.js'
import { completionChoices, createPlannerRepository, duplicateTaskDraft, isCalendarDay } from '../src/lib/planner.js'
import * as quantity from '../src/lib/planner-quantity.js'
import { deferred, flush, mountSfc } from './auth-test-utils.mjs'
import { memoryStorage } from './planner-test-utils.mjs'

const {
  quantityDecimal, quantityBounds, quantityConfig, quantityStatus, quantityIdeal, displayQuantity, shiftQuantity,
} = quantity
const today = '2026-12-08'
const past = '2026-12-05'
const config = { metric: 'count', unit_label: 'сторінки', step: '0.1', target_min: '0.1', target_max: '0.3' }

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
      requests.push({ url: String(url), body: JSON.parse(init.body), token: new Headers(init.headers).get('authorization') })
      return new Response(JSON.stringify(requests.length === 1 ? { items: [], logical_day: today } : 'applied'),
        { headers: { 'content-type': 'application/json' } })
    } },
  })
  const repo = createPlannerRepository(client, 'A', { quantity: true })
  await repo.load()
  assert.equal(repo.quantityAvailable(), true)
  await repo.quantityCommand({ action: 'add_execution', taskId: 'task', version: '9007199254740993', id: 'attempt',
    payload: { execution_id: 'entry', amount: '9223372036854775807.9999', day: past } })
  assert.match(requests[0].url, /\/planner_load_v2$/)
  assert.match(requests[1].url, /\/planner_mutate_v2$/)
  assert.equal(requests[1].body.p_version, '9007199254740993')
  assert.equal(requests[1].body.p_payload.amount, '9223372036854775807.9999')
  assert.equal(requests[1].body.p_request_id, 'attempt')
  assert.ok(requests.every(r => r.body.p_account === 'A' && r.token === 'Bearer synthetic-token'))

  const names = []
  const unconfirmed = createPlannerRepository({ rpc: async name => {
    names.push(name)
    return { error: { message: 'Network failure' } }
  } }, 'A', { quantity: true })
  await assert.rejects(unconfirmed.load(), { message: 'Network failure' })
  assert.deepEqual(names, ['planner_load_v2'])
})

function fixture() {
  const rows = new Map()
  const receipts = new Map()
  const deleted = new Set()
  const calls = []
  let loss
  let loadFailure = false
  let barrier
  const client = { async rpc(name, args) {
    calls.push({ name, args: structuredClone(args) })
    const owner = args.p_account
    if (name === 'planner_load_v2') {
      if (loadFailure) return { error: { message: 'Load failed' } }
      return { data: { logical_day: today, settings: {}, items: [...rows.values()].filter(row => row.owner === owner).map(row => structuredClone(row)) } }
    }
    if (name === 'planner_quantity_history') {
      const row = rows.get(args.p_task_id)
      if (row?.owner !== owner) return { data: null }
      return { data: { status: 'ok', rows: [] } }
    }
    assert.equal(name, 'planner_mutate_v2')
    const { p_action: action, p_payload: payload, p_task_id: id, p_request_id: req, p_version: version } = args
    if (barrier) { const wait = barrier; barrier = null; await wait.promise }
    const old = rows.get(id)
    if (deleted.has(id)) return { data: action === 'create' ? 'creation_consumed' : 'unavailable' }
    if (old?.owner && old.owner !== owner) return { data: 'unavailable' }
    if (receipts.has(req)) return { data: 'replayed' }
    if (loss?.action === action && !loss.commit) { loss = null; return { error: { message: 'Request lost' } } }
    if (action === 'create') {
      rows.set(id, {
        id, title: payload.title, owner, planner_version: '0', snapshot_compatible: true, metric: 'count',
        archived_at: null, occurrence: { id, planned_day: payload.day }, execution_count: '0', result_total: null,
      })
    } else {
      if (old.planner_version !== version) return { data: 'conflict' }
      old.planner_version = String(BigInt(version) + 1n)
      if (action === 'add_execution') Object.assign(old, {
        execution_count: '1', result_total: payload.amount, single_execution_id: payload.execution_id,
      })
      if (action === 'delete_execution') Object.assign(old, {
        execution_count: '0', result_total: null, single_execution_id: null,
      })
    }
    receipts.set(req, payload)
    if (loss?.action === action) { loss = null; return { error: { message: 'Lost response' } } }
    return { data: 'applied' }
  } }
  return {
    rows, calls, client, deleted,
    lose(action, commit) { loss = { action, commit } },
    failLoad(fail) { loadFailure = fail },
    hold(wait) { barrier = wait },
  }
}

async function page(db, storage = memoryStorage(), auth = reactive({ user: { id: 'A' } })) {
  const scope = effectScope()
  const state = scope.run(() => usePlanner({ client: db.client, storage, auth }))
  await flush()
  return { state, storage, auth, stop: () => scope.stop() }
}

test('Quantity creation drafts survive acknowledgement loss, remount, defer and explicit recovery without downgrading to Boolean', async () => {
  const db = fixture()
  const before = await page(db)
  before.state.title.value = 'Книга'
  db.lose('create', true)
  assert.equal(await before.state.create(past, config), false)
  const draft = before.state.pending.value
  assert.equal(draft.protocol, 2)
  assert.deepEqual(draft.quantity, config)
  assert.ok(before.storage.getItem(`planner:quantity-create:A:${draft.id}`))
  assert.equal(before.storage.getItem(`planner:pending:A:${draft.id}`), null, 'old frontend cannot misread a Quantity draft')
  assert.equal(before.state.postponeDraft(), true)
  before.stop()
  const after = await page(db, before.storage)
  assert.equal(after.state.pending.value, null)
  assert.equal(after.state.resumeDraft(draft.id), true)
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
  await flush()
  assert.deepEqual(after.state.quantityAttempts.value, [])
  assert.deepEqual(after.state.items.value, [])
  assert.equal(await after.state.retryQuantityAttempt(attempt.id), false)
  after.auth.user = { id: 'A' }
  await flush()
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
  db.hold(gate)
  const write = ctx.state.saveQuantityExecution(before, '1', today)
  ctx.auth.user = { id: 'B' }
  await flush()
  gate.resolve()
  assert.equal(await write, false)
  assert.equal(ctx.state.quantityAcknowledged.value, null)
  assert.deepEqual(ctx.state.quantityAttempts.value, [])
  ctx.auth.user = { id: 'A' }
  await flush()
  assert.equal(await ctx.state.retryQuantityAttempt(ctx.state.quantityAttempts.value[0].id), true)
  assert.equal(await ctx.state.saveQuantityExecution(before, '2', today), false)
  assert.match(ctx.state.error.value, /Дані змінилися/)
  assert.equal(ctx.state.items.value[0].result_total, '1')
  assert.equal(ctx.state.quantityAttempts.value.length, 0)
  ctx.stop()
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
  assert.deepEqual(saves[0], [item, '0', past, undefined])
  assert.deepEqual(events[0], ['close'])

  props.entry = { id: 'record', logical_day: past, result_amount: '1' }
  props.removing = true
  const remove = await mount()
  t.after(remove.unmount)
  assert.deepEqual(removals, [])
  await remove.state.submit()
  assert.deepEqual(removals[0], [item, 'record'])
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

test('Settings changes only the owner-scoped presentation preference', async t => {
  const calls = []
  const auth = reactive({ user: { id: 'A' } })
  const client = {
    from: table => ({ select: column => ({ eq: (key, value) => ({ maybeSingle: async () => {
      calls.push([table, column, key, value])
      return { data: null }
    } }) }) }),
    rpc: async (...args) => { calls.push(args); return { data: 'applied' } },
  }
  const view = await mountSfc('../src/views/SettingsView.vue', auth, ['mode', 'selected', 'save', 'saved'],
    { getSupabase: () => client, plannerQuantityEnabled: true })
  t.after(view.unmount)
  await flush()
  assert.equal(view.state.mode.value, 'simple')
  view.state.selected.value = 'detailed'
  await view.state.save()
  assert.deepEqual(calls[1], ['planner_set_quantity_history_mode', { p_account: 'A', p_mode: 'detailed' }])
  assert.equal(view.state.saved.value, true)
})
