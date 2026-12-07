import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { createRun, projectFetch, readConfig } from '../scripts/check-planner-cloud-rls.mjs'

const ref = 'abcdefghijklmnopqrst'
const origin = `https://${ref}.supabase.co`
const key = 'sb_publishable_test_only'
const day = '2030-01-02'
const json = (data, status = 200) => Response.json(data, { status })
const denied = status => json({ code: '42501', message: 'mock permission denial' }, status)
const suiteArgs = ['--project-ref', ref]
const env = {
  PLANNER_CLOUD_URL: origin, PLANNER_CLOUD_PUBLISHABLE_KEY: key,
  PLANNER_TEST_EMAIL_A: 'a@example.invalid', PLANNER_TEST_EMAIL_B: 'b@example.invalid',
}

test('cloud preflight only accepts the exact explicit project and public key roles', () => {
  const jwt = role => `header.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.signature`
  assert.equal(readConfig(suiteArgs, env).url, origin)
  assert.equal(readConfig(suiteArgs, { ...env, PLANNER_CLOUD_URL: `${origin}/` }).ref, ref)
  assert.equal(readConfig(suiteArgs, { ...env, PLANNER_CLOUD_PUBLISHABLE_KEY: jwt('anon') }).ref, ref)
  for (const url of [`${origin}:443`, `${origin}/rest/v1`, `${origin}?x=1`, `${origin}.example.invalid`,
    origin.replace('https:', 'http:'), 'https://127.0.0.1']) {
    assert.throws(() => readConfig(suiteArgs, { ...env, PLANNER_CLOUD_URL: url }), /PLANNER_CLOUD_URL/)
  }
  for (const wrongKey of ['sb_secret_test_only', jwt('service_role'), jwt('authenticated')]) {
    assert.throws(() => readConfig(suiteArgs, { ...env, PLANNER_CLOUD_PUBLISHABLE_KEY: wrongKey }),
      /PLANNER_CLOUD_PUBLISHABLE_KEY/)
  }
  assert.throws(() => readConfig(suiteArgs, { ...env, PLANNER_TEST_EMAIL_B: ' A@example.invalid ' }), /email/)
  assert.throws(() => readConfig([], env), /project-ref/)
})

test('fetch is confined to the project API, refuses redirects, and preserves abort signals', async () => {
  let forwarded
  const fetch = projectFetch(origin, (input, init) => { forwarded = init; return json([]) })
  assert.throws(() => fetch('https://other.example.invalid/rest/v1/tasks'), /Заблоковано/)
  assert.throws(() => fetch(`${origin}/auth/v1/signup`), /Заблоковано/)
  assert.throws(() => fetch(`${origin}/rest/v1/../auth/v1/signup`), /Заблоковано/)
  assert.equal(forwarded, undefined)
  const abort = new AbortController()
  await fetch(new Request(`${origin}/rest/v1/tasks`, { signal: abort.signal }))
  assert.equal(forwarded.redirect, 'error')
  abort.abort()
  assert.equal(forwarded.signal.aborted, true)
})

