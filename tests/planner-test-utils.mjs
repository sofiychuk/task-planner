import assert from 'node:assert/strict'

// A persistent in-memory PostgREST double, not a Supabase/PostgreSQL instance.
// Model the relevant constraints/triggers, failures before commit and lost replies.
export function plannerDatabase() {
  const rows = { tasks: [], task_occurrences: [], task_executions: [], user_settings: [] }
  const failures = []
  const calls = []
  let gate = null
  const client = {
    from(table) {
      let operation = 'select', payload, options, single = false
      const filters = []
      const query = {
        select() { return query },
        eq(key, value) { filters.push(row => row[key] === value); return query },
        order() { return query },
        maybeSingle() { single = true; return query },
        single() { single = true; return query },
        upsert(value, opts) { operation = 'insert'; payload = value; options = opts; return query },
        update(value) { operation = 'update'; payload = value; return query },
        async then(resolve, reject) {
          try {
            calls.push({ table, operation, payload: structuredClone(payload) })
            if (gate && gate.table === table && gate.operation === operation) {
              const waiting = gate
              gate = null
              await waiting.promise
            }
            const failIndex = failures.findIndex(f => f.table === table && f.operation === operation)
            const failure = failIndex < 0 ? null : failures.splice(failIndex, 1)[0]
            if (failure && !failure.afterCommit) return resolve({ data: null, error: { message: 'Injected failure' } })
            let result
            if (operation === 'insert') {
              const existing = rows[table].find(row => row.id === payload.id)
              if (!existing) {
                const row = { created_at: '2026-12-02T00:00:00Z', ...payload }
                if (table === 'task_occurrences') {
                  const task = rows.tasks.find(task => task.id === row.task_id && task.user_id === row.user_id)
                  assert.ok(task, 'Occurrence must reference an owned task')
                  assert.ok(!rows.task_occurrences.some(o => o.task_id === row.task_id), 'Unique one-off occurrence')
                  Object.assign(row, { metric: task.metric, target_min: task.target_min, target_max: task.target_max })
                }
                if (table === 'task_executions') {
                  assert.ok(!rows.task_executions.some(e => e.task_id === row.task_id && e.result_amount === 1), 'Unique completion')
                }
                rows[table].push(row)
              } else assert.equal(options.ignoreDuplicates, true)
              result = []
            } else {
              result = rows[table].filter(row => filters.every(filter => filter(row)))
              if (operation === 'update') {
                for (const row of result) {
                  Object.assign(row, payload)
                  if (table === 'task_occurrences' && !row.original_day) row.original_day = row.planned_day
                }
              }
            }
            resolve(failure ? { data: null, error: { message: 'Lost response' } }
              : { data: structuredClone(single ? result[0] ?? null : result), error: null })
          } catch (error) { reject(error) }
        },
      }
      return query
    },
  }
  return {
    client, rows, calls,
    fail(table, operation = 'insert', afterCommit = false) { failures.push({ table, operation, afterCommit }) },
    hold(table, operation, promise) { gate = { table, operation, promise } },
  }
}

export function memoryStorage() {
  const entries = new Map()
  return {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  }
}
