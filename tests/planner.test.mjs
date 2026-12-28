import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compile, createSSRApp, effectScope, h, reactive, ref, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { createClient } from '@supabase/supabase-js'
import { IDBFactory } from 'fake-indexeddb'
import { createCommandJournal, indexedCommandStore } from '../src/lib/command-journal.js'
import { usePlanner } from '../src/composables/usePlanner.js'
import { completionChoices, createDraftFingerprint, createPlannerRepository, duplicateTaskDraft, formatCalendarDay, isCalendarDay, planLocked, stepCalendarDay } from '../src/lib/planner.js'
import { plannerTextError, taskTitleRules, unitLabelRules } from '../src/lib/planner-text.js'
import { plannerTextView } from '../src/lib/planner-text-input.js'
import { deferred, flush, mountSfc, mountView } from './auth-test-utils.mjs'
import { memoryStorage, plannerDatabase } from './planner-test-utils.mjs'

const dateSource = await readFile(new URL('../src/components/PlannerTaskDate.vue', import.meta.url), 'utf8')
const dateRender = compile(parse(dateSource).descriptor.template.content)
const cardSource = await readFile(new URL('../src/components/PlannerTaskCard.vue', import.meta.url), 'utf8')

async function dateEditor(props) {
  return mountSfc('../src/components/PlannerTaskDate.vue', {}, ['editing', 'day', 'begin', 'save'], {
    defineProps: () => props, isCalendarDay,
  })
}

// SSR rendering runs the real date-picker template with its initial state.
const PlannerTaskDate = {
  props: ['occurrenceId', 'plannedDay', 'disabled', 'saveDate', 'readOnly'],
  setup: () => ({ editing: false, day: '', begin() {}, save() {} }),
  components: { FormField: () => h('input') },
  render: dateRender,
}

const PlannerTaskCard = {
  props: ['item', 'disabled', 'assign', 'rename', 'duplicationBlocked', 'quantity', 'history'],
  emits: ['toggle', 'repair', 'archive', 'restore', 'duplicate', 'delete'],
  setup: props => ({ editing: null, title: '', formatCalendarDay, isCalendarDay, toggle() {}, startRename() {}, emit() {},
    locked: planLocked(props.item), completed: planLocked(props.item) || Boolean(props.item.execution),
    mayDelete: !planLocked(props.item) && !props.item.protected_history }),
  components: { PlannerTaskDate, PlannerQuantityPanel: () => h('div'), PlannerBooleanHistory: () => h('div') },
  render: compile(parse(cardSource).descriptor.template.content),
}

const databases = new WeakMap()
function journalFor(storage) {
  if (!databases.has(storage)) databases.set(storage, new IDBFactory())
  return createCommandJournal({ store: indexedCommandStore({ indexedDB: databases.get(storage) }) })
}

async function idle(state) {
  if (!state.busy.value && !state.journalChecking.value) return
  await new Promise(resolve => {
    const stop = watch([state.busy, state.journalChecking], ([busy, checking]) => {
      if (!busy && !checking) { stop(); resolve() }
    })
  })
}

async function page(db, storage = memoryStorage(), auth = reactive({ user: { id: 'A' } }), options = {}) {
  const scope = effectScope()
  const journal = options.journal ?? journalFor(storage)
  const state = scope.run(() => usePlanner({ auth, client: db.client, storage, ...options, journal }))
  await idle(state)
  return { state, storage, auth, stop: () => scope.stop() }
}

test('D4: invalid Boolean create and rename leave the journal and every RPC untouched', async t => {
  const db = plannerDatabase(), storage = memoryStorage(), journal = journalFor(storage)
  const { state, stop } = await page(db, storage, undefined, { journal })
  t.after(stop)
  const before = await journal.snapshot('A')
  const calls = db.calls.length
  const input = 'Нова\0 назва'
  state.title.value = input
  assert.equal(await state.create(), false)
  assert.match(state.error.value, /неприйнятний символ/)
  assert.equal(state.title.value, input)
  assert.deepEqual(await journal.snapshot('A'), before)
  assert.equal(db.calls.length, calls)
  state.title.value = 'Завдання 📚'
  assert.equal(await state.create(), true)
  const [item] = state.items.value
  const after = await journal.snapshot('A')
  const afterCalls = db.calls.length
  assert.equal(await state.rename(item, '\uD800'), false)
  assert.equal(await state.rename(item, 'я'.repeat(256)), false)
  assert.equal(db.calls.length, afterCalls, 'no write or load for reconciliation')
  assert.deepEqual(await journal.snapshot('A'), after)
  assert.equal(await state.rename(item, '  日本語 📚  '), true)
  assert.equal(db.rows.tasks[0].title, '日本語 📚')
})

test('D4: a legacy Boolean command above 255 repeats exactly, but its replacement is validated', async t => {
  const db = plannerDatabase(), storage = memoryStorage(), journal = journalFor(storage)
  const long = '📚'.repeat(256)
  const legacy = { id: crypto.randomUUID(), protocol: 1, title: long, day: '2026-11-29' }
  storage.setItem(`planner:pending:A:${legacy.id}`, JSON.stringify(legacy))
  const rpc = db.client.rpc
  const attempts = []
  db.client.rpc = async (name, args) => {
    if (args.p_action === 'create') {
      attempts.push(args)
      if (attempts.length === 1) throw new Error('missing response')
      if (attempts.length === 2) return { data: 'week_closed' }
    }
    return rpc(name, args)
  }
  const { state, stop } = await page(db, storage, undefined, { journal })
  t.after(stop)
  assert.equal(await state.create(), false)
  assert.equal(await state.create(), false)
  assert.deepEqual(attempts[1], attempts[0])
  assert.equal(attempts[1].p_task_id, legacy.id)
  assert.equal(attempts[1].p_title, long)
  const before = await journal.snapshot('A')
  const calls = db.calls.length
  assert.equal(await state.create('2026-12-01'), false)
  assert.match(state.error.value, /255/)
  assert.deepEqual(await journal.snapshot('A'), before)
  assert.equal(attempts.length, 2)
  assert.equal(db.calls.length, calls)
})

test('Boolean closed-week create preserves exact retries until proved and admits just one correction', async () => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const originalRpc = db.client.rpc
  const attempts = []
  let giveResponse = false
  const journal = createCommandJournal({ store: indexedCommandStore({ indexedDB: new IDBFactory() }) })
  db.client.rpc = async (name, args) => {
    if (name === 'planner_mutate' && args.p_action === 'create') {
      attempts.push(args)
      if (args.p_day === '2026-11-29') return giveResponse
        ? Promise.resolve({ data: 'week_closed' }) : Promise.reject(new Error('missing response'))
    }
    const response = await originalRpc(name, args)
    if (name === 'planner_load') response.data.oldest_open_week = '2026-11-30'
    return response
  }
  const options = { journal }
  const first = await page(db, storage, undefined, options)
  first.state.title.value = 'Введення не втрачено'
  assert.equal(await first.state.create('2026-11-29'), false)
  assert.equal(first.state.pending.value.rejected, undefined)
  first.stop()
  const a = await page(db, storage, undefined, options)
  giveResponse = true
  assert.equal(await a.state.create('2026-12-02'), false)
  assert.deepEqual(attempts[1], attempts[0])
  assert.equal(a.state.pending.value.rejected, 'week_closed')
  const b = await page(db, storage, undefined, options)
  assert.equal(b.state.pending.value.title, 'Введення не втрачено')
  assert.equal(await a.state.create('2026-11-29'), false)
  const stale = { ...a.state.pending.value }
  assert.deepEqual(await Promise.all([a.state.create('2026-12-02'), b.state.create('2026-12-03')]), [true, false])
  assert.equal(attempts.length, 3)
  assert.notEqual(attempts[2].p_task_id, attempts[0].p_task_id)
  assert.equal(attempts[2].p_day, '2026-12-02')
  assert.equal(db.rows.tasks.length, 1)
  assert.ok((await journal.snapshot('A')).ids.includes(stale.id))
  storage.setItem(`planner:pending:A:${stale.id}`, JSON.stringify(stale))
  await a.state.reload()
  assert.equal(a.state.pending.value, null)
  assert.equal(attempts.length, 3)
  a.stop()
  b.stop()
})

