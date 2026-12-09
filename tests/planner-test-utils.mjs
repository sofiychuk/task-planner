import assert from 'node:assert/strict'
import { isCalendarDay } from '../src/lib/planner.js'

// Stateful RPC double for frontend tests. The SQL integration check, not this
// double, verifies grants, row locks, triggers, constraints and cascades.
export function plannerDatabase() {
  const rows = { tasks: [], task_occurrences: [], task_executions: [], user_settings: [] }
  const receipts = new Set()
  const failures = []
  const calls = []
  let gate = null
  let clock = '2026-12-02T00:30:00.000Z'
  let serverDay
  let jwtOwner
  const settings = owner => rows.user_settings.find(row => row.user_id === owner)
    ?? { time_zone: 'UTC', logical_day_start: '00:00:00' }
  const today = () => serverDay ?? clock.slice(0, 10)
  const snapshotCompatible = (task, occurrence) => !occurrence
    || ['metric', 'target_min', 'target_max'].every(key => occurrence[key] === task[key])
  const loadable = task => task.kind === 'once' && task.metric === 'binary'
  const binaryExecution = e => e.metric === 'binary' && e.result_amount === 1

  function run(action, { p_account: userId, p_task_id: id, p_version: version,
    p_title: title, p_day: day = null, p_execution_id: executionId }) {
    if (jwtOwner !== undefined && userId !== jwtOwner) return action === 'load' ? null : 'unavailable'
    if (action === 'load') {
      return {
        items: rows.tasks.filter(t => t.user_id === userId && loadable(t)).map(t => {
          const occurrence = rows.task_occurrences.find(o => o.user_id === userId && o.task_id === t.id) ?? null
          return { ...t, occurrence, snapshot_compatible: snapshotCompatible(t, occurrence),
            execution: rows.task_executions.find(e => e.user_id === userId && e.task_id === t.id && binaryExecution(e)) ?? null }
        }),
        logical_day: today(),
        settings: settings(userId),
      }
    }
    if (day !== null && !isCalendarDay(day)) return 'invalid'
    let task = rows.tasks.find(t => t.id === id && t.user_id === userId)
    const occurrence = rows.task_occurrences.find(o => o.user_id === userId && o.task_id === id)
    const execution = rows.task_executions.find(e => e.user_id === userId && e.task_id === id && binaryExecution(e))
    const createOccurrence = () => rows.task_occurrences.push({
      id, user_id: userId, task_id: id, task_kind: 'once', planned_day: day, original_day: day,
      metric: task.metric, target_min: task.target_min, target_max: task.target_max,
    })
    if (action === 'create' && !task) {
      if (receipts.has(id) || rows.tasks.some(t => t.id === id)) return 'creation_consumed'
      receipts.add(id)
      task = { id, user_id: userId, title, planner_version: '0', archived_at: null,
        kind: 'once', metric: 'binary', target_min: 1, target_max: 1 }
      rows.tasks.push(task)
      createOccurrence()
      return 'applied'
    }
    if (!task) return action === 'resume_create' ? 'draft_missing' : 'unavailable'
    if (!loadable(task)) return 'unavailable'
    if (action === 'complete' && execution && execution.id === executionId) return 'unchanged'
    if (!snapshotCompatible(task, occurrence) && ['create', 'resume_create', 'repair', 'assign', 'complete'].includes(action)) {
      return 'incompatible_snapshot'
    }
    if (action === 'create') return occurrence ? 'unchanged' : 'conflict'
    if (action === 'resume_create' && occurrence) return 'unchanged'
    if (task.archived_at && !['archive', 'restore', 'delete'].includes(action)) return 'conflict'
    if (task.planner_version !== version) return 'conflict'
    switch (action) {
      case 'resume_create':
      case 'repair':
        if (occurrence) return 'unchanged'
        createOccurrence()
        break
      case 'assign':
        if (!occurrence || execution) return 'conflict'
        if (day === occurrence.planned_day) return 'unchanged'
        occurrence.planned_day = day
        occurrence.original_day ??= day
        break
      case 'rename':
        if (title === task.title) return 'unchanged'
        task.title = title
        break
      case 'archive':
        if (task.archived_at) return 'unchanged'
        task.archived_at = clock
        break
      case 'restore':
        if (!task.archived_at) return 'unchanged'
        task.archived_at = null
        break
      case 'delete':
        receipts.add(id)
        rows.tasks.splice(rows.tasks.indexOf(task), 1)
        for (const table of ['task_occurrences', 'task_executions']) {
          rows[table] = rows[table].filter(row => row.user_id !== userId || row.task_id !== id)
        }
        return 'applied'
      case 'complete': {
        if (!occurrence || !executionId || execution) return 'conflict'
        const current = today()
        const needsChoice = occurrence.planned_day && occurrence.planned_day !== current
        if ((!day && needsChoice) || (day && (day > current || (!needsChoice && day !== current)))) {
          return `choose_day:${current}`
        }
        rows.task_executions.push({
          id: executionId, user_id: userId, task_id: id, occurrence_id: occurrence.id,
          logical_day: day ?? current, created_at: clock, performed_at: !day || day === current ? clock : null,
          metric: 'binary', result_amount: 1,
        })
        break
      }
      case 'undo':
        if (!execution || execution.id !== executionId) return 'conflict'
        rows.task_executions.splice(rows.task_executions.indexOf(execution), 1)
        break
      default: assert.fail(`Unexpected call: ${action}`)
    }
    task.planner_version = String(BigInt(task.planner_version) + 1n)
    return 'applied'
  }

  const client = {
    async rpc(name, args) {
      if (name === 'planner_load_v2') return { data: null, error: { code: 'PGRST202' } }
      assert.ok(['planner_load', 'planner_mutate'].includes(name))
      const action = args.p_action ?? 'load'
      calls.push({ action, args: structuredClone(args) })
      if (gate?.action === action) {
        const wait = gate
        gate = null
        await wait.promise
      }
      const index = failures.findIndex(entry => entry.action === action)
      const failure = index < 0 ? null : failures.splice(index, 1)[0]
      if (failure && !failure.afterCommit) return { data: null, error: { message: 'Injected failure' } }
      const result = run(action, args)
      return failure ? { data: null, error: { message: 'Lost response' } }
        : { data: structuredClone(result), error: null }
    },
  }
  return {
    client, rows, calls, receipts,
    setClock(instant) { clock = instant },
    setLogicalDay(day) { serverDay = day },
    setJwtOwner(owner) { jwtOwner = owner },
    fail(action, afterCommit = false) { failures.push({ action, afterCommit }) },
    hold(action, promise) { gate = { action, promise } },
  }
}

export function memoryStorage() {
  const entries = new Map()
  return {
    get length() { return entries.size },
    key: index => [...entries.keys()][index] ?? null,
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  }
}
