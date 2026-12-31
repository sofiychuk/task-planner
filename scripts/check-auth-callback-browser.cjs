// Production UI + real Supabase SDK and native IndexedDB.
// No cloud traffic: only the local frontend and mocked loopback Auth/REST.
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { readFile } = require('node:fs/promises')
const { resolve, basename } = require('node:path')

const { key, dbName, authRow } = require('./auth-browser-fixture.cjs')
const api = 'http://127.0.0.1:19873'
const b64 = data => Buffer.from(JSON.stringify(data)).toString('base64url')
const session = (id, seq = 'mail') => {
  const exp = Math.floor(Date.now() / 1000) + 3600
  return {
    access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: id, exp, session_id: `${id}-${seq}` })}.fixture`,
    refresh_token: `${id}:${seq}`, expires_at: exp, expires_in: 3600, token_type: 'bearer',
    user: { id, aud: 'authenticated', email: `${id}@example.test` },
  }
}
const local = (page, value) => page.evaluate(authRow, { dbName, value })
const link = (type, format, owner) => {
  if (format === 'hash') return `/auth/callback?token_hash=${owner}&type=${type}`
  const { access_token, refresh_token } = session(owner)
  return `/auth/callback#${new URLSearchParams({ access_token, refresh_token, type })}`
}
const button = (page, label) => page.getByRole('button', { name: label, exact: true })
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const consent = 'Перейти до іншого акаунта'
const confirm = page => button(page, consent)
const deferred = () => {
  let resolve
  const promise = new Promise(ready => { resolve = ready })
  return { promise, resolve }
}
const pinia = page => page.evaluate(() => {
  const auth = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('auth')
  return { id: auth.user?.id ?? null, generation: auth.sessionGeneration }
})
const login = (page, id) => page.evaluate(id => document.querySelector('#app').__vue_app__
  .config.globalProperties.$pinia._s.get('auth').signIn({ email: `${id}@example.test`, password: 'test-password' }), id)
const foreground = page => page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  window.dispatchEvent(new Event('focus'))
})
async function bounded(promise, label) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 10000)
    })])
  } finally { clearTimeout(timer) }
}