test('ordinary Boolean consumed proof survives reload and competing recovery and discard share one transaction boundary', async () => {
  const db = plannerDatabase(), storage = memoryStorage(), indexedDB = new IDBFactory()
  const load = db.client.rpc
  db.client.rpc = async (name, args) => {
    const result = await load(name, args)
    if (name === 'planner_load' && result.data) result.data.oldest_open_week = '2026-11-30'
    return result
  }
  const mount = () => page(db, storage, undefined, {
    journal: createCommandJournal({ store: indexedCommandStore({ indexedDB }) }),
  })
  const initial = await mount()
  initial.state.title.value = 'Звичайна чернетка'
  db.fail('create', true)
  db.fail('load')
  assert.equal(await initial.state.create('2026-12-02'), false)
  const dead = { ...initial.state.pending.value }
  assert.equal(initial.state.draftNeedsRecovery.value, false)
  assert.equal((await db.client.rpc('planner_mutate', {
    p_account: 'A', p_action: 'delete', p_task_id: dead.id, p_version: '0',
  })).data, 'applied')
  initial.stop()
  const replay = await mount()
  db.fail('create') // An HTTP failure is not proof, even now that the task is gone.
  assert.equal(await replay.state.create(), false)
  assert.equal(replay.state.draftNeedsRecovery.value, false)
  assert.equal(await replay.state.create(), false)
  assert.equal(replay.state.draftNeedsRecovery.value, true)
  replay.stop()
  const a = await mount(), b = await mount()
  for (const p of [a.state, b.state]) {
    assert.equal(p.draftNeedsRecovery.value, true)
    assert.deepEqual([p.pending.value.id, p.pending.value.title, p.pending.value.day], [dead.id, dead.title, dead.day])
  }
  const before = db.calls.filter(call => call.action === 'create').length
  assert.equal(await b.state.create(), false)
  const [recovered, discarded] = await Promise.all([a.state.recoverDraft(), b.state.discardDraft(dead.id)])
  assert.notEqual(recovered, discarded)
  const calls = db.calls.filter(call => call.action === 'create')
  assert.equal(calls.length, before + Number(recovered))
  if (recovered) {
    assert.notEqual(calls.at(-1).args.p_task_id, dead.id)
    assert.deepEqual([calls.at(-1).args.p_title, calls.at(-1).args.p_day], [dead.title, dead.day])
  }
  storage.setItem(`planner:pending:A:${dead.id}`, JSON.stringify(dead))
  const fresh = await mount()
  assert.equal(fresh.state.pending.value, null)
  for (const tab of [a, b, fresh]) tab.stop()
})

test('Boolean import and recovery never write to or delete legacy localStorage', async () => {
  const db = plannerDatabase(), storage = memoryStorage(), indexedDB = new IDBFactory()
  const originalRpc = db.client.rpc
  db.client.rpc = async (name, args) => {
    const result = await originalRpc(name, args)
    if (name === 'planner_load') result.data.oldest_open_week = '2026-11-30'
    return result
  }
  const draft = { id: crypto.randomUUID(), protocol: 1, title: 'Збережена назва', day: null }
  db.receipts.add(draft.id)
  storage.setItem(`planner:pending:A:${draft.id}`, JSON.stringify(draft))
  const prior = storage.getItem(`planner:pending:A:${draft.id}`)
  const attempted = []
  storage.setItem = (...args) => { attempted.push(args); throw new Error('quota') }
  storage.removeItem = (...args) => { attempted.push(args); throw new Error('quota') }
  const mount = () => page(db, storage, undefined, {
    journal: createCommandJournal({ store: indexedCommandStore({ indexedDB }) }),
  })
  const first = await mount()
  assert.equal(await first.state.create(), false)
  assert.equal(first.state.draftNeedsRecovery.value, true)
  assert.equal(storage.getItem(`planner:pending:A:consumed:${draft.id}`), null)
  first.stop()
  const fresh = await mount()
  assert.equal(fresh.state.draftNeedsRecovery.value, true)
  assert.deepEqual([fresh.state.pending.value.title, fresh.state.pending.value.day], [draft.title, null])
  assert.equal(await fresh.state.discardDraft(draft.id), true)
  assert.equal(fresh.state.pending.value, null)
  assert.equal(storage.getItem(`planner:pending:A:${draft.id}`), prior)
  assert.deepEqual(attempted, [])
  assert.equal(db.calls.filter(call => call.action === 'create').length, 1)
  fresh.stop()
})

test('late Boolean recovery proof after an account switch is durable only for the dispatch owner', async t => {
  const db = plannerDatabase(), storage = memoryStorage()
  const auth = reactive({ user: { id: 'A' } })
  const { state, stop } = await page(db, storage, auth)
  t.after(stop)
  const rpc = db.client.rpc
  const responding = deferred(), reply = deferred()
  db.client.rpc = async (name, args) => {
    if (name === 'planner_mutate' && args.p_action === 'create' && args.p_account === 'A') {
      responding.resolve(args)
      await reply.promise
      return { data: 'creation_consumed' }
    }
    return rpc(name, args)
  }
  state.title.value = 'Тільки акаунт A'
  const creation = state.create('2026-12-03')
  const sent = await responding.promise
  auth.user = { id: 'B' }
  await idle(state)
  state.title.value = 'Нове введення в B'
  reply.resolve()
  assert.equal(await creation, false)
  assert.equal(state.pending.value, null)
  assert.equal(state.title.value, 'Нове введення в B')
  assert.deepEqual(await journalFor(storage).list('B'), [])
  auth.user = { id: 'A' }
  await idle(state)
  assert.equal(state.pending.value.id, sent.p_task_id)
  assert.equal(state.pending.value.title, 'Тільки акаунт A')
  assert.equal(state.pending.value.day, '2026-12-03')
  assert.equal(state.draftNeedsRecovery.value, true)
})

test('create undated → assign → selected day → complete → remount preserves date and completion', async () => {
  const db = plannerDatabase()
  db.rows.user_settings.push({ user_id: 'A', time_zone: 'Europe/Kyiv', logical_day_start: '04:00:00' })
  db.setLogicalDay('2026-12-01')
  const first = await page(db)
  const p = first.state
  assert.equal(p.ready.value, true)
  assert.equal(p.selectedDay.value, '2026-12-01')
  p.title.value = '  Прочитати розділ  '
  await p.create()
  assert.equal(db.rows.tasks.length, 1)
  assert.equal(db.rows.tasks[0].title, 'Прочитати розділ')
  assert.equal(db.rows.task_occurrences.length, 1)
  assert.equal(p.undated.value.length, 1)
  assert.equal(p.undated.value[0].occurrence.planned_day, null)
  p.selectedDay.value = '2026-12-03'
  await p.assign(p.undated.value[0], p.selectedDay.value)
  assert.equal(p.undated.value.length, 0)
  assert.equal(p.selected.value.length, 1)
  assert.equal(db.rows.task_occurrences[0].original_day, '2026-12-03')
  await p.complete(p.selected.value[0])
  assert.equal(db.rows.task_executions.length, 0)
  assert.equal(p.completion.value.plannedOption, null)
  await p.complete(p.completion.value.item, p.completion.value.today)
  assert.equal(p.selected.value[0].execution.performed_at, '2026-12-02T00:30:00.000Z')
  assert.equal(p.selected.value[0].execution.logical_day, '2026-12-01')
  await p.complete(p.selected.value[0])
  assert.equal(db.rows.task_executions.length, 1)
  first.stop()
  const second = await page(db, first.storage)
  second.state.selectedDay.value = '2026-12-03'
  assert.equal(second.state.selected.value.length, 1)
  assert.equal(second.state.selected.value[0].occurrence.planned_day, '2026-12-03')
  assert.equal(second.state.selected.value[0].execution.result_amount, 1)
  assert.equal(second.state.selected.value[0].execution.logical_day, '2026-12-01')
  second.stop()
})

