import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { createQuantityRun } from '../scripts/check-planner-quantity-cloud.mjs'

const url = 'https://abcdefghijklmnopqrst.supabase.co'
const key = 'sb_publishable_test_only'
const day = '2030-01-10'
const instant = `${day}T12:00:00Z`
const json = (value, status = 200) => Response.json(value, { status })
const permission = status => json({ code: '42501' }, status)
const loadV2 = 'planner_load_v2'
const mutateV2 = 'planner_mutate_v2'
const history = 'planner_quantity_history'
const mode = 'planner_set_quantity_history_mode'
const preferences = 'planner_quantity_preferences'
const asUnits = value => {
  const [whole, fractional = ''] = value.split('.')
  return BigInt(whole) * 10000n + BigInt(fractional.padEnd(4, '0'))
}
const decimal = value => {
  const whole = value / 10000n
  const fraction = String(value % 10000n).padStart(4, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : String(whole)
}
const valid = value => typeof value === 'string' && /^(0|[1-9]\d{0,18})(\.\d{1,4})?$/.test(value) &&
  asUnits(value) <= asUnits('9223372036854775807.9999')

function mockCloud(fault, signal = new AbortController().signal) {
  const tasks = new Map()
  const receipts = new Set()
  const prefs = new Map([['B', { user_id: 'B', history_mode: 'detailed', history_version: '17' }]])
  const requests = []
  const logs = []
  let trip = -1

  function project(task, legacy = false) {
    const { runs, executionIds, commands, occurrence, goal, ...row } = task
    const out = { ...row, occurrence: { ...occurrence } }
    if (task.metric === 'binary') {
      for (const field of ['quantity_unit_id', 'quantity_unit_label', 'quantity_step']) delete out[field]
      return { ...out, execution: runs[0] ?? null, ...(legacy ? {} : { has_executions: runs.length > 0 }) }
    }
    return {
      ...out, occurrence: { ...out.occurrence, goal_override: goal }, snapshot_compatible: true,
      result_total: runs.length ? decimal(runs.reduce((sum, entry) => sum + asUnits(entry.result_amount), 0n)) : null,
      execution_count: String(runs.length), single_execution_id: runs.length === 1 ? runs[0].id : null,
    }
  }

  function addTask(id, actor, payload) {
    const quantity = payload.metric === 'count'
    const targets = quantity ? { target_min: payload.target_min, target_max: payload.target_max }
      : { target_min: 1, target_max: 1 }
    const unit = quantity ? { quantity_unit_id: `unit-${id}`, quantity_unit_label: payload.unit_label } : {}
    const task = {
      id, user_id: actor, title: payload.title, kind: 'once', metric: quantity ? 'count' : 'binary',
      ...targets, ...unit, quantity_step: payload.step, planner_version: '0', archived_at: null,
      occurrence: { id, user_id: actor, task_id: id, original_day: payload.day, planned_day: payload.day, ...targets, ...unit },
      goal: null, runs: [], executionIds: new Set(), commands: new Map(),
    }
    tasks.set(id, task)
    receipts.add(id)
    return task
  }

  function mutate(actor, name, params) {
    const { p_task_id: id, p_action: action, p_version: version, p_request_id: requestId } = params
    const q = name === mutateV2
    const p = q ? params.p_payload : { title: params.p_title, day: params.p_day, execution_id: params.p_execution_id }
    if (!id || actor !== params.p_account) return 'unavailable'
    if (q && (action === 'create' && (
      ![p.target_min, p.target_max].every(v => v === null || (valid(v) && asUnits(v) > 0n)) ||
      asUnits(p.target_min) > asUnits(p.target_max) || !valid(p.step) || p.step === '0' || !p.unit_label.trim() ||
      p.day === '2026-02-30'
    ) || ['add_execution', 'edit_execution'].includes(action) && !valid(p.amount))) return 'invalid'
    if (action === 'configure_plan_goal' && !Object.hasOwn(p.plan_goal, 'target_min')) return 'invalid'
    const task = tasks.get(id)
    const intent = JSON.stringify([action, version, p])
    if (!task || task.user_id !== actor) {
      if (action !== 'create') return 'unavailable'
      if (receipts.has(id)) return 'creation_consumed'
      const created = addTask(id, actor, p)
      if (q) created.commands.set(requestId, intent)
      return 'applied'
    }
    if (q && task.commands.has(requestId)) return task.commands.get(requestId) === intent ? 'replayed' : 'request_conflict'
    if (q && task.metric === 'binary' && action !== 'configure' || !q && task.metric === 'count') return 'unavailable'
    if (version !== task.planner_version || task.archived_at && !['restore', 'delete', 'archive'].includes(action)) return 'conflict'
    if (action === 'delete') {
      tasks.delete(id)
      return 'applied'
    }
    if (action === 'assign' && task.runs.length) return 'conflict'
    if (action === 'configure' || action === 'configure_plan_goal') {
      const switchMetric = task.metric !== p.metric
      if (switchMetric && task.runs.length) return 'metric_has_history'
      if (p.unit_change === 'replace' && task.runs.length) return 'unit_has_history'
      if (!switchMetric && task.quantity_unit_label !== p.unit_label && !p.unit_change) return 'confirm_unit_rename'
      task.metric = p.metric
      task.target_min = p.metric === 'binary' ? 1 : p.target_min
      task.target_max = p.metric === 'binary' ? 1 : p.target_max
      if (p.metric === 'count') {
        task.quantity_unit_id ??= `unit-${id}`
        task.quantity_unit_label = p.unit_label
      }
      if (switchMetric) Object.assign(task.occurrence, { target_min: task.target_min, target_max: task.target_max })
    }
    const goal = action === 'configure_plan_goal' ? p.plan_goal : action === 'correct_goal' ? p : null
    if (goal) task.goal = goal.reset ? null : {
      user_id: actor, task_id: id, occurrence_id: id, target_min: goal.target_min, target_max: goal.target_max,
    }
    if (action === 'rename') task.title = p.title
    if (action === 'archive') task.archived_at = instant
    if (action === 'restore') task.archived_at = null
    if (['complete', 'add_execution'].includes(action)) {
      if (task.executionIds.has(p.execution_id)) return q ? 'execution_consumed' : 'conflict'
      task.executionIds.add(p.execution_id)
      const played = p.day_intent === 'today' ? day : p.day
      task.runs.push({ id: p.execution_id, task_id: id, occurrence_id: id, user_id: actor,
        result_amount: q ? p.amount : 1, logical_day: played, performed_at: played === day ? instant : null,
        created_at: instant, quantity_unit_label: task.quantity_unit_label })
    }
    if (action === 'edit_execution') {
      const row = task.runs.find(entry => entry.id === p.execution_id)
      Object.assign(row, { result_amount: p.amount, logical_day: p.day, performed_at: null })
    }
    if (['undo', 'delete_execution'].includes(action)) task.runs = task.runs.filter(entry => entry.id !== p.execution_id)
    task.planner_version = String(Number(task.planner_version) + 1)
    if (q) task.commands.set(requestId, intent)
    return 'applied'
  }

  const fetch = async (input, init) => {
    const endpoint = new URL(input)
    const path = endpoint.pathname.split('/').at(-1)
    const authorization = new Headers(init.headers).get('authorization')
    const actor = authorization === `Bearer ${key}` ? null : authorization.slice(7)
    const p = init.body ? JSON.parse(init.body) : null
    requests.push({ path, actor, method: init.method, params: p })
    if (!actor) return permission(401)
    if (endpoint.pathname.includes('/rpc/')) {
      if (path === mode) {
        if (p.p_account !== actor) return json('unavailable')
        if (p.p_mode === null) return json('invalid')
        const existing = prefs.get(actor)?.history_version ?? '0'
        if (existing !== p.p_version) return json('conflict')
        prefs.set(actor, { user_id: actor, history_mode: p.p_mode, history_version: String(Number(existing) + 1) })
        return json('applied')
      }
      if (path === history) {
        const task = tasks.get(p.p_task_id)
        if (!task || task.user_id !== actor || p.p_account !== actor) return json(null)
        if (task.planner_version !== p.p_version) return json({ status: 'conflict' })
        return json({ status: 'ok', rows: task.runs.filter(row => !p.p_execution_id || row.id === p.p_execution_id)
          .sort((a, b) => b.logical_day.localeCompare(a.logical_day) || b.id.localeCompare(a.id))
          .slice(p.p_offset, p.p_offset + 51) })
      }
      if (path === loadV2 || path === 'planner_load') {
        if (p.p_account !== actor) return json(null)
        return json({
          logical_day: day, settings: { time_zone: 'UTC', quantity_history_mode: prefs.get(actor)?.history_mode ?? 'simple',
            quantity_history_version: prefs.get(actor)?.history_version ?? '0' },
          items: [...tasks.values()].filter(t => t.user_id === actor && (path === loadV2 || t.metric === 'binary'))
            .map(t => project(t, path !== loadV2)),
        })
      }
      return json(mutate(actor, path, p))
    }
    if (init.method !== 'GET') {
      if (fault === 'write' && path === 'tasks' && init.method === 'POST' && trip < 0) {
        trip = requests.length - 1
        addTask(p.id, actor, p)
        return new Response(null, { status: 204 })
      }
      return permission(403)
    }
    if (['planner_creation_receipts', 'planner_execution_receipts', 'planner_quantity_requests'].includes(path)) return permission(403)
    const filter = name => endpoint.searchParams.get(name)?.slice(3)
    if (path === preferences) return json([...prefs.values()].filter(row => row.user_id === actor && row.user_id === filter('user_id')))
    const task = tasks.get(filter(path === 'tasks' ? 'id' : 'task_id'))
    if (!task) return json([])
    if (fault === 'leak' && path === 'task_executions' && task.user_id !== actor && task.runs.length && trip < 0) {
      trip = requests.length - 1
      return json(task.runs)
    }
    if (task.user_id !== actor) return json([])
    const rows = { tasks: [project(task)], task_occurrences: [task.occurrence], task_executions: task.runs,
      planner_quantity_goal_overrides: task.goal ? [task.goal] : [] }
    return json(rows[path])
  }

  const api = actor => createClient(url, key, { accessToken: async () => actor, global: { fetch } })
  const accounts = ['A', 'B'].map(actor => ({ label: actor, owner: actor, api: api(actor) }))
  const runner = createQuantityRun(accounts, { label: 'Anon', api: api(null) }, { signal, report: line => logs.push(line) })
  return { runner, requests, logs, prefs, tasks, receipts, addTask, get trip() { return trip } }
}

test('Quantity cloud suite exercises real SDK requests, pagination, replays and CAS, then cleans up', async () => {
  const cloud = mockCloud()
  await cloud.runner.verify()
  assert.equal(await cloud.runner.cleanup(), true)
  assert.equal(cloud.tasks.size, 0)
  assert.equal(cloud.receipts.size, 3)
  assert.deepEqual([...cloud.prefs].map(([label, row]) => [label, row.history_mode, row.history_version]),
    [['B', 'detailed', '19'], ['A', 'simple', '2']])
  assert.deepEqual(cloud.requests.filter(r => r.actor === null && r.method === 'POST').map(r => r.path),
    [loadV2, mutateV2, history, mode])
  assert.ok(cloud.requests.some(r => r.path === history && r.params.p_offset === 50))
  assert.ok(cloud.requests.some(r => r.path === mutateV2 && r.params.p_payload.amount === '9223372036854775807.9999'))
  assert.ok(cloud.logs.some(line => line.startsWith('SKIP')))
})

for (const [fault, expected] of [['leak', /чужу фікстуру/], ['write', /не підтверджено відмову/]]) {
  test(`Quantity ${fault} stops immediately and only registered owned test rows are cleaned`, async () => {
    const cloud = mockCloud(fault)
    const unrelated = cloud.addTask('unrelated', 'A', { title: 'Existing task' })
    await assert.rejects(cloud.runner.verify(), expected)
    assert.equal(cloud.requests.length, cloud.trip + 1)
    assert.equal(await cloud.runner.cleanup(), true)
    assert.deepEqual([...cloud.tasks.values()], [unrelated])
    assert.ok(cloud.requests.slice(cloud.trip + 1).filter(r => r.params?.p_action)
      .every(r => r.params.p_action === 'delete'))
  })
}

test('cleanup refuses to overwrite a preference changed by another writer', async () => {
  const cloud = mockCloud()
  await cloud.runner.verify()
  cloud.prefs.set('A', { user_id: 'A', history_mode: 'detailed', history_version: '2' })
  assert.equal(await cloud.runner.cleanup(), false)
  assert.equal(cloud.prefs.get('A').history_version, '2')
  assert.equal(cloud.prefs.get('B').history_mode, 'detailed')
  assert.ok(cloud.logs.some(line => line.startsWith('CLEANUP FAIL: A')))
})

test('cleanup does not delete a registered UUID whose title no longer matches the test marker', async () => {
  const cloud = mockCloud('write')
  await assert.rejects(cloud.runner.verify(), /не підтверджено відмову/)
  const { id } = cloud.requests[cloud.trip].params
  cloud.tasks.get(id).title = 'Not a test marker'
  assert.equal(await cloud.runner.cleanup(), false)
  assert.equal(cloud.tasks.size, 1)
  assert.equal(cloud.tasks.get(id).title, 'Not a test marker')
  assert.ok(cloud.logs.includes(`CLEANUP FAIL: не підтверджено тестовий UUID=${id}`))
})
