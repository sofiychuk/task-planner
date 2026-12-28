import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'
import { IDBFactory } from 'fake-indexeddb'
import { effectScope, reactive } from 'vue'
import { usePlanner } from '../src/composables/usePlanner.js'
import { createCommandJournal, indexedCommandStore } from '../src/lib/command-journal.js'
import { createPlannerRepository } from '../src/lib/planner.js'
import { createPlannerTransport, isPlannerNotSent } from '../src/lib/planner-transport.js'
import { memoryStorage } from './planner-test-utils.mjs'

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'bbbbbbbb-0000-4000-8000-000000000002'
const supabaseUrl = 'http://127.0.0.1:19873'
const publishableKey = 'synthetic-local-key'
const emptyList = { logical_day: '2026-12-24', items: [], settings: {} }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status })
const session = (id, access_token = id) => ({ access_token, user: { id } })

test('Planner uses the token returned by a real SDK refresh, including v2 fallback and all probes', async t => {
  const key = 'planner-session-test'
  const now = Math.floor(Date.now() / 1000)
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const sdkSession = (expires_at, refresh_token) => ({
    ...session(A, `${b64({ alg: 'HS256' })}.${b64({ sub: A, exp: expires_at })}.fixture`),
    expires_at, refresh_token, expires_in: 3600, token_type: 'bearer',
  })
  const stale = sdkSession(now - 300, 'previous'), fresh = sdkSession(now + 3600, 'rotated')
  const storage = memoryStorage()
  storage.setItem(key, JSON.stringify(fresh))
  let refreshes = 0
  const sdk = createClient(supabaseUrl, publishableKey, {
    auth: { storage, storageKey: key, detectSessionInUrl: false, autoRefreshToken: false },
    global: { fetch(input) {
      assert.equal(`${new URL(input).origin}${new URL(input).pathname}`, `${supabaseUrl}/auth/v1/token`)
      refreshes++
      return Promise.resolve(json(fresh))
    } },
  })
  t.after(() => sdk.auth.dispose())
  await sdk.auth.initialize()
  storage.setItem(key, JSON.stringify(stale))
  let fallback = true
  const calls = []
  const transport = createPlannerTransport({
    supabaseUrl, publishableKey, auth: sdk.auth, accountId: A, isCurrent: () => true,
    async fetchImpl(input, init) {
      const name = new URL(input).pathname.split('/').at(-1)
      calls.push(name)
      assert.equal(new URL(input).origin, supabaseUrl)
      assert.equal(init.headers.get('Authorization'), `Bearer ${fresh.access_token}`)
      assert.equal(init.headers.get('apikey'), publishableKey)
      assert.equal(JSON.parse(init.body).p_account, A)
      if (name === 'planner_load_v2' && fallback) return json({ code: 'PGRST202', message: 'Missing v2' }, 404)
      return json(name === 'planner_quantity_history' ? null : name === 'planner_mutate_v2' ? 'unavailable'
        : name === 'planner_set_quantity_history_mode' ? 'invalid' : emptyList)
    },
  })
  const repo = createPlannerRepository(transport, A, { quantity: true })
  assert.deepEqual(await repo.load(), emptyList)
  fallback = false
  assert.deepEqual(await repo.load({ probe: true }), emptyList)
  assert.deepEqual(calls, ['planner_load_v2', 'planner_load', 'planner_load_v2',
    'planner_mutate_v2', 'planner_quantity_history', 'planner_set_quantity_history_mode'])
  assert.equal(refreshes, 1)
})

test('Planner distinguishes local session refusal from a dispatched write failure and checks generation after refresh', async () => {
  let resolve, current = true, fetches = 0
  const auth = { getSession: () => new Promise(r => { resolve = r }) }
  const transport = createPlannerTransport({
    supabaseUrl, publishableKey, accountId: A, auth, isCurrent: () => current,
    fetchImpl() { fetches++; throw new TypeError('network disconnected') },
  })
  const write = () => transport.rpc('planner_mutate', { p_account: A, p_action: 'archive' })
  const pending = write()
  await Promise.resolve()
  assert.ok(resolve)
  current = false
  resolve({ data: { session: session(A) } })
  await assert.rejects(pending, isPlannerNotSent)
  current = true
  for (const response of [
    { data: { session: session(B) } },
    { data: { session: null } },
    { data: { session: null }, error: { name: 'AuthRetryableFetchError' } },
  ]) {
    auth.getSession = async () => response
    await assert.rejects(write(), isPlannerNotSent)
  }
  auth.getSession = async () => { throw new TypeError('network disconnected before checking session') }
  await assert.rejects(write(), isPlannerNotSent)
  assert.equal(fetches, 0)
  auth.getSession = async () => ({ data: { session: session(A) } })
  const sent = await write()
  assert.ok(sent.error)
  assert.equal(isPlannerNotSent(sent.error), false)
  assert.equal(fetches, 1)
})

