import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compile, createSSRApp, effectScope, h, reactive, ref } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { createClient } from '@supabase/supabase-js'
import { usePlanner } from '../src/composables/usePlanner.js'
import { createPlannerRepository, formatCalendarDay, isCalendarDay, logicalDay, stepCalendarDay } from '../src/lib/planner.js'
import { deferred, flush, mountSfc, mountView } from './auth-test-utils.mjs'
import { memoryStorage, plannerDatabase } from './planner-test-utils.mjs'

const dateSource = await readFile(new URL('../src/components/PlannerTaskDate.vue', import.meta.url), 'utf8')
const dateRender = compile(parse(dateSource).descriptor.template.content)

async function dateEditor(props) {
  return mountSfc('../src/components/PlannerTaskDate.vue', {}, ['editing', 'day', 'begin', 'save'], {
    defineProps: () => props,
  })
}

// SSR rendering runs the real date-picker template with its initial state.
const PlannerTaskDate = {
  props: ['occurrenceId', 'plannedDay', 'disabled', 'saveDate'],
  setup: () => ({ editing: false, day: '', begin() {}, save() {} }),
  components: { FormField: () => h('input') },
  render: dateRender,
}

async function page(db, storage = memoryStorage(), auth = reactive({ user: { id: 'A' } })) {
  const scope = effectScope()
  const state = scope.run(() => usePlanner({
    auth, client: db.client, storage, now: () => new Date('2026-12-02T00:30:00Z'),
  }))
  await flush()
  return { state, storage, auth, stop: () => scope.stop() }
}