for (const afterCommit of [false, true]) {
  test(`atomic creation reconciles failure (committed=${afterCommit}), including after remount`, async () => {
    const db = plannerDatabase()
    const first = await page(db)
    db.fail('create', afterCommit)
    first.state.title.value = 'Не дублювати'
    await first.state.create()
    assert.equal(db.rows.tasks.length, Number(afterCommit))
    assert.equal(Boolean(first.state.pending.value), !afterCommit)
    const id = db.calls.find(call => call.action === 'create').args.p_task_id
    first.stop()
    const next = await page(db, first.storage)
    if (!afterCommit) {
      assert.equal(next.state.pending.value.title, 'Не дублювати')
      await next.state.create()
    } else assert.equal(next.state.pending.value, null)
    assert.equal(db.rows.tasks.length, 1)
    assert.equal(db.rows.tasks[0].id, id)
    assert.equal(db.rows.task_occurrences.length, 1)
    assert.equal(next.state.undated.value.length, 1)
    next.stop()
  })
}

test('lost task response and double submit reuse the persisted draft ID', async () => {
  const db = plannerDatabase()
  const p = await page(db)
  db.fail('create', true)
  p.state.title.value = 'Одне завдання'
  await Promise.all([p.state.create(), p.state.create()])
  assert.equal(db.rows.tasks.length, 1)
  assert.equal(db.rows.task_occurrences.length, 1)
  assert.equal(db.calls.filter(call => call.action === 'create').length, 1)
  p.stop()
})

test('dated creation keeps the original draft after a failed occurrence and restores it on remount', async () => {
  const db = plannerDatabase()
  const first = await page(db)
  db.fail('create')
  first.state.title.value = 'На запланований день'
  assert.equal(await first.state.create('2026-12-03'), false)
  const draft = { ...first.state.pending.value }
  assert.equal(draft.day, '2026-12-03')
  first.stop()

  const next = await page(db, first.storage)
  assert.deepEqual(next.state.pending.value, draft)
  assert.equal(await next.state.create('2026-12-05'), true, 'Retry uses the original date')
  assert.equal(next.state.selectedDay.value, '2026-12-02')
  assert.equal(next.state.undated.value.length, 0)
  next.state.selectedDay.value = draft.day
  assert.equal(next.state.selected.value[0].id, draft.id)
  assert.equal(db.rows.task_occurrences[0].original_day, draft.day)
  assert.equal(db.rows.tasks.length, 1)
  assert.equal(db.rows.task_occurrences.length, 1)
  next.stop()
})

test('confirmed creation with failed refresh blocks writes until reload; replay preserves a moved date', async () => {
  const db = plannerDatabase()
  const p = await page(db)
  db.fail('load')
  p.state.title.value = 'Уже записано'
  assert.equal(await p.state.create('2026-12-03'), true)
  assert.equal(p.state.needsReload.value, true)
  assert.match(p.state.error.value, /Завдання створено/)
  assert.equal(await p.state.create(), false)
  const repo = createPlannerRepository(db.client, 'A')
  const [item] = (await repo.load()).items
  await repo.assign(item, '2026-12-04')
  assert.equal(await repo.create({ id: item.id, title: 'Не перезаписати', day: '2026-12-03' }), 'unchanged')
  await p.state.reload()
  assert.equal(p.state.pending.value, null)
  assert.equal(db.rows.tasks.length, 1)
  assert.equal(db.rows.task_occurrences.length, 1)
  assert.equal(db.rows.task_occurrences[0].planned_day, '2026-12-04')
  assert.equal(db.rows.task_occurrences[0].original_day, '2026-12-03')
  p.stop()
})

test('dialog resets on open, blocks advanced settings and preserves input when save fails', async () => {
  let success = false
  let recoveries = 0
  const managed = []
  const submissions = []
  const props = reactive({
    ready: true, busy: false, pending: null,
    createTask: async (day, _quantity, intent) => { submissions.push({ title: intent.title, day }); return success },
    recoverDraft: async () => { recoveries += 1; return true },
    postponeDraft: () => { managed.push('postpone'); return true },
    discardDraft: id => { managed.push(id); return true },
  })
  const { state, unmount } = await mountSfc('../src/components/PlannerCreateTaskDialog.vue', {}, [
    'dialog', 'advanced', 'day', 'days', 'executionType', 'minimum', 'maximum',
    'open', 'submit', 'returnToOnce', 'managePending', 'title', 'draftMoved', 'titleError',
  ], { defineProps: () => props, defineExpose() {}, createDraftFingerprint, plannerTextView, plannerTextError, taskTitleRules, unitLabelRules })
  const { title } = state
  title.value = 'Previous draft'
  state.dialog.value = { open: false, showModal() { this.open = true }, close() { this.open = false } }
  state.advanced.value = { open: true }
  state.day.value = '2026-12-02'
  await state.open()
  assert.equal(state.dialog.value.open, true)
  assert.equal(state.advanced.value.open, false)
  assert.equal(state.day.value, '')
  assert.equal(title.value, '')
  assert.equal(state.executionType.value, 'binary')

  title.value = 'Нова чернетка'
  state.day.value = '2026-12-04'
  state.days.value = ['Середа', 'П’ятниця']
  await state.submit()
  await state.returnToOnce()
  assert.deepEqual(state.days.value, [])
  state.executionType.value = 'quantity'
  await state.submit()
  state.minimum.value = '2'
  state.maximum.value = '5'
  state.executionType.value = 'duration'
  await state.submit()
  assert.equal(state.minimum.value, '')
  assert.equal(state.maximum.value, '')
  state.minimum.value = '10'
  state.maximum.value = '20'
  assert.equal(submissions.length, 0)
  await state.returnToOnce()
  assert.equal(state.executionType.value, 'binary')
  assert.equal(state.minimum.value, '')
  assert.equal(state.maximum.value, '')
  await state.submit()
  assert.deepEqual(submissions, [{ title: 'Нова чернетка', day: '2026-12-04' }])
  assert.equal(state.dialog.value.open, true)
  assert.equal(state.day.value, '2026-12-04')
  assert.equal(title.value, 'Нова чернетка')
  success = true
  await state.submit()
  assert.equal(state.dialog.value.open, false)
  await state.open()
  title.value = 'Без дати'
  await state.submit()
  assert.deepEqual(submissions.at(-1), { title: 'Без дати', day: '' })
  assert.equal(state.dialog.value.open, false)
  await state.open(duplicateTaskDraft({ title: 'Оригінал', occurrence: { planned_day: '2026-12-04' } }))
  assert.equal(title.value, 'Оригінал (копія)')
  assert.equal(state.day.value, '')
  assert.equal(submissions.length, 3, 'Opening a duplicate does not write')
  props.pending = { id: 'legacy', title: 'Legacy', day: null }
  props.draftNeedsRecovery = true
  assert.equal(recoveries, 0)
  await state.submit()
  assert.equal(recoveries, 0, 'a form for a fresh draft must not pick up foreign recovery')
  assert.equal(state.draftMoved.value, true)
  assert.equal(title.value, 'Оригінал (копія)')
  assert.equal(state.dialog.value.open, true)
  state.dialog.value.close()
  await state.open()
  await state.submit()
  assert.equal(recoveries, 1)
  assert.equal(submissions.length, 3, 'Manual recovery must not use the ordinary retry')
  await state.open()
  state.managePending('postpone')
  assert.equal(state.dialog.value.open, false)
  await state.open()
  state.managePending('discard')
  assert.equal(state.dialog.value.open, false)
  assert.deepEqual(managed, ['postpone', 'legacy'])
  props.pending = null
  props.draftNeedsRecovery = false
  const original = { title: `${'📚'.repeat(127)}\n${'📚'.repeat(127)}` }
  await state.open(duplicateTaskDraft(original))
  assert.equal(title.value, `${original.title} (копія)`)
  assert.equal([...title.value].length, 263)
  assert.match(state.titleError.value, /255/)
  await state.submit()
  assert.equal(submissions.length, 3)
  assert.equal(title.value, `${original.title} (копія)`)
  title.value = 'Дублікат\n📚'
  await state.submit()
  assert.equal(submissions.at(-1).title, 'Дублікат\n📚')
  assert.equal([...original.title].length, 255)
  unmount()
})