test('Planner does not accept an absence proof with a rotated token or a changed generation', async () => {
  let token = 'original', current = true, fetches = 0, rotate = true
  const transport = createPlannerTransport({
    supabaseUrl, publishableKey, accountId: A, isCurrent: () => current,
    auth: { getSession: async () => ({ data: { session: session(A, token) } }) },
    verifyUser: async verified => {
      assert.equal(verified, token)
      if (rotate) token = 'rotated'
      return { data: { user: { id: A } } }
    },
    fetchImpl(_input, init) {
      fetches++
      assert.equal(init.headers.get('authorization'), 'Bearer rotated')
      current = false
      return Promise.resolve(json([]))
    },
  })
  assert.equal(await transport.quantityTaskAbsent('task'), false)
  assert.equal(fetches, 0, 'verification of the old token cannot authorize the GET with the new token')
  rotate = false
  assert.equal(await transport.quantityTaskAbsent('task'), false)
  assert.equal(fetches, 1, 'a late empty response from a disposed view cannot prove absence')
})

test('the same user ID cannot admit an old generation or an unrelated JWT', async () => {
  const jwt = id => `fixture.${Buffer.from(JSON.stringify({ sub: id })).toString('base64url')}.fixture`
  let row, sends = 0
  const transport = createPlannerTransport({
    supabaseUrl, publishableKey, accountId: A, sessionGeneration: 'A-before', isCurrent: () => true,
    auth: { getSession: async () => row },
    fetchImpl() { sends++; return Promise.resolve(json('applied')) },
  })
  const send = () => transport.rpc('planner_mutate', { p_account: A, p_action: 'archive' })
  for (const code of ['BLOCKED', 'OPEN_TIMEOUT']) {
    row = { error: { code } }
    await assert.rejects(send(), isPlannerNotSent)
  }
  row = { data: { generation: 'A-after', session: session(A, jwt(A)) } }
  await assert.rejects(send(), isPlannerNotSent)
  row = { data: { generation: 'A-before', session: session(A, jwt(B)) } }
  await assert.rejects(send(), isPlannerNotSent)
  assert.equal(sends, 0)
  row.data.session = session(A, jwt(A))
  assert.equal((await send()).data, 'applied')
  assert.equal(sends, 1)
})

for (const quantity of [false, true]) {
  test(`Planner records not_sent after durable admission without discarding the original proof (Quantity ${quantity})`, async t => {
    const scope = effectScope()
    const journal = createCommandJournal({ store: indexedCommandStore({ indexedDB: new IDBFactory() }) })
    t.after(() => { scope.stop(); journal.release() })
    const auth = reactive({ user: { id: A } }), writes = []
    let sdkOwner = A
    const createTransport = (accountId, isCurrent) => createPlannerTransport({
      supabaseUrl, publishableKey, accountId, isCurrent,
      auth: { getSession: async () => ({ data: { session: session(sdkOwner) } }) },
      async fetchImpl(input, init) {
        const name = new URL(input).pathname.split('/').at(-1), args = JSON.parse(init.body)
        assert.equal(init.headers.get('authorization'), `Bearer ${args.p_account}`)
        if (name.startsWith('planner_load')) return json(emptyList)
        if (name === 'planner_quantity_history') return json(null)
        if (name === 'planner_set_quantity_history_mode') return json('invalid')
        if (!args.p_task_id) return json('unavailable')
        assert.equal(name, quantity ? 'planner_mutate_v2' : 'planner_mutate')
        const [row] = await journal.list(A)
        assert.equal(row.command.id, args.p_request_id ?? args.p_task_id)
        writes.push(args)
        if (writes.length === 1) throw new Error('response lost after fetch')
        return json('applied')
      },
    })
    const p = scope.run(() => usePlanner({ auth, createTransport, storage: memoryStorage(), journal, enableQuantity: quantity }))
    for (let i = 0; i < 200 && (!p.ready.value || p.journalStatus.value !== 'ready'); i++) await delay(5)
    assert.equal(p.journalStatus.value, 'ready')
    p.title.value = 'Retain this exact input'
    const config = quantity ? { metric: 'count', unit_label: 'kg', step: '1', target_min: null, target_max: null } : null
    assert.equal(await p.create('', config), false)
    const [before] = await journal.list(A)
    sdkOwner = B
    assert.equal(await p.create(), false)
    assert.equal(writes.length, 1)
    assert.match(p.error.value, /Запит не надіслано/)
    const [after] = await journal.list(A)
    assert.deepEqual(after.command, before.command)
    assert.deepEqual(after.evidence.attempts[0], before.evidence.attempts[0])
    assert.equal(quantity ? after.evidence.attempts[1].result.type : after.evidence.attempts[1].result, 'not_sent')
    assert.equal(p.title.value, 'Retain this exact input')
    assert.deepEqual(await journal.list(B), [])
    sdkOwner = A
    assert.equal(await p.reload(), true)
    assert.equal(writes.length, 1, 'recovery does not replay any mutation')
    await p.create()
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[0], writes[1], 'explicit retry preserves the wire command')
  })
}
