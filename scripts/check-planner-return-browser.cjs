// Native R1 admission and production UI. Only the loopback RPC server is a fixture.
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { readFile } = require('node:fs/promises')
const { basename, resolve } = require('node:path')
const { primeAuth } = require('./auth-browser-fixture.cjs')

const account = '10000000-0000-4000-8000-000000000001'
const profile = '20000000-0000-4000-8000-000000000001'
const database = 'planner-r1-return', store = 'returns'
const profileKey = '@profile', legacyProfileKey = 'planner:zone:profile'
const api = 'http://127.0.0.1:19873', oldLock = `planner:zone:return:${account}`
const pending = () => { let release; const promise = new Promise(ok => { release = ok }); return { promise, release } }
const manual = page => page.locator('form').getByRole('button', { name: 'Завершити тимчасовий режим' })
const warning = page => page.getByText(/Автоматичне повернення недоступне/)
const deferredNotice = page => page.getByText(/Повернення до основного поясу відкладено/)
const unknown = page => page.getByText(/Не вдалося підтвердити зміну поясу/)
const active = (page, zone) => page.locator('dl dd').last().filter({ hasText: zone }).waitFor()
const rpc = (page, name) => page.waitForResponse(response => response.url().endsWith(`/${name}`))
const mutation = (page, action) => page.waitForResponse(response => response.url().endsWith('/planner_change_account_zone')
  && response.request().postDataJSON().p_action === action)
const idle = page => page.waitForFunction(() => document.querySelector('input[list="planner-zones"]')?.disabled === false)

function instrumentDeadlines() {
  if (!['trace-deadlines', 'trip-scope'].includes(sessionStorage.getItem('r1-browser-mode'))) return
  const schedule = window.setTimeout.bind(window), cancel = window.clearTimeout.bind(window)
  const plans = window.r1.plans = []
  window.setTimeout = (fn, delay, ...args) => {
    if (typeof fn !== 'function' || (delay !== 100 && (delay < 10050 || delay % 1000 !== 50)))
      return schedule(fn, delay, ...args)
    const plan = { delay, canceled: false, fired: false, replay: () => fn(...args) }
    plan.handle = schedule(() => { plan.fired = true; plan.replay() }, delay)
    plans.push(plan)
    return plan.handle
  }
  window.clearTimeout = handle => {
    const plan = plans.find(item => item.handle === handle && !item.fired)
    if (plan) plan.canceled = true
    return cancel(handle)
  }
}

function instrument({ app, database, noLocks }) {
  if (location.origin !== app) return
  const mode = sessionStorage.getItem('r1-browser-mode')
  if (mode === 'trip-scope' || mode === 'hold-commit-trip') {
    // Closing the temporary fixture tab must not inject a helpful focus
    // event into the surviving one. Only explicitly delivered events count.
    Object.defineProperty(document, 'hidden', { get: () => false })
    for (const [target, type] of [[window, 'focus'], [window, 'blur'], [document, 'visibilitychange']])
      target.addEventListener(type, event => { if (event.isTrusted) event.stopImmediatePropagation() }, true)
  }
  window.r1 = { started: 0, complete: 0, aborted: 0, opened: 0, blocked: 0, closed: 0 }
  if (noLocks) Object.defineProperty(navigator, 'locks', { value: undefined })
  window.fixtureZone = sessionStorage.getItem('r1-browser-zone') ?? 'UTC'
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions
  Intl.DateTimeFormat.prototype.resolvedOptions = function () {
    return { ...resolved.call(this), timeZone: window.fixtureZone }
  }

  const open = IDBFactory.prototype.open
  IDBFactory.prototype.open = function (name, version) {
    const request = open.call(this, name, name === database && mode === 'blocked' ? 2 : version)
    if (name !== database) return request
    request.addEventListener('success', () => { window.r1.opened++ })
    request.addEventListener('blocked', () => { window.r1.blocked++ })
    if (mode === 'open-timeout' || mode === 'open-pending') {
      Object.defineProperty(request, 'onsuccess', { set(fn) {
        request.addEventListener('success', event => { window.releaseOpen = () => fn.call(request, event) })
      } })
    }
    return request
  }
  const close = IDBDatabase.prototype.close
  IDBDatabase.prototype.close = function () {
    if (this.name === database) window.r1.closed++
    return close.call(this)
  }
  const transaction = IDBDatabase.prototype.transaction
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = transaction.apply(this, args)
    if (this.name !== database || tx.mode !== 'readwrite') return tx
    window.r1.started++
    tx.addEventListener('abort', () => { window.r1.aborted++ })
    tx.addEventListener('complete', () => { window.r1.complete++ })
    if (['hold-commit', 'commit-timeout', 'hold-commit-trip'].includes(mode)) {
      // Commit still happens natively. Delay just the app's notification
      // to tear down the tab exactly between commit and permission to send.
      Object.defineProperty(tx, 'oncomplete', { set(fn) {
        tx.addEventListener('complete', event => { window.releaseCommit = () => fn.call(tx, event) })
      } })
    }
    return tx
  }
  const put = IDBObjectStore.prototype.put
  IDBObjectStore.prototype.put = function (...args) {
    const request = put.apply(this, args)
    const tx = this.transaction
    if (tx.db.name !== database) return request
    const [value, key] = args
    const fault = key !== '@profile' && window.returnWriteFault?.status === value?.status
      ? window.returnWriteFault : null
    if (fault) window.returnWriteFault = null
    if (mode === 'abort' || fault?.kind === 'abort') request.addEventListener('success', () => tx.abort())
    if (fault?.kind === 'hold') {
      const callback = tx.oncomplete
      tx.oncomplete = event => {
        window[fault.callback] = () => callback.call(tx, event)
      }
    }
    return request
  }
  const get = IDBObjectStore.prototype.get
  IDBObjectStore.prototype.get = function (key) {
    const request = get.call(this, key)
    const tx = this.transaction
    if (tx.db.name === database && tx.mode === 'readwrite' && key !== '@profile' && window.returnReadFault) {
      const fault = window.returnReadFault, callback = tx.oncomplete
      window.returnReadFault = null
      tx.oncomplete = event => { window[fault] = () => callback.call(tx, event) }
    }
    return request
  }
}