test('the optional calendar date can be selected and cleared independently', async (t) => {
  const day = ref('')
  const { state, unmount } = await mountSfc('../src/components/PlannerCalendarButton.vue', {}, [
    'trigger', 'select', 'clear',
  ], { defineModel: () => day, defineProps: () => ({ clearable: true }), isCalendarDay })
  t.after(unmount)
  let focused = false
  state.trigger.value = { focus() { focused = true } }

  state.select({ target: { value: '2026-12-04' } })
  assert.equal(day.value, '2026-12-04')
  state.clear()
  assert.equal(day.value, '')
  assert.equal(focused, true)
})

test('orphan task can be repaired without the original browser draft', async () => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await repo.create({ id: 'orphan', title: 'Відновити' })
  db.rows.task_occurrences.length = 0
  const p = await page(db)
  assert.equal(p.state.undated.value[0].occurrence, null)
  await p.state.repair(p.state.undated.value[0])
  assert.ok(p.state.undated.value[0].occurrence)
  assert.equal(db.rows.tasks.length, 1)
  p.stop()
})

test('lost completion response is safe to retry and preserves its original timestamp/day', async () => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await repo.create({ id: 'task', title: 'Finish' })
  const { items } = await repo.load()
  db.setClock('2026-12-02T10:00:00.000Z')
  db.fail('complete', true)
  await assert.rejects(repo.complete(items[0], 'stable-attempt'))
  const [completed] = (await repo.load()).items
  assert.equal(await repo.archive(completed), 'applied')
  const [archived] = (await repo.load()).items
  db.setClock('2026-12-03T10:00:00.000Z')
  assert.equal(await repo.complete(items[0], 'stable-attempt'), 'unchanged')
  assert.equal(await repo.complete(archived, 'different-attempt'), 'conflict')
  assert.equal((await repo.load()).items[0].planner_version, archived.planner_version)
  assert.equal(db.rows.task_executions.length, 1)
  assert.equal(db.rows.task_executions[0].performed_at, '2026-12-02T10:00:00.000Z')
  assert.equal(db.rows.task_executions[0].logical_day, '2026-12-02')
})

test('assignment failure is not shown optimistically; first original day survives rescheduling', async () => {
  const db = plannerDatabase()
  const p = await page(db)
  p.state.title.value = 'Plan'
  await p.state.create()
  db.fail('assign')
  await p.state.assign(p.state.undated.value[0], '2026-12-04')
  assert.equal(p.state.undated.value.length, 1)
  assert.ok(p.state.error.value)
  const repo = createPlannerRepository(db.client, 'A')
  await repo.assign(p.state.undated.value[0], '2026-12-04')
  await repo.assign((await repo.load()).items[0], '2026-12-05')
  await repo.assign((await repo.load()).items[0], '')
  assert.equal(db.rows.task_occurrences[0].planned_day, null)
  await repo.assign((await repo.load()).items[0], '2026-12-05')
  assert.equal(db.rows.task_occurrences[0].original_day, '2026-12-04')
  assert.equal(db.rows.task_occurrences[0].planned_day, '2026-12-05')
  p.stop()
})

test('completion uses the server day even when it changed after load', async () => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await repo.create({ id: 'task', title: 'Settings' })
  const { items, settings } = await repo.load()
  assert.equal(settings.time_zone, 'UTC')
  db.setClock('2026-12-02T10:00:00.000Z')
  db.setLogicalDay('2026-12-01')
  await repo.complete(items[0], 'attempt')
  assert.equal(db.rows.task_executions[0].logical_day, '2026-12-01')
})

test('account change ignores stale loads and hides previous account data', async () => {
  const db = plannerDatabase()
  await createPlannerRepository(db.client, 'A').create({ id: 'secret', title: 'Private' })
  const p = await page(db)
  const wait = deferred()
  db.hold('load', wait.promise)
  const loading = p.state.reload()
  p.auth.user = { id: 'B' }
  await flush()
  assert.equal(p.state.items.value.length, 0)
  wait.resolve()
  await loading
  assert.equal(p.state.items.value.length, 0)
  p.stop()
})

test('blank title, invalid dates and storage failures never write tasks', async () => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await assert.rejects(repo.create({ id: 'empty', title: '  ' }))
  await assert.rejects(repo.create({ id: 'invalid-date', title: 'Invalid', day: '2026-02-30' }))
  for (const value of ['2026-02-30', '2026-13-02', '0000-01-01', 'bad']) {
    assert.equal(isCalendarDay(value), false)
    assert.throws(() => repo.assign({ id: 'missing' }, value))
  }
  assert.equal(isCalendarDay('2028-02-29'), true)
  const journal = createCommandJournal({ store: indexedCommandStore({ indexedDB: undefined }) })
  const p = await page(db, memoryStorage(), undefined, { journal })
  p.state.title.value = 'Do not send'
  await p.state.create()
  assert.equal(db.rows.tasks.length, 0)
  assert.match(p.state.error.value, /журнал/)
  assert.equal(p.state.title.value, 'Do not send')
  const item = await repo.create({ id: 'fixture', title: 'Still editable' })
  assert.equal(item, 'applied')
  await p.state.reload()
  assert.equal(await p.state.rename(p.state.items.value[0], 'Still available'), true)
  p.stop()
})

test('Historical Boolean correction ignores create import failure but cannot bypass its own durable admission', async t => {
  const db = plannerDatabase(), storage = memoryStorage()
  const id = crypto.randomUUID()
  await createPlannerRepository(db.client, 'A').create({ id, title: 'History' })
  storage.setItem('planner:pending:A', JSON.stringify({ id: crypto.randomUUID(), protocol: 1, title: 'Legacy create' }))
  const durable = journalFor(storage)
  const correctionWrites = []
  const historyReads = []
  const original = db.client.rpc
  db.client.rpc = async (name, args) => {
    if (name === 'planner_execution_history') { historyReads.push(args); return { data: { status: 'ok', rows: [] } } }
    if (name === 'planner_mutate_v2') {
      correctionWrites.push(args)
      const [row] = await durable.list('A')
      assert.equal(row.command.id, args.p_request_id)
      assert.equal(row.command.version, args.p_version)
      assert.deepEqual(row.command.payload, args.p_payload)
      assert.equal(row.flights.length, 1)
      return { data: 'applied' }
    }
    const result = await original(name, args)
    if (name === 'planner_load') result.data.oldest_open_week = '2026-11-30'
    return result
  }
  const payload = { execution_id: crypto.randomUUID(), change_kind: 'amount', amount: '0', reason: 'Wrong mark' }
  const ready = await page(db, storage, undefined, { enableQuantity: false, journal: {
    ...durable, importLegacyBoolean: async () => { throw new Error('Create import failure') },
  } })
  t.after(ready.stop)
  assert.equal(await ready.state.correctExecution(ready.state.items.value[0], payload), true)
  const unavailable = await page(db, storage, undefined, { enableQuantity: false,
    journal: createCommandJournal({ store: indexedCommandStore({ indexedDB: undefined }) }) })
  t.after(unavailable.stop)
  const item = unavailable.state.items.value[0]
  assert.equal((await unavailable.state.readQuantityHistory(item)).status, 'ok')
  assert.equal(historyReads.length, 1)
  assert.equal(await unavailable.state.correctExecution(item, payload, () => assert.fail('not admitted')), false)
  assert.match(unavailable.state.error.value, /для безпечного повтору потрібен IndexedDB/)
  assert.equal(correctionWrites.length, 1)
  assert.equal(await unavailable.state.rename(item, 'Still editable'), true)
})