async function run() {
  const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR, PLANNER_ENGINE = 'chromium' } = process.env
  assert.ok(PLANNER_BROWSER_MODULE && PLANNER_BUILD_DIR)
  const kinds = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/auth-fixture') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>')
    const parts = path.startsWith('/assets/') ? ['assets', basename(path)] : ['index.html']
    try {
      const data = await readFile(resolve(PLANNER_BUILD_DIR, ...parts))
      res.writeHead(200, { 'content-type': kinds[parts.at(-1).split('.').at(-1)] }).end(data)
    } catch { res.writeHead(404).end() }
  })
  await new Promise((ok, reject) => server.once('error', reject).listen(0, '127.0.0.1', ok))
  const app = `http://127.0.0.1:${server.address().port}`
  let browser
  try {
    browser = await require(resolve(PLANNER_BROWSER_MODULE))[PLANNER_ENGINE].launch(PLANNER_ENGINE === 'chromium' ?
      { executablePath: PLANNER_CHROME, args: ['--disable-background-networking'] } : {})
    async function scenario(test, { owner, unsupported = false, handler } = {}) {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      context.setDefaultTimeout(12000)
      const calls = [], errors = []
      context.on('page', page => page.on('pageerror', error => errors.push(error.stack || error.message)))
      if (unsupported) await context.addInitScript(() =>
        Object.defineProperty(window, 'indexedDB', { value: undefined }))
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.origin === app) return route.continue()
        if (url.origin !== api) return route.abort()
        const headers = { 'access-control-allow-origin': app, 'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS', 'X-Supabase-Api-Version': '2024-01-01' }
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
        const json = (value, status = 200) => route.fulfill({ status, headers, json: value })
        const data = request.postDataJSON()
        const authorization = await request.headerValue('authorization')
        const claims = authorization?.includes('.') ?
          JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url')) : null
        calls.push({ path: url.pathname, method: request.method(), data, claims })
        if (handler && await handler({ url, json, request })) return
        if (url.pathname.endsWith('/verify')) return json(session(data.token_hash))
        if (url.pathname.endsWith('/user')) return json(session(claims.sub).user)
        if (url.searchParams.get('grant_type') === 'refresh_token') {
          const [id, seq] = data.refresh_token.split(':')
          return json(session(id, seq))
        }
        if (url.searchParams.get('grant_type') === 'password') return json(session(data.email.split('@')[0], 'password'))
        if (url.pathname.endsWith('/signup')) return json(session('B').user)
        if (url.pathname.endsWith('/logout')) return route.fulfill({ status: 204, headers })
        if (/\/(recover|resend)$/.test(url.pathname)) return json({})
        if (url.pathname.includes('/rest/v1/')) {
          assert.ok(!data?.p_account || claims?.sub === data.p_account)
          if (url.pathname.endsWith('/planner_read_account_zone')) return json({ code: 'PGRST202' }, 404)
          return json({ logical_day: '2026-12-27', items: [], settings: { quantity_history_mode: 'simple' } })
        }
        assert.fail(`unexpected local API ${url.pathname}`)
      })
      try {
        const startup = await context.newPage()
        await startup.goto(`${app}/auth-fixture`)
        assert.equal(await startup.evaluate(() => typeof indexedDB?.open === 'function'), !unsupported)
        if (owner) await local(startup, session(owner, 'older'))
        await test({ context, startup, calls })
        assert.deepEqual(errors, [])
      } finally { await context.close() }
    }

    for (const type of ['signup', 'recovery']) {
      for (const format of ['hash', 'implicit']) {
        for (const owner of [null, 'B', 'A']) {
          await scenario(async ({ context, startup, calls }) => {
            const peer = await context.newPage()
            await peer.goto(`${app}/`)
            await heading(peer, owner ? 'Dashboard' : 'Вхід').waitFor()
            const before = await local(startup)
            const callback = await context.newPage()
            await callback.goto(`${app}${link(type, format, 'B')}`)
            if (owner === 'A') {
              await confirm(callback).waitFor()
              assert.deepEqual(await local(startup), before)
              assert.equal((await pinia(peer)).id, 'A')
              assert.ok(await callback.getByText(/також зміниться в інших вкладках/).isVisible())
              await confirm(callback).click()
            }
            const success = type === 'recovery' ? 'Новий пароль' : 'Email підтверджено'
            await heading(callback, success).waitFor()
            if (type === 'recovery') {
              await callback.getByLabel('Новий пароль', { exact: true }).waitFor()
              await callback.reload()
              await callback.getByLabel('Новий пароль', { exact: true }).waitFor()
              await callback.getByLabel('Новий пароль', { exact: true }).fill('new-password')
              await callback.getByLabel('Підтвердіть новий пароль').fill('new-password')
              await button(callback, 'Зберегти новий пароль').click()
              await heading(callback, 'Пароль оновлено').waitFor()
              assert.deepEqual(calls.filter(call => call.method === 'PUT').map(call => call.claims.sub), ['B'])
            }
            assert.equal((await local(startup)).session.user.id, 'B')
            assert.equal((await pinia(callback)).id, 'B')
            await peer.getByText('B@example.test', { exact: true }).waitFor()
            assert.equal((await pinia(peer)).id, 'B')
            assert.doesNotMatch(callback.url(), /token_hash|access_token|refresh_token|recoveryAttempt/)
            assert.equal(calls.filter(call => call.path.endsWith('/verify')).length, format === 'hash' ? 1 : 0)
          }, { owner })
        }
      }
    }
    await scenario(async ({ context, startup, calls }) => {
      await startup.goto(`${app}/`)
      await heading(startup, 'Dashboard').waitFor()
      const before = await local(startup)
      const aborted = await context.newPage()
      await aborted.goto(`${app}${link('recovery', 'implicit', 'B')}`)
      await confirm(aborted).waitFor()
      await button(aborted, 'Залишитися в поточному акаунті').click()
      await heading(aborted, 'Dashboard').waitFor()
      assert.deepEqual(await local(startup), before)
      assert.equal(calls.filter(call => call.data?.refresh_token).length, 0)
      const pending = await context.newPage()
      await pending.goto(`${app}${link('signup', 'hash', 'B')}`)
      await confirm(pending).waitFor()
      await pending.close()
      assert.deepEqual(await local(startup), before)
      const next = await context.newPage()
      const stale = await context.newPage()
      await Promise.all([next.goto(`${app}${link('signup', 'hash', 'B')}`), stale.goto(`${app}${link('signup', 'hash', 'C')}`)])
      await Promise.all([confirm(next).waitFor(), confirm(stale).waitFor()])
      await confirm(next).click()
      await heading(next, 'Email підтверджено').waitFor()
      await confirm(stale).click()
      await stale.getByText(/Акаунт змінився/).waitFor()
      assert.equal((await local(startup)).session.user.id, 'B')
      // A late SDK payload cannot replace the authority or the Pinia identity.
      await stale.evaluate(key => {
        const bus = new BroadcastChannel(`planner:auth-hints:${key}`)
        bus.postMessage({ event: 'SIGNED_IN', session: { user: { id: 'C' } } })
        bus.close()
      }, key)
      await startup.getByText('B@example.test', { exact: true }).waitFor()
      assert.equal((await pinia(startup)).id, 'B')
    }, { owner: 'A' })

    for (const successfulRefresh of [true, false]) {
      const entered = deferred(), release = deferred(), completed = deferred()
      await scenario(async ({ context, startup }) => {
        await startup.goto(`${app}/`)
        await heading(startup, 'Dashboard').waitFor()
        const callback = await context.newPage()
        await callback.goto(`${app}${link('signup', 'hash', 'B')}`)
        await confirm(callback).waitFor()
        let timer
        try {
           // Induce a foreground SDK refresh in the peer
          // while this tab already holds consent for the same generation.
          await callback.evaluate(authRow, { dbName, expire: true })
          await foreground(startup)
          await Promise.race([entered.promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('native SDK refresh never started')), 10000)
          })])
          await confirm(callback).click()
          await heading(callback, 'Email підтверджено').waitFor()
          const committed = await local(callback)
          release.resolve()
          await completed.promise
          await startup.getByText('B@example.test', { exact: true }).waitFor()
          assert.deepEqual(await local(startup), committed)
          assert.equal((await pinia(startup)).id, 'B')
        } finally {
          clearTimeout(timer)
          release.resolve()
        }
      }, { owner: 'A', handler: async ({ url, json, request }) => {
        if (url.searchParams.get('grant_type') !== 'refresh_token' ||
          request.postDataJSON()?.refresh_token !== 'A:older') return false
        entered.resolve()
        await release.promise
        try {
          await (successfulRefresh ? json(session('A', 'older')) :
            json({ code: 'refresh_token_not_found', message: 'expired' }, 400))
        } finally { completed.resolve() }
        return true
      } })
    }

    for (const kind of ['success', 'failed', 'same-account']) {
      const refreshIn = deferred(), refreshOut = deferred(), loginIn = deferred(), loginOut = deferred()
      const id = kind === 'same-account' ? 'A' : 'B'
      await scenario(async ({ context, startup }) => {
        try {
          const peer = await context.newPage()
          await startup.goto(`${app}/`)
          await peer.goto(`${app}/`)
          await heading(peer, 'Dashboard').waitFor()
          await heading(startup, 'Dashboard').waitFor()
          await peer.evaluate(authRow, { dbName, expire: true })
          await foreground(startup)
          await bounded(refreshIn.promise, 'refresh not received')
          const incoming = login(peer, id)
          void incoming.catch(() => {})
          await bounded(loginIn.promise, 'login not received')
          const before = await local(peer)
          assert.equal(before.intent.phase, 'pending')
          refreshOut.resolve()
          await heading(startup, 'Вхід').waitFor()
          const cleared = await local(peer)
          assert.equal(cleared.session, null)
          assert.equal(cleared.intent.seq, before.intent.seq)
          assert.equal(cleared.intent.publishGeneration, cleared.generation)
          loginOut.resolve()
          assert.equal((await incoming).ok, kind !== 'failed')
          const after = await local(peer)
          assert.equal(after.session?.user.id ?? null, kind === 'failed' ? null : id)
          assert.equal(after.intent.phase, kind === 'failed' ? 'failed' : 'done')
          if (kind !== 'failed') {
            await heading(startup, 'Dashboard').waitFor()
            assert.notEqual((await pinia(startup)).generation, before.generation)
          }
        } finally { refreshOut.resolve(); loginOut.resolve() }
      }, { owner: 'A', handler: async ({ url, json }) => {
        const grant = url.searchParams.get('grant_type')
        if (grant === 'refresh_token') {
          refreshIn.resolve()
          await refreshOut.promise
          await json({ code: 'refresh_token_not_found', msg: 'expired fixture' }, 400)
        } else if (grant === 'password') {
          loginIn.resolve()
          await loginOut.promise
          await (kind === 'failed'
            ? json({ code: 'invalid_credentials', msg: 'fixture refusal' }, 400)
            : json(session(id, 'newest')))
        } else return false
        return true
      } })
    }

    await scenario(async ({ startup, calls }) => {
      await startup.evaluate(({ key, session }) => {
        localStorage.setItem(key, JSON.stringify({ plannerAuth: 1, session }))
        localStorage.setItem('planner:test-sentinel', 'preserve')
      }, { key, session: session('A') })
      await startup.goto(`${app}/`)
      await heading(startup, 'Вхід').waitFor()
      assert.equal((await local(startup)).session, null)
      assert.deepEqual(await startup.evaluate(key =>
        [localStorage.getItem(key), localStorage.getItem('planner:test-sentinel')], key), [null, 'preserve'])
      assert.equal(calls.length, 0)
      assert.equal((await login(startup, 'A')).ok, true)
      await heading(startup, 'Dashboard').waitFor()
    })

    await scenario(async ({ context, startup, calls }) => {
      await startup.goto(`${app}/register`)
      await startup.getByText(/Для реєстрації та підтвердження email потрібне сховище IndexedDB/).waitFor()
      const callback = await context.newPage()
      await callback.goto(`${app}${link('recovery', 'hash', 'B')}`)
      await callback.getByText(/Не вдалося відкрити сховище авторизації/).first().waitFor()
      await startup.goto(`${app}/login`)
      await startup.getByLabel('Email').fill('A@example.test')
      await startup.getByLabel('Пароль', { exact: true }).fill('test-password')
      await button(startup, 'Увійти').click()
      await startup.getByRole('button', { name: 'Перевірити сховище авторизації' }).waitFor()
      assert.equal(calls.length, 0)
      assert.equal((await pinia(startup)).id, null)
    }, { unsupported: true })

    await scenario(async ({ context, startup, calls }) => {
      await startup.goto(`${app}/`)
      await heading(startup, 'Dashboard').waitFor()
      await startup.evaluate(name => new Promise(resolve => {
        const open = indexedDB.open(name)
        open.onsuccess = () => {
          window.keepConnection = open.result
          const deletion = indexedDB.deleteDatabase(name)
          window.deletionDone = new Promise((done, fail) => {
            deletion.onsuccess = done
            deletion.onerror = () => fail(deletion.error)
          })
          deletion.onblocked = resolve
        }
      }), dbName)
      const callback = await context.newPage()
      await callback.goto(`${app}${link('signup', 'hash', 'B')}`)
      await callback.getByText(/Сховище авторизації тимчасово недоступне/).first().waitFor()
      assert.equal(calls.filter(call => call.path.endsWith('/verify')).length, 0)
      await startup.evaluate(() => { window.keepConnection.close(); return window.deletionDone.then(() => null) })
      await button(callback, 'Перевірити сховище авторизації').click()
      await callback.waitForFunction(() => !document.body.innerText.includes('Перевірити сховище авторизації'))
      const old = await context.newPage()
      await old.goto(`${app}/#access_token=old&refresh_token=old&type=recovery`)
      await old.getByText(/Запросіть новий лист/).waitFor()
      assert.doesNotMatch(old.url(), /access_token|refresh_token/)
      assert.equal((await local(startup)).session, null)
    }, { owner: 'A' })
    console.log(`PASS ${PLANNER_ENGINE}: D3 callback matrix, cross-tab authority, decline, close, stale consent, open timeout, legacy URL and browser notices`)
  } finally {
    await browser?.close()
    await new Promise(resolveClose => server.close(resolveClose))
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