async function run() {
  const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR, PLANNER_ENGINE = 'chromium' } = process.env
  const rounds = Number(process.env.PLANNER_R1_RACES ?? 8)
  assert.ok(Number.isInteger(rounds) && rounds >= 2)
  const engine = require(resolve(PLANNER_BROWSER_MODULE))[PLANNER_ENGINE]
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.pathname === '/fixture') return response.writeHead(200, { 'content-type': 'text/html' }).end('<title>R1 fixture</title>')
    const asset = url.pathname.startsWith('/assets/')
    const file = asset ? basename(url.pathname) : 'index.html'
    const types = { js: 'text/javascript', css: 'text/css', html: 'text/html; charset=utf-8' }
    try {
      const contents = await readFile(resolve(PLANNER_BUILD_DIR, ...(asset ? ['assets', file] : [file])))
      // Wrap the already-installed Playwright clock, before the app module runs.
      const body = asset ? contents : contents.toString().replace('<head>', `<head><script>(${instrumentDeadlines})()</script>`)
      response.writeHead(200, { 'content-type': types[file.split('.').at(-1)] }).end(body)
    } catch { response.writeHead(404).end() }
  })
  await new Promise((ok, reject) => server.once('error', reject).listen(0, '127.0.0.1', ok))
  const app = `http://127.0.0.1:${server.address().port}`
  let browser
  const errors = []

  async function fixture({ drop, delay = false, noLocks = false } = {}) {
    let trip = 'America/Los_Angeles', initiator = profile, version = 1, safe = !delay
    let calendarOffset = 0
    let both, bothTemporary, hold, holdRead, holdManual, holdManualReply, dropManual, times
    const writes = [], profiles = [], cas = [], reads = []
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' })
    context.setDefaultTimeout(14000)
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
    await context.addInitScript(instrument, { app, database, noLocks })
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      if (url.origin === app) return route.continue()
      if (url.origin !== api) return route.abort()
      const headers = { 'access-control-allow-origin': app, 'access-control-allow-headers': '*',
        'access-control-allow-methods': 'POST, GET, OPTIONS', 'content-type': 'application/json' }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      const json = value => route.fulfill({ status: 200, headers, body: JSON.stringify(value) })
      const name = url.pathname.split('/').at(-1), body = request.postDataJSON()
      const claims = JSON.parse(Buffer.from((await request.headerValue('authorization')).split('.')[1], 'base64url'))
      assert.equal(claims.sub, account)
      if (name === 'user') return json({ id: account })
      assert.equal(body.p_account, account)
      if (name === 'planner_read_account_zone') {
        reads.push([body.p_profile, String(version), String(version + calendarOffset)])
        const value = {
          primary: 'UTC', primary_key: 'UTC', active: trip ?? 'UTC', active_key: trip ?? 'UTC',
          temporary: trip, detected_key: body.p_detected, initiator: Boolean(trip && body.p_profile === initiator),
          calendar_version: String(version + calendarOffset), zone_version: String(version),
          server_now: times?.now ?? (safe ? '2026-06-29T13:00:01Z' : '2026-06-29T12:59:50Z'),
          next_close_at: times ? times.until : trip && !safe ? '2026-06-29T13:00:00Z' : null,
        }
        if (holdRead && Boolean(body.p_profile) !== holdRead.manual) {
          const gate = holdRead
          holdRead = null
          gate.seen.release(request)
          await gate.proceed.promise
          if (gate.fail) return route.abort('failed')
        }
        if (both && body.p_profile) {
          const gate = both
          if (--gate.count === 0) { both = null; gate.ready.release() }
          await gate.ready.promise
        }
        return json(value)
      }
      if (name === 'planner_change_account_zone') {
        const action = body.p_action
        const manualReply = action === 'end' && holdManualReply
        if (manualReply) holdManualReply = null
        const reply = async result => {
          if (manualReply) {
            manualReply.seen.release()
            await manualReply.proceed.promise
            if (manualReply.drop) return route.abort('failed')
          }
          return json(result)
        }
        writes.push([action, body.p_zone_version])
        cas.push([action, body.p_zone_version, body.p_version])
        profiles.push(body.p_profile)
        if (action === 'end') assert.equal(body.p_profile, null)
        const gate = action === 'auto_end' && hold
        if (gate) {
          hold = null
          gate.seen.release()
          await gate.proceed.promise
          if (gate.reply) return json(gate.reply) // Delay delivery of a known older result.
        }
        if (action === 'end' && holdManual) {
          const gate = holdManual
          holdManual = null
          gate.seen.release()
          await gate.proceed.promise
        }
        if (action === 'temporary' && bothTemporary) {
          const gate = bothTemporary
          if (--gate.count === 0) { bothTemporary = null; gate.ready.release() }
          await gate.ready.promise
        }
        if (body.p_zone_version !== String(version) || body.p_version !== String(version + calendarOffset)) return reply('conflict')
        if (action === 'temporary') { trip = body.p_zone; initiator = body.p_profile; version++; return json('applied') }
        if (action === 'auto_end') assert.equal(body.p_profile, initiator)
        assert.ok(['end', 'auto_end'].includes(action))
        if (action === 'end' && dropManual) {
          if (dropManual === 'committed') { assert.ok(safe); trip = null; version++ }
          dropManual = false
          return route.abort('failed')
        }
        if (!safe) return reply('deadline_passed')
        if (action === 'auto_end' && drop) {
          if (drop === 'committed') { trip = null; version++ }
          drop = null
          return route.abort('failed')
        }
        trip = null
        version++
        return reply('applied')
      }
      if (name === 'planner_load_v2' || name === 'planner_load') return json({
        items: [], logical_day: '2026-06-28', settings: { quantity_history_mode: 'simple', quantity_history_version: '0' },
      })
      if (name === 'planner_mutate_v2') { assert.equal(body.p_action, null); return json('unavailable') }
      if (name === 'planner_quantity_history') return json(null)
      if (name === 'planner_set_quantity_history_mode') { assert.equal(body.p_mode, null); return json('invalid') }
      assert.fail(`Unexpected RPC ${name}`)
    })
    await primeAuth(context, app, account)
    const seed = await context.newPage()
    await seed.goto(`${app}/fixture`)
    await localRows(seed, { put: [
      [profileKey, profile], [account, { profile, version: '1', status: 'armed', attempt: null, until: null }],
    ] })
    await seed.evaluate(([key, id]) => localStorage.setItem(key, id), [legacyProfileKey, profile])
    await seed.close()
    return {
      context, writes, profiles, cas, reads, bumpCalendar: () => { calendarOffset++ },
      replaceTrip: zone => { trip = zone; version++ },
      time: (now, until, isSafe = false) => { times = { now, until }; safe = isSafe },
      safe: () => { safe = true }, unsafe: () => { safe = false },
      synchronize: () => { both = { count: 2, ready: pending() } },
      synchronizeTemporary: () => { bothTemporary = { count: 2, ready: pending() } },
      hold: reply => (hold = { seen: pending(), proceed: pending(), reply }),
      holdRead: (manual = false, fail = false) => (holdRead = { seen: pending(), proceed: pending(), manual, fail }),
      holdManual: () => (holdManual = { seen: pending(), proceed: pending() }),
      holdManualReply: (drop = false) => (holdManualReply = { seen: pending(), proceed: pending(), drop }),
      loseManual: how => { dropManual = how },
      async open({ mode, zone, clock, blank } = {}) {
        const page = await context.newPage()
        if (clock) await page.clock.install()
        if (mode || zone || blank) {
          await page.goto(`${app}/fixture`)
          await page.evaluate(([mode, zone]) => {
            if (mode) sessionStorage.setItem('r1-browser-mode', mode)
            if (zone) sessionStorage.setItem('r1-browser-zone', zone)
          }, [mode, zone])
        }
        if (!blank) await page.goto(`${app}/settings`)
        return page
      },
    }
  }

  const localRows = (page, { put = [], erase = [] }) =>
    page.evaluate(({ database, store, put, erase }) => new Promise((resolve, reject) => {
      const request = indexedDB.open(database, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(store)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result, tx = db.transaction(store, 'readwrite'), table = tx.objectStore(store)
        for (const [key, value] of put) table.put(value, key)
        for (const key of erase) table.delete(key)
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onabort = () => { db.close(); reject(tx.error) }
      }
    }), { database, store, put, erase })

  const row = page => page.evaluate(({ database, store, account }) => new Promise((resolve, reject) => {
    const request = indexedDB.open(database)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(store)
      const get = tx.objectStore(store).get(account)
      tx.oncomplete = () => { db.close(); resolve(get.result) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  }), { database, store, account })

  function emitFocus(page, zone) {
    return page.evaluate(value => {
      window.fixtureZone = value
      sessionStorage.setItem('r1-browser-zone', value)
      window.dispatchEvent(new Event('blur'))
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    }, zone)
  }

  async function focus(page, zone = 'UTC') {
    const read = rpc(page, 'planner_read_account_zone')
    await emitFocus(page, zone)
    await read
  }

  const complete = page => page.waitForFunction(() => window.r1.complete > 0)

  try {
    browser = await engine.launch(PLANNER_ENGINE === 'chromium'
      ? { executablePath: PLANNER_CHROME, args: ['--disable-background-networking'] } : {})
    for (let lap = 0; lap < rounds; lap++) {
      const committed = lap % 2 === 1
      const f = await fixture({ drop: committed ? 'committed' : 'uncommitted', noLocks: lap !== 0 })
      if (lap === 0) {
        const holder = await f.open({ blank: true })
        await holder.evaluate(key => new Promise(ok => navigator.locks.request(key, () =>
          new Promise(release => { window.releaseLegacyLock = release; ok() }))), oldLock)
      }
      f.synchronize() // Both tabs receive the same observed version before either can reserve.
      const [a, b] = await Promise.all([f.open(), f.open()])
      await Promise.all([complete(a), complete(b)])
      if (!committed) {
        await Promise.any([unknown(a).waitFor(), unknown(b).waitFor()])
        await Promise.any([a, b].map(p => p.getByText(/спробу вже розпочато, результат тут не підтверджено/).waitFor()))
      } else {
        await Promise.any([active(a, 'UTC'), active(b, 'UTC')])
      }
      const reserved = await row(a)
      assert.equal(reserved.status, 'sent')
      assert.equal(reserved.version, '1')
      assert.deepEqual(f.writes, [['auto_end', '1']])
      if (lap < 2) {
        const expected = committed ? 'UTC' : 'America/Los_Angeles'
        const tabs = await f.open()
        await active(tabs, expected)
        if (!committed) await complete(tabs)
        await focus(tabs)
        await tabs.reload()
        await active(tabs, expected)
        if (!committed) {
          await complete(tabs)
          await manual(tabs).click()
          await active(tabs, 'UTC')
        }
        assert.deepEqual(f.writes, committed ? [['auto_end', '1']] : [['auto_end', '1'], ['end', '1']])
      }
      await f.context.close()
    }
    console.log(`PASS ${PLANNER_ENGINE}: ${rounds} synchronized two-tab races, ${Math.ceil(rounds / 2)} uncommitted / ${Math.floor(rounds / 2)} committed lost responses; reload, focus, new tab, legacy lock held / no Web Locks`)

    {
      const f = await fixture({ noLocks: true })
      const closed = await f.open({ mode: 'hold-commit' })
      await complete(closed)
      assert.equal((await row(closed)).status, 'sent')
      assert.deepEqual(f.writes, [])
      await closed.close()
      const next = await f.open()
      await complete(next)
      await next.getByText(/спробу вже розпочато, результат тут не підтверджено/).waitFor()
      assert.deepEqual(f.writes, [])
      await manual(next).click()
      await active(next, 'UTC')
      assert.deepEqual(f.writes, [['end', '1']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: committed reservation survives closing before HTTP`)
    }

    for (const mode of ['blocked', 'open-timeout', 'open-pending', 'abort', 'no-id', 'hold-commit', 'commit-timeout']) {
      const f = await fixture({ noLocks: true })
      let holder
      if (mode === 'blocked') {
        holder = await f.open({ blank: true })
        await holder.evaluate(({ database, store }) => new Promise(resolve => {
          const r = indexedDB.open(database, 1)
          r.onupgradeneeded = () => r.result.createObjectStore(store)
          r.onsuccess = () => { window.fixtureDB = r.result; resolve() }
        }), { database, store })
      }
      if (mode === 'no-id') {
        const blank = await f.open({ blank: true })
        await localRows(blank, { erase: [profileKey] })
        await blank.close()
      }
      const p = await f.open({ mode, clock: mode === 'open-pending' })
      await active(p, 'America/Los_Angeles')
      if (mode === 'blocked') await p.waitForFunction(() => window.r1.blocked === 1)
      const delayedOpen = mode.startsWith('open-')
      const delayedCommit = mode === 'hold-commit' || mode === 'commit-timeout'
      if (delayedOpen) await p.waitForFunction(() => typeof window.releaseOpen === 'function')
      if (mode === 'abort') await p.waitForFunction(() => window.r1.aborted > 0)
      if (delayedCommit) await complete(p)
      if (mode !== 'hold-commit' && mode !== 'open-pending') await warning(p).waitFor()
      if (mode === 'open-pending') assert.equal(await warning(p).isVisible(), false)
      if (mode === 'no-id') assert.match(await warning(p).textContent(), /ідентифікатор/)
      assert.equal(await manual(p).isEnabled(), true)
      assert.deepEqual(f.writes, [])
      await manual(p).click()
      await active(p, 'UTC')
      if (holder) await holder.close()
      if (delayedCommit || delayedOpen) {
        await p.evaluate(commit => commit ? window.releaseCommit() : window.releaseOpen(), delayedCommit)
        if (mode === 'open-timeout') await p.waitForFunction(() => window.r1.closed > 0)
      }
      await focus(p)
      assert.deepEqual(f.writes, [['end', '1']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: manual end with ${mode}; no late automatic dispatch`)
    }

    {
      const f = await fixture({ noLocks: true })
      const gate = f.holdRead()
      const p = await f.open()
      await gate.seen.promise
      const holder = await f.open({ blank: true })
      await holder.evaluate(({ database, store }) => new Promise(resolve => {
        const r = indexedDB.open(database, 1)
        r.onupgradeneeded = () => r.result.createObjectStore(store)
        r.onsuccess = () => {
          const db = r.result, tx = db.transaction(store, 'readwrite'), rows = tx.objectStore(store)
          window.stopWriter = () => tx.abort()
          tx.onabort = () => db.close()
          const keepAlive = () => { rows.get('fixture').onsuccess = keepAlive }
          rows.get('fixture').onsuccess = () => { keepAlive(); resolve() }
        }
      }), { database, store })
      gate.proceed.release()
      await p.waitForFunction(() => window.r1.started > 0)
      assert.equal(await p.evaluate(() => window.r1.complete), 0)
      await manual(p).click()
      await active(p, 'UTC')
      await holder.evaluate(() => window.stopWriter())
      await focus(p)
      assert.deepEqual(f.writes, [['end', '1']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: native queued readwrite cannot block manual end`)
    }

    {
      const f = await fixture()
      const p = await f.open({ mode: 'hold-commit-trip' })
      await complete(p)
      const b = await f.open({ zone: 'Pacific/Honolulu' })
      await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
      await active(b, 'Pacific/Honolulu')
      await idle(b)
      const v2 = await row(b)
      assert.deepEqual([v2.version, v2.status], ['2', 'armed'])
      await p.evaluate(() => { window.releaseOldCommit = window.releaseCommit; window.releaseCommit = null })
      await manual(p).click()
      await p.getByText(/Налаштування змінилися/).waitFor()
      await active(p, 'Pacific/Honolulu')
      await p.waitForFunction(() => typeof window.releaseCommit === 'function')
      const claimed = await row(p)
      assert.deepEqual([claimed.version, claimed.status], ['2', 'sent'])
      // The original ordinary demand already moved to a different executor.
      // Completing the old commit cannot release or dispatch either claim.
      await p.evaluate(() => window.releaseOldCommit())
      assert.deepEqual(await row(p), claimed)
      assert.deepEqual(f.writes, [['temporary', '1']])
      const next = mutation(p, 'auto_end')
      await p.evaluate(() => window.releaseCommit())
      assert.equal(await (await next).json(), 'applied')
      await active(p, 'UTC')
      assert.deepEqual(f.cas, [['temporary', '1', '1'], ['auto_end', '2', '2']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: mode replaced during admission; neither the late claim nor stale manual intent can end it`)
    }

    {
      const f = await fixture({ delay: true })
      const p = await f.open({ clock: true })
      await deferredNotice(p).waitFor()
      const first = await row(p)
      assert.equal(first.status, 'deferred')
      const result = rpc(p, 'planner_change_account_zone')
      f.safe()
      await p.clock.fastForward(30000)
      assert.equal(await (await result).json(), 'applied')
      await active(p, 'UTC')
      const second = await row(p)
      assert.equal(second.status, 'sent')
      assert.notEqual(second.attempt, first.attempt)
      assert.deepEqual(f.writes, [['auto_end', '1'], ['auto_end', '1']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: deadline_passed alone allows a new attempt at the safe Settings boundary`)
    }

    for (const order of ['timer-ready', 'reply-pending', 'manual-unknown-uncommitted', 'manual-unknown-committed']) {
      const f = await fixture({ delay: true })
      const hold = order === 'reply-pending' ? f.hold('deadline_passed') : null
      const uncertain = order.startsWith('manual-unknown-')
      const committed = order === 'manual-unknown-committed'
      const p = await f.open({ clock: true })
      if (hold) await hold.seen.promise
      else await deferredNotice(p).waitFor()
      if (committed) f.safe()
      if (uncertain) f.loseManual(committed ? 'committed' : 'uncommitted')
      const end = uncertain ? null : mutation(p, 'end')
      await manual(p).click()
      if (end) assert.equal(await (await end).json(), 'deadline_passed')
      else await unknown(p).waitFor()
      hold?.proceed.release()
      if (!committed) {
        await deferredNotice(p).waitFor()
        const resumed = mutation(p, 'auto_end')
        f.safe()
        await p.clock.fastForward(120000)
        assert.equal(await (await resumed).json(), 'applied')
      } else {
        await active(p, 'UTC')
        f.safe()
        await p.clock.fastForward(120000)
      }
      await active(p, 'UTC')
      assert.deepEqual(f.writes, committed ? [['auto_end', '1'], ['end', '1']]
        : [['auto_end', '1'], ['end', '1'], ['auto_end', '1']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: ${order}, no additional focus`)
    }

    {
      const f = await fixture()
      const hold = f.hold('deadline_passed')
      const p = await f.open({ mode: 'trip-scope' })
      await hold.seen.promise
      const b = await f.open({ zone: 'Pacific/Honolulu' })
      await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
      await active(b, 'Pacific/Honolulu')
      await complete(b)
      const latest = await row(b)
      assert.equal(latest.version, '2')
      const reply = rpc(p, 'planner_change_account_zone')
      hold.proceed.release()
      assert.equal(await (await reply).json(), 'deadline_passed')
      await p.waitForFunction(() => window.r1.complete >= 2)
      await idle(p)
      assert.deepEqual(await row(b), latest)
      assert.deepEqual(f.writes, [['auto_end', '1'], ['temporary', '1']])
      // Verify the old receipt in isolation, then prove an independent wake
      // may use B's still-armed v2. No synthetic focus from the browser runner.
      const fresh = mutation(p, 'auto_end')
      await p.evaluate(() => window.dispatchEvent(new Event('online')))
      assert.equal(await (await fresh).json(), 'applied')
      await active(p, 'UTC')
      const sent = await row(p)
      assert.deepEqual([latest.status, sent.status, sent.version], ['armed', 'sent', '2'])
      assert.notEqual(sent.attempt, latest.attempt)
      assert.deepEqual(f.cas, [['auto_end', '1', '1'], ['temporary', '1', '1'], ['auto_end', '2', '2']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: delayed deadline reply cannot modify a newer mode's reservation`)
    }

    for (const order of ['manual-first', 'auto-first']) {
      const f = await fixture()
      const hold = f.hold()
      const p = await f.open()
      await hold.seen.promise
      const manualHold = f.holdManual()
      const manualReply = mutation(p, 'end'), old = mutation(p, 'auto_end')
      await manual(p).click()
      await manualHold.seen.promise
      if (order === 'manual-first') {
        manualHold.proceed.release()
        assert.equal(await (await manualReply).json(), 'applied')
        hold.proceed.release()
        assert.equal(await (await old).json(), 'conflict')
      } else {
        hold.proceed.release()
        assert.equal(await (await old).json(), 'applied')
        manualHold.proceed.release()
        assert.equal(await (await manualReply).json(), 'conflict')
      }
      await active(p, 'UTC')
      assert.deepEqual(f.writes, [['auto_end', '1'], ['end', '1']])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: ${order} CAS resolves the racing operations`)
    }

    for (const scenario of ['deferred-timer', 'deferred-online', 'fresh', 'armed', 'missing', 'sent', 'same-destination-v3']) {
      const f = await fixture({ delay: true, drop: scenario === 'sent' ? 'uncommitted' : undefined })
      const opts = { mode: 'trip-scope', clock: true }
      const a = await f.open(opts)
      await deferredNotice(a).waitFor()
      await idle(a)
      const at = await a.evaluate(() => Date.now())
      await a.clock.pauseAt(new Date(at + 1000))
      const b = await f.open({ ...opts, zone: 'Pacific/Honolulu' })
      await idle(b)
      const signal = (page, zone = 'UTC') => page.evaluate(raw => {
        window.fixtureZone = raw
        window.dispatchEvent(new Event('online'))
      }, zone)
      const settledA = () => a.locator('input[list="planner-zones"]:enabled').waitFor()
      async function activate(zone) {
        const activation = mutation(b, 'temporary')
        await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
        assert.equal(await (await activation).json(), 'applied')
        await active(b, zone)
        await idle(b)
        assert.equal((await row(b)).status, 'armed')
      }
      await activate('Pacific/Honolulu')
      const until = '2026-06-29T13:01:00Z'
      f.time('2026-06-29T13:00:05Z', until)
      const future = scenario.startsWith('deferred-') || ['fresh', 'same-destination-v3'].includes(scenario)
      if (future) {
        const deferral = mutation(b, 'auto_end')
        await signal(b)
        assert.equal(await (await deferral).json(), 'deadline_passed')
        await deferredNotice(b).waitFor()
        await idle(b)
      }
      if (scenario === 'sent') {
        f.safe()
        await signal(b)
        await unknown(b).waitFor()
        await idle(b)
      }
      if (scenario === 'missing') await localRows(a, { erase: [account] })
      if (scenario !== 'same-destination-v3') await b.close()
      let proof = await row(a), baseline = f.cas.length
      if (future) assert.deepEqual([proof.status, proof.version, proof.until], ['deferred', '2', until])
      if (scenario === 'sent') assert.deepEqual([proof.status, proof.version], ['sent', '2'])
      const start = f.reads.length
      const exact = '2026-06-29T13:01:01Z'
      if (scenario === 'fresh') {
        await a.close()
        f.time(exact, null, true)
        const p = await f.open()
        await active(p, 'UTC')
        await idle(p)
        assert.deepEqual(f.reads.slice(start), [[null, '2', '2'], [profile, '2', '2'], [profile, '3', '3']])
        assert.deepEqual(f.cas.slice(baseline), [['auto_end', '2', '2']])
        assert.notEqual((await row(p)).attempt, proof.attempt)
      } else {
        if (!future) f.time(exact, null, true)
        const held = f.holdRead()
        await a.clock.fastForward(12000)
        await held.seen.promise
        await signal(a)
        let destination = 'Pacific/Honolulu', version = '2'
        if (scenario === 'same-destination-v3') {
          destination = 'America/Los_Angeles'
          version = '3'
          await signal(b, destination)
          await b.getByRole('button', { name: 'Використовувати тимчасово' }).waitFor()
          await activate(destination)
          const deferral = mutation(b, 'auto_end')
          await signal(b)
          assert.equal(await (await deferral).json(), 'deadline_passed')
          await idle(b)
          proof = await row(b)
          assert.deepEqual([proof.status, proof.version], ['deferred', version])
          await b.close()
          baseline = f.cas.length
        }
        const priorReads = f.reads.length
        const reply = scenario === 'armed' ? mutation(a, 'auto_end') : null
        held.proceed.release()
        await settledA()
        if (reply) {
          assert.equal(await (await reply).json(), 'applied')
          await active(a, 'UTC')
          assert.deepEqual(f.reads.slice(start), [[profile, '2', '2'], [profile, '2', '2'], [profile, '3', '3']])
          assert.deepEqual(f.cas.slice(baseline), [['auto_end', '2', '2']])
        } else {
          await active(a, destination)
          assert.deepEqual(f.reads.slice(priorReads), [[profile, version, version]])
          assert.deepEqual(f.cas.slice(baseline), [])
          assert.deepEqual(await row(a), proof)
          assert.equal(await deferredNotice(a).isVisible(), future)
          assert.equal(await a.evaluate(() => window.r1.plans.length), future ? 2 : 1)
          if (future) assert.equal(await a.evaluate(() => window.r1.plans[1].canceled), false)
          const before = f.reads.length
          await a.evaluate(() => window.r1.plans[0].replay())
          assert.equal(f.reads.length, before)
          f.time(exact, null, true)
          if (future) {
            const next = mutation(a, 'auto_end')
            if (scenario === 'deferred-online') await signal(a)
            else await a.clock.fastForward(60000)
            assert.equal(await (await next).json(), 'applied')
            await active(a, 'UTC')
            await settledA()
            assert.equal(f.reads.length - before, 2)
            assert.deepEqual(f.cas.slice(baseline), [['auto_end', version, version]])
            assert.notEqual((await row(a)).attempt, proof.attempt)
          } else {
            await signal(a)
            await settledA()
            assert.equal(f.reads.length - before, 1)
            assert.deepEqual(f.cas.slice(baseline), [])
            assert.deepEqual(await row(a), proof)
          }
        }
      }
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: session/trip boundary ${scenario}; exact reads, CAS and proof`)
    }

    for (const scenario of ['detached', 'preempt', 'preempt-burst']) {
      const f = await fixture({ delay: true })
      const opts = { mode: 'trip-scope', clock: true }
      const a = await f.open(opts)
      await deferredNotice(a).waitFor()
      await idle(a)
      const now = await a.evaluate(() => Date.now())
      await a.clock.pauseAt(new Date(now + 1000))
      const settled = () => a.locator('input[list="planner-zones"]:enabled').waitFor()
      const b = await f.open({ ...opts, zone: 'Pacific/Honolulu' })
      const online = (page, zone) => page.evaluate(raw => {
        if (raw) window.fixtureZone = raw
        window.dispatchEvent(new Event('online'))
      }, zone ?? null)
      const activate = async (zone, cutoff) => {
        const applied = mutation(b, 'temporary')
        await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
        assert.equal(await (await applied).json(), 'applied')
        await active(b, zone)
        await idle(b)
        const deadline = mutation(b, 'auto_end')
        f.time('2026-06-29T13:00:05Z', cutoff)
        await online(b, 'UTC')
        assert.equal(await (await deadline).json(), 'deadline_passed')
        await idle(b)
        return row(b)
      }
      let proof = await activate('Pacific/Honolulu', '2026-06-29T13:01:00Z')
      const d1 = f.holdRead()
      const firstRead = f.reads.length
      await a.clock.fastForward(12000)
      let canceled = d1
      let canceledRequest = await d1.seen.promise
      assert.deepEqual(f.reads.slice(firstRead), [[profile, '2', '2']])
      if (scenario !== 'detached') {
        await online(b, 'Pacific/Pago_Pago')
        proof = await activate('Pacific/Pago_Pago', '2026-06-29T13:02:00Z')
        canceled = f.holdRead()
        await online(a)
        d1.proceed.release()
        canceledRequest = await canceled.seen.promise
        assert.deepEqual(f.reads.at(-1), [profile, '3', '3'])
      } else await online(a)
      await b.close()
      const version = scenario === 'detached' ? '2' : '3'
      assert.deepEqual([proof.version, proof.status], [version, 'deferred'])
      const start = f.reads.length, baseline = f.cas.slice()
      const successor = f.holdRead(), late = a.waitForResponse(res => res.request() === canceledRequest)
      await manual(a).click()
      await successor.seen.promise // must start while old HTTP stays unresolved
      assert.deepEqual(f.reads.slice(start), [[null, version, version], [profile, version, version]])
      assert.deepEqual(f.cas, baseline)
      assert.deepEqual(await row(a), proof)
      if (scenario !== 'detached') {
        if (scenario === 'preempt-burst') {
          await a.evaluate(() => {
            window.dispatchEvent(new Event('blur'))
            document.dispatchEvent(new Event('visibilitychange'))
            window.dispatchEvent(new Event('focus'))
            window.dispatchEvent(new Event('online'))
          })
        }
        canceled.proceed.release()
        assert.equal((await late).ok(), true)
        assert.equal(await a.locator('input[list="planner-zones"]').isDisabled(), true)
      }
      successor.proceed.release()
      await deferredNotice(a).waitFor()
      await settled()
      assert.equal(f.reads.length - start, scenario === 'preempt-burst' ? 3 : 2)
      assert.deepEqual(await row(a), proof)
      const plans = await a.evaluate(() => window.r1.plans.map(({ fired, canceled }) => ({ fired, canceled })))
      assert.deepEqual(plans, [{ fired: true, canceled: false }, { fired: false, canceled: false }])
      const wake = f.reads.length, applied = mutation(a, 'auto_end')
      f.time(proof.until, null, true)
      await a.clock.fastForward(120000)
      assert.equal(await (await applied).json(), 'applied')
      await active(a, 'UTC')
      await settled()
      if (scenario === 'detached') {
        canceled.proceed.release()
        assert.equal((await late).ok(), true)
      }
      assert.equal(f.reads.length - wake, 2)
      assert.deepEqual(f.cas, [...baseline, ['auto_end', version, version]])
      const sent = await row(a)
      assert.deepEqual([sent.status, sent.version], ['sent', version])
      assert.notEqual(sent.attempt, proof.attempt)
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: event acknowledgement ${scenario}; successor does not await obsolete HTTP`)
    }

    for (const scenario of ['external-future', 'external-due', 'external-during-read', 'early-exact',
      'early-twice-clock-shift', 'frozen-clock', 'proof-lost']) {
      const f = await fixture({ delay: true })
      const p = await f.open({ mode: 'trace-deadlines', clock: true })
      await deferredNotice(p).waitFor()
      await idle(p)
      const now = await p.evaluate(() => Date.now())
      await p.clock.pauseAt(new Date(now + 300))
      const settled = () => p.locator('input[list="planner-zones"]:enabled').waitFor()
      const plans = () => p.evaluate(() => window.r1.plans.map(({ delay, fired, canceled }) => ({ delay, fired, canceled })))
      const d1 = await row(p), start = f.reads.length
      let expected = d1, calendar = '1', delay = 100
      if (scenario.startsWith('external-')) {
        expected = { ...d1, attempt: '30000000-0000-4000-8000-000000000002', until: '2026-06-29T13:01:00Z' }
        await localRows(p, { put: [[account, expected]] })
        f.bumpCalendar()
        calendar = '2'
        const due = scenario === 'external-due'
        f.time(due ? expected.until : '2026-06-29T13:00:05Z', expected.until, due)
        delay = due ? 100 : 55050
      } else f.time('2026-06-29T12:59:59.950Z', d1.until)
      if (scenario === 'proof-lost') await localRows(p, { erase: [account] })
      const held = scenario === 'external-during-read' ? f.holdRead() : null
      await p.clock.fastForward(11000)
      if (held) {
        await held.seen.promise
        expected = { ...d1, attempt: '30000000-0000-4000-8000-000000000003', until: '2026-06-29T13:02:00Z' }
        await localRows(p, { put: [[account, expected]] })
        f.bumpCalendar()
        calendar = '3'
        delay = 115050
        held.proceed.release()
      }
      await settled()
      assert.equal(f.reads.length - start, 1)
      assert.deepEqual(f.cas, [['auto_end', '1', '1']], 'no old UUID handoff or write before the boundary')
      assert.equal((await plans())[0].fired, true)
      if (scenario === 'proof-lost') {
        assert.equal((await plans()).length, 1)
        assert.equal(await row(p), undefined)
        assert.equal(await deferredNotice(p).isVisible(), false)
        await p.clock.fastForward(1000)
        assert.equal(f.reads.length - start, 1)
      } else {
        assert.deepEqual(await row(p), expected)
        assert.deepEqual((await plans()).at(-1), { delay, fired: false, canceled: false })
        assert.equal(await deferredNotice(p).isVisible(), true)
        let early = 1
        if (['early-twice-clock-shift', 'frozen-clock'].includes(scenario)) {
          // Move only the wall clock. The fixture's server time and cutoff
          // stay authoritative; the next callback is driven by timer time.
          await p.clock.setSystemTime(new Date(now - 60000))
          if (scenario === 'early-twice-clock-shift') f.time('2026-06-29T12:59:59.990Z', expected.until)
          await p.clock.fastForward(100)
          await settled()
          early++
          assert.equal(f.reads.length - start, early)
          assert.deepEqual(f.cas, [['auto_end', '1', '1']])
          assert.deepEqual(await row(p), expected)
          assert.deepEqual((await plans()).at(-1), { delay: 100, fired: false, canceled: false })
        }
        if (scenario === 'frozen-clock') {
          await p.clock.fastForward(100)
          await settled()
          await p.clock.fastForward(10000)
          assert.equal((await plans()).length, 3)
          assert.equal(f.reads.length - start, 3)
          assert.deepEqual(f.cas, [['auto_end', '1', '1']])
          assert.deepEqual(await row(p), expected)
          assert.equal(await deferredNotice(p).isVisible(), true)
        } else {
          f.time(expected.until, null, true)
          const applied = mutation(p, 'auto_end')
          await p.clock.fastForward(delay)
          assert.equal(await (await applied).json(), 'applied')
          await active(p, 'UTC')
          await settled()
          assert.deepEqual(f.cas, [['auto_end', '1', '1'], ['auto_end', '1', calendar]])
          assert.equal(f.reads.length - start, early + 2)
          assert.notEqual((await row(p)).attempt, expected.attempt)
          assert.equal(await deferredNotice(p).isVisible(), false)
        }
      }
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: timer reconciliation ${scenario}; bounded reads, exact HTTP and proof`)
    }

    for (const scenario of ['queued-D1', 'late-D1', 'D1-D2-D3', 'same-UUID', 'manual-refused', 'manual-applied', 'unknown']) {
      const f = await fixture({ delay: true, drop: scenario === 'unknown' ? 'uncommitted' : undefined })
      const p = await f.open({ mode: 'trace-deadlines', clock: true })
      await deferredNotice(p).waitFor()
      await idle(p)
      const prior = await row(p)
      const inspect = () => p.evaluate(() => window.r1.plans.map(({ delay, fired, canceled }) => ({ delay, fired, canceled })))
      assert.deepEqual(await inspect(), [{ delay: 10050, fired: false, canceled: false }])

      f.bumpCalendar()
      let expected = prior
      if (scenario !== 'same-UUID') {
        expected = { ...prior, attempt: '30000000-0000-4000-8000-000000000002', until: '2026-06-29T13:00:30Z' }
        await localRows(p, { put: [[account, expected]] })
        f.time('2026-06-29T13:00:05Z', expected.until)
      }
      const start = f.reads.length
      const held = f.holdRead()
      await p.evaluate(() => window.dispatchEvent(new Event('online')))
      await held.seen.promise
      const queued = ['queued-D1', 'same-UUID'].includes(scenario)
      if (queued) {
        await p.clock.fastForward(11000)
        assert.equal((await inspect())[0].fired, true)
      }
      held.proceed.release()
      await idle(p)
      const delay = scenario === 'same-UUID' ? 10050 : 25050
      assert.deepEqual(await inspect(), [
        { delay: 10050, fired: queued, canceled: !queued },
        { delay, fired: false, canceled: false },
      ])
      await p.evaluate(() => window.r1.plans[0].replay())
      assert.equal(f.reads.length - start, 1, 'old callback did not start a read')
      assert.deepEqual(f.cas, [['auto_end', '1', '1']])
      assert.deepEqual(await row(p), expected)
      assert.equal(await deferredNotice(p).isVisible(), true)

      let calendar = '2', index = 1
      if (scenario === 'D1-D2-D3') {
        expected = { ...prior, attempt: '30000000-0000-4000-8000-000000000003', until: '2026-06-29T13:01:10Z' }
        await localRows(p, { put: [[account, expected]] })
        f.bumpCalendar()
        f.time('2026-06-29T13:00:35Z', expected.until)
        await focus(p)
        await idle(p)
        await p.evaluate(() => { window.r1.plans[1].replay(); window.r1.plans[0].replay() })
        assert.deepEqual((await inspect()).slice(1), [
          { delay: 25050, fired: false, canceled: true },
          { delay: 35050, fired: false, canceled: false },
        ])
        assert.equal(f.reads.length - start, 2)
        assert.deepEqual(await row(p), expected)
        assert.equal(await deferredNotice(p).isVisible(), true)
        calendar = '3'
        index = 2
      }
      if (scenario.startsWith('manual-')) {
        if (scenario === 'manual-applied') f.safe()
        const end = mutation(p, 'end')
        await manual(p).click()
        assert.equal(await (await end).json(), scenario === 'manual-applied' ? 'applied' : 'deadline_passed')
        await idle(p)
        const ended = scenario === 'manual-applied'
        assert.equal(await deferredNotice(p).isVisible(), !ended)
        assert.equal((await inspect())[index].canceled, ended)
        if (ended) {
          const reads = f.reads.length
          await p.evaluate(() => window.r1.plans[1].replay())
          await p.clock.fastForward(120000)
          assert.equal(f.reads.length, reads)
          assert.deepEqual(f.cas, [['auto_end', '1', '1'], ['end', '1', '2']])
          await f.context.close()
          console.log(`PASS ${PLANNER_ENGINE}: timer identity ${scenario}; no auto HTTP after authoritative end`)
          continue
        }
      }

      f.time('2026-06-29T13:02:00Z', null, true)
      const beforeDeadline = f.reads.length
      const result = scenario === 'unknown' ? p.waitForEvent('requestfailed', {
        predicate: req => req.url().endsWith('/planner_change_account_zone') && req.postDataJSON().p_action === 'auto_end',
      }) : mutation(p, 'auto_end')
      await p.clock.fastForward(120000)
      const response = await result
      if (scenario !== 'unknown') {
        assert.equal(await response.json(), 'applied')
        await active(p, 'UTC')
      } else await unknown(p).waitFor()
      await idle(p)
      assert.equal((await inspect())[index].fired, true)
      assert.equal(f.reads.length - beforeDeadline, 2)
      assert.equal(await deferredNotice(p).isVisible(), false)
      assert.notEqual((await row(p)).attempt, expected.attempt)
      if (scenario === 'unknown') {
        assert.equal((await row(p)).status, 'sent')
        await focus(p)
        await idle(p)
      }
      assert.deepEqual(f.cas, [
        ['auto_end', '1', '1'], ...(scenario === 'manual-refused' ? [['end', '1', '2']] : []), ['auto_end', '1', calendar],
      ])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: timer identity ${scenario}; no stale HTTP, one timer-driven auto HTTP`)
    }

    for (const [stage, event] of [
      ['initial-read', 'online'], ['reservation', 'focus'], ['clarification', 'visibilitychange'], ['release', 'burst'],
    ]) {
      const f = await fixture({ delay: true })
      const p = await f.open({ zone: 'America/Los_Angeles', clock: true })
      await idle(p)
      const before = f.reads.length
      const prior = await row(p)
      assert.equal(prior.status, 'armed')
      const signal = kind => p.evaluate(type => {
        const emit = name => {
          if (name !== 'online') window.dispatchEvent(new Event('blur'))
          const target = name === 'visibilitychange' ? document : window
          target.dispatchEvent(new Event(name))
        }
        if (type === 'burst') ['online', 'focus', 'visibilitychange', 'online'].forEach(emit)
        else emit(type)
      }, kind)
      await p.evaluate(() => { window.returnWriteFault = { status: 'sent', kind: 'hold', callback: 'deliverClaim' } })
      const initial = f.holdRead()
      await emitFocus(p, 'UTC')
      await initial.seen.promise
      if (stage === 'initial-read') await signal(event)
      initial.proceed.release()
      await p.waitForFunction(() => Boolean(window.deliverClaim))
      const claim = await row(p)
      assert.equal(claim.status, 'sent')
      assert.deepEqual(f.cas, [])
      if (stage === 'reservation') await signal(event)
      f.bumpCalendar()
      const end = mutation(p, 'end')
      await manual(p).click()
      assert.equal(await (await end).json(), 'deadline_passed')
      const clarify = f.holdRead(false, true)
      await p.evaluate(() => window.deliverClaim())
      await clarify.seen.promise
      if (stage === 'clarification') await signal(event)
      await p.evaluate(() => { window.returnWriteFault = { status: 'armed', kind: 'hold', callback: 'deliverRelease' } })
      clarify.proceed.release()
      await p.waitForFunction(() => Boolean(window.deliverRelease))
      assert.deepEqual(await row(p), prior)
      assert.deepEqual(f.cas, [['end', '1', '2']])
      if (stage === 'release') await signal(event)
      const auto = mutation(p, 'auto_end')
      f.safe()
      await p.evaluate(() => window.deliverRelease())
      assert.equal(await (await auto).json(), 'applied')
      await active(p, 'UTC')
      await idle(p)
      assert.notEqual((await row(p)).attempt, claim.attempt)
      assert.deepEqual(f.cas, [['end', '1', '2'], ['auto_end', '1', '2']])
      assert.deepEqual(f.reads.slice(before), [
        [profile, '1', '1'], [null, '1', '2'], [profile, '1', '2'], [profile, '1', '2'], [profile, '2', '3'],
      ])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: pending event ${event} during ${stage}; 5 reads, 1 manual HTTP and 1 fresh auto HTTP`)
    }

    for (const scenario of ['calendar', 'network', 'deferred', 'other-tabs', 'newer-claim', 'mode-change',
      'release-abort', 'release-timeout', 'manual-during-release']) {
      const f = await fixture({ delay: true })
      const p = await f.open({ zone: 'America/Los_Angeles', clock: true })
      await idle(p)
      if (scenario === 'deferred') {
        await focus(p)
        await deferredNotice(p).waitFor()
        await idle(p)
        f.safe()
      }
      const prior = await row(p)
      assert.equal(prior.status, scenario === 'deferred' ? 'deferred' : 'armed')
      const autoCount = () => f.cas.filter(([action]) => action === 'auto_end').length
      const initialCount = autoCount()
      await p.evaluate(() => { window.returnWriteFault = { status: 'sent', kind: 'hold', callback: 'deliverClaim' } })
      if (scenario === 'deferred') await p.clock.fastForward(120000)
      else await emitFocus(p, 'UTC')
      await p.waitForFunction(() => Boolean(window.deliverClaim))
      const claim = await row(p)
      assert.equal(claim.status, 'sent')
      assert.notEqual(claim.attempt, prior.attempt)
      assert.equal(autoCount(), initialCount)

      async function end(expected) {
        const response = mutation(p, 'end')
        await manual(p).click()
        assert.equal(await (await response).json(), expected)
        if (expected === 'applied') await active(p, 'UTC')
        else await manual(p).waitFor({ state: 'visible' })
      }
      f.unsafe()
      f.bumpCalendar()
      await end('deadline_passed')
      const clarify = f.holdRead(false, scenario !== 'calendar')
      await p.evaluate(() => window.deliverClaim())
      await clarify.seen.promise
      assert.deepEqual(f.reads.at(-1), [profile, '1', '2'])
      let newer, finalCalendar = '2'
      if (scenario === 'calendar') {
        f.bumpCalendar()
        finalCalendar = '3'
        await end('deadline_passed')
      } else if (scenario === 'newer-claim') {
        newer = { ...claim, attempt: '30000000-0000-4000-8000-000000000001' }
        await localRows(p, { put: [[account, newer]] })
      } else if (scenario === 'mode-change') {
        f.safe()
        await end('applied')
      } else if (['other-tabs', 'release-abort', 'release-timeout', 'manual-during-release'].includes(scenario)) {
        await p.evaluate(kind => {
          window.returnWriteFault = { status: 'armed', kind, callback: 'deliverRelease' }
        }, scenario === 'release-abort' ? 'abort' : 'hold')
      }
      clarify.proceed.release()

      const held = ['other-tabs', 'release-timeout', 'manual-during-release'].includes(scenario)
      if (held) {
        await p.waitForFunction(() => Boolean(window.deliverRelease))
        assert.deepEqual(await row(p), prior, 'native commit precedes delivery to the old owner')
      }
      if (scenario === 'manual-during-release') {
        f.safe()
        await end('applied')
        await p.evaluate(() => window.deliverRelease())
      }
      if (scenario === 'release-timeout') {
        const fresh = mutation(p, 'auto_end')
        f.safe()
        await p.evaluate(() => window.dispatchEvent(new Event('online')))
        await p.clock.fastForward(3000)
        assert.equal(await (await fresh).json(), 'applied')
        await active(p, 'UTC')
        await idle(p)
        const sent = await row(p)
        assert.deepEqual([sent.version, sent.status], ['1', 'sent'])
        assert.notEqual(sent.attempt, claim.attempt, 'queued event has a fresh confirmed reservation')
        assert.equal(autoCount(), initialCount + 1)
        const beforeLate = f.reads.length
        await p.evaluate(() => window.deliverRelease())
        await idle(p)
        assert.equal(f.reads.length, beforeLate)
        assert.equal(autoCount(), initialCount + 1)
        assert.deepEqual(await row(p), sent)
        assert.deepEqual(f.cas.at(-1), ['auto_end', '1', finalCalendar])
        await f.context.close()
        console.log(`PASS ${PLANNER_ENGINE}: unsent reservation ${scenario}; durable restore permits only a fresh reservation`)
        continue
      }
      if (scenario === 'other-tabs') {
        f.safe()
        f.synchronize()
        const tabs = await Promise.all([f.open(), f.open()])
        await Promise.all(tabs.map(idle))
        assert.equal(autoCount(), initialCount + 1, 'one of two tabs admitted; releasing owner did not send')
        await p.evaluate(() => window.deliverRelease())
        await idle(p)
        assert.equal(autoCount(), initialCount + 1)
      } else {
        await idle(p)
        assert.deepEqual(await row(p), newer ?? (['mode-change', 'release-abort'].includes(scenario) ? claim : prior))
        assert.equal(autoCount(), initialCount, 'old operation cannot send or schedule its own replay')
        f.safe()
        if (['newer-claim', 'mode-change', 'manual-during-release', 'release-abort'].includes(scenario)) {
          await focus(p)
          await idle(p)
          assert.equal(autoCount(), initialCount)
        } else {
          const freshAuto = mutation(p, 'auto_end')
          await p.evaluate(() => window.dispatchEvent(new Event('online')))
          assert.equal(await (await freshAuto).json(), 'applied')
          await active(p, 'UTC')
          assert.equal(autoCount(), initialCount + 1)
          assert.deepEqual(f.cas.at(-1), ['auto_end', '1', finalCalendar])
          assert.notEqual((await row(p)).attempt, claim.attempt)
        }
      }
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: unsent reservation ${scenario}; exact HTTP count`)
    }

    {
      const f = await fixture({ delay: true })
      const a = await f.open({ mode: 'trip-scope', zone: 'America/Los_Angeles', clock: true })
      await idle(a)
      await a.evaluate(() => { window.returnWriteFault = { status: 'sent', kind: 'hold', callback: 'deliverClaim' } })
      await emitFocus(a, 'UTC')
      await a.waitForFunction(() => Boolean(window.deliverClaim))
      const oldClaim = await row(a)
      assert.deepEqual([oldClaim.version, oldClaim.status], ['1', 'sent'])
      f.bumpCalendar()
      const manualReply = mutation(a, 'end')
      await manual(a).click()
      assert.equal(await (await manualReply).json(), 'deadline_passed')
      const clarify = f.holdRead(false, true)
      await a.evaluate(() => window.deliverClaim())
      await clarify.seen.promise
      await a.evaluate(() => { window.returnWriteFault = { status: 'armed', kind: 'hold', callback: 'deliverRelease' } })
      clarify.proceed.release()
      await a.waitForFunction(() => Boolean(window.deliverRelease))
      assert.deepEqual([(await row(a)).version, (await row(a)).status], ['1', 'armed'])
      const b = await f.open({ mode: 'trip-scope', zone: 'Pacific/Honolulu' })
      const activation = mutation(b, 'temporary')
      await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
      assert.equal(await (await activation).json(), 'applied')
      await idle(b)
      const receipt = mutation(b, 'auto_end')
      await emitFocus(b, 'UTC')
      assert.equal(await (await receipt).json(), 'deadline_passed')
      await deferredNotice(b).waitFor()
      const proof = await row(b)
      assert.deepEqual([proof.version, proof.status], ['2', 'deferred'])
      await b.close()
      const reads = f.reads.length, writes = f.cas.length
      await a.evaluate(() => window.dispatchEvent(new Event('online')))
      await a.clock.fastForward(3000)
      await deferredNotice(a).waitFor()
      await idle(a)
      assert.deepEqual(f.reads.slice(reads), [[profile, '2', '3']])
      assert.equal(f.cas.length, writes)
      assert.deepEqual(await row(a), proof)
      assert.deepEqual(await a.evaluate(() => window.r1.plans.map(({ delay, canceled }) => [delay, canceled])),
        [[10050, false]])
      f.safe()
      const fresh = mutation(a, 'auto_end')
      await a.clock.fastForward(11000)
      assert.equal(await (await fresh).json(), 'applied')
      await active(a, 'UTC')
      await idle(a)
      const sent = await row(a)
      assert.notEqual(sent.attempt, oldClaim.attempt)
      assert.notEqual(sent.attempt, proof.attempt)
      assert.deepEqual(f.cas.slice(writes), [['auto_end', '2', '3']])
      const finalReads = f.reads.length
      await a.evaluate(() => window.deliverRelease())
      await idle(a)
      assert.equal(f.reads.length, finalReads)
      assert.equal(f.cas.length, writes + 1)
      assert.deepEqual(await row(a), sent)
      console.log('COUNTS R1 release-v1-v2', JSON.stringify({
        successorReads: finalReads - reads, successorHttp: f.cas.length - writes, reads: f.reads.length, cas: f.cas,
      }))
      await f.context.close()
    }

    {
      const f = await fixture()
      const a = await f.open({ mode: 'trip-scope', zone: 'America/Los_Angeles' })
      await idle(a)
      const oldHttp = f.hold()
      await emitFocus(a, 'UTC')
      await oldHttp.seen.promise
      const old = await row(a)
      const b = await f.open({ mode: 'trip-scope', zone: 'Pacific/Honolulu' })
      const activation = mutation(b, 'temporary')
      await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
      assert.equal(await (await activation).json(), 'applied')
      await idle(b)
      assert.deepEqual([(await row(b)).version, (await row(b)).status], ['2', 'armed'])
      await b.close()
      const reads = f.reads.length, writes = f.cas.length
      const fresh = mutation(a, 'auto_end')
      oldHttp.proceed.release()
      assert.equal(await (await fresh).json(), 'conflict')
      const applied = mutation(a, 'auto_end')
      assert.equal(await (await applied).json(), 'applied')
      await active(a, 'UTC')
      await idle(a)
      assert.equal(await a.getByText(/Налаштування змінилися/).count(), 0)
      assert.deepEqual(f.reads.slice(reads), [[profile, '2', '2'], [profile, '2', '2'], [profile, '3', '3']])
      assert.deepEqual(f.cas.slice(writes), [['auto_end', '2', '2']])
      assert.notEqual((await row(a)).attempt, old.attempt)
      console.log('COUNTS R1 carry-after-http', JSON.stringify({
        successorReads: f.reads.length - reads, successorHttp: f.cas.length - writes, reads: f.reads.length, cas: f.cas,
      }))
      await f.context.close()
    }

    {
      const until = '2026-06-29T13:00:00Z'
      const f = await fixture({ delay: true })
      const a = await f.open({ mode: 'trip-scope', zone: 'America/Los_Angeles', clock: true })
      await idle(a)
      const proof = { profile, version: '1', status: 'deferred', until, attempt: account }
      await localRows(a, { put: [[account, proof]] })
      f.time(until, until)
      await a.evaluate(() => { window.returnWriteFault = { status: 'sent', kind: 'hold', callback: 'deliverClaim' } })
      await emitFocus(a, 'UTC')
      await a.waitForFunction(() => Boolean(window.deliverClaim))
      const old = await row(a)
      assert.equal(old.status, 'sent')
      f.bumpCalendar()
      f.time('2026-06-29T12:59:59.950Z', until)
      const first = mutation(a, 'end')
      await manual(a).click()
      assert.equal(await (await first).json(), 'deadline_passed')
      await a.evaluate(() => { window.returnWriteFault = { status: 'deferred', kind: 'hold', callback: 'deliverRestore' } })
      await a.evaluate(() => window.deliverClaim())
      await a.waitForFunction(() => Boolean(window.deliverRestore))
      assert.deepEqual(await row(a), proof)
      f.bumpCalendar()
      f.time('2026-06-29T12:59:50Z', until)
      const second = f.holdManualReply()
      await manual(a).click()
      await second.seen.promise
      await a.evaluate(() => window.deliverRestore())
      await deferredNotice(a).waitFor()
      assert.deepEqual(await a.evaluate(() => window.r1.plans.map(p => [p.delay, p.canceled])), [[10050, false]])
      assert.deepEqual(await row(a), proof)
      assert.deepEqual(f.cas, [['end', '1', '2'], ['end', '1', '3']])
      const readsBeforeWake = f.reads.length
      const refused = mutation(a, 'end')
      second.proceed.release()
      assert.equal(await (await refused).json(), 'deadline_passed')
      await idle(a)
      f.time(until, until, true)
      const applied = mutation(a, 'auto_end')
      await a.clock.fastForward(11000)
      assert.equal(await (await applied).json(), 'applied')
      await active(a, 'UTC')
      await idle(a)
      const sent = await row(a)
      assert.notEqual(sent.attempt, old.attempt)
      assert.notEqual(sent.attempt, proof.attempt)
      assert.deepEqual(f.cas.at(-1), ['auto_end', '1', '3'])
      assert.equal(f.cas.length, 3)
      assert.equal(f.reads.length - readsBeforeWake, 2)
      console.log('PASS F1', JSON.stringify({ readsBeforeWake, reads: f.reads.length, cas: f.cas, applied: 1 }))
      await f.context.close()
    }

    {
      const until = '2026-06-29T13:00:00Z'
      const f = await fixture()
      const a = await f.open({ mode: 'trip-scope', zone: 'America/Los_Angeles', clock: true })
      const conflict = a.getByText(/Налаштування змінилися/)
      await idle(a)
      const oldHttp = f.hold()
      await emitFocus(a, 'UTC')
      await oldHttp.seen.promise
      const old = await row(a)
      f.replaceTrip('Pacific/Honolulu')
      const reconcile = f.holdRead()
      oldHttp.proceed.release()
      await reconcile.seen.promise
      f.replaceTrip('Asia/Tokyo')
      f.time('2026-06-29T12:59:50Z', until)
      const proof = { profile, version: '3', status: 'deferred', until, attempt: account }
      await localRows(a, { put: [[account, proof]] })
      const successor = f.holdRead()
      reconcile.proceed.release()
      await successor.seen.promise
      await active(a, 'Pacific/Honolulu')
      await conflict.waitFor()
      await a.evaluate(() => { window.returnReadFault = 'deliverProof' })
      successor.proceed.release()
      await a.waitForFunction(() => Boolean(window.deliverProof))
      await active(a, 'Asia/Tokyo')
      assert.equal(await conflict.isVisible(), true)
      assert.equal(await deferredNotice(a).count(), 0)
      assert.deepEqual(await a.evaluate(() => window.r1.plans), [])
      assert.deepEqual(f.cas, [['auto_end', '1', '1']])
      await a.evaluate(() => window.deliverProof())
      await deferredNotice(a).waitFor()
      await idle(a)
      assert.equal(await conflict.count(), 0)
      assert.deepEqual(await row(a), proof)
      const readsBeforeWake = f.reads.length
      f.time(until, until, true)
      const applied = mutation(a, 'auto_end')
      await a.clock.fastForward(11000)
      assert.equal(await (await applied).json(), 'applied')
      await active(a, 'UTC')
      await idle(a)
      const sent = await row(a)
      assert.notEqual(sent.attempt, old.attempt)
      assert.notEqual(sent.attempt, proof.attempt)
      assert.equal(await conflict.count(), 0)
      assert.deepEqual(f.cas, [['auto_end', '1', '1'], ['auto_end', '3', '3']])
      assert.equal(f.reads.length - readsBeforeWake, 2)
      console.log('PASS F2', JSON.stringify({ readsBeforeWake, reads: f.reads.length, cas: f.cas, applied: 1 }))
      await f.context.close()
    }

    for (const first of ['manual', 'automatic']) {
      for (const split of [false, true]) {
        const f = await fixture({ delay: true })
        const p = await f.open({ zone: 'America/Los_Angeles', clock: true })
        await idle(p)
        if (!split) f.bumpCalendar()
        const held = f.holdRead(first === 'automatic')
        const manualReply = mutation(p, 'end'), firstAuto = mutation(p, 'auto_end')
        if (first === 'manual') await emitFocus(p, 'UTC')
        else await manual(p).click()
        const request = await held.seen.promise
        assert.equal(request.postDataJSON().p_profile, first === 'manual' ? profile : null)
        assert.equal((await row(p)).status, 'armed')
        if (split) f.bumpCalendar()
        if (first === 'manual') {
          await manual(p).click()
          assert.equal(await (await manualReply).json(), 'deadline_passed')
        } else {
          await emitFocus(p, 'UTC')
          assert.equal(await (await firstAuto).json(), 'deadline_passed')
          await deferredNotice(p).waitFor()
        }
        const beforeRelease = f.reads.length
        held.proceed.release()
        assert.equal(await (await manualReply).json(), 'deadline_passed')
        assert.equal(await (await firstAuto).json(), 'deadline_passed')
        await deferredNotice(p).waitFor()
        assert.equal((await row(p)).status, 'deferred')
        assert.deepEqual(f.reads.slice(beforeRelease), split ? [[first === 'manual' ? profile : null, '1', '2']] : [])

        const retry = mutation(p, 'auto_end')
        f.safe()
        await p.clock.fastForward(120000)
        assert.equal(await (await retry).json(), 'applied')
        await active(p, 'UTC')
        assert.deepEqual(f.cas, [
          ...(first === 'manual' ? [['end', '1', '2'], ['auto_end', '1', '2']]
            : [['auto_end', '1', '2'], ['end', '1', '2']]),
          ['auto_end', '1', '2'],
        ])
        await f.context.close()
        console.log(`PASS ${PLANNER_ENGINE}: concurrent reads ${first}-first, ${split ? 'split' : 'equal'} calendar; exact HTTP without extra focus`)
      }
    }

    for (const scenario of ['applied', 'applied-same-destination', 'deadline_passed', 'conflict', 'transport', 'read']) {
      const outcome = scenario === 'applied-same-destination' ? 'applied' : scenario
      const initial = 'America/Los_Angeles'
      // Also exercise an actual second trip to the *same* name, not just a
      // change of destination. The server's zone version, not the name, fences it.
      const next = scenario === 'applied-same-destination' ? initial : 'Pacific/Honolulu'
      const f = await fixture({ delay: outcome !== 'applied' })
      const a = await f.open({ zone: initial, clock: true })
      await idle(a)
      const held = outcome === 'read' ? f.holdRead(true)
        : outcome === 'conflict' ? f.holdManual() : f.holdManualReply(outcome === 'transport')
      let oldResponse = outcome === 'transport' ? a.waitForEvent('requestfailed', {
        predicate: req => req.url().endsWith('/planner_change_account_zone') && req.postDataJSON().p_action === 'end',
      }) : outcome === 'read' ? undefined : mutation(a, 'end')
      await manual(a).click()
      const oldRequest = await held.seen.promise
      if (outcome === 'read') oldResponse = a.waitForResponse(response => response.request() === oldRequest)
      const b = await f.open({ zone: next })
      await b.getByRole('button', { name: 'Використовувати тимчасово' }).click()
      await active(b, next)
      await idle(b)
      const newer = outcome === 'applied' ? '3' : '2'
      assert.equal((await row(b)).version, newer)
      f.unsafe()
      await a.bringToFront()
      await emitFocus(a, next)
      await active(a, next)
      await idle(a)
      await focus(a)
      await deferredNotice(a).waitFor()
      assert.equal(await manual(a).isEnabled(), true)
      assert.equal((await row(a)).status, 'deferred')
      held.proceed.release()
      const response = await oldResponse
      if (outcome === 'read') assert.equal((await response.json()).zone_version, '1')
      else if (outcome !== 'transport') assert.equal(await response.json(), outcome)
      const retry = mutation(a, 'auto_end')
      f.safe()
      await a.clock.fastForward(120000)
      assert.equal(await (await retry).json(), 'applied')
      await active(a, 'UTC')
      assert.deepEqual(f.writes, [
        ...(outcome === 'read' ? [] : [['end', '1']]),
        ['temporary', outcome === 'applied' ? '2' : '1'], ['auto_end', newer], ['auto_end', newer],
      ])
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: late ${scenario} from v1 cannot cancel v${newer} Settings retry without focus`)
    }

    for (const loss of ['database', 'proof', 'identity', 'all']) {
      const f = await fixture({ drop: 'uncommitted' })
      const old = await f.open()
      await unknown(old).waitFor()
      assert.equal((await row(old)).status, 'sent')
      await old.close()
      const blank = await f.open({ blank: true })
      if (loss === 'proof' || loss === 'identity') await localRows(blank, { erase: [loss === 'proof' ? account : profileKey] })
      else {
        await blank.evaluate(({ database, loss }) => new Promise((resolve, reject) => {
          if (loss === 'all') { localStorage.clear(); sessionStorage.clear() }
          const names = loss === 'all' ? [database, 'planner-auth:sb-127-auth-token', 'planner-command-journal'] : [database]
          Promise.all(names.map(name => new Promise((yes, no) => {
            const request = indexedDB.deleteDatabase(name)
            request.onsuccess = yes
            request.onerror = () => no(request.error)
          }))).then(resolve, reject)
        }), { database, loss })
        if (loss === 'all') await primeAuth(f.context, app, account)
      }
      if (loss !== 'all') assert.equal(await blank.evaluate(key => localStorage.getItem(key), legacyProfileKey), profile)
      const a = await f.open({ zone: 'America/Los_Angeles' })
      await idle(a)
      await focus(a)
      await warning(a).waitFor()
      await a.reload()
      await warning(a).waitFor()
      const b = await f.open()
      await warning(b).waitFor()
      assert.deepEqual(f.writes, [['auto_end', '1']])
      await manual(b).click()
      await active(b, 'UTC')
      // In a clean DB, concurrent new trips race the server CAS, but both
      // requests must carry the same fresh, atomically generated profile.
      if (loss === 'database') {
        await a.close()
        await b.close()
        const [left, right] = await Promise.all([f.open({ zone: 'Asia/Tokyo' }), f.open({ zone: 'Asia/Tokyo' })])
        const button = p => p.getByRole('button', { name: 'Використовувати тимчасово' })
        f.synchronizeTemporary()
        const claims = Promise.all([mutation(left, 'temporary'), mutation(right, 'temporary')])
        await Promise.all([button(left).click(), button(right).click()])
        const replies = await Promise.all((await claims).map(response => response.json()))
        assert.deepEqual(replies.sort(), ['applied', 'conflict'])
        const fresh = f.profiles.at(-1)
        assert.match(fresh, /^[0-9a-f-]{36}$/i)
        assert.equal(f.profiles.at(-2), fresh)
        assert.notEqual(fresh, profile)
        await Promise.all([idle(left), idle(right)])
        assert.equal((await row(left)).profile, fresh)
        const winner = await f.open()
        await active(winner, 'UTC')
        assert.deepEqual(f.writes.map(item => item[0]), ['auto_end', 'end', 'temporary', 'temporary', 'auto_end'])
        assert.equal(f.profiles.at(-1), fresh)
      }
      await f.context.close()
      console.log(`PASS ${PLANNER_ENGINE}: loss=${loss}, reload/new tab fail closed${loss === 'database' ? '; concurrent fresh ID and a later trip work' : ''}`)
    }
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await new Promise(ok => server.close(ok))
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