test('day navigation uses calendar arithmetic across month, year, leap and DST boundaries', () => {
  assert.equal(stepCalendarDay('2026-12-01', -1), '2026-11-30')
  assert.equal(stepCalendarDay('2026-11-30', 1), '2026-12-01')
  assert.equal(stepCalendarDay('2026-12-31', 1), '2027-01-01')
  assert.equal(stepCalendarDay('2028-03-01', -1), '2028-02-29')
  assert.equal(stepCalendarDay('2026-03-29', 1), '2026-03-30')
  assert.equal(formatCalendarDay('2026-12-02'), 'Середа, 2 грудня')
})

test('calendar endpoints are supported and historical out-of-range dates render without throwing', () => {
  for (const edge of ['0001-01-01', '9999-12-31']) {
    assert.ok(isCalendarDay(edge))
    assert.ok(formatCalendarDay(edge, true).endsWith(edge.slice(0, 4)))
  }
  assert.equal(stepCalendarDay('0001-01-01', -1), '0001-01-01')
  assert.equal(stepCalendarDay('9999-12-31', 1), '9999-12-31')
  for (const legacy of ['4713-01-01 BC', '10000-01-01']) {
    assert.equal(isCalendarDay(legacy), false)
    assert.equal(formatCalendarDay(legacy, true), legacy)
    assert.equal(completionChoices(legacy, '2026-12-02').plannedOption, null)
  }
})

test('actual PlannerView script/template renders selected task and persisted checkbox after remount', async () => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const source = await readFile(new URL('../src/views/PlannerView.vue', import.meta.url), 'utf8')
  const render = compile(parse(source).descriptor.template.content)
  async function mount() {
    const view = await mountView('PlannerView', reactive({ user: { id: 'A' } }), [
      'auth', 'selectedDay', 'undated', 'selected', 'archived', 'error', 'busy', 'ready', 'pending', 'needsReload',
        'draftNeedsRecovery', 'postponedDrafts', 'postponeDraft', 'resumeDraft', 'discardDraft', 'draftChecks', 'draftConflicts', 'verifyDraft',
        'journalEntries', 'reconciliationCandidate', 'checkDraft', 'confirmDraft',
      'reload', 'create', 'recoverDraft', 'repair', 'assign', 'rename', 'archive', 'restore',
      'remove', 'complete', 'cancelCompletion',
      'completion', 'handleCompletion', 'moveDay', 'formatCalendarDay', 'blocked', 'createDialog',
      'deleteDialog', 'deleteTarget', 'showArchive', 'duplicate', 'askDelete', 'cancelDelete', 'confirmDelete',
      'quantityAvailable', 'quantityAttempts', 'quantityNotice', 'staleAttemptHistory', 'quantity', 'configItem', 'configure', 'review',
       'oldestOpenWeek', 'history', 'canSendAttempt', 'journalChecking', 'journalAccess',
    ], {
       plannerTransport: undefined,
        usePlanner: options => usePlanner({ ...options, client: db.client, storage, journal: journalFor(storage) }),
      stepCalendarDay,
      formatCalendarDay,
      duplicateTaskDraft,
    })
    await idle(view.state)
    return {
      ...view,
      html: () => renderToString(createSSRApp({
        render,
        setup: () => view.state,
        components: {
          AuthAlert: props => h('p', props.message),
          AppSpinner: () => h('span'),
          PlannerCreateTaskDialog: () => h('button'),
          PlannerCompletionDialog: () => h('div', 'Вибір фактичного дня'),
          PlannerQuantityConfigDialog: () => h('div'),
           PlannerQuantityAttemptDialog: () => h('div'),
           PlannerJournalNotice: () => h('div'),
          PlannerCalendarButton: (_, { slots }) => h('button', slots.default()),
          PlannerTaskCard,
        },
      })),
    }
  }
  let view = await mount()
  await view.state.create('', null, { accountId: 'A', id: null, quantity: false, mode: 'new', title: 'UI persistence' })
  view.state.selectedDay.value = '2026-12-02'
  await view.state.assign(view.state.undated.value[0], '2026-12-02')
  let html = await view.html()
  assert.match(html, /Без дати/)
  assert.match(html, /Обраний день/)
  assert.match(html, /UI persistence/)
  assert.doesNotMatch(html, /type="checkbox"[^>]*checked/)
  db.fail('complete')
  await view.state.handleCompletion(view.state.selected.value[0])
  assert.doesNotMatch(await view.html(), /type="checkbox"[^>]*checked/)
  await view.state.handleCompletion(view.state.selected.value[0])
  assert.match(await view.html(), /type="checkbox"[^>]*checked/)
  assert.doesNotMatch(await view.html(), />\s*Перенести\s*</)
  view.unmount()
  view = await mount()
  view.state.selectedDay.value = '2026-12-02'
  html = await view.html()
  assert.match(html, /UI persistence/)
  assert.match(html, /type="checkbox"[^>]*checked/)
  assert.match(html, /Виконано/)
  const item = view.state.selected.value[0]
  const native = { open: false, showModal() { this.open = true }, close() { this.open = false } }
  view.state.deleteDialog.value = native
  view.state.askDelete(item)
  assert.equal(native.open, true)
  assert.equal(db.calls.filter(call => call.action === 'delete').length, 0)
  view.state.cancelDelete()
  assert.equal(native.open, false)
  assert.equal(db.rows.tasks.length, 1)
  view.state.askDelete(item)
  await view.state.confirmDelete()
  assert.equal(native.open, false)
  assert.equal(db.rows.tasks.length, 0)
  view.unmount()
})