// Real SDK serialization and response handling, with in-memory HTTP only.
function mockRun(fault) {
  const tasks = new Map()
  const receipts = new Set()
  const logs = []
  const requests = []
  let trippedAt = -1
  const getRows = (table, task) => {
    if (table === 'tasks') {
      const { occurrence: _o, execution: _e, ...row } = task
      return [row]
    }
    if (table === 'task_occurrences') return task.occurrence ? [task.occurrence] : []
    return task.execution ? [task.execution] : []
  }
  const trip = () => { trippedAt = requests.length - 1 }

  const fetch = async (input, init) => {
    const url = new URL(input)
    const path = url.pathname.split('/').at(-1)
    const bearer = new Headers(init.headers).get('authorization')
    const actor = bearer === `Bearer ${key}` ? null : bearer?.slice('Bearer '.length)
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, action: body?.p_action, method: init.method, actor })
    if (url.pathname.includes('/rpc/')) {
      if (!actor) return denied(401)
      if (path === 'planner_logical_day') return json(day)
      if (path === 'planner_load') {
        return json(body.p_account === actor ? {
          logical_day: day,
          items: [...tasks.values()].filter(task => task.user_id === actor)
            .map(task => ({ ...task, snapshot_compatible: true })),
        } : null)
      }
      const { p_account, p_task_id: id, p_action: action, p_version } = body
      if (p_account !== actor) return json('unavailable')
      const task = tasks.get(id)
      if (!task || task.user_id !== actor) {
        if (action === 'resume_create') return json('draft_missing')
        if (action !== 'create') return json('unavailable')
        if (receipts.has(id)) return json('creation_consumed')
        receipts.add(id)
        tasks.set(id, {
          id, title: body.p_title, user_id: actor, kind: 'once', metric: 'binary',
          planner_version: '0', archived_at: null, execution: null,
          occurrence: { id, task_id: id, user_id: actor, planned_day: null, original_day: null },
        })
        return json('applied')
      }
      if (p_version !== task.planner_version) return json('conflict')
      if (action === 'delete') {
        tasks.delete(id)
        return json('applied')
      }
      if (action === 'rename') task.title = body.p_title
      if (action === 'assign') {
        task.occurrence.planned_day = body.p_day
        task.occurrence.original_day ??= body.p_day
      }
      if (action === 'complete') task.execution = {
        id: body.p_execution_id, task_id: id, occurrence_id: id, user_id: actor, result_amount: 1, logical_day: day,
      }
      if (action === 'archive') task.archived_at = `${day}T12:01:00Z`
      if (action === 'restore') task.archived_at = null
      if (action === 'undo') task.execution = null
      task.planner_version = String(Number(task.planner_version) + 1)
      return json('applied')
    }
    if (path === 'planner_creation_receipts') return denied(403)
    if (init.method !== 'GET') {
      if (fault === 'write' && path === 'tasks' && init.method === 'POST') {
        trip()
        tasks.set(body.id, { ...body, kind: 'once', metric: 'binary', planner_version: '0' })
        return new Response(null, { status: 204 })
      }
      return denied(403)
    }
    const id = url.searchParams.get('id')?.slice(3)
    const taskId = url.searchParams.get('task_id')?.slice(3)
    const data = [...tasks.values()].flatMap(task => getRows(path, task)
      .filter(row => (!id || row.id === id) && (!taskId || row.task_id === taskId)))
    if (fault === 'read' && trippedAt === -1 && data.some(row => row.user_id !== actor) &&
        path === 'task_executions') {
      trip()
      return json(data)
    }
    return json(data.filter(row => row.user_id === actor))
  }

  const api = token => createClient(origin, key, { accessToken: async () => token, global: { fetch } })
  const accounts = ['A', 'B'].map(label => ({ label, owner: label, api: api(label) }))
  const runner = createRun(accounts, api(null), {
    signal: new AbortController().signal, report: line => logs.push(line),
  })
  return { runner, logs, tasks, receipts, requests, get trippedAt() { return trippedAt } }
}

test('the full cloud matrix succeeds over mocked HTTP without deleting receipts', async () => {
  const run = mockRun()
  await run.runner.verify()
  assert.equal(await run.runner.cleanup(), true)
  assert.equal(run.tasks.size, 0)
  assert.equal(run.receipts.size, 2)
  assert.equal(run.requests.filter(req => ['POST', 'PATCH', 'DELETE'].includes(req.method) &&
    ['tasks', 'task_occurrences', 'task_executions'].includes(req.path)).length, 18)
})

for (const [fault, message] of [['read', /розкрито чужі/], ['write', /не підтверджено відмову/]]) {
  test(`an unexpected ${fault} stops the matrix and cleanup stays on registered fixture IDs`, async () => {
    const run = mockRun(fault)
    const unrelated = { id: 'unrelated', user_id: 'A', title: 'Existing task', planner_version: '0' }
    run.tasks.set(unrelated.id, unrelated)
    await assert.rejects(run.runner.verify(), message)
    assert.equal(run.requests.length, run.trippedAt + 1)
    assert.ok(run.tasks.size > 1)
    assert.equal(await run.runner.cleanup(), true)
    assert.deepEqual([...run.tasks.values()], [unrelated])
    assert.ok(run.requests.slice(run.trippedAt + 1).filter(req => req.action).every(req => req.action === 'delete'))
    assert.equal(run.receipts.size, 2)
  })
}
