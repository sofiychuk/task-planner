import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as tick } from 'node:timers/promises'
import { IDBFactory } from 'fake-indexeddb'
import { bindAuthRevision, createAuthRuntime } from '../src/lib/auth-runtime.js'
import { createAuthClient } from '../src/lib/incoming-session.js'
import { createSessionStorage } from '../src/lib/session-storage.js'
import { deferred, storeWith } from './auth-test-utils.mjs'

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const fixture = (id, serial = 1, expires = Math.floor(Date.now() / 1000) + 3600) => ({
  access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: id, exp: expires, session_id: `sid-${id}` })}.${serial}`,
  refresh_token: `${id}-${serial}`, token_type: 'bearer', expires_at: expires, expires_in: expires - Math.floor(Date.now() / 1000),
  user: { id, email: `${id}@example.invalid` },
})
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'X-Supabase-Api-Version': '2024-01-01' },
})

function environment(t, initial, { refreshDeadline } = {}) {
  const key = `planner-auth-${crypto.randomUUID()}`
  const factory = new IDBFactory()
  const main = createSessionStorage(key, { factory })
  const http = [], runtimes = []
  const seed = initial ? main.register('fixture').then(ticket => main.publish(ticket, initial)) : main.open()
  function tab(handler, available = factory) {
    const context = new EventTarget()
    Object.assign(context, { indexedDB: available, BroadcastChannel })
    const storage = createSessionStorage(key, { factory: available })
    const read = storage.read
    storage.read = async options => { await seed; return read(options) }
    const config = {
      supabaseUrl: 'http://127.0.0.1:19873', publishableKey: 'synthetic', storageKey: key,
      fetchImpl: async (input, init) => {
        const url = new URL(input)
        const body = init.body && JSON.parse(init.body)
        assert.equal(url.origin, 'http://127.0.0.1:19873')
        http.push({ path: url.pathname, body })
        if (handler) {
          const result = await handler(url, init, body)
          if (result) return result
        }
        if (url.pathname.endsWith('/verify')) return response(fixture(body.token_hash))
        if (url.pathname.endsWith('/user')) {
          const jwt = new Headers(init.headers).get('authorization').split('.')[1]
          return response(fixture(JSON.parse(Buffer.from(jwt, 'base64url')).sub).user)
        }
        if (url.searchParams.get('grant_type') === 'refresh_token') {
          const [id, revision] = body.refresh_token.split('-')
          return response(fixture(id, Number(revision) + 1))
        }
        if (url.searchParams.get('grant_type') === 'password') return response(fixture(body.email[0]))
        if (url.pathname.endsWith('/signup')) return response(fixture(body.email[0]).user)
        if (url.pathname.endsWith('/logout')) return new Response(null, { status: 204 })
        if (/\/(recover|resend)$/.test(url.pathname)) return response({})
        assert.fail(`unexpected ${url.pathname}`)
      },
    }
    const auth = createAuthRuntime({ storage, config, context, background: false, refreshDeadline })
    runtimes.push(auth)
    return { auth, context, storage, config, vault: storage, key }
  }
  t.after(() => { for (const auth of runtimes) auth.dispose(); main.close() })
  return { tab, http, current: async () => { await seed; return main.read() } }
}

function attempt(format, type, id) {
  if (format === 'hash') return { tokenHash: id, type }
  const { access_token, refresh_token } = fixture(id)
  return { credentials: { access_token, refresh_token }, type }
}

for (const type of ['signup', 'recovery']) {
  for (const format of ['hash', 'implicit']) {
    for (const owner of [null, 'B', 'A']) {
      test(`${type} ${format}: ${owner || 'guest'} → B`, async t => {
        const env = environment(t, owner && fixture(owner))
        const a = env.tab(), b = env.tab()
        const store = await storeWith(a)
        const peer = await storeWith(b)
        await Promise.all([store.initialize(), peer.initialize()])
        const original = await env.current()
        const signal = new AbortController().signal
        const candidate = await store.prepareCallback(attempt(format, type, 'B'), signal)
        assert.equal(candidate.ok, true)
        assert.equal(candidate.requiresConfirmation, owner === 'A')
        assert.deepEqual(await env.current(), original)
        assert.equal(peer.user?.id ?? null, owner)
        if (owner === 'A') {
          const declined = new AbortController()
          assert.equal((await store.prepareCallback(attempt(format, type, 'B'), declined.signal)).ok, true)
          declined.abort()
          assert.equal((await store.commitCallback(declined.signal, true)).ok, false)
          assert.deepEqual(await env.current(), original)
        }
        const committed = await store.commitCallback(signal, owner === 'A')
        assert.deepEqual(committed, { ok: true, userId: 'B', generation: (await env.current()).generation })
        assert.equal((await env.current()).session.user.id, 'B')
        assert.equal(store.user.id, 'B')
        await tick(30)
        assert.equal(peer.user.id, 'B')
      })
    }
  }
}

test('two simultaneous callbacks and same-account re-login invalidate older consent', async t => {
  const env = environment(t, fixture('A'))
  const a = env.tab(), b = env.tab()
  await Promise.all([a.auth.initialize(), b.auth.initialize()])
  assert.equal((await env.current()).intent.seq, 1, 'initialization does not create a login intent')
  const signal = new AbortController().signal
  const old = await a.auth.verifyIncoming(attempt('hash', 'signup', 'B'), signal)
  const before = (await env.current()).generation
  assert.equal((await b.auth.signInWithPassword({ email: 'A@example.invalid', password: 'mock' })).error, null)
  assert.notEqual((await env.current()).generation, before)
  await assert.rejects(a.auth.acceptIncoming(old, signal), { code: 'account_changed' })
  const candidates = await Promise.all([a, b].map((tab, i) =>
    tab.auth.verifyIncoming(attempt('hash', 'signup', i ? 'C' : 'B'), signal)))
  const results = await Promise.allSettled([a, b].map((tab, i) => tab.auth.acceptIncoming(candidates[i], signal)))
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1)
  assert.equal(results.find(x => x.status === 'rejected').reason.code, 'account_changed')
  assert.equal((await env.current()).session.user.id, results.find(x => x.status === 'fulfilled').value.userId)
})

test('a former guest callback cannot commit after another tab signs in and out', async t => {
  const env = environment(t)
  const a = env.tab(), b = env.tab()
  await Promise.all([a.auth.initialize(), b.auth.initialize()])
  const signal = new AbortController().signal
  const candidate = await a.auth.verifyIncoming(attempt('hash', 'signup', 'B'), signal)
  await b.auth.signInWithPassword({ email: 'A@example.invalid', password: 'mock' })
  await b.auth.signOut()
  assert.equal((await env.current()).session, null)
  const tombstone = await env.current()
  await assert.rejects(a.auth.acceptIncoming(candidate, signal), { code: 'account_changed' })
  assert.deepEqual(await env.current(), tombstone)
})

test('late isolated exchange failure leaves the latest session untouched; no cached session for an incomplete OTP', async t => {
  const refreshing = deferred(), release = deferred()
  const env = environment(t, fixture('A'))
  const a = env.tab(async url => {
    if (url.pathname.endsWith('/verify')) return response(fixture('B').user)
    if (url.searchParams.get('grant_type') === 'refresh_token') {
      refreshing.resolve()
      return release.promise
    }
  })
  const b = env.tab()
  await Promise.all([a.auth.initialize(), b.auth.initialize()])
  const signal = new AbortController().signal
  await assert.rejects(a.auth.verifyIncoming(attempt('hash', 'signup', 'B'), signal), { code: 'otp_expired' })
  const candidate = await a.auth.verifyIncoming(attempt('implicit', 'recovery', 'B'), signal)
  const handoff = a.auth.acceptIncoming(candidate, signal)
  await refreshing.promise
  await b.auth.signInWithPassword({ email: 'C@example.invalid', password: 'mock' })
  const newer = await env.current()
  release.resolve(response({ code: 'refresh_token_not_found', message: 'expired' }, 400))
  await assert.rejects(handoff, { code: 'refresh_token_not_found' })
  assert.deepEqual(await env.current(), newer)
  await assert.rejects(a.auth.signOut({ expectedGeneration: candidate.before.generation }), { code: 'account_changed' })
  assert.deepEqual(await env.current(), newer)
})

test('same-generation refresh permits held consent, while its losing SDK write cannot overwrite the winner', async t => {
  const entered = deferred(), deferredA = deferred()
  const env = environment(t, fixture('A'))
  const a = env.tab(async url => {
    if (url.searchParams.get('grant_type') === 'refresh_token') { entered.resolve(); return deferredA.promise }
  })
  const b = env.tab()
  await Promise.all([a.auth.initialize(), b.auth.initialize()])
  const signal = new AbortController().signal
  const candidate = await a.auth.verifyIncoming(attempt('hash', 'recovery', 'B'), signal)
  const before = await env.current()
  const slow = a.auth.refreshSession()
  await entered.promise
  assert.equal((await b.auth.refreshSession()).data.session.refresh_token, 'A-2')
  deferredA.resolve(response(fixture('A', 3)))
  assert.equal((await slow).error.code, 'account_changed')
  assert.equal((await env.current()).session.refresh_token, 'A-2')
  assert.equal((await env.current()).generation, before.generation)
  assert.notEqual((await env.current()).revision, before.revision)
  assert.equal((await a.auth.acceptIncoming(candidate, signal)).userId, 'B')
})

test('a short JWT lifetime does not make rebinding start a background refresh loop', async t => {
  for (const ttl of [60, 105]) {
    const env = environment(t, fixture('A'))
    const a = env.tab(async url => {
      if (url.searchParams.get('grant_type') === 'refresh_token') {
        return response(fixture('A', 2, Math.floor(Date.now() / 1000) + ttl))
      }
    })
    await a.auth.initialize()
    const before = await env.current()
    assert.equal((await a.auth.refreshSession()).error, null)
    await tick(60)
    assert.equal(env.http.filter(entry => entry.body?.refresh_token).length, 1)
    assert.equal((await env.current()).generation, before.generation)
    assert.equal((await env.current()).session.refresh_token, 'A-2')
  }
})

for (const ok of [true, false]) {
  test(`late ${ok ? 'successful' : 'failed'} refresh cannot write or remove the new session`, async t => {
    const entered = deferred(), result = deferred()
    const env = environment(t, fixture('A'))
    const a = env.tab(async url => {
      if (url.searchParams.get('grant_type') === 'refresh_token') { entered.resolve(); return result.promise }
    })
    const b = env.tab()
    await Promise.all([a.auth.initialize(), b.auth.initialize()])
    const old = a.auth.refreshSession()
    await entered.promise
    const signal = new AbortController().signal
    const candidate = await b.auth.verifyIncoming(attempt('hash', 'signup', 'B'), signal)
    await b.auth.acceptIncoming(candidate, signal)
    result.resolve(ok ? response(fixture('A', 2)) : response({ code: 'refresh_token_not_found', message: 'expired' }, 400))
    assert.ok((await old).error)
    assert.equal((await env.current()).session.user.id, 'B')
  })
}

test('storage CAS also rejects SDK writes made after its post-network read, without false SDK events', async t => {
  const env = environment(t, fixture('A'))
  const a = env.tab(), b = env.tab()
  await a.auth.initialize()
  const old = await env.current()
  const entered = deferred(), proceed = deferred()
  const adapter = bindAuthRevision(a.vault, a.key, old, { changed: () => assert.fail('obsolete write published') })
  const raw = createAuthClient({ ...a.config, persistSession: true, autoRefreshToken: false, storage: {
    ...adapter, async setItem(...args) { entered.resolve(); await proceed.promise; return adapter.setItem(...args) },
  } })
  t.after(() => raw.dispose())
  const events = []
  raw.onAuthStateChange(event => events.push(event))
  await raw.initialize()
  const pending = raw.refreshSession()
  await entered.promise
  await b.vault.publish(await b.vault.register('test'), fixture('B'))
  proceed.resolve()
  await assert.rejects(pending, { code: 'STALE_REVISION' })
  await assert.rejects(adapter.removeItem(a.key), { code: 'STALE_REVISION' })
  assert.ok(!events.includes('TOKEN_REFRESHED') && !events.includes('SIGNED_OUT'))
  assert.equal((await env.current()).session.user.id, 'B')
})

test('logout is local before revocation; a delayed failure cannot remove a newer sign-in', async t => {
  const revoke = deferred(), entered = deferred()
  const env = environment(t, fixture('A'))
  const a = env.tab(async (url, init) => {
    if (url.pathname.endsWith('/logout')) {
      assert.match(new Headers(init.headers).get('authorization'), /^Bearer /)
      entered.resolve()
      return revoke.promise
    }
  })
  const b = env.tab()
  const store = await storeWith(a)
  await Promise.all([store.initialize(), b.auth.initialize()])
  const out = store.signOut()
  await entered.promise
  assert.equal((await env.current()).session, null)
  assert.equal(store.user, null)
  await b.auth.signInWithPassword({ email: 'B@example.invalid', password: 'mock' })
  revoke.resolve(response({ code: 'unexpected_failure', message: 'failed' }, 418))
  assert.equal((await out).ok, true)
  await tick(30)
  assert.equal(store.user.id, 'B')
  assert.equal((await env.current()).session.user.id, 'B')
})

test('denied IndexedDB blocks authentication without HTTP or losing the confirmed identity; retry reopens it', async t => {
  const env = environment(t, fixture('A'))
  const { auth, vault } = env.tab()
  const events = []
  auth.onAuthStateChange(event => events.push(event))
  assert.equal((await auth.initialize()).error, null)
  const read = vault.read
  vault.read = async () => { throw Object.assign(new Error('unavailable'), { code: 'OPEN_TIMEOUT' }) }
  const signal = new AbortController().signal
  await assert.rejects(auth.verifyIncoming({ tokenHash: 'B' }, signal), { code: 'OPEN_TIMEOUT' })
  assert.equal((await auth.getSession()).error.code, 'OPEN_TIMEOUT')
  assert.equal(env.http.length, 0)
  assert.ok(!events.includes('SIGNED_OUT'))
  vault.close()
  vault.read = read
  assert.equal((await auth.initialize()).error, null)
  assert.equal((await auth.getSession()).data.session.user.id, 'A')
})

test('closure after isolated verification prevents callback publication', async t => {
  const env = environment(t, fixture('A'))
  const { auth } = env.tab()
  await auth.initialize()
  const close = new AbortController()
  const pending = await auth.verifyIncoming({ tokenHash: 'B', type: 'signup' }, close.signal)
  close.abort()
  await assert.rejects(auth.acceptIncoming(pending, close.signal), { code: 'auth_callback_cancelled' })
  assert.equal((await env.current()).session.user.id, 'A')
})

test('a timeout after committed refresh publishes only the authoritative revision and does not replay', async t => {
  const env = environment(t, fixture('A'), { refreshDeadline: 120 })
  const tab = env.tab()
  const auth = await storeWith(tab)
  await auth.initialize()
  const start = await env.current()
  const delay = deferred()
  const rotate = tab.storage.rotate
  tab.storage.rotate = async (...args) => {
    const committed = await rotate(...args)
    await delay.promise
    return committed
  }
  const result = await tab.auth.refreshSession()
  const current = await env.current()
  assert.equal(result.error.code, 'auth_network_timeout')
  assert.equal(current.generation, start.generation)
  assert.equal(current.revision, start.revision + 1)
  assert.equal(auth.session.refresh_token, 'A-2')
  delay.resolve()
  assert.equal((await tab.auth.getSession()).data.session.refresh_token, 'A-2')
  assert.equal(env.http.length, 1)
})

test('foreground and background share a bounded SDK refresh; a late response cannot write or emit', async t => {
  const env = environment(t, fixture('A'), { refreshDeadline: 150 })
  const started = deferred(), reply = deferred()
  const tab = env.tab(async url => {
    if (url.searchParams.get('grant_type') === 'refresh_token') {
      started.resolve()
      return reply.promise
    }
  })
  await tab.vault.rotate(await env.current(), fixture('A', 1, Math.floor(Date.now() / 1000) - 1))
  const before = await env.current()
  const events = []
  await tab.auth.initialize()
  tab.auth.onAuthStateChange(event => events.push(event))
  const background = tab.auth.refreshSession()
  await started.promise
  const foreground = tab.auth.getSession()
  const results = await Promise.all([background, foreground])
  assert.deepEqual(results.map(r => r.error.code), ['auth_network_timeout', 'auth_network_timeout'])
  assert.equal(env.http.length, 1)
  reply.resolve(response(fixture('A', 2)))
  await tick(25)
  assert.deepEqual(await env.current(), before)
  assert.deepEqual(events, [])
  assert.equal((await env.tab().auth.getSession()).data.session.refresh_token, 'A-2')
})

for (const kind of ['password', 'callback', 'otp', 'cancel', 'sign-out']) {
  test(`background expiry with an admitted ${kind}; old consent stays fenced`, async t => {
    const env = environment(t, fixture('A'))
    const expire = deferred(), refreshArrived = deferred(), reply = deferred(), arrived = deferred()
    const a = env.tab(async url => {
      if (url.searchParams.get('grant_type') === 'refresh_token') { refreshArrived.resolve(); return expire.promise }
    })
    const b = env.tab(async url => {
      if (url.searchParams.get('grant_type') === 'password') { arrived.resolve(); return reply.promise }
    })
    await a.auth.initialize()
    const start = await env.current()
    const controller = new AbortController()
    const { signal } = controller
    const candidate = await a.auth.verifyIncoming(attempt('hash', 'recovery', 'C'), signal)
    const incoming = await a.auth.verifyIncoming(attempt(kind === 'otp' ? 'hash' : 'implicit', 'recovery', 'B'), signal)
    await a.vault.rotate(start, fixture('A', 2, Math.floor(Date.now() / 1000) - 1))
    const refreshing = a.auth.refreshSession()
    await refreshArrived.promise
    if (kind === 'otp') {
      const publish = b.vault.publish
      b.vault.publish = async (...args) => {
        arrived.resolve()
        await reply.promise
        return publish(...args)
      }
    } else if (['callback', 'cancel'].includes(kind)) {
      b.config.fetchImpl = async () => { arrived.resolve(); return reply.promise }
    }
    const password = ['password', 'sign-out'].includes(kind)
    const pending = password
      ? b.auth.signInWithPassword({ email: 'B@example.invalid', password: 'mock' })
      : b.auth.acceptIncoming(incoming, signal)
    void pending.catch(() => {})
    await arrived.promise
    const admitted = await env.current()
    expire.resolve(response({ code: 'refresh_token_not_found', message: 'expired' }, 400))
    await refreshing
    const empty = await env.current()
    assert.equal(empty.session, null)
    assert.equal(empty.intent.seq, admitted.intent.seq)
    assert.notEqual(empty.generation, start.generation)
    await assert.rejects(a.auth.acceptIncoming(candidate, signal), { code: 'account_changed' })
    if (kind === 'cancel') {
      controller.abort()
      await assert.rejects(pending, { code: 'auth_callback_cancelled' })
      reply.resolve(response(fixture('B')))
      assert.deepEqual(await env.current(), { ...empty, intent: { ...empty.intent, phase: 'failed' } })
      return
    }
    if (kind === 'sign-out') {
      assert.equal((await a.auth.signOut({ expectedGeneration: empty.generation })).error, null)
      const exited = await env.current()
      reply.resolve(response(fixture('B')))
      await assert.rejects(pending, { code: 'account_changed' })
      assert.deepEqual(await env.current(), exited)
      assert.equal(exited.intent.kind, 'out')
      return
    }
    reply.resolve(response(fixture('B')))
    const result = await pending
    assert.equal(password ? result.data.session.user.id : result.userId, 'B')
    assert.equal((await env.current()).session.user.id, 'B')
    if (kind === 'otp') {
      assert.equal(env.http.filter(({ body }) => body?.token_hash === 'B').length, 1)
      await assert.rejects(b.auth.acceptIncoming(incoming, signal), { code: 'account_changed' })
      assert.equal(env.http.filter(({ body }) => body?.token_hash === 'B').length, 1)
    }
  })
}

test('an exact implicit replay cannot restore an expired predecessor or leave a live intent', async t => {
  const env = environment(t, fixture('A'))
  const tab = env.tab(), expiring = env.tab(async url => {
    if (url.searchParams.get('grant_type') === 'refresh_token') {
      return response({ code: 'refresh_token_not_found', msg: 'expired' }, 400)
    }
  })
  const signal = new AbortController().signal
  const candidate = await tab.auth.verifyIncoming(attempt('implicit', 'recovery', 'A'), signal)
  await tab.vault.rotate(await env.current(), fixture('A', 1, Math.floor(Date.now() / 1000) - 1))
  const keep = tab.vault.keepSession, reached = deferred(), release = deferred()
  tab.vault.keepSession = async (...args) => {
    reached.resolve()
    await release.promise
    return keep(...args)
  }
  const result = tab.auth.acceptIncoming(candidate, signal)
  void result.catch(() => {})
  await reached.promise
  assert.equal((await expiring.auth.refreshSession()).error.code, 'refresh_token_not_found')
  release.resolve()
  await assert.rejects(result, { code: 'account_changed' })
  const current = await env.current()
  assert.equal(current.intent.phase, 'failed')
  assert.equal(current.session, null)
})