test('real Supabase SDK sends authenticated, owner-scoped RPCs with a version and execution ID', async () => {
  const requests = []
  const client = createClient('https://planner.example', 'synthetic-publishable-key', {
    accessToken: async () => 'synthetic-account-token',
    global: {
      fetch: async (url, init) => {
        const headers = new Headers(init.headers)
        const body = init.body ? JSON.parse(init.body) : null
        requests.push({ url: new URL(url), method: init.method, headers, body })
        const response = body.p_action ? 'applied' : { logical_day: '2026-12-02', settings: {}, items: [] }
        return new Response(JSON.stringify(response), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      },
    },
  })
  const repo = createPlannerRepository(client, 'A')
  await repo.load()
  await repo.create({ id: 'task', title: 'SDK' })
  const item = { id: 'task', planner_version: '9007199254740993' }
  await repo.assign(item, '')
  await repo.complete(item, 'attempt', '2026-12-01')
  await repo.undo({ ...item, execution: { id: 'attempt' } })
  assert.deepEqual(requests.map(request => request.url.pathname), [
    '/rest/v1/rpc/planner_load', ...Array(4).fill('/rest/v1/rpc/planner_mutate'),
  ])
  for (const request of requests) {
    assert.equal(request.headers.get('authorization'), 'Bearer synthetic-account-token')
    assert.equal(request.body.p_account, 'A')
  }
  assert.equal(requests[1].body.p_task_id, 'task')
  assert.equal(requests[2].body.p_day, null)
  assert.equal(requests[2].body.p_version, item.planner_version)
  assert.equal(requests[3].body.p_day, '2026-12-01')
  assert.equal(requests[3].body.p_execution_id, requests[4].body.p_execution_id)
  assert.equal('performed_at' in requests[3].body, false)
})

test('two independent task date pickers update only their occurrence; reschedule beyond tomorrow and remount without duplicates', async () => {
  const db = plannerDatabase()
  const first = await page(db)
  const p = first.state
  for (const title of ['Перше завдання', 'Друге завдання']) {
    p.title.value = title
    await p.create()
  }
  const [a, b] = p.undated.value
  const bBefore = structuredClone(db.rows.task_occurrences.find(o => o.id === b.occurrence.id))
  const aId = a.occurrence.id
  p.selectedDay.value = '2026-12-02'
  const aEditor = await dateEditor(reactive({
    occurrenceId: aId, plannedDay: null, disabled: false,
    saveDate: day => p.assign(a, day),
  }))
  const bEditor = await dateEditor(reactive({
    occurrenceId: b.occurrence.id, plannedDay: null, disabled: false,
    saveDate: day => p.assign(b, day),
  }))
  aEditor.state.begin()
  bEditor.state.begin()
  assert.equal(aEditor.state.day.value, '', 'Undated picker must not borrow the viewing calendar')
  aEditor.state.day.value = '2026-12-03'
  assert.equal(bEditor.state.day.value, '')
  await aEditor.state.save()
  assert.equal(aEditor.state.editing.value, false)
  assert.equal(p.selectedDay.value, '2026-12-02', 'Saving a task date does not change the viewing calendar')
  assert.deepEqual(db.rows.task_occurrences.find(o => o.id === b.occurrence.id), bBefore)
  assert.equal(p.undated.value.length, 1)
  const writes = db.calls.filter(call => call.action !== 'load').length
  p.selectedDay.value = '2026-12-03'
  assert.equal(p.selected.value[0].id, a.id)
  assert.equal(db.calls.filter(call => call.action !== 'load').length, writes, 'Viewing a day must not write')
  const planned = p.selected.value[0]
  const aBeforeMove = structuredClone(db.rows.task_occurrences.find(o => o.id === aId))
  const moveEditor = await dateEditor(reactive({
    occurrenceId: aId, plannedDay: planned.occurrence.planned_day, disabled: false,
    saveDate: day => p.assign(planned, day),
  }))
  moveEditor.state.begin()
  assert.equal(moveEditor.state.day.value, '2026-12-03')
  moveEditor.state.day.value = '2026-12-10' // More than tomorrow relative to the fixed Dec 2 clock.
  await moveEditor.state.save()
  assert.equal(p.selected.value.length, 0)
  assert.equal(p.selectedDay.value, '2026-12-03')
  assert.deepEqual(db.rows.task_occurrences.find(o => o.id === aId), { ...aBeforeMove, planned_day: '2026-12-10' })
  assert.deepEqual(db.rows.task_occurrences.find(o => o.id === b.occurrence.id), bBefore)
  for (const editor of [aEditor, bEditor, moveEditor]) editor.unmount()
  first.stop()

  const reloaded = await page(db, first.storage)
  reloaded.state.selectedDay.value = '2026-12-10'
  assert.equal(reloaded.state.selected.value.length, 1)
  assert.equal(reloaded.state.selected.value[0].occurrence.id, aId)
  assert.equal(reloaded.state.selected.value[0].occurrence.original_day, '2026-12-03')
  assert.equal(db.rows.tasks.length, 2)
  assert.equal(db.rows.task_occurrences.length, 2)
  assert.equal(db.rows.task_occurrences.filter(o => o.task_id === a.id).length, 1)
  assert.equal(reloaded.state.undated.value[0].id, b.id)
  reloaded.stop()
})

test('date editor keeps failed edits open, resets to the persisted day on reopening and respects busy state', async () => {
  let calls = 0
  let success = false
  const props = reactive({
    occurrenceId: 'existing', plannedDay: '2026-12-04', disabled: false,
    saveDate: async () => { calls++; return success },
  })
  const editor = await dateEditor(props)
  editor.state.begin()
  assert.equal(editor.state.day.value, '2026-12-04')
  editor.state.day.value = '2026-12-15'
  await editor.state.save()
  assert.equal(editor.state.editing.value, true)
  props.disabled = true
  await editor.state.save()
  assert.equal(calls, 1)
  props.disabled = false
  success = true
  await editor.state.save()
  assert.equal(editor.state.editing.value, false)
  editor.state.begin()
  assert.equal(editor.state.day.value, '2026-12-04')
  editor.unmount()
})

test('date-picker templates expose task-level actions and an unrestricted date input, not a global assignment', async () => {
  const plannerSource = await readFile(new URL('../src/components/PlannerTaskCard.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(plannerSource, /assign\(item,\s*selectedDay\)/)
  assert.equal((plannerSource.match(/<PlannerTaskDate/g) ?? []).length, 1)
  for (const [plannedDay, label] of [[null, 'Призначити дату'], ['2026-12-03', 'Перенести']]) {
    const html = await renderToString(createSSRApp({
      render: () => h(PlannerTaskDate, { occurrenceId: 'id', plannedDay, disabled: false, saveDate() {} }),
    }))
    assert.ok(html.includes(label))
  }
  // The picker imposes no min/max restricting a move to today or tomorrow.
  assert.doesNotMatch(dateSource, /(?:\bmin|\bmax)=/)
})

test('undated and planned-today completion write immediately using the current logical day', async t => {
  const db = plannerDatabase()
  db.rows.user_settings.push({ user_id: 'A', time_zone: 'Europe/Kyiv', logical_day_start: '04:00:00' })
  db.setLogicalDay('2026-12-01')
  const { state: p, stop } = await page(db)
  t.after(stop)
  for (const plannedDay of ['', '2026-12-01']) {
    p.title.value = `Task ${plannedDay}`
    await p.create(plannedDay)
    const item = p.items.value.at(-1)
    const before = structuredClone(db.rows.task_occurrences.at(-1))
    assert.equal(await p.complete(item), true)
    assert.equal(p.completion.value, null)
    assert.equal(db.rows.task_executions.at(-1).logical_day, '2026-12-01')
    assert.equal(db.rows.task_executions.at(-1).performed_at, '2026-12-02T00:30:00.000Z')
    assert.deepEqual(db.rows.task_occurrences.at(-1), before)
  }
})

test('past planned day: cancel writes nothing; past planned or another day records no exact time', async t => {
  const db = plannerDatabase()
  const { state: p, stop } = await page(db)
  t.after(stop)
  p.title.value = 'Минуле завдання'
  await p.create('2026-11-29')
  const before = structuredClone(db.rows.task_occurrences[0])
  assert.equal(await p.complete(p.items.value[0]), false)
  assert.equal(p.completion.value.plannedOption, '2026-11-29')
  p.cancelCompletion()
  assert.equal(db.rows.task_executions.length, 0)
  await p.complete(p.items.value[0])
  assert.equal(await p.complete(p.completion.value.item, '2026-12-03'), false)
  assert.equal(db.rows.task_executions.length, 0)
  assert.equal(await p.complete(p.completion.value.item, p.completion.value.plannedOption), true)
  const first = db.rows.task_executions[0]
  assert.equal(first.logical_day, '2026-11-29')
  assert.equal(first.performed_at, null)
  assert.equal(first.created_at, '2026-12-02T00:30:00.000Z')
  assert.equal(await p.assign(p.items.value[0], ''), false)
  assert.equal(await p.undo(p.items.value[0]), true)
  await p.complete(p.items.value[0])
  assert.equal(await p.complete(p.completion.value.item, '2026-11-23'), true)
  assert.equal(db.rows.task_executions[0].logical_day, '2026-11-23')
  assert.notEqual(db.rows.task_executions[0].id, first.id)
  assert.deepEqual(db.rows.task_occurrences[0], before)
})

test('completion dialog validates other dates and only emits a write on confirmation', async t => {
  const props = reactive({ choice: { today: '2026-12-02', plannedOption: '2026-12-01' }, busy: false })
  const events = []
  const source = await readFile(new URL('../src/components/PlannerCompletionDialog.vue', import.meta.url), 'utf8')
  const view = await mountSfc('../src/components/PlannerCompletionDialog.vue', {}, ['option', 'another', 'submit', 'cancel'], {
    defineProps: () => props, defineEmits: () => (...args) => events.push(args), onMounted() {}, isCalendarDay,
  })
  t.after(view.unmount)
  const { option, another, submit, cancel } = view.state
  option.value = 'other'
  another.value = '2026-12-03'
  submit()
  assert.deepEqual(events, [])
  cancel()
  another.value = '2026-11-11'
  submit()
  option.value = 'planned'
  submit()
  props.busy = true
  submit()
  assert.deepEqual(events, [['cancel'], ['confirm', '2026-11-11'], ['confirm', '2026-12-01']])
  assert.match(source, /:max="choice\.today"/)
  assert.match(source, /v-if="choice\.plannedOption"/)
})

test('rename and archive preserve execution and snapshot; archive allows only restore and delete', async t => {
  const db = plannerDatabase()
  const { state: p, stop } = await page(db)
  t.after(stop)
  p.title.value = 'До редагування'
  await p.create('2026-12-02')
  await p.complete(p.items.value[0])
  const { occurrence, execution } = p.items.value[0]
  assert.equal(await p.rename(p.items.value[0], '  Нова назва '), true)
  assert.equal(p.items.value[0].title, 'Нова назва')
  await p.archive(p.items.value[0])
  assert.equal(p.selected.value.length, 0)
  const html = await renderToString(createSSRApp({
    render: () => h(PlannerTaskCard, { item: p.archived.value[0] }),
  }))
  assert.match(html, /Відновити/)
  assert.match(html, /Видалити назавжди/)
  assert.doesNotMatch(html, /Дублювати|Редагувати|checkbox|Перенести/)
  assert.equal(await p.undo(p.archived.value[0]), false)
  await p.restore(p.archived.value[0])
  assert.equal(p.archived.value.length, 0)
  assert.deepEqual(p.items.value[0].occurrence, occurrence)
  assert.deepEqual(p.items.value[0].execution, execution)
})

test('stale completion and undo cannot resurrect or remove a newer result', async () => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await repo.create({ id: 't', title: 'One' })
  const current = async () => (await repo.load()).items[0]
  const before = await current()
  assert.equal(await repo.complete(before, 'old'), 'applied')
  const oldExecution = await current()
  assert.equal(await repo.undo(oldExecution), 'applied')
  assert.equal(await repo.complete(before, 'old'), 'conflict')
  assert.equal(await repo.complete(await current(), 'new'), 'applied')
  assert.equal(await repo.undo(oldExecution), 'conflict')
  assert.equal((await current()).execution.id, 'new')
})

test('two fresh forms contend without losing either input; a legacy task can resume its missing occurrence', async t => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const [a, b] = await Promise.all([page(db, storage), page(db, storage)])
  t.after(a.stop); t.after(b.stop)
  a.state.title.value = 'A'
  b.state.title.value = 'B'
  db.fail('create')
  assert.deepEqual(await Promise.all([a.state.create(), b.state.create()]), [false, false])
  assert.equal(db.calls.filter(call => call.action === 'create').length, 1)
  const aWon = a.state.pending.value.title === a.state.title.value
  const winner = aWon ? a : b, loser = aWon ? b : a
  assert.equal(loser.state.title.value, aWon ? 'B' : 'A')
  assert.equal(storage.length, 0)
  await winner.state.create()
  await loser.state.reload()
  loser.state.title.value = aWon ? 'B' : 'A'
  assert.equal(await loser.state.create(), true)
  assert.deepEqual(db.rows.tasks.map(row => row.title).sort(), ['A', 'B'])
  const id = crypto.randomUUID()
  await createPlannerRepository(db.client, 'A').create({ id, title: 'Existing' })
  db.rows.task_occurrences.pop()
  storage.setItem('planner:pending:A', JSON.stringify({ id, title: 'Legacy', day: '2026-12-01' }))
  const restarted = await page(db, storage)
  t.after(restarted.stop)
  assert.equal(await restarted.state.create(), true)
  assert.equal(db.calls.at(-2).action, 'resume_create')
  assert.equal(db.rows.tasks.at(-1).title, 'Existing')
  assert.equal(db.rows.task_occurrences.at(-1).planned_day, '2026-12-01')
  assert.equal(storage.length, 1, 'Boolean migration does not write or delete legacy storage')
})

test('missing legacy resume preserves the draft for review and never authorizes a new UUID', async t => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const draft = { id: crypto.randomUUID(), title: 'Збережений текст', day: '2026-12-01' }
  const legacyKey = 'planner:pending:A'
  storage.setItem(legacyKey, JSON.stringify(draft))
  // An older build may also have left a copy of that same draft.
  storage.setItem(`${legacyKey}:${draft.id}`, JSON.stringify(draft))
  const first = await page(db, storage)
  t.after(first.stop)
  assert.equal(await first.state.create(), false)
  assert.equal(first.state.draftNeedsRecovery.value, false)
  assert.equal(first.state.draftChecks.value[0].title, draft.title)
  assert.deepEqual(JSON.parse(storage.getItem(legacyKey)), draft)
  assert.equal(await first.state.recoverDraft(), false)
  assert.equal(db.rows.tasks.length, 0)
  const restarted = await page(db, storage)
  t.after(restarted.stop)
  assert.equal(restarted.state.draftChecks.value[0].id, draft.id)
  assert.equal(restarted.state.draftChecks.value[0].reason, 'draft_missing')
  assert.equal(await restarted.state.recoverDraft(), false)
  assert.equal(db.calls.filter(call => call.action === 'create').length, 0)
  assert.equal(storage.length, 2)
})