test('create undated → assign → selected day → complete → remount preserves date and completion', async () => {
  const db = plannerDatabase()
  db.rows.user_settings.push({ user_id: 'A', time_zone: 'Europe/Kyiv', logical_day_start: '04:00:00' })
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
  test(`occurrence failure (committed=${afterCommit}) is retryable without duplicate, including after remount`, async () => {
    const db = plannerDatabase()
    const first = await page(db)
    db.fail('task_occurrences', 'insert', afterCommit)
    first.state.title.value = 'Не дублювати'
    await first.state.create()
    assert.match(first.state.error.value, /дубліката не буде/)
    assert.equal(db.rows.tasks.length, 1)
    assert.ok(first.state.pending.value)
    first.stop()
    const next = await page(db, first.storage)
    if (!afterCommit) {
      assert.equal(next.state.pending.value.title, 'Не дублювати')
      await next.state.create()
    } else assert.equal(next.state.pending.value, null)
    assert.equal(db.rows.tasks.length, 1)
    assert.equal(db.rows.task_occurrences.length, 1)
    assert.equal(next.state.undated.value.length, 1)
    next.stop()
  })
}

test('lost task response and double submit reuse the persisted draft ID', async () => {
  const db = plannerDatabase()
  const p = await page(db)
  db.fail('tasks', 'insert', true)
  p.state.title.value = 'Одне завдання'
  await p.state.create()
  assert.equal(db.rows.tasks.length, 1)
  await Promise.all([p.state.create(), p.state.create()])
  assert.equal(db.rows.tasks.length, 1)
  assert.equal(db.rows.task_occurrences.length, 1)
  p.stop()
})

test('dated creation keeps the original draft after a failed occurrence and restores it on remount', async () => {
  const db = plannerDatabase()
  const first = await page(db)
  db.fail('task_occurrences')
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

test('retry after a failed refresh does not create a duplicate or overwrite a moved date', async () => {
  const db = plannerDatabase()
  const p = await page(db)
  db.fail('tasks', 'select')
  p.state.title.value = 'Уже записано'
  assert.equal(await p.state.create('2026-12-03'), false)
  const draft = p.state.pending.value
  assert.equal(p.state.title.value, 'Уже записано')
  assert.equal(db.rows.task_occurrences[0].planned_day, draft.day)
  await createPlannerRepository(db.client, 'A').assign(draft.id, '2026-12-04')
  assert.equal(await p.state.create(), true)
  assert.equal(p.state.pending.value, null)
  assert.equal(db.rows.tasks.length, 1)
  assert.equal(db.rows.task_occurrences.length, 1)
  assert.equal(db.rows.task_occurrences[0].planned_day, '2026-12-04')
  assert.equal(db.rows.task_occurrences[0].original_day, '2026-12-03')
  p.stop()
})

test('dialog resets on open, blocks advanced settings and preserves input when save fails', async () => {
  const title = ref('Previous draft')
  let success = false
  const submissions = []
  const props = reactive({
    ready: true, busy: false, pending: null,
    createTask: async day => { submissions.push({ title: title.value, day }); return success },
  })
  const { state, unmount } = await mountSfc('../src/components/PlannerCreateTaskDialog.vue', {}, [
    'dialog', 'advanced', 'day', 'days', 'executionType', 'minimum', 'maximum',
    'open', 'submit', 'returnToOnce', 'shownDay',
  ], { defineModel: () => title, defineProps: () => props })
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
  state.shownDay.value = '2026-12-04'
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
  db.fail('task_occurrences')
  await assert.rejects(repo.create({ id: 'orphan', title: 'Відновити' }))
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
  await repo.assign('task', '2026-12-10')
  const { items } = await repo.load()
  db.fail('task_executions', 'insert', true)
  await assert.rejects(repo.complete(items[0], '2026-12-02T10:00:00Z'))
  await repo.complete(items[0], '2026-12-03T10:00:00Z')
  assert.equal(db.rows.task_executions.length, 1)
  assert.equal(db.rows.task_executions[0].performed_at, '2026-12-02T10:00:00.000Z')
  assert.equal(db.rows.task_executions[0].logical_day, '2026-12-02')
})

test('assignment failure is not shown optimistically; first original day survives rescheduling', async () => {
  const db = plannerDatabase()
  const p = await page(db)
  p.state.title.value = 'Plan'
  await p.state.create()
  db.fail('task_occurrences', 'update')
  await p.state.assign(p.state.undated.value[0], '2026-12-04')
  assert.equal(p.state.undated.value.length, 1)
  assert.ok(p.state.error.value)
  const repo = createPlannerRepository(db.client, 'A')
  const id = p.state.undated.value[0].occurrence.id
  await repo.assign(id, '2026-12-04')
  await repo.assign(id, '2026-12-05')
  assert.equal(db.rows.task_occurrences[0].original_day, '2026-12-04')
  assert.equal(db.rows.task_occurrences[0].planned_day, '2026-12-05')
  p.stop()
})

test('settings are read at completion; missing settings use schema defaults', async () => {
  const db = plannerDatabase()
  const repo = createPlannerRepository(db.client, 'A')
  await repo.create({ id: 'task', title: 'Settings' })
  const { items, settings } = await repo.load()
  assert.equal(settings.time_zone, 'UTC')
  db.rows.user_settings.push({ user_id: 'A', time_zone: 'America/Los_Angeles', logical_day_start: '04:00:00' })
  await repo.complete(items[0], '2026-12-02T10:00:00Z')
  assert.equal(db.rows.task_executions[0].logical_day, '2026-12-01')
})

test('account change ignores stale loads and hides previous account data', async () => {
  const db = plannerDatabase()
  await createPlannerRepository(db.client, 'A').create({ id: 'secret', title: 'Private' })
  const p = await page(db)
  const wait = deferred()
  db.hold('tasks', 'select', wait.promise)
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
  for (const value of ['', '2026-02-30', '2026-13-02', '0000-01-01', 'bad']) {
    assert.equal(isCalendarDay(value), false)
    await assert.rejects(repo.assign('missing', value))
  }
  assert.equal(isCalendarDay('2028-02-29'), true)
  const p = await page(db, { getItem: () => null, setItem() { throw new Error('Storage blocked') } })
  p.state.title.value = 'Do not send'
  await p.state.create()
  assert.equal(db.rows.tasks.length, 0)
  assert.equal(p.state.error.value, 'Storage blocked')
  p.stop()
})

test('day navigation uses calendar arithmetic across month, year, leap and DST boundaries', () => {
  assert.equal(stepCalendarDay('2026-12-01', -1), '2026-11-30')
  assert.equal(stepCalendarDay('2026-11-30', 1), '2026-12-01')
  assert.equal(stepCalendarDay('2026-12-31', 1), '2027-01-01')
  assert.equal(stepCalendarDay('2028-03-01', -1), '2028-02-29')
  assert.equal(stepCalendarDay('2026-03-29', 1), '2026-03-30')
  assert.equal(formatCalendarDay('2026-12-02'), 'Середа, 2 грудня')
})

test('logical day respects boundary, calendar rollover, DST and non-integer time zones', () => {
  const kyiv = { time_zone: 'Europe/Kyiv', logical_day_start: '04:00:00' }
  for (const [instant, settings, expected] of [
    ['2026-12-02T01:59:59Z', kyiv, '2026-12-01'],
    ['2026-12-02T02:00:00Z', kyiv, '2026-12-02'],
    ['2026-01-01T00:00:00Z', kyiv, '2025-12-31'],
    ['2026-03-29T00:30:00Z', kyiv, '2026-03-28'],
    ['2026-03-29T01:00:00Z', kyiv, '2026-03-29'],
    ['2026-10-25T00:30:00Z', kyiv, '2026-10-24'],
    ['2026-10-25T01:30:00Z', kyiv, '2026-10-24'],
    ['2026-12-01T18:20:00Z', { time_zone: 'Asia/Kathmandu', logical_day_start: '00:00:00' }, '2026-12-02'],
    ['2026-12-02T00:00:00Z', {}, '2026-12-02'],
  ]) assert.equal(logicalDay(instant, settings), expected, instant)
})

test('actual PlannerView script/template renders selected task and persisted checkbox after remount', async () => {
  const db = plannerDatabase()
  const storage = memoryStorage()
  const source = await readFile(new URL('../src/views/PlannerView.vue', import.meta.url), 'utf8')
  const render = compile(parse(source).descriptor.template.content)
  async function mount() {
    const view = await mountView('PlannerView', reactive({ user: { id: 'A' } }), [
      'title', 'selectedDay', 'undated', 'selected', 'error', 'busy', 'ready', 'pending',
      'reload', 'create', 'repair', 'assign', 'complete', 'handleCompletion', 'moveDay', 'formatCalendarDay',
    ], {
      getSupabase: () => db.client,
      usePlanner: options => usePlanner({ ...options, storage }),
      stepCalendarDay,
      formatCalendarDay,
    })
    await flush()
    return {
      ...view,
      html: () => renderToString(createSSRApp({
        render,
        setup: () => view.state,
        components: {
          AuthAlert: props => h('p', props.message),
          AppSpinner: () => h('span'),
           PlannerCreateTaskDialog: () => h('button'),
           PlannerCalendarButton: (_, { slots }) => h('button', slots.default()),
          PlannerTaskDate,
        },
      })),
    }
  }
  let view = await mount()
  view.state.title.value = 'UI persistence'
  await view.state.create()
  view.state.selectedDay.value = '2026-12-05'
  await view.state.assign(view.state.undated.value[0], '2026-12-05')
  let html = await view.html()
  assert.match(html, /Без дати/)
  assert.match(html, /Обраний день/)
  assert.match(html, /UI persistence/)
  assert.doesNotMatch(html, /type="checkbox"[^>]*checked/)
  db.fail('task_executions')
  const event = { target: { checked: true } }
  const failed = view.state.handleCompletion(event, view.state.selected.value[0])
  assert.equal(event.target.checked, false, 'Native checkbox must not show an unpersisted completion')
  await failed
  assert.doesNotMatch(await view.html(), /type="checkbox"[^>]*checked/)
  await view.state.handleCompletion(event, view.state.selected.value[0])
  assert.match(await view.html(), /type="checkbox"[^>]*checked[^>]*disabled/)
  view.unmount()
  view = await mount()
  view.state.selectedDay.value = '2026-12-05'
  html = await view.html()
  assert.match(html, /UI persistence/)
  assert.match(html, /type="checkbox"[^>]*checked[^>]*disabled/)
  assert.match(html, /Виконано/)
  view.unmount()
})

test('real Supabase SDK sends authenticated, owner-scoped, idempotent writes to the existing tables', async () => {
  const requests = []
  const client = createClient('https://planner.example', 'synthetic-publishable-key', {
    accessToken: async () => 'synthetic-account-token',
    global: {
      fetch: async (url, init) => {
        const headers = new Headers(init.headers)
        const body = init.body ? JSON.parse(init.body) : null
        requests.push({ url: new URL(url), method: init.method, headers, body })
        let response = []
        if (String(url).includes('user_settings')) {
          response = { user_id: 'A', time_zone: 'Europe/Kyiv', logical_day_start: '04:00:00' }
        } else if (init.method === 'PATCH') {
          response = { id: 'task', ...body }
        }
        return new Response(JSON.stringify(response), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      },
    },
  })
  const repo = createPlannerRepository(client, 'A')
  await repo.create({ id: 'task', title: 'SDK' })
  await repo.assign('task', '2026-12-05')
  await repo.complete({ id: 'task', occurrence: { id: 'task' } }, '2026-12-02T00:30:00Z')
  const inserts = requests.filter(request => request.method === 'POST')
  assert.deepEqual(inserts.map(request => request.url.pathname), [
    '/rest/v1/tasks', '/rest/v1/task_occurrences', '/rest/v1/task_executions',
  ])
  for (const request of requests) {
    assert.equal(request.headers.get('authorization'), 'Bearer synthetic-account-token')
  }
  for (const request of inserts) {
    assert.match(request.headers.get('prefer'), /resolution=ignore-duplicates/)
    assert.equal(request.url.searchParams.get('on_conflict'), 'id')
    assert.equal(request.body.user_id, 'A')
  }
  assert.equal(inserts[1].body.task_id, inserts[0].body.id)
  assert.equal(inserts[1].body.planned_day, null)
  assert.equal(inserts[2].body.logical_day, '2026-12-01')
  assert.equal(inserts[2].body.performed_at, '2026-12-02T00:30:00.000Z')
  const assignment = requests.find(request => request.method === 'PATCH')
  assert.equal(assignment.url.searchParams.get('user_id'), 'eq.A')
  assert.equal(assignment.url.searchParams.get('id'), 'eq.task')
  assert.deepEqual(assignment.body, { planned_day: '2026-12-05' })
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
  const writes = db.calls.filter(call => call.operation !== 'select').length
  p.selectedDay.value = '2026-12-03'
  assert.equal(p.selected.value[0].id, a.id)
  assert.equal(db.calls.filter(call => call.operation !== 'select').length, writes, 'Viewing a day must not write')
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
  const plannerSource = await readFile(new URL('../src/views/PlannerView.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(plannerSource, /assign\(item,\s*selectedDay\)/)
  assert.equal((plannerSource.match(/<PlannerTaskDate/g) ?? []).length, 2)
  for (const [plannedDay, label] of [[null, 'Призначити дату'], ['2026-12-03', 'Перенести']]) {
    const html = await renderToString(createSSRApp({
      render: () => h(PlannerTaskDate, { occurrenceId: 'id', plannedDay, disabled: false, saveDate() {} }),
    }))
    assert.ok(html.includes(label))
  }
  // The picker imposes no min/max restricting a move to today or tomorrow.
  assert.doesNotMatch(dateSource, /(?:\bmin|\bmax)=/)
})