test('two tabs explicitly recover the same legacy draft with one UUID', async t => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const id = crypto.randomUUID()
  db.receipts.add(id)
  storage.setItem('planner:pending:A', JSON.stringify({ id, title: 'Legacy', day: '2026-12-01', protocol: 1 }))
  const [a, b] = await Promise.all([page(db, storage), page(db, storage)])
  t.after(a.stop); t.after(b.stop)
  assert.deepEqual(await Promise.all([a.state.create(), b.state.create()]), [false, false])
  const gate = deferred()
  db.hold('create', gate.promise)
  // Let one tab create while the other still has an outstanding request.
  const first = a.state.recoverDraft()
  const second = b.state.recoverDraft()
  try {
    await Promise.race([first, second])
  } finally {
    gate.resolve()
  }
  assert.deepEqual((await Promise.all([first, second])).sort(), [false, true])
  const requests = db.calls.filter(call => call.action === 'create' && call.args.p_task_id !== id).map(call => call.args.p_task_id)
  assert.equal(requests.length, 1)
  assert.match(requests[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(requests[0], id)
  assert.deepEqual(db.rows.tasks.map(task => task.id), [requests[0]])
  assert.equal(db.rows.task_occurrences.length, 1)
  assert.equal(storage.length, 1)
})

test('lost recovery response and refresh failure preserve the same UUID across remount and account changes', async t => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const original = { id: crypto.randomUUID(), title: 'A only', day: null, protocol: 1 }
  db.receipts.add(original.id)
  storage.setItem('planner:pending:A', JSON.stringify(original))
  const a = await page(db, storage)
  t.after(a.stop)
  assert.equal(await a.state.create(), false)
  db.fail('create', true)
  db.fail('load')
  assert.equal(await a.state.recoverDraft(), false)
  const id = a.state.pending.value.id
  assert.deepEqual(db.rows.tasks.map(task => task.id), [id])
  a.stop()

  const auth = reactive({ user: { id: 'B' } })
  const next = await page(db, storage, auth)
  t.after(next.stop)
  assert.equal(next.state.pending.value, null)
  assert.equal(next.state.postponedDrafts.value.length, 0)
  db.fail('load')
  auth.user = { id: 'A' }
  await idle(next.state)
  assert.equal(next.state.pending.value.id, id)
  assert.equal(await next.state.reload(), true)
  assert.equal(next.state.pending.value, null)
  const [check] = next.state.draftChecks.value
  assert.equal(check.id, id)
  assert.equal(await next.state.checkDraft(id, 'A', check.journalVersion), true)
  assert.equal(await next.state.confirmDraft(id, 'A'), true)
  assert.equal(next.state.draftChecks.value.length, 0)
  assert.deepEqual(next.state.journalEntries.value.find(copy => copy.row.id === id).row.command.payload,
    { day: null, title: original.title })
  assert.equal(db.calls.filter(call => call.action === 'create' && call.args.p_task_id === id).length, 1)
  assert.equal(storage.length, 1)
})

test('switching accounts before recovery admission cannot send the old account’s draft', async t => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const draft = { id: crypto.randomUUID(), title: 'A only', day: null, protocol: 1 }
  db.receipts.add(draft.id)
  storage.setItem('planner:pending:A', JSON.stringify(draft))
  const { state, auth, stop } = await page(db, storage)
  t.after(stop)
  assert.equal(await state.create(), false)
  const recovery = state.recoverDraft()
  auth.user = { id: 'B' }
  assert.equal(await recovery, false)
  assert.equal(state.pending.value, null)
  assert.equal(db.calls.some(call => call.action === 'create' && call.args.p_task_id !== draft.id), false)
  assert.equal(storage.length, 1)
  assert.deepEqual(JSON.parse(storage.getItem('planner:pending:A')), draft)
})

test('postpone and resume an incompatible draft without blocking a new task; uncertain discard is refused', async t => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const draft = { id: crypto.randomUUID(), title: 'Historical draft', day: '2026-12-01' }
  const key = 'planner:pending:A'
  storage.setItem(key, JSON.stringify(draft))
  storage.setItem(`${key}:${draft.id}`, JSON.stringify(draft))
  await createPlannerRepository(db.client, 'A').create({ id: draft.id, title: 'Historical task' })
  db.rows.task_occurrences[0].metric = 'count'
  const [a, stale] = await Promise.all([page(db, storage), page(db, storage)])
  t.after(a.stop); t.after(stale.stop)
  assert.equal(await a.state.create(), false)
  assert.match(a.state.error.value, /несумісний/)
  const before = db.calls.length
  assert.equal(await a.state.postponeDraft(), true)
  assert.equal(a.state.pending.value, null)
  assert.equal(a.state.postponedDrafts.value[0].id, draft.id)
  assert.equal(await stale.state.create(), false, 'A stale tab must not submit a postponed draft')
  assert.equal(db.calls.length, before)

  const auth = reactive({ user: { id: 'A' } })
  const next = await page(db, storage, auth)
  t.after(next.stop)
  const p = next.state
  assert.equal(p.pending.value, null)
  assert.equal(p.postponedDrafts.value[0].day, draft.day)
  p.title.value = 'Unrelated'
  assert.equal(await p.create(), true)
  assert.equal(p.postponedDrafts.value.length, 1)
  auth.user = { id: 'B' }
  await idle(p)
  assert.deepEqual(p.postponedDrafts.value, [])
  assert.equal(p.discardDraft(draft.id), false)
  auth.user = { id: 'A' }
  await idle(p)

  const unchanged = structuredClone(db.rows)
  const localOnly = db.calls.length
  assert.equal(await p.resumeDraft(draft.id), true)
  assert.equal(p.pending.value.id, draft.id)
  assert.equal(p.title.value, draft.title)
  assert.equal(await p.postponeDraft(), true)
  assert.equal(await p.discardDraft(draft.id), false)
  assert.equal(p.postponedDrafts.value.length, 1)
  assert.equal(storage.length, 2)
  assert.equal(db.calls.length, localOnly)
  assert.deepEqual(db.rows, unchanged)
  await p.reload()
  assert.equal(p.pending.value, null)
  assert.equal(p.postponedDrafts.value.length, 1)
})

test('an unavailable create under a mismatched JWT preserves the account draft and retries its UUID', async t => {
  const db = plannerDatabase()
  const first = await page(db)
  t.after(first.stop)
  first.state.title.value = 'Чернетка А'
  db.setJwtOwner('B')
  assert.equal(await first.state.create(), false)
  const { id, title } = first.state.pending.value
  assert.equal(title, 'Чернетка А')
  assert.equal(first.state.title.value, title)
  assert.equal(first.state.draftNeedsRecovery.value, false)
  assert.equal(first.storage.length, 0)
  assert.equal(db.rows.tasks.length, 0)
  first.auth.user = { id: 'B' }
  await flush()
  assert.equal(first.state.pending.value, null)
  db.setJwtOwner('A')
  first.auth.user = { id: 'A' }
  await idle(first.state)
  assert.equal(first.state.pending.value.id, id)
  assert.equal(await first.state.create(), true)
  assert.deepEqual(db.rows.tasks.map(task => [task.id, task.user_id]), [[id, 'A']])
})

test('incompatible occurrence is displayed without allowing date changes or recording a completion', async t => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await repo.create({ id: 'mixed', title: 'Historical' })
  db.rows.task_occurrences[0].metric = 'count'
  db.rows.task_occurrences[0].target_max = 10
  const before = structuredClone(db.rows.task_occurrences[0])
  const { state: p, stop } = await page(db)
  t.after(stop)
  const [item] = p.items.value
  assert.equal(item.snapshot_compatible, false)
  const html = await renderToString(createSSRApp({ render: () => h(PlannerTaskCard, { item }) }))
  assert.match(html, /несумісні/)
  assert.match(html, /type="checkbox"[^>]*disabled/)
  assert.equal(await p.complete(item), false)
  assert.match(p.error.value, /Історію не змінено/)
  assert.equal(await p.assign(item, '2026-12-01'), false)
  assert.equal(db.rows.task_executions.length, 0)
  assert.deepEqual(db.rows.task_occurrences[0], before)
  assert.equal(await p.rename(item, 'Still usable'), true)
})

test('hard delete keeps only the UUID receipt; delayed creation cannot resurrect the task', async t => {
  const db = plannerDatabase()
  const { state: p, stop } = await page(db)
  t.after(stop)
  p.title.value = 'Незворотно'
  await p.create('2026-12-02')
  await p.complete(p.items.value[0])
  await p.archive(p.items.value[0])
  const archived = p.archived.value[0]
  const { id } = archived
  db.fail('delete', true)
  assert.equal(await p.remove(archived), true)
  assert.deepEqual([...db.receipts], [id])
  assert.equal(db.rows.task_occurrences.length, 0)
  assert.equal(db.rows.task_executions.length, 0)
  assert.equal(await p.remove(archived), true)
  assert.equal(await createPlannerRepository(db.client, 'A').create({ id, title: 'Старий запит' }), 'creation_consumed')
  assert.equal(db.rows.tasks.length, 0)
})
