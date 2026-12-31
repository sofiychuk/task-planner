// Production UI + real Supabase SDK and native IndexedDB. All HTTP is local or synthetic.
const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { basename, resolve } = require('node:path')

const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR, PLANNER_OTHER_BUILD_DIR, PLANNER_PRE_D1_BUILD_DIR,
  PLANNER_ENGINE = 'chromium', PLANNER_BOOLEAN_ONLY, PLANNER_P2_ONLY, PLANNER_D2_ONLY } = process.env
const engine = require(resolve(PLANNER_BROWSER_MODULE))[PLANNER_ENGINE]
const launch = PLANNER_ENGINE === 'chromium'
  ? { executablePath: PLANNER_CHROME, args: ['--disable-background-networking'] } : {}
const aId = '10000000-0000-4000-8000-000000000001'
const bId = '10000000-0000-4000-8000-000000000002'
const task = '10000000-0000-4000-8000-000000000003'
const journal = 'planner-command-journal'
const today = '2026-12-09'
const yesterday = '2026-12-08'
const makeItem = () => ({ id: task, title: 'Fixture Quantity', metric: 'count', snapshot_compatible: true,
  quantity_unit_id: 'unit', quantity_unit_label: 'кг', quantity_step: '1', occurrence: { id: task }, planner_version: '0',
  execution_count: '0', result_total: null })
const gate = () => { let open; return { promise: new Promise(r => { open = r }), open } }
const deferredRequest = (result, { commit = false } = {}) => {
  const entered = gate(), release = gate()
  return { entered, release, handle: async (request, apply) => {
    if (commit) apply()
    entered.open(request.body)
    await release.promise
    return result
  } }
}
async function arrived({ entered }) {
  let timer
  try {
    return await Promise.race([entered.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out before the command RPC arrived')), 10000)
    })])
  } finally { clearTimeout(timer) }
}
const httpError = code => ({ status: 400, data: { code, message: code === '22P05'
  ? 'unsupported Unicode escape sequence' : 'bad JSON' } })

const { key: legacyAuthKey, dbName, authRow, primeAuth, fixtureSession } = require('./auth-browser-fixture.cjs')
const persistAuth = (page, id, notify = false) =>
  page.evaluate(authRow, { dbName, value: id ? fixtureSession(id) : null, notify })

function seed({ journal, legacy, silent, unavailable, d2 }) {
  window.auditSession = id => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const b64 = data => btoa(JSON.stringify(data)).replace(/=+$/, '')
    return { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: id, exp })}.local`,
      refresh_token: 'local', expires_at: exp, user: { id, aud: 'authenticated', email: 'fixture@example.test' } }
  }
  if (legacy && !localStorage.getItem('audit:seeded')) {
    for (const [key, raw] of legacy) localStorage.setItem(key, raw)
    localStorage.setItem('audit:seeded', 'true')
  }
  // Prevent notifications from masking stale UI in tests that must exercise the
  // transaction guard. Native auth storage and SDK notifications remain active.
  if (silent) {
    const Channel = window.BroadcastChannel
    window.BroadcastChannel = class extends Channel {
      constructor(name) {
        if (name === journal) throw new Error('audit: mute optional notification')
        super(name)
      }
    }
    window.addEventListener('focus', event => event.stopImmediatePropagation(), true)
    window.addEventListener('storage', event => {
      if (event.key !== 'sb-127-auth-token') event.stopImmediatePropagation()
    }, true)
    Object.defineProperty(navigator, 'locks', { value: undefined })
  }
  const open = IDBFactory.prototype.open
  if (d2) window.journalOpenEvents = []
  if (unavailable || d2) IDBFactory.prototype.open = function (name, ...args) {
    if (name === journal && unavailable) throw new DOMException('audit: IndexedDB unavailable', 'SecurityError')
    const request = open.call(this, name, ...args)
    if (name === journal && d2) {
      window.journalOpenEvents.push('open')
      for (const event of ['blocked', 'upgradeneeded', 'error', 'success']) {
        request.addEventListener(event, () => window.journalOpenEvents.push(event))
      }
    }
    return request
  }
  const put = IDBObjectStore.prototype.put
  IDBObjectStore.prototype.put = function (row, ...args) {
    const request = put.call(this, row, ...args)
    if (this.transaction.db.name === journal && row.state === 'recovery' && window.auditAbortRecovery > 0) {
      window.auditAbortRecovery--
      this.transaction.abort()
      return request
    }
    if (this.transaction.db.name !== journal || !window.auditMode || !row.flights) return request
    const mode = window.auditMode
    if (mode === 'hold-import' && (!row.uncertain || row.flights.length)) return request
    if (mode !== 'hold-import' && !row.flights.length) return request
    window.auditMode = null
    const tx = this.transaction
    if (mode === 'abort') tx.abort()
    else {
      const complete = tx.oncomplete
      tx.oncomplete = event => {
        window.auditWaiting = row
        window.auditRelease = () => complete.call(tx, event)
      }
    }
    return request
  }
}

async function rawRows(page) {
  return page.evaluate(name => new Promise((resolveRows, reject) => {
    const req = indexedDB.open(name)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('commands')
      const rows = tx.objectStore('commands').getAll()
      tx.oncomplete = () => { db.close(); resolveRows(rows.result) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  }), journal)
}

const marker = ({ accountId, id, state }) => ({ accountId, id, state })
const variantPanel = page => page.locator('details').filter({
  has: page.getByText('Суперечливі збережені чернетки', { exact: true }),
})
const exported = panel => panel.getByRole('textbox').evaluateAll(fields => fields.map(field => JSON.parse(field.value)))

const button = (page, name) => page.getByRole('button', { name, exact: true })
const visibleAlert = (page, text) => page.getByRole('alert').getByText(text).first().waitFor()
const retrySection = page => page.getByRole('region', { name: 'Непідтверджені кількісні дії' })
async function plannerReady(page) {
  await button(page, 'Оновити список').waitFor()
  await page.getByText('Зберігаємо або завантажуємо…').waitFor({ state: 'hidden' })
  await page.locator('[aria-label="Журнал команд Planner"][aria-busy="true"]').waitFor({ state: 'hidden' })
}
const createDialog = page => page.getByRole('dialog', { name: 'Нове завдання' })
const openOwnDraft = page => button(createDialog(page), 'Відкрити чернетку цієї спроби')
const navigate = (page, path) => page.evaluate(path =>
  document.querySelector('#app').__vue_app__.config.globalProperties.$router.push(path).then(() => null), path)
const continueCreate = page => button(createDialog(page), 'Продовжити з цим введенням')
const switchAccount = (page, id, persist = true) => persist ? persistAuth(page, id, true) : page.evaluate(id => {
  const session = window.auditSession(id)
    // Model a stale view independently of SDK events. D3 deliberately does
    // not accept a BroadcastChannel payload as an authenticated identity.
    document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('auth').session = session
}, id)

async function beginBoolean(page, title) {
  await button(page, '+ Створити завдання').click()
  const dialog = createDialog(page)
  await dialog.getByLabel('Назва завдання').fill(title)
  return { dialog, submit: button(dialog, 'Створити завдання') }
}
const booleanKeys = page => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('planner:pending:')).sort())

const correctionButton = (page, action) => button(page, action === 'create'
  ? 'Відкрити збережену чернетку' : 'Виправити збережену дію')
async function beginCreate(page, title) {
  await button(page, '+ Створити завдання').click()
  const dialog = createDialog(page)
  await dialog.getByLabel('Назва завдання').fill(title)
  await dialog.getByText('Розширені налаштування', { exact: true }).click()
  await dialog.getByText('Кількість', { exact: true }).click()
  await dialog.getByLabel('Одиниця вимірювання').fill('кг')
  return { dialog, submit: button(dialog, 'Створити завдання') }
}
async function beginExecution(page, explicit = false) {
  await button(page, 'Додати виконання').click()
  const dialog = page.getByRole('dialog', { name: 'Додати виконання' })
  await dialog.getByRole('textbox', { name: /^Результат/ }).fill('4,25')
  if (explicit) {
    await dialog.getByRole('combobox').selectOption('other')
    await dialog.getByLabel('Оберіть фактичну дату').fill(today)
  }
  return { dialog, submit: button(dialog, 'Підтвердити виконання') }
}
async function retryButton(page, action) {
  if (action !== 'create') return button(page, 'Повторити збережену дію')
  const dialog = createDialog(page)
  if (!(await dialog.isVisible())) await button(page, 'Повторити створення').click()
  return button(dialog, 'Повторити створення')
}

async function run() {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const asset = pathname.startsWith('/assets/')
    const name = asset ? basename(pathname) : 'index.html'
    const type = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
    try {
       if (pathname === '/journal-fixture') return res.writeHead(200, { 'content-type': type.html }).end('<!doctype html>')
       if (['/audit-command-journal.js', '/planner-boolean-journal.js', '/planner.js', '/command-identity.js',
         '/command-evidence.js', '/command-journal-import.js', '/command-journal-upgrade.js',
          '/planner-quantity-journal.js', '/planner-text.js'].includes(pathname)) {
         const source = await readFile(resolve(__dirname, '../src/lib', pathname.replace(/^\/(?:audit-)?/, '')))
        return res.writeHead(200, { 'content-type': type.js }).end(source)
      }
       const file = asset ? ['assets', name] : [name]
       let data
       for (const dir of [PLANNER_BUILD_DIR, PLANNER_OTHER_BUILD_DIR, PLANNER_PRE_D1_BUILD_DIR].filter(Boolean)) {
         try { data = await readFile(resolve(dir, ...file)); break }
         catch (cause) { if (!asset || cause.code !== 'ENOENT') throw cause }
       }
       if (!data) return res.writeHead(404).end()
      res.writeHead(200, { 'content-type': type[name.split('.').at(-1)] ?? 'application/octet-stream' }).end(data)
    } catch { res.writeHead(404).end() }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const app = `http://127.0.0.1:${server.address().port}`
  let browser
  try {
    browser = await engine.launch(launch)
    async function scenario(test, { silent = false, unavailable = false, legacy = null, taskFixture = true, d1 = false, d2 = false,
      historyEntry } = {}) {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      context.setDefaultTimeout(10000)
      let day = today
      const rows = new Map(taskFixture ? [[task, makeItem()]] : [])
      let staleRpc = true
      const apiRequests = new WeakMap()
      const executions = new Set(), receipts = new Map(), binaryUsed = new Set(), calls = [], traffic = [], queue = [], taskReads = [], errors = []
      const controls = {
        rows, executions, calls, traffic, day: value => { day = value }, next: handler => queue.push(handler),
        apiRequests: page => apiRequests.get(page),
        oldRpc: () => { staleRpc = false }, newRpc: () => { staleRpc = true },
        nextTaskRead: handler => taskReads.push(handler),
        deleteBinary(id) { assert.equal(rows.get(id)?.metric, 'binary'); rows.delete(id) },
        async page({ goto = true, otherBuild = false, oldBuild = false } = {}) {
          const page = await context.newPage()
          apiRequests.set(page, [])
          page.on('pageerror', error => errors.push(error.message))
          if (otherBuild || oldBuild) {
            const body = await readFile(resolve(oldBuild ? PLANNER_PRE_D1_BUILD_DIR : PLANNER_OTHER_BUILD_DIR, 'index.html'))
            await page.route(`${app}/planner`, route => route.fulfill({ contentType: 'text/html', body }))
          }
          if (oldBuild) await page.addInitScript(({ key, session }) =>
            localStorage.setItem(key, JSON.stringify(session)), { key: legacyAuthKey, session: fixtureSession(aId) })
          if (goto) { await page.goto(`${app}/planner`); await plannerReady(page) }
          return page
        },
      }
      await context.addInitScript(seed, { journal, legacy, silent, unavailable, d2 })
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.origin === app) return route.continue()
        if (url.origin !== 'http://127.0.0.1:19873') return route.abort()
        // Attribute at interception, before any await or endpoint-specific filtering.
        apiRequests.get(request.frame().page()).push(request)
        const headers = { 'access-control-allow-origin': app,
          'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
          'access-control-allow-methods': 'POST, GET, OPTIONS', 'content-type': 'application/json' }
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
        const json = (data, status = 200) => route.fulfill({ status, headers, body: JSON.stringify(data) })
        const name = url.pathname.split('/').at(-1)
        const token = (await request.headerValue('authorization')).split('.')[1]
        const account = JSON.parse(Buffer.from(token, 'base64').toString()).sub
        if (name === 'user') return json({ id: account })
        if (name === 'tasks') {
          assert.equal(request.method(), 'GET')
          assert.deepEqual(Object.fromEntries(url.searchParams), { select: 'id', user_id: `eq.${account}`, id: `eq.${task}` })
          traffic.push({ name, account })
          const item = rows.get(task)
          const data = item && account === aId ? [{ id: item.id }] : []
          const handler = taskReads.shift()
          const result = handler ? await handler({ account, data }) : { data }
          return json(result.data, result.status)
        }
        const body = request.postDataJSON()
        assert.equal(body.p_account, account, `${name}: p_account must match the authenticated session`)
        traffic.push({ name, account })
        if (name === 'planner_read_account_zone') return json({ code: 'PGRST202' }, 404)
        if (name === 'planner_load_v2' || name === 'planner_load') {
          const items = [...rows.values()].filter(row => row.kind !== 'recurring'
            && (row.metric === 'binary' || (name === 'planner_load_v2' && row.metric === 'count')))
          return json({ logical_day: day, ...(d1 && { oldest_open_week: '2026-12-07' }),
            items: account === aId ? items : [], settings: {} })
        }
        if (historyEntry && ['planner_execution_history', 'planner_quantity_history'].includes(name) && body.p_task_id) {
          assert.equal(body.p_task_id, task)
          assert.equal(body.p_execution_id, d2 ? null : historyEntry.id)
          assert.equal(body.p_version, rows.get(task).planner_version)
          return json({ status: 'ok', rows: [historyEntry] })
        }
        if (name === 'planner_quantity_history') return json(null)
        if (name === 'planner_set_quantity_history_mode') return json('invalid')
        assert.ok(['planner_mutate_v2', 'planner_mutate'].includes(name))
        if (!body.p_task_id) return json('unavailable')
        const key = `${account}:${body.p_task_id}:${body.p_request_id}`
        assert.equal(account, aId)
        const write = { body, key, account }
        calls.push(body)
        const apply = () => {
          const prior = receipts.get(key)
          if (prior) return JSON.stringify(body) === prior ? 'replayed' : 'request_conflict'
          const p = body.p_payload, id = body.p_task_id
          if (d1 && body.p_action !== 'create') {
            const item = rows.get(id)
            if (!item) return 'unavailable'
            if (body.p_version !== item.planner_version) {
              return name === 'planner_mutate_v2' && staleRpc && /^(0|[1-9]\d*)$/.test(body.p_version)
                && BigInt(body.p_version) < BigInt(item.planner_version) ? 'stale_version' : 'conflict'
            }
            if (name === 'planner_mutate' && body.p_action === 'archive') {
              item.archived_at = `${today}T12:00:00Z`
              item.planner_version = String(BigInt(item.planner_version) + 1n)
              return 'applied'
            }
          }
          if (name === 'planner_mutate') {
            assert.equal(body.p_action, 'create')
            if (rows.has(id)) return 'unchanged'
            if (binaryUsed.has(id)) return 'creation_consumed'
            binaryUsed.add(id)
            rows.set(id, { id, title: body.p_title, metric: 'binary', planner_version: '0',
              snapshot_compatible: true, occurrence: { id, planned_day: body.p_day } })
            return 'applied'
          }
          if (body.p_action === 'delete') {
            const item = rows.get(id)
            if (!item || item.kind === 'recurring' || item.metric !== 'count') return 'unavailable'
            if (body.p_version !== item.planner_version) return 'conflict'
            rows.delete(id)
            for (const receipt of receipts.keys()) if (receipt.startsWith(`${account}:${id}:`)) receipts.delete(receipt)
            return 'applied'
          }
          if (body.p_action === 'create') {
            assert.equal(rows.has(id), false)
            rows.set(id, { ...makeItem(), id, title: p.title, occurrence: { id }, quantity_unit_label: p.unit_label })
          } else {
            assert.equal(body.p_action, 'add_execution')
            const item = rows.get(id)
            if (body.p_version !== item.planner_version) return 'conflict'
            if (!p.day_intent && p.day > day) return `choose_day:${day}`
            assert.equal(executions.has(p.execution_id), false)
            executions.add(p.execution_id)
            Object.assign(item, { planner_version: String(Number(item.planner_version) + 1),
              execution_count: String(executions.size), single_execution_id: p.execution_id, result_total: p.amount })
          }
          receipts.set(key, JSON.stringify(body))
          return 'applied'
        }
        const handler = queue.shift()
        const result = handler ? await handler(write, apply) : apply()
        if (result === 'lost') return route.abort('failed').catch(() => {})
        if (typeof result === 'object') return json(result.data, result.status)
        return json(result)
      })
      try { await primeAuth(context, app, aId); await test(controls); assert.deepEqual(errors, []) }
      finally { await context.close() }
    }

    const binaryOnly = PLANNER_BOOLEAN_ONLY === 'true'
    if (PLANNER_P2_ONLY !== 'true' || PLANNER_D2_ONLY === 'true') {
      const saved = '10000000-0000-4000-8000-000000000004'
      const fact = '10000000-0000-4000-8000-000000000005'
      const blocker = async (db, row) => {
        const old = await db.page({ goto: false })
        await old.goto(`${app}/journal-fixture`)
        await old.evaluate(({ journal, row }) => new Promise((resolve, reject) => {
          const request = indexedDB.open(journal, 1)
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore('commands', { keyPath: ['accountId', 'id'] })
            store.createIndex('account', 'accountId')
            store.put(row)
          }
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            window.v1 = request.result
            window.v1.onversionchange = () => { window.requestedUpgrade = true }
            resolve()
          }
        }), { journal, row })
        return old
      }
      const openApp = async db => {
        const page = await db.page({ goto: false })
        await page.goto(`${app}/planner`)
        await page.getByRole('status').filter({ hasText: 'Закрийте або оновіть старі вкладки' }).waitFor()
        await plannerReady(page)
        return page
      }
      const boolean = { ...makeItem(), metric: 'binary', title: 'Boolean D2', execution_count: '1',
        lifecycle: { state: 'open', week_closed: false } }
      const pending = { accountId: aId, id: saved, state: 'pending', group: 'boolean:closed-create', kind: 'create',
        command: { id: saved, taskId: saved, action: 'create', payload: { title: 'Тільки акаунт A', day: null } },
        uncertain: true, flights: ['saved-flight'] }
      const historyEntry = { id: fact, result_amount: '1', logical_day: yesterday, historical: true }
      await scenario(async db => {
        const closed = { ...pending, state: 'confirmed', archivedIntent: { command: pending.command } }
        delete closed.command
        const old = await blocker(db, closed)
        db.rows.set(task, { ...boolean })
        const a = await openApp(db)
        await old.waitForFunction(() => window.requestedUpgrade)
        assert.deepEqual(await a.evaluate(() => window.journalOpenEvents), ['open', 'blocked'])
        await button(a, 'Історія виконань').click()
        await button(a, 'Виправити історичний запис').click()
        const correction = a.getByRole('dialog', { name: 'Історична корекція' })
        await correction.getByLabel('Пояснення').fill('Історична корекція заблокована')
        assert.equal(await button(correction, 'Зберегти корекцію').isEnabled(), false)
        await correction.locator('form').evaluate(el => el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
        assert.equal(await correction.getByLabel('Пояснення').inputValue(), 'Історична корекція заблокована')
        assert.deepEqual(db.calls, [])
        await button(correction, 'Закрити').click()
        await button(a, 'Архівувати').click()
        await plannerReady(a)
        assert.deepEqual(db.calls.map(c => c.p_action), ['archive'])

        await beginBoolean(a, 'Введення попереднього маршруту')
        await navigate(a, '/')
        await navigate(a, '/planner')
        await plannerReady(a)
        assert.deepEqual(await a.evaluate(() => window.journalOpenEvents), ['open', 'blocked'])
        assert.equal(await createDialog(a).isVisible(), false)
        await button(a, '+ Створити завдання').click()
        assert.equal(await createDialog(a).getByLabel('Назва завдання').inputValue(), '')
        await button(createDialog(a), 'Закрити діалог').click()

        const text = 'Введення залишається після відновлення'
        const form = binaryOnly ? await beginBoolean(a, text) : await beginCreate(a, text)
        const field = form.dialog.getByLabel('Назва завдання')
        const check = button(form.dialog, 'Перевірити журнал')
        assert.equal(await form.submit.isEnabled(), false)
        await form.dialog.locator('form').evaluate(el => el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
        await check.click()
        assert.equal(await field.inputValue(), text)
        assert.equal(db.calls.length, 1)
        assert.deepEqual(await a.evaluate(() => window.journalOpenEvents), ['open', 'blocked'])

        await old.close()
        await a.waitForFunction(() => window.journalOpenEvents.includes('success'))
        assert.deepEqual(await a.evaluate(() => window.journalOpenEvents), ['open', 'blocked', 'upgradeneeded', 'success'])
        assert.equal(await form.submit.isEnabled(), false, 'late success must not unlock or replay on its own')
        await check.evaluate(el => { el.click(); el.click() })
        await check.waitFor({ state: 'hidden' })
        assert.equal(await field.inputValue(), text)
        assert.equal(await form.submit.isEnabled(), true)
        assert.equal(db.calls.length, 1)
        const beforeSubmit = await rawRows(a)
        assert.deepEqual(beforeSubmit.map(row => row.id), [saved], 'no pending admission was resurrected')
        assert.deepEqual(beforeSubmit.find(row => row.id === saved).archivedIntent.command, pending.command)
        await form.submit.click()
        await form.dialog.waitFor({ state: 'hidden' })
        assert.deepEqual(db.calls.map(c => c.p_action), ['archive', 'create'])
        assert.equal(db.calls[1].p_payload?.title ?? db.calls[1].p_title, text)
      }, { d1: true, d2: true, silent: true, historyEntry })

      await scenario(async db => {
        const old = await blocker(db, pending)
        db.rows.set(task, { ...boolean })
        const a = await openApp(db)
        const b = await db.page({ goto: false })
        await b.goto(`${app}/planner`)
        // The second tab's native request is queued behind the first and may
        // never receive blocked. Its own deadline must not hold the server list.
        await b.getByText(boolean.title, { exact: true }).waitFor()
        await plannerReady(b)
        assert.equal(await button(b, 'Оновити список').isEnabled(), true)
        await b.getByRole('status').filter({ hasText: 'Журнал Planner не відповідає' }).waitFor()
        assert.deepEqual(await b.evaluate(() => window.journalOpenEvents), ['open'])
        await navigate(b, '/')
        await navigate(b, '/planner')
        await b.getByRole('status').filter({ hasText: 'Журнал Planner не відповідає' }).waitFor()
        await button(b, 'Перевірити журнал').click()
        assert.deepEqual(await b.evaluate(() => window.journalOpenEvents), ['open'])
        // Deterministically put the new in-app identity ahead of the SDK's
        // storage read, as can happen across Chromium renderer processes.
        // B may still finish its capability probes. Only A must send nothing.
        const requests = db.apiRequests(a)
        const beforeHandoff = requests.length
        await switchAccount(a, bId, false)
        const mismatch = a.getByRole('alert').getByText(/сесія ще не узгоджені/)
        await mismatch.waitFor()
        await button(a, 'Оновити список').click()
        await mismatch.waitFor()
        await plannerReady(a)
        assert.deepEqual(requests.slice(beforeHandoff).map(request => `${request.method()} ${request.url()}`), [],
          'neither initial nor manual reload in the mismatched tab may send API HTTP before alignment')

        const manual = a.waitForRequest(request => request.method() === 'POST'
          && new URL(request.url()).pathname.endsWith(binaryOnly ? '/planner_load' : '/planner_load_v2'))
        // The aligned generation must arrive through a reread, not through an
        // old repository that happened to hold the same user ID.
        const peer = await db.page({ goto: false })
        await peer.goto(`${app}/journal-fixture`)
        await persistAuth(peer, bId, true)
        const request = await manual
        assert.equal(request.postDataJSON().p_account, bId)
        const jwt = (await request.headerValue('authorization')).split('.')[1]
        assert.equal(JSON.parse(Buffer.from(jwt, 'base64url').toString()).sub, bId)
        await plannerReady(a)
        assert.ok(requests.includes(request), 'the aligned load is captured by the same tab-specific counter')
        assert.equal(await a.getByText('Немає завдань без дати.', { exact: true }).isVisible(), true)
        await old.close()
        await a.waitForFunction(() => window.journalOpenEvents.includes('success'))
        await button(a, 'Перевірити журнал').click()
        await button(a, 'Перевірити журнал').waitFor({ state: 'hidden' })
        assert.equal(await a.getByText(/Тільки акаунт A/).count(), 0)
        const [row] = await rawRows(a)
        assert.equal(row.accountId, aId)
        assert.deepEqual(row.command, pending.command)
        assert.ok(row.evidence.attempts.some(x => x.token === 'saved-flight'))
        assert.equal(db.calls.length, 0)
      }, { d2: true, silent: true })
      await scenario(async db => {
        db.rows.set(task, { ...boolean })
        const page = await db.page()
        const setSdkOwner = id => persistAuth(page, id)
        const initial = db.traffic.length
        // Keep the A rows displayed while storage advances to B. A history
        // read and an explicit archive must both stop before any HTTP call.
        await setSdkOwner(bId)
        await button(page, 'Історія виконань').click()
        await page.getByText(/сесія ще не узгоджені/).waitFor()
        await button(page, 'Архівувати').click()
        await plannerReady(page)
        assert.equal(await page.getByRole('alert').filter({ hasText: /сесія ще не узгоджені/ }).count(), 2)
        assert.equal(db.traffic.length, initial)
        assert.deepEqual(db.calls, [])
        assert.equal(db.rows.get(task).archived_at, undefined)

        const peer = await db.page({ goto: false })
        await peer.goto(`${app}/journal-fixture`)
        await persistAuth(peer, aId, true)
        await page.getByRole('alert').filter({ hasText: /сесія ще не узгоджені/ }).first().waitFor({ state: 'hidden' })
        await plannerReady(page)
        await button(page, 'Історія виконань').click()
        await button(page, 'Виправити історичний запис').waitFor()
        assert.ok(db.traffic.slice(initial).some(call => call.name === 'planner_execution_history' && call.account === aId))
        assert.deepEqual(db.calls, [], 'synchronization must not replay archive')
        await button(page, 'Архівувати').click()
        await plannerReady(page)
        assert.deepEqual(db.calls.map(c => c.p_action), ['archive'])
        const beforeLogout = db.traffic.length
        await persistAuth(peer, null, true)
        await page.waitForURL(url => url.pathname === '/login')
        assert.equal(db.traffic.length, beforeLogout)
      }, { d1: true, d2: true, silent: true, historyEntry })
      console.log(`PASS: ${PLANNER_ENGINE} D2 v1 blocker, two tabs, explicit recovery, account switch, preserved input and evidence, zero automatic writes`)
      if (PLANNER_D2_ONLY === 'true') return
    }
    const p2Cases = [
      { action: 'correct_execution', metric: 'binary', historical: true },
      ...(!binaryOnly ? [
        { action: 'correct_execution', historical: true },
        ...['edit_execution', 'delete_execution'].flatMap(action => [
          { action, historical: true, reason: /захищено як історичне/ },
          { action, voided: true, reason: /анульовано/ },
          { action },
        ]),
      ] : []),
    ]
    for (const { action, metric = 'count', historical = false, voided = false, reason } of p2Cases) {
      const id = '10000000-0000-4000-8000-000000000004', factId = '10000000-0000-4000-8000-000000000005'
      const base = { ...makeItem(), metric }
      const payload = { execution_id: factId, ...(action === 'edit_execution' && { amount: '3', day: today }),
        ...(action === 'correct_execution' && { change_kind: 'amount', amount: '0', reason: 'Корекція P2' }) }
      const legacy = [[`planner:quantity-attempt:${aId}:${id}`, JSON.stringify({ id, taskId: task, action, version: '0', payload, base })]]
      const historyEntry = { id: factId, result_amount: '1', logical_day: yesterday, historical, voided }
      await scenario(async db => {
        db.rows.set(task, { ...base, planner_version: '1' })
        const page = await db.page()
        await button(retrySection(page), 'Повторити збережену дію').click()
        await button(page, 'Переглянути та застосувати зміни').click()
        const before = (await rawRows(page)).find(row => row.id === id)
        assert.equal(before.state, 'stale')
        const dialog = page.getByRole('dialog', { name: 'Звірити збережену дію' })
        await dialog.getByText(/Поточний запис:/).waitFor()
        const confirm = button(dialog, 'Підтвердити нову дію')
        if (reason) {
          await dialog.getByRole('alert').getByText(reason).waitFor()
          assert.equal(await confirm.isEnabled(), false)
          // A form event bypasses the disabled button, but not submit's guard.
          assert.equal(await dialog.locator('form').evaluate(form =>
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))), false)
          assert.equal(db.calls.length, 1)
          assert.deepEqual(await rawRows(page), [before])
          await button(dialog, 'Закрити').click()
          await button(page, 'Архівувати без застосування').click()
          await page.getByText('Історія застарілих спроб', { exact: true }).waitFor()
          const [archived] = await rawRows(page)
          assert.equal(archived.state, 'discarded')
          assert.equal(archived.successor, undefined)
          assert.deepEqual(archived.archivedIntent.command, before.command)
          assert.deepEqual(archived.archivedIntent.base, before.base)
          assert.deepEqual(archived.evidence, before.evidence)
          assert.equal(db.calls.length, 1)
          const fresh = await beginExecution(page)
          await fresh.submit.click()
          await fresh.dialog.waitFor({ state: 'hidden' })
          assert.equal(db.calls.at(-1).p_action, 'add_execution')
          assert.equal(db.calls.length, 2)
        } else {
          assert.equal(await confirm.isEnabled(), true)
          db.next(() => 'applied')
          await confirm.click()
          await dialog.waitFor({ state: 'hidden' })
          assert.equal(db.calls.length, 2)
          assert.equal(db.calls[1].p_action, action)
          assert.equal(db.calls[1].p_version, '1')
          assert.deepEqual(db.calls[1].p_payload, payload)
          const replaced = (await rawRows(page)).find(row => row.id === id)
          assert.equal(replaced.state, 'replaced')
          assert.equal(replaced.successor, db.calls[1].p_request_id)
        }
      }, { legacy, historyEntry, d1: true })
      console.log(`PASS: ${PLANNER_ENGINE} P2 ${metric} ${action} historical=${historical} voided=${voided}`)
    }
    if (PLANNER_P2_ONLY === 'true') return

    for (const successFirst of [false, true]) {
      await scenario(async db => {
        const a = await db.page()
        const local = await beginBoolean(a, 'Пізній успіх не видаляє recovery')
        const applied = deferredRequest('applied', { commit: true })
        db.next(applied.handle)
        await local.submit.click()
        const original = await arrived(applied)
        db.deleteBinary(original.p_task_id)
        const b = await db.page(), stale = await db.page()
        const retry = await retryButton(b, 'create')
        const staleRetry = await retryButton(stale, 'create')
        const consumed = deferredRequest('creation_consumed')
        db.next(consumed.handle)
        await retry.click()
        assert.deepEqual(await arrived(consumed), original)
        if (successFirst) {
          applied.release.open()
          await local.dialog.waitFor({ state: 'hidden' })
          const [row] = await rawRows(a)
          assert.equal(row.state, 'acknowledged')
          assert.deepEqual(row.command.payload, { title: original.p_title, day: original.p_day })
          assert.equal(row.flights.length, 1)
          await a.reload()
          await plannerReady(a)
          assert.equal(await button(a, 'Повторити створення').count(), 0)
        }
        consumed.release.open()
        await visibleAlert(b, /Попередній UUID більше недоступний/)
        assert.equal((await rawRows(b))[0].state, 'recovery')
        assert.equal(await button(createDialog(stale), 'Видалити лише чернетку').count(), 0)
        await staleRetry.click()
        await visibleAlert(stale, /Спершу звірте попередню/)
        assert.equal(db.calls.length, 2)
        assert.equal((await rawRows(b))[0].state, 'recovery')
        if (!successFirst) {
          applied.release.open()
          await visibleAlert(a, /Попередній UUID більше недоступний/)
        }
        await a.reload()
        await button(a, 'Відкрити збережену чернетку').click()
        assert.equal(await createDialog(a).getByLabel('Назва завдання').inputValue(), original.p_title)
        assert.deepEqual(await booleanKeys(a), [])
      }, { silent: true, taskFixture: false })
    }
    console.log(`PASS: ${PLANNER_ENGINE} Boolean applied/consumed in both orders, stale retry, and reload with no notifications or locks`)

    for (const lossFirst of [true, false]) {
      await scenario(async db => {
        const a = await db.page()
        const form = await beginBoolean(a, 'Зберегти невизначеність')
        const applied = deferredRequest('applied', { commit: true })
        db.next(applied.handle)
        await form.submit.click()
        const request = await arrived(applied)
        db.deleteBinary(request.p_task_id)
        const b = await db.page()
        const lost = deferredRequest('lost')
        db.next((req, apply) => { assert.equal(apply(), 'creation_consumed'); return lost.handle(req) })
        await (await retryButton(b, 'create')).click()
        assert.deepEqual(await arrived(lost), request)
        if (!lossFirst) {
          applied.release.open()
          await form.dialog.waitFor({ state: 'hidden' })
        }
        lost.release.open()
        await plannerReady(b)
        if (lossFirst) {
          const [before] = await rawRows(b)
          assert.equal(before.state, 'pending')
          assert.equal(before.evidence.attempts[1].result.kind, 'unknown')
          applied.release.open()
          await form.dialog.waitFor({ state: 'hidden' })
        }
        await b.reload()
        await plannerReady(b)
        const [saved] = await rawRows(b)
        assert.equal(saved.state, 'acknowledged')
        assert.equal(saved.command.payload.title, request.p_title)
        assert.deepEqual(saved.evidence.attempts.map(a => a.result.kind), ['success', 'unknown'])
        const quantityKey = `planner:quantity-create:${aId}:${saved.id}`
        await b.evaluate(({ key, id }) => localStorage.setItem(key, JSON.stringify({
          id, protocol: 2, title: 'Інший протокол', quantity: { metric: 'count', unit_label: 'кг' },
        })), { key: quantityKey, id: saved.id })
        await b.reload()
        const panel = variantPanel(b)
        await panel.locator('summary').click()
        const variants = await exported(panel)
        assert.ok(variants.some(copy => copy.acknowledgement === 'applied'
          && copy.command?.payload.title === request.p_title
          && copy.observedResponses.attempts.some(a => a.result.response === 'applied')))
        assert.ok(variants.some(copy => copy.command?.payload.title === 'Інший протокол'))
        assert.equal(db.calls.length, 2)
      }, { silent: true, taskFixture: false })
    }
    console.log(`PASS: ${PLANNER_ENGINE} lost consumed response in both orders, retained payload and applied export (H1/M2)`)

    await scenario(async db => {
      const a = await db.page()
      const form = await beginBoolean(a, 'Прийняти спостережений збіг')
      db.next((_request, apply) => { assert.equal(apply(), 'applied'); return 'lost' })
      await form.submit.click()
      await visibleAlert(a, /не підтверджено/)
      await button(createDialog(a), 'Закрити діалог').click()
      await button(a, 'Звірити зі списком').click()
      const [before] = await rawRows(a)
      assert.equal(before.state, 'acknowledged', 'reading the list is not explicit acceptance')
      await button(a, 'Прийняти збіг і закрити чернетку').click()
      await plannerReady(a)
      const [closed] = await rawRows(a)
      assert.equal(closed.state, 'reconciled')
      assert.deepEqual(closed.archivedIntent.command, before.command)
      db.deleteBinary(closed.id)
      await a.evaluate(({ account, id, title }) => localStorage.setItem(`planner:pending:${account}:consumed:${id}`,
        JSON.stringify({ id, title, protocol: 1 })), { account: aId, id: closed.id, title: closed.archivedIntent.command.payload.title })
      await a.reload()
      const panel = variantPanel(a)
      await panel.locator('summary').click()
      const variants = await exported(panel)
      assert.ok(variants.some(copy => copy.consumed && copy.command.payload.title === before.command.payload.title))
      assert.ok(variants.some(copy => copy.state === 'reconciled' && copy.acceptedSnapshot))
      assert.equal(await button(a, 'Звірити точним повтором').count(), 0)
      assert.equal(db.calls.length, 1)
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} explicit read-only acceptance and late consumed evidence (M3)`)

    await scenario(async db => {
      const a = await db.page()
      const first = await beginBoolean(a, 'Незавершене підтвердження')
      const late = deferredRequest('applied', { commit: true })
      db.next(late.handle)
      await first.submit.click()
      const original = await arrived(late)
      db.deleteBinary(original.p_task_id)
      const b = await db.page()
      await b.evaluate(() => { window.auditAbortRecovery = 2 })
      const consumed = deferredRequest('creation_consumed')
      db.next(consumed.handle)
      await (await retryButton(b, 'create')).click()
      assert.deepEqual(await arrived(consumed), original)
      late.release.open()
      await first.dialog.waitFor({ state: 'hidden' })
      consumed.release.open()
      await visibleAlert(b, /Не вдалося записати або прочитати журнал/)
      assert.equal(await b.evaluate(() => window.auditAbortRecovery), 0)
      const [ack] = await rawRows(a)
      assert.equal(ack.state, 'acknowledged')
      assert.equal(ack.flights.length, 1)
      assert.deepEqual(ack.command.payload, { title: original.p_title, day: original.p_day })
      await b.close()
      await a.reload()
      const checks = a.getByRole('region', { name: 'Чернетки для звірки' })
      await checks.getByText(/Незавершене підтвердження/).waitFor()
      assert.equal(db.calls.length, 2, 'reload must not replay automatically')
      assert.equal(await checks.getByRole('button', { name: /нове|видалити/i }).count(), 0)
      const unrelated = await beginBoolean(a, 'Незалежне завдання')
      await unrelated.submit.click()
      await unrelated.dialog.waitFor({ state: 'hidden' })
      assert.equal(db.calls.length, 3)
      await button(checks, 'Звірити точним повтором').click()
      await button(a, 'Відкрити збережену чернетку').waitFor()
      assert.equal(db.calls.length, 4)
      assert.deepEqual(db.calls[3], original)
      const [saved] = (await rawRows(a)).filter(row => row.id === original.p_task_id)
      assert.equal(saved.state, 'recovery')
      assert.deepEqual(saved.command.payload, ack.command.payload)
      assert.deepEqual(await booleanKeys(a), [])
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} two failed consume settle commits, reload and explicit acknowledged verification`)

    await scenario(async db => {
      const a = await db.page()
      const first = await beginBoolean(a, 'A → B → C')
      db.next(() => 'creation_consumed')
      await first.submit.click()
      await visibleAlert(a, /Попередній UUID більше недоступний/)
      await openOwnDraft(a).click()
      const b = await db.page()
      await button(b, 'Відкрити збережену чернетку').click()
      const next = deferredRequest('creation_consumed')
      db.next(next.handle)
      await button(first.dialog, 'Зберегти як нове завдання').click()
      const second = await arrived(next)
      await button(createDialog(b), 'Видалити лише чернетку').click()
      await visibleAlert(b, /Спершу звірте попередню/)
      assert.equal(db.calls.length, 2)
      next.release.open()
      await visibleAlert(a, /Попередній UUID більше недоступний/)
      await openOwnDraft(a).click()
      await button(first.dialog, 'Зберегти як нове завдання').click()
      await first.dialog.waitFor({ state: 'hidden' })
      assert.equal(db.calls[1].p_task_id, second.p_task_id)
      assert.equal(new Set(db.calls.map(x => x.p_task_id)).size, 3)
      assert.deepEqual(db.calls.map(x => [x.p_title, x.p_day]), Array(3).fill(['A → B → C', null]))
      assert.deepEqual((await rawRows(a)).map(row => row.state).sort(), ['confirmed', 'replaced', 'replaced'])
      assert.deepEqual(await booleanKeys(a), [])
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} repeated recovery, stale discard, and terminal lineage`)

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      const first = await beginBoolean(a, 'Не повторювати до commit')
      const local = await beginBoolean(b, 'Зберегти введення іншої вкладки')
      await a.evaluate(() => { window.auditMode = 'abort' })
      await first.submit.click()
      await visibleAlert(a, /Введення залишено у формі/)
      assert.deepEqual(await rawRows(a), [])
      assert.equal(db.calls.length, 0)
      assert.equal(await first.dialog.getByLabel('Назва завдання').inputValue(), 'Не повторювати до commit')
      await a.evaluate(() => { window.auditMode = 'hold' })
      await first.submit.click()
      await a.waitForFunction(() => Boolean(window.auditWaiting))
      assert.equal(db.calls.length, 0)
      await local.submit.click()
      await visibleAlert(b, /Спершу звірте попередню/)
      assert.equal(await local.dialog.getByLabel('Назва завдання').inputValue(), 'Зберегти введення іншої вкладки')
      assert.equal(db.calls.length, 0)
      const [intent] = await rawRows(b)
      await a.close()
      await b.reload()
      await (await retryButton(b, 'create')).click()
      await createDialog(b).waitFor({ state: 'hidden' })
      assert.equal(db.calls.length, 1)
      assert.equal(db.calls[0].p_task_id, intent.id)
      assert.equal(db.calls[0].p_title, 'Не повторювати до commit')
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} Boolean abort, durable barrier, close before dispatch, fresh form arbitration`)

    const legacyBooleanId = '30000000-0000-4000-8000-00000000abcd'
    const legacyChild = '30000000-0000-4000-8000-000000000002'
    const plain = { id: legacyBooleanId, title: 'Стара чернетка', day: today, protocol: 1 }
    const recovered = { id: legacyChild, title: 'Відновлена чернетка', day: today, protocol: 1, replacedIds: [legacyBooleanId] }
    const slot = `planner:pending:${aId}`
    const proof = `${slot}:consumed:${legacyChild}`
    await scenario(async db => {
      const [a, b] = await Promise.all([db.page(), db.page()])
      await button(a, 'Відкрити збережену чернетку').click()
      assert.equal(await createDialog(a).getByLabel('Назва завдання').inputValue(), recovered.title)
      assert.deepEqual(Object.fromEntries((await rawRows(a)).map(row => [row.id, row.state])),
        { [legacyBooleanId]: 'replaced', [legacyChild]: 'recovery' })
      assert.equal(db.calls.length, 0)
      await button(createDialog(a), 'Видалити лише чернетку').click()
      await createDialog(a).waitFor({ state: 'hidden' })
      // Simulate an already loaded old release writing after the cutover read.
      // No storage event or notification is delivered to the acting page.
      await b.evaluate(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), {
        key: `${slot}:${legacyBooleanId}`, draft: plain,
      })
      await b.reload()
      await button(b, '+ Створити завдання').waitFor()
      assert.equal(db.calls.length, 0)
      assert.deepEqual(Object.fromEntries((await rawRows(b)).map(row => [row.id, row.state])),
        { [legacyBooleanId]: 'replaced', [legacyChild]: 'discarded' })
      assert.deepEqual(await booleanKeys(b), [slot, `${slot}:${legacyBooleanId}`, proof].sort())
    }, { silent: true, taskFixture: false, legacy: [[slot, JSON.stringify(plain)], [proof, JSON.stringify(recovered)]] })
    console.log(`PASS: ${PLANNER_ENGINE} concurrent read-only legacy import and old stale write`)

    const quantityId = legacyBooleanId.toUpperCase()
    const quantitySlot = `planner:quantity-create:${aId}:${quantityId}`
    const quantityRaw = JSON.stringify({ id: quantityId, protocol: 2, title: 'Конфлікт Quantity',
      day: yesterday, quantity: { metric: 'count', unit_label: 'кг', step: '1', target_min: null, target_max: null } })
    const plainRaw = JSON.stringify(plain)
    for (const order of ['together', 'boolean-first', 'quantity-first']) {
      const isOff = PLANNER_BOOLEAN_ONLY === 'true'
      if (order === 'quantity-first' && isOff && !PLANNER_OTHER_BUILD_DIR) continue
      await scenario(async db => {
        const a = await db.page({ otherBuild: isOff && order === 'quantity-first' })
        if (order !== 'together') {
          await button(a, 'Повторити створення').waitFor()
          await (await retryButton(a, 'create')).waitFor()
          await a.evaluate(([key, text]) => localStorage.setItem(key, text),
            order === 'boolean-first' ? [quantitySlot, quantityRaw] : [slot, plainRaw])
        }
        const b = await db.page()
        const archived = b.locator('details').filter({ has: b.getByText('Суперечливі збережені чернетки', { exact: true }) })
        await archived.locator('summary').click()
        const variants = await archived.getByRole('textbox').evaluateAll(fields => fields.map(field => field.value))
        assert.ok(variants.some(text => text.includes(plain.title) && text.includes(legacyBooleanId)))
        assert.ok(variants.some(text => text.includes('Конфлікт Quantity') && text.includes('кг')))
        await b.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
          value: { writeText() { throw new Error('clipboard denied') } },
        }))
        await button(archived, 'Скопіювати варіант 1').click()
        assert.equal(await archived.getByRole('textbox').first().evaluate(field => field.selectionEnd), variants[0].length)
        assert.equal(await archived.getByRole('button', { name: /повтор|відправ|видал/i }).count(), 0)
        if (order !== 'together') {
          await button(createDialog(a), 'Повторити створення').click()
          await visibleAlert(a, /Спершу звірте попередню/)
        }
        assert.equal(db.calls.length, 0)
        assert.deepEqual(await b.evaluate(keys => keys.map(key => localStorage.getItem(key)), [slot, quantitySlot]),
          [plainRaw, quantityRaw])
        await b.reload()
        await b.getByText('Суперечливі збережені чернетки', { exact: true }).waitFor()
        const rows = await rawRows(b)
        assert.ok(rows.some(row => row.state === 'quarantined' && row.blocksDispatch))
        assert.ok(rows.filter(row => row.command).every(row => rows.some(conflict =>
          conflict.state === 'quarantined' && conflict.members.includes(row.id))))
      }, { legacy: order === 'together' ? [[slot, plainRaw], [quantitySlot, quantityRaw]]
        : [order === 'boolean-first' ? [slot, plainRaw] : [quantitySlot, quantityRaw]],
      silent: true, taskFixture: false })
    }
    console.log(`PASS: ${PLANNER_ENGINE} cross-protocol legacy collision, stale forms, variant viewing/copy and no RPC`)

    for (const alreadyLoaded of [false, true]) {
      await scenario(async db => {
        const other = { id: legacyBooleanId, title: 'Перейменоване або інше завдання', metric: 'binary',
          planner_version: '1', occurrence: { id: legacyBooleanId, planned_day: yesterday }, snapshot_compatible: true }
        if (alreadyLoaded) db.rows.set(other.id, other)
        const a = await db.page()
        if (!alreadyLoaded) {
          db.next(() => { db.rows.set(other.id, other); return 'unchanged' })
          await (await retryButton(a, 'create')).click()
        }
        const review = a.getByRole('region', { name: 'Чернетки для звірки' })
        await review.getByText(/Перейменоване або інше завдання/).waitFor()
        assert.equal(await button(review, 'Звірити зі списком').count(), 1)
        assert.equal(await button(review, 'Звірити точним повтором').count(), 0)
        assert.equal(db.calls.length, Number(!alreadyLoaded))
        await a.reload()
        await review.getByText(/Перейменоване або інше завдання/).waitFor()
        const [preserved] = await rawRows(a)
        assert.equal(preserved.state, 'needs_review')
        assert.deepEqual(preserved.command.payload, { title: plain.title, day: today })
        assert.equal(db.calls.length, Number(!alreadyLoaded))
      }, { legacy: [[slot, plainRaw]], silent: true, taskFixture: false })
    }
    console.log(`PASS: ${PLANNER_ENGINE} mismatching load and unchanged keep the exact legacy payload for review`)

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      const stale = await retryButton(a, 'create')
      await b.evaluate(([key, text, retired]) => {
        localStorage.setItem(key, text)
        localStorage.setItem(retired, '1')
      }, [proof, JSON.stringify(recovered), `${slot}:retired-closed:${legacyBooleanId}`])
      await stale.click()
      await visibleAlert(a, /Спершу звірте попередню/)
      assert.equal(db.calls.length, 0)
      const rows = await rawRows(b)
      assert.ok(rows.some(row => row.state === 'quarantined' && row.members.includes(legacyBooleanId)))
      assert.ok(rows.filter(row => row.state === 'quarantined').some(row =>
        row.copies.some(copy => copy.row?.id === legacyChild && copy.proof)))
      await b.reload()
      await b.getByText('Суперечливі збережені чернетки', { exact: true }).waitFor()
      assert.equal(await button(b, 'Повторити створення').count(), 0)
      assert.equal(db.calls.length, 0)
    }, { legacy: [[slot, plainRaw]], silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} late retired predecessor and recovery lineage block stale RPC before notifications`)

    await scenario(async db => {
      const a = await db.page()
      const branch = '30000000-0000-4000-8000-000000000003'
      const other = `${slot}:consumed:${branch}`
      await a.evaluate(({ plain, recovered, root, left, right, branch }) => {
        localStorage.setItem(root, JSON.stringify(plain))
        localStorage.setItem(left, JSON.stringify(recovered))
        localStorage.setItem(right, JSON.stringify({ ...recovered, id: branch, title: 'Відсутня гілка' }))
      }, { plain, recovered, root: slot, left: proof, right: other, branch })
      await a.reload()
      await variantPanel(a).waitFor()
      await a.evaluate(key => localStorage.removeItem(key), other)
      const b = await db.page()
      const panel = variantPanel(b)
      await panel.locator('summary').click()
      assert.ok((await exported(panel)).some(copy => copy.command?.payload.title === 'Відсутня гілка'))
      assert.equal(await button(b, 'Відкрити збережену чернетку').count(), 0)
      assert.equal(db.calls.length, 0)
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} legacy fork remains quarantined after one source disappears (M1)`)

    await scenario(async db => {
      const [old, a, b] = await Promise.all([db.page({ goto: false }), db.page({ goto: false }), db.page({ goto: false })])
      await Promise.all([old, a, b].map(page => page.goto(`${app}/journal-fixture`)))
      const active = 'a0000000-0000-4000-8000-0000000000aa'
      const done = 'b0000000-0000-4000-8000-0000000000bb'
      const alias = 'c0000000-0000-4000-8000-0000000000cc'
      await old.evaluate(({ name, owner, active, done, alias }) => new Promise((resolve, reject) => {
        const open = indexedDB.open(name, 1)
        open.onerror = () => reject(open.error)
        const make = (id, title) => ({ accountId: owner, id, group: 'quantity:create', kind: 'create',
          state: 'pending', uncertain: true, flights: [`token:${title}`], command: {
            id, taskId: id, action: 'create', version: '7', payload: { title, metric: 'count', target_min: '1.00' },
          } })
        open.onupgradeneeded = () => {
          const store = open.result.createObjectStore('commands', { keyPath: ['accountId', 'id'] })
          store.createIndex('account', 'accountId')
          store.put(make(active.toUpperCase(), 'Uppercase wire'))
          store.put({ accountId: owner, id: done.toUpperCase(), state: 'confirmed' })
          store.put(make(alias.toUpperCase(), 'Variant upper'))
          store.put(make(alias, 'Variant lower'))
        }
        open.onsuccess = () => {
          window.beforeUpgrade = open.result
          window.beforeUpgrade.onversionchange = () => { window.sawVersionChange = true }
          resolve()
        }
      }), { name: journal, owner: aId, active, done, alias })
      const openV2 = (page, owner = aId) => page.evaluate(async owner => {
        const module = await import('/audit-command-journal.js')
        window.checkJournal = module.createCommandJournal()
        try { return await window.checkJournal.snapshot(owner) }
        catch (error) { return { unavailable: module.isCommandJournalUnavailable(error) } }
      }, owner)
      await a.evaluate(() => {
        const open = IDBFactory.prototype.open
        IDBFactory.prototype.open = function (...args) {
          const request = open.apply(this, args)
          request.addEventListener('error', () => { window.upgradeOpenError = request.error.name })
          return request
        }
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (...args) {
          const request = put.apply(this, args)
          if (this.transaction.mode === 'versionchange' && !window.upgradeAborted) {
            window.upgradeAborted = true
            this.transaction.abort()
          }
          return request
        }
      })
      assert.deepEqual(await openV2(a), { unavailable: true })
      await old.waitForFunction(() => window.sawVersionChange)
      assert.equal(await old.evaluate(() => window.beforeUpgrade.version), 1)
      // The very same blocked request now owns the upgrade when v1 closes.
      // Abort that request's write to keep testing true rollback before reopen.
      await old.evaluate(() => window.beforeUpgrade.close())
      await a.waitForFunction(() => window.upgradeOpenError === 'AbortError')
      assert.equal(await a.evaluate(() => window.upgradeAborted), true)
      const before = await rawRows(old)
      assert.equal(before.length, 4)
      assert.ok(before.some(row => row.id === active.toUpperCase()))
      assert.equal(await old.evaluate(journal => new Promise(resolve => {
        const request = indexedDB.open(journal)
        request.onsuccess = () => { resolve(request.result.version); request.result.close() }
      }), journal), 1)
      const [left, right] = await Promise.all([openV2(a), openV2(b)])
      assert.deepEqual(left, right)
      assert.equal(left.active.find(row => row.id === active).command.id, active.toUpperCase())
      assert.equal(left.active.find(row => row.id === active).command.payload.target_min, '1.00')
      assert.ok(left.conflicts.some(copy => copy.row?.command?.payload.title === 'Variant upper'))
      assert.ok(left.conflicts.some(copy => copy.row?.command?.payload.title === 'Variant lower'))
      const run = page => page.evaluate(async ({ owner, active, done, alias }) => {
        const j = window.checkJournal
        const group = 'boolean:closed-create'
        const entries = [active, done].map(id => ({ row: { id, group, kind: 'create',
          command: { id, taskId: id, action: 'create', payload: { title: 'Boolean conflict', day: null } } } }))
        await j.importLegacyBoolean(owner, { entries, retired: [] }, [group])
        const late = await j.settle(owner, alias.toUpperCase(), 'token:Variant upper', { type: 'confirmed', result: 'applied' })
        let denied = false
        try { await j.retry(owner, active, 'quantity:create') } catch { denied = true }
        const view = await j.snapshot(owner)
        return { late, denied, view }
      }, { owner: aId, active, done, alias })
      const outcome = await run(b)
      assert.equal(outcome.late, 'quarantined')
      assert.equal(outcome.denied, true)
      assert.deepEqual(outcome.view.active, [])
      assert.ok(outcome.view.conflicts.some(copy => copy.row?.id === done && copy.row.state === 'confirmed'))
      assert.ok(outcome.view.conflicts.some(copy => copy.row?.command?.payload.title === 'Variant upper'
        && copy.evidence.attempts[0].result.result === 'applied'))
      assert.equal((await openV2(a, bId)).conflicts, undefined)
      assert.equal(db.calls.length, 0)
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} v1→v2 blocked/versionchange, abort/rollback, concurrent reopen, alias dispatch routing and H2`)

    await scenario(async db => {
      const a = await db.page()
      const form = await beginBoolean(a, 'Original exact command')
      await form.submit.click()
      await form.dialog.waitFor({ state: 'hidden' })
      const [closed] = await rawRows(a)
      const upper = closed.id.toUpperCase()
      const slot = `planner:pending:${aId}:${upper}`
      const add = title => a.evaluate(({ slot, upper, title }) => localStorage.setItem(slot, JSON.stringify({
        id: upper, title, protocol: 1,
      })), { slot, upper, title })
      assert.equal(closed.command, undefined)
      await add('Original exact command')
      await a.reload()
      await plannerReady(a)
      assert.equal(await variantPanel(a).count(), 0)
      await add('Different legacy command')
      await a.reload()
      const panel = variantPanel(a)
      await panel.locator('summary').click()
      const entries = await exported(panel)
      const original = entries.find(copy => copy.state === 'confirmed')
      assert.deepEqual(original.command, closed.archivedIntent.command)
      assert.equal(original.command.taskId, db.calls[0].p_task_id)
      assert.equal(original.command.payload.title, db.calls[0].p_title)
      assert.ok(entries.some(copy => copy.command?.payload.title === 'Different legacy command'))
      assert.equal(db.calls.length, 1)
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} terminal export retains exact command and distinguishes UUID spelling from payload`)

    await scenario(async db => {
      const old = await db.page({ goto: false })
      await old.goto(`${app}/journal-fixture`)
      const embedded = 'f0000000-0000-4000-8000-0000000000aa'
      const compacted = 'f0000000-0000-4000-8000-0000000000bb'
      await old.evaluate(({ journal, owner, embedded, compacted }) => new Promise((resolve, reject) => {
        const open = indexedDB.open(journal, 1)
        open.onupgradeneeded = () => {
          const store = open.result.createObjectStore('commands', { keyPath: ['accountId', 'id'] })
          store.createIndex('account', 'accountId')
          store.put({ accountId: owner, id: `boolean-import:${embedded}`, state: 'quarantined', copies: [{
            row: { id: embedded, group: 'boolean:closed-create', kind: 'create', state: 'acknowledged',
              ackEvidence: 'applied', uncertain: true, flights: ['embedded-v1'], command: {
                id: embedded, taskId: embedded, action: 'create', payload: { title: 'Embedded v1', day: null },
              } },
          }] })
          store.put({ accountId: owner, id: compacted, state: 'confirmed' })
        }
        open.onerror = () => reject(open.error)
        open.onsuccess = () => { open.result.close(); resolve() }
      }), { journal, owner: aId, embedded, compacted })
      await old.evaluate(({ owner, compacted }) => localStorage.setItem(`planner:pending:${owner}:${compacted}`, JSON.stringify({
        id: compacted, title: 'Incoming, not historical', protocol: 1,
      })), { owner: aId, compacted })
      const a = await db.page()
      const panel = variantPanel(a)
      await panel.locator('summary').click()
      const entries = await exported(panel)
      const variant = entries.find(copy => copy.uuid === embedded)
      assert.equal(variant.command.payload.title, 'Embedded v1')
      assert.deepEqual(variant.observedResponses.attempts, [{ token: 'embedded-v1' }])
      assert.deepEqual(variant.observedResponses.inherited, ['unknown', 'applied'])
      const unavailable = entries.find(copy => copy.uuid === compacted && copy.state === 'confirmed')
      assert.equal(unavailable.intentAvailability, 'unavailable_legacy')
      assert.equal(unavailable.command, undefined)
      assert.equal(db.calls.length, 0)
    }, { silent: true, taskFixture: false })
    console.log(`PASS: ${PLANNER_ENGINE} migrated embedded ledger and historical absence visible before any late reply`)

    await scenario(async db => {
      const request = '10000000-0000-4000-8000-000000000004'
      const fact = '10000000-0000-4000-8000-000000000005'
      const boolean = { ...makeItem(), title: 'D1 Boolean', metric: 'binary',
        lifecycle: { state: 'completed_manual', week_closed: true }, execution: { id: fact, logical_day: yesterday } }
      db.rows.set(task, boolean)
      const a = await db.page({ goto: false })
      await a.goto(`${app}/journal-fixture`)
      const originalPayload = { execution_id: fact, change_kind: 'amount', amount: '0', reason: 'Збережене пояснення D1' }
      await a.evaluate(({ owner, task, request, base, payload }) => {
        localStorage.setItem(`planner:quantity-attempt:${owner}:${request}`, JSON.stringify({
          id: request, taskId: task, action: 'correct_execution', version: '0', payload, base,
        }))
      }, { owner: aId, task, request, base: boolean, payload: originalPayload })
      await a.goto(`${app}/planner`)
      const b = await db.page()
      // Ordinary v1 Boolean actions bypass the correction group and advance the version.
      await button(a, 'Архівувати').click()
      await plannerReady(a)
      assert.equal(db.calls[0].p_action, 'archive')
      assert.equal(boolean.planner_version, '1')
      db.oldRpc()
      await button(retrySection(a), 'Повторити збережену дію').click()
      await plannerReady(a)
      assert.equal((await rawRows(a)).find(row => row.id === request).state, 'pending')
      db.newRpc()
      const late = deferredRequest('lost')
      db.next(late.handle)
      await button(retrySection(a), 'Повторити збережену дію').click()
      const exact = await arrived(late)
      await button(retrySection(b), 'Повторити збережену дію').click()
      await button(b, 'Архівувати без застосування').click()
      await b.getByText('Історія застарілих спроб', { exact: true }).waitFor()
      assert.equal(db.calls.length, 4)
      assert.deepEqual(db.calls.slice(1), [exact, exact, exact])
      await switchAccount(a, bId)
      await retrySection(a).waitFor({ state: 'hidden' })
      await b.getByText('Історія застарілих спроб', { exact: true }).waitFor({ state: 'hidden' })
      late.release.open()
      assert.equal(await a.getByText('Історія застарілих спроб', { exact: true }).count(), 0)
      await switchAccount(b, aId)
      await b.getByText('Історія застарілих спроб', { exact: true }).waitFor()
      await b.reload()
      await b.getByText('Історія застарілих спроб', { exact: true }).click()
      await b.getByText(/Архівовано без застосування/).click()
      const data = JSON.parse(await b.getByRole('textbox', { name: 'Початкова команда, базовий знімок та докази' }).inputValue())
      assert.deepEqual(data.command.payload, originalPayload)
      assert.deepEqual(data.base.title, 'D1 Boolean')
      assert.ok(data.evidence.attempts.some(a => a.result?.response === 'stale_version'))
    }, { silent: true, d1: true })
    console.log(`PASS: ${PLANNER_ENGINE} D1 Boolean legacy, v1 archive, old/new RPC, late loss, account switch and read-only archive`)

    if (PLANNER_BOOLEAN_ONLY === 'true') return

    if (PLANNER_PRE_D1_BUILD_DIR) {
      await scenario(async db => {
        const old = await db.page({ oldBuild: true })
        const form = await beginExecution(old)
        db.next(() => 'lost')
        await form.submit.click()
        await button(retrySection(old), 'Повторити збережену дію').waitFor()
        await button(form.dialog, 'Скасувати').click()
        db.rows.get(task).planner_version = '1'
        await button(retrySection(old), 'Повторити збережену дію').click()
        await plannerReady(old)
        const [saved] = await rawRows(old)
        assert.equal(saved.state, 'pending')
        assert.equal(saved.evidence.attempts.at(-1).result.response, 'stale_version')
        assert.deepEqual(db.calls[0], db.calls[1])
        assert.equal(await button(old, 'Архівувати без застосування').count(), 0)
        const updated = await db.page()
        await button(retrySection(updated), 'Повторити збережену дію').click()
        await button(updated, 'Архівувати без застосування').waitFor()
        assert.deepEqual(db.calls[1], db.calls[2])
      }, { silent: true, d1: true })
      console.log(`PASS: ${PLANNER_ENGINE} D1 old production client keeps new RPC response pending; new client obtains fresh proof`)
    }

    await scenario(async db => {
      const a = await db.page()
      const form = await beginExecution(a)
      db.next(() => 'lost')
      await form.submit.click()
      await button(retrySection(a), 'Повторити збережену дію').waitFor()
      await button(form.dialog, 'Скасувати').click()
      const first = db.calls[0]
      db.rows.get(task).planner_version = '1'
      await button(retrySection(a), 'Повторити збережену дію').click()
      await button(a, 'Переглянути та застосувати зміни').waitFor()
      const b = await db.page()
      for (const p of [a, b]) await button(p, 'Переглянути та застосувати зміни').click()
      const confirmation = p => button(p.getByRole('dialog', { name: 'Звірити збережену дію' }), 'Підтвердити нову дію')
      for (const p of [a, b]) await confirmation(p).waitFor()
      assert.deepEqual(db.calls, [first, first])
      await Promise.all([confirmation(a).click(), confirmation(b).click()])
      await plannerReady(a)
      await plannerReady(b)
      assert.equal(db.calls.length, 3)
      const successor = db.calls[2]
      assert.notEqual(first.p_request_id, successor.p_request_id)
      assert.equal(successor.p_version, '1')
      assert.deepEqual(successor.p_payload, first.p_payload)
      assert.equal(db.executions.size, 1)
      const saved = (await rawRows(a)).find(row => row.id === first.p_request_id)
      assert.equal(saved.state, 'replaced')
      assert.equal(saved.successor, successor.p_request_id)
    }, { silent: true, d1: true })
    console.log(`PASS: ${PLANNER_ENGINE} D1 two reviewed Quantity forms admit a single new command, only on confirmation`)

    await scenario(async db => {
      const a = await db.page()
      const form = await beginExecution(a)
      const lost = deferredRequest('lost', { commit: true })
      db.next(lost.handle)
      await form.submit.click()
      const first = await arrived(lost)
      const b = await db.page()
      await button(retrySection(b), 'Повторити збережену дію').click()
      await retrySection(b).waitFor({ state: 'hidden' })
      lost.release.open()
      await plannerReady(a)
      assert.deepEqual(db.calls, [first, first])
      assert.equal(db.executions.size, 1)
      assert.equal((await rawRows(a)).find(row => row.id === first.p_request_id).state, 'confirmed')
      assert.equal(await button(b, 'Архівувати без застосування').count(), 0)
    }, { silent: true, d1: true })
    console.log(`PASS: ${PLANNER_ENGINE} D1 lost applied response replays after version increment without stale unlock or duplicate`)

    if (PLANNER_OTHER_BUILD_DIR) {
      await scenario(async db => {
        const on = await db.page(), off = await db.page({ otherBuild: true })
        const quantity = await beginCreate(on, 'Видима лише за flag=on')
        db.next(() => 'lost')
        await quantity.submit.click()
        await openOwnDraft(on).waitFor()
        const binary = await beginBoolean(off, 'Boolean не блокується прихованим Quantity')
        await binary.submit.click()
        await binary.dialog.waitFor({ state: 'hidden' })
        assert.equal(db.calls.length, 2)
        assert.deepEqual((await rawRows(off)).map(row => row.state).sort(), ['confirmed', 'pending'])
        await on.reload()
        const retry = await retryButton(on, 'create')
        assert.equal(await createDialog(on).getByLabel('Назва завдання').inputValue(), 'Видима лише за flag=on')
        await retry.click()
        await createDialog(on).waitFor({ state: 'hidden' })
        assert.deepEqual(db.calls[0], db.calls[2])
      }, { silent: true, taskFixture: false })
      console.log(`PASS: ${PLANNER_ENGINE} mixed Quantity flags share IndexedDB without exposing hidden drafts`)
    }

    for (const [action, code] of [
      ['create', 'PGRST102'], ['create', '22P05'], ['add_execution', 'PGRST102'], ['add_execution', '22P05'],
    ]) {
      for (const firstWins of [true, false]) {
        await scenario(async db => {
          const a = await db.page()
          const first = action === 'create' ? await beginCreate(a, 'Keep one task') : await beginExecution(a)
          const late = deferredRequest(httpError(code))
          db.next(late.handle)
          await first.submit.click()
          const original = await arrived(late)
          const b = await db.page()
          const second = await retryButton(b, action)
          if (firstWins) {
            late.release.open()
            await visibleAlert(a, action === 'create' ? /Сервер відхилив чернетку/ : /Перевірте значення/)
            await second.click()
            await visibleAlert(b, /Спершу звірте попередню/)
            assert.equal(db.calls.length, 1)
            assert.equal((await rawRows(a))[0].state, 'rejected')
            // Both tabs open the same rejected attempt. Freeze the winner on HTTP;
            // the other tab must lose at the transaction, without losing its input.
            await b.reload()
            await correctionButton(b, action).click()
            if (action === 'create') {
              await openOwnDraft(a).click()
            } else {
              await button(first.dialog, 'Скасувати').click()
              await correctionButton(a, action).click()
            }
            const edits = page => page.getByRole('dialog', { name: action === 'create' ? 'Нове завдання' : 'Виправити збережену дію' })
            const field = page => action === 'create' ? edits(page).getByLabel('Назва завдання') : edits(page).getByLabel('Результат · кг')
            await field(a).fill(action === 'create' ? 'Winner' : '5')
            const loser = action === 'create' ? 'Keep losing input' : '6'
            await field(b).fill(loser)
            const sendCorrection = page => button(edits(page), action === 'create' ? 'Зберегти виправлену чернетку' : 'Підтвердити виправлення')
            const correction = deferredRequest('applied', { commit: true })
            db.next(correction.handle)
            await sendCorrection(a).click()
            const winner = await arrived(correction)
            await sendCorrection(b).click()
            await visibleAlert(b, /Спершу звірте попередню/)
            assert.equal(await field(b).inputValue(), loser)
            assert.equal(db.calls.length, 2)
            correction.release.open()
            await edits(a).waitFor({ state: 'hidden' })
            assert.notEqual(winner.p_request_id, original.p_request_id)
            assert.equal(winner.p_version, original.p_version)
          } else {
            db.next((_request, apply) => { assert.equal(apply(), 'applied'); return 'lost' })
            await second.click()
            await visibleAlert(b, /підтвердити створення|Запит не підтверджено/)
            late.release.open()
            await visibleAlert(a, /підтвердити створення|Запит не підтверджено/)
            assert.equal((await rawRows(a))[0].state, 'pending')
            assert.equal(await correctionButton(b, action).count(), 0)
            await (await retryButton(b, action)).click()
            if (action === 'create') await createDialog(b).waitFor({ state: 'hidden' })
            else await retrySection(b).waitFor({ state: 'hidden' })
            assert.deepEqual(db.calls, [original, original, original])
          }
          assert.equal(action === 'create' ? db.rows.size : db.executions.size, 1)
          const closed = (await rawRows(a)).find(row => row.state === 'confirmed')
          assert.deepEqual(marker(closed), {
             accountId: aId, id: db.calls.at(-1).p_request_id, state: 'confirmed',
           })
          assert.ok(closed.evidence.attempts.some(a => a.result.type === 'confirmed'))
        }, { silent: true, taskFixture: action !== 'create' })
      }
    }
    console.log('PASS: two real tabs, both transaction orders, two HTTP codes, competing corrections and exact replay')

    await scenario(async db => {
      const a = await db.page()
      const first = await beginExecution(a, true)
      db.day(yesterday)
      const late = deferredRequest(`choose_day:${yesterday}`)
      db.next(late.handle)
      await first.submit.click()
      const original = await arrived(late)
      db.day(today)
      const b = await db.page()
      await (await retryButton(b, 'add_execution')).click()
      await retrySection(b).waitFor({ state: 'hidden' })
      late.release.open()
      await first.dialog.waitFor({ state: 'hidden' })
      assert.equal(await correctionButton(a, 'add_execution').count(), 0)
      const [closed] = await rawRows(a)
      assert.deepEqual(marker(closed), { accountId: aId, id: original.p_request_id, state: 'confirmed' })
      assert.ok(closed.evidence.attempts.some(a => a.result.reason === `choose_day:${yesterday}`))
      assert.deepEqual(db.calls, [original, original])
      assert.equal(db.executions.size, 1)
      await a.reload()
      await plannerReady(a)
      assert.equal(await correctionButton(a, 'add_execution').count(), 0)
    }, { silent: true })
    console.log('PASS: delayed choose_day cannot restore a confirmed attempt, including after reload')

    for (const action of ['create', 'add_execution']) {
      for (const unavailable of [true, false]) {
        await scenario(async db => {
          const a = await db.page()
          const creating = action === 'create'
          const form = creating ? await beginCreate(a, 'Preserve text') : await beginExecution(a)
          if (unavailable) {
            await form.dialog.getByRole('status').filter({ hasText: 'Журнал Planner недоступний' }).waitFor()
            assert.equal(await form.submit.isEnabled(), false)
            await form.dialog.locator('form').evaluate(el => el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
          } else {
            await a.evaluate(() => { window.auditMode = 'abort' })
            await form.submit.click()
            await visibleAlert(a, /журнал/)
          }
          await plannerReady(a)
          if (creating) {
            assert.equal(await form.dialog.getByLabel('Назва завдання').inputValue(), 'Preserve text')
            assert.equal(await form.dialog.getByLabel('Одиниця вимірювання').inputValue(), 'кг')
          } else assert.equal(await form.dialog.getByRole('textbox', { name: /^Результат/ }).inputValue(), '4,25')
          assert.deepEqual(db.calls, [])
          if (!unavailable) {
            assert.deepEqual(await rawRows(a), [])
            await form.submit.click()
            await form.dialog.waitFor({ state: 'hidden' })
            assert.equal(db.calls.length, 1)
          }
        }, { unavailable, taskFixture: action !== 'create' })
      }
    }
    for (const close of [true, false]) {
      await scenario(async db => {
        const a = await db.page()
        const form = await beginCreate(a, 'Before transaction completion')
        await a.evaluate(() => { window.auditMode = 'hold' })
        await form.submit.click()
        const handle = await a.waitForFunction(() => window.auditWaiting)
        const admitted = await handle.jsonValue()
        assert.deepEqual(db.calls, [])
        const b = await db.page()
        assert.equal((await rawRows(b))[0].id, admitted.id)
        assert.deepEqual(db.calls, [])
        if (close) {
          await a.close()
          await (await retryButton(b, 'create')).click()
          await createDialog(b).waitFor({ state: 'hidden' })
        } else {
          await a.evaluate(() => window.auditRelease())
          await form.dialog.waitFor({ state: 'hidden' })
        }
        assert.equal(db.calls.length, 1)
        assert.equal(db.calls[0].p_request_id, admitted.id)
        assert.deepEqual(db.calls[0].p_payload, admitted.command.payload)
      }, { taskFixture: false })
    }
    await scenario(async db => {
      const a = await db.page()
      const form = await beginCreate(a, 'Committed before close')
      const lost = deferredRequest('lost', { commit: true })
      db.next(lost.handle)
      await form.submit.click()
      const original = await arrived(lost)
      await a.close()
      lost.release.open()
      const b = await db.page()
      await (await retryButton(b, 'create')).click()
      await createDialog(b).waitFor({ state: 'hidden' })
      assert.deepEqual(db.calls, [original, original])
      assert.equal(db.rows.size, 1)
    }, { taskFixture: false })
    console.log('PASS: unavailable/aborted storage, completion barrier, close before RPC and close after commit')

    const legacyId = '10000000-0000-4000-8000-000000000004'
    const legacyMutationId = '10000000-0000-4000-8000-000000000005'
    const execution = '10000000-0000-4000-8000-000000000006'
    const oldTitle = 'Legacy input'
    const legacy = [
      [`planner:quantity-create:${aId}:${legacyId}`, JSON.stringify({ id: legacyId, protocol: 2, title: oldTitle, day: null,
        quantity: { metric: 'count', target_min: null, target_max: null, step: '1', unit_label: 'кг' }, rejected: true })],
      [`planner:quantity-attempt:${aId}:${legacyMutationId}`, JSON.stringify({ id: legacyMutationId, taskId: task,
        version: '0', action: 'add_execution', payload: { execution_id: execution, amount: '3.25', day: today },
        base: makeItem(), status: 'rejected', reason: 'invalid' })],
    ]
    await scenario(async db => {
      const a = await db.page({ goto: false })
      await a.addInitScript(() => { window.auditMode = 'hold-import' })
      await a.goto(`${app}/planner`)
      await a.waitForFunction(() => window.auditWaiting)
      const b = await db.page()
      await button(b, 'Повторити створення').waitFor()
      assert.equal(await correctionButton(b, 'create').count(), 0)
      assert.equal(await correctionButton(b, 'add_execution').count(), 0)
      const imported = await rawRows(b)
      assert.deepEqual(new Set(imported.map(row => row.id)), new Set([legacyId, legacyMutationId]))
      assert.ok(imported.every(row => row.uncertain))
      await a.evaluate(() => window.auditRelease())
      await button(a, 'Повторити створення').waitFor()
      await (await retryButton(b, 'create')).click()
      await createDialog(b).waitFor({ state: 'hidden' })
      await (await retryButton(b, 'add_execution')).click()
      await retrySection(b).waitFor({ state: 'hidden' })
      assert.equal(db.calls[0].p_payload.title, oldTitle)
      assert.equal(db.calls[0].p_request_id, legacyId)
      assert.deepEqual(db.calls[1].p_payload, { execution_id: execution, amount: '3.25', day: today })
      assert.equal(db.calls[1].p_request_id, legacyMutationId)
      assert.equal(db.calls[1].p_version, '0')
      await b.evaluate(entries => { for (const [key, raw] of entries) localStorage.setItem(key, raw) }, legacy)
      await b.reload()
      await button(b, '+ Створити завдання').waitFor()
      await plannerReady(b)
      assert.equal(await retrySection(b).count(), 0)
      const closed = await rawRows(b)
      assert.deepEqual(closed.map(row => ({ ...marker(row), legacyTag: row.legacyTag })), imported.map(row => ({
        accountId: aId, id: row.id, state: 'confirmed', legacyTag: row.legacyTag,
      })))
      assert.ok(closed.every(row => row.archivedIntent && row.evidence.inherited.includes('unknown')))
    }, { legacy })
    console.log('PASS: concurrent legacy import and repeated import after terminal outcomes')

    for (const [localQuantity, switchToBoolean] of [[false, false], [true, false], [true, true]]) {
      await scenario(async db => {
        const a = await db.page(), b = await db.page()
        const local = await (localQuantity ? beginCreate : beginBoolean)(a, 'My unsubmitted input')
        const remote = await (localQuantity ? beginBoolean : beginCreate)(b, 'Other tab command')
        const other = deferredRequest('applied', { commit: true })
        db.next(other.handle)
        await remote.submit.click()
        await arrived(other)
        await local.dialog.getByRole('alert').getByText(/Ваше введення залишено у формі/).waitFor()
        assert.equal(await local.submit.isDisabled(), true)
        assert.equal(await local.dialog.getByLabel('Назва завдання').inputValue(), 'My unsubmitted input')
        if (localQuantity) assert.equal(await local.dialog.getByLabel('Одиниця вимірювання').inputValue(), 'кг')
        const updatedTitle = switchToBoolean ? 'Updated Boolean input' : 'My unsubmitted input'
        if (switchToBoolean) {
          await local.dialog.getByLabel('Назва завдання').fill(updatedTitle)
          await local.dialog.getByText('Так / Ні', { exact: true }).click()
        }
        assert.equal(db.calls.length, 1)
        other.release.open()
        await remote.dialog.waitFor({ state: 'hidden' })
        assert.equal(await local.submit.isDisabled(), true)
        await continueCreate(a).click()
        assert.equal(await local.dialog.isVisible(), true)
        assert.equal(await local.dialog.getByLabel('Назва завдання').inputValue(), updatedTitle)
        assert.equal(db.calls.length, 1)
        await local.submit.click()
        await local.dialog.waitFor({ state: 'hidden' })
        assert.equal(db.calls.length, 2)
        const own = db.calls[1]
        const sendsQuantity = localQuantity && !switchToBoolean
        assert.equal(sendsQuantity ? own.p_payload.title : own.p_title, updatedTitle)
        assert.equal([...db.rows.values()].find(row => row.title === updatedTitle).metric, sendsQuantity ? 'count' : 'binary')
      }, { taskFixture: false })
    }
    console.log('PASS: open Boolean and Quantity forms retain their own intent in both directions')

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      const form = await beginCreate(a, '  Original Quantity  ')
      db.next(() => 'lost')
      await form.submit.click()
      await openOwnDraft(a).click()
      const retry = button(form.dialog, 'Повторити створення')
      const title = form.dialog.getByLabel('Назва завдання')
      const binary = form.dialog.getByRole('radio', { name: 'Так / Ні' })
      const quantity = form.dialog.getByRole('radio', { name: 'Кількість' })
      const unit = form.dialog.getByLabel('Одиниця вимірювання')
      await button(b, 'Відкласти чернетку').click()
      await form.dialog.getByText(/Ваше введення залишено у формі/).waitFor()
      assert.equal(await title.getAttribute('readonly'), '')
      assert.equal(await binary.isDisabled(), true)
      assert.equal(await unit.isDisabled(), true)
      await button(b, 'Повернути до створення').click()
      await continueCreate(a).waitFor()
      assert.equal(await retry.isDisabled(), true)
      assert.equal(await title.inputValue(), 'Original Quantity')
      assert.equal(await quantity.isChecked(), true)
      assert.equal(await unit.inputValue(), 'кг')
      assert.equal(db.calls.length, 1)
      await continueCreate(a).click()
      await retry.click()
      await form.dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(db.calls, [db.calls[0], db.calls[0]])
    }, { taskFixture: false })
    console.log('PASS: postpone/resume cannot unlock the exact replay fields or silently re-enable submit')

    for (const exactRetry of [false, true]) {
      await scenario(async db => {
        const a = await db.page(), b = await db.page()
        const local = await beginCreate(a, exactRetry ? 'Original saved command' : 'Keep my input')
        const title = local.dialog.getByLabel('Назва завдання')
        const unit = local.dialog.getByLabel('Одиниця вимірювання')
        const step = local.dialog.getByLabel(/Крок/)
        await step.fill('0,25')
        const first = exactRetry ? local : await beginCreate(b, 'Competing saved command')
        db.next(() => 'lost')
        await first.submit.click()
        await openOwnDraft(exactRetry ? a : b).waitFor()
        const original = db.calls[0]
        const postpone = () => button(b, 'Відкласти чернетку').click()
        const resume = () => button(b, 'Повернути до створення').click()
        if (exactRetry) {
          await openOwnDraft(a).click()
          await button(b, 'Оновити список').click()
          await postpone()
        } else {
          await button(first.dialog, 'Закрити діалог').click()
        }
        const submit = exactRetry ? button(local.dialog, 'Повторити створення') : local.submit
        const assertInterrupted = async () => {
          await visibleAlert(a, /Спершу звірте попередню/)
          await continueCreate(a).waitFor()
          assert.equal(await submit.isDisabled(), true)
          assert.equal(db.calls.length, 1)
        }
        await submit.click()
        await assertInterrupted()

        // The explicit choice permits a fresh check, not a dispatch against the stale state.
        await continueCreate(a).click()
        await submit.click()
        await assertInterrupted()

        if (exactRetry) {
          await resume()
          await button(b, 'Відкласти чернетку').waitFor()
        } else {
          await postpone()
          await button(b, 'Повернути до створення').waitFor()
        }
        const restored = await rawRows(a)
        assert.equal(restored.length, 1)
        assert.equal(restored[0].postponed, !exactRetry)
        assert.equal(await submit.isDisabled(), true)
        // Exercise both an attempted click and a submit event independently of :disabled.
        await submit.evaluate(control => {
          control.click()
          control.form.requestSubmit()
        })
        assert.deepEqual(await rawRows(a), restored)
        assert.equal(db.calls.length, 1)
        assert.equal(await title.inputValue(), exactRetry ? 'Original saved command' : 'Keep my input')
        assert.equal(await unit.inputValue(), 'кг')
        assert.equal(await step.inputValue(), '0,25')
        assert.equal(await step.isDisabled(), exactRetry)

        await continueCreate(a).click()
        assert.equal(db.calls.length, 1)
        await submit.click()
        await local.dialog.waitFor({ state: 'hidden' })
        assert.equal(db.calls.length, 2)
        if (exactRetry) assert.deepEqual(db.calls[1], original)
        else {
          assert.notEqual(db.calls[1].p_request_id, original.p_request_id)
          assert.deepEqual(db.calls[1].p_payload, {
            metric: 'count', unit_label: 'кг', step: '0.25', target_min: null, target_max: null,
            title: 'Keep my input', day: null,
          })
        }
      }, { silent: true, taskFixture: false })
    }
    console.log('PASS: journal conflicts interrupt new and exact-replay forms even without cross-tab notifications')

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      const form = await beginCreate(a, 'Input for A only')
      await switchAccount(b, bId)
      await form.dialog.waitFor({ state: 'hidden' })
      await plannerReady(a)
      await button(a, '+ Створити завдання').click()
      assert.equal(await createDialog(a).getByLabel('Назва завдання').inputValue(), '')
      assert.deepEqual(db.calls, [])
    }, { taskFixture: false })
    console.log('PASS: an open create form cannot carry its input into another account')

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      await button(a, 'Видалити назавжди').click()
      const confirm = a.getByRole('dialog', { name: 'Видалити завдання назавжди?' })
      const lost = deferredRequest('lost', { commit: true })
      db.next(lost.handle)
      await button(confirm, 'Видалити назавжди').click()
      const original = await arrived(lost)
      assert.equal(db.rows.has(task), false)
      await a.close()
      lost.release.open()
      await b.reload()
      const retry = () => retryButton(b, 'delete').then(control => control.click())
      const pending = async () => {
        await visibleAlert(b, /Запит не підтверджено/)
        assert.equal((await rawRows(b))[0].state, 'pending')
        assert.equal(await b.getByText(/Який запит його видалив/).count(), 0)
      }

      db.next(() => 'lost')
      await retry()
      await pending()
      for (const response of [{ data: {}, status: 503 }, { data: [], status: 206 }]) {
        db.nextTaskRead(() => response)
        await retry()
        await pending()
      }

      const entered = gate(), release = gate()
      db.nextTaskRead(async ({ account, data }) => {
        assert.equal(account, aId)
        entered.open()
        await release.promise
        return { data }
      })
      await retry()
      await entered.promise
      const peer = await db.page()
      await switchAccount(peer, bId)
      await retrySection(b).waitFor({ state: 'hidden' })
      release.open()
      // The old request may finish, but must not reconcile A on B's page.
      await b.waitForFunction(async name => {
        const open = indexedDB.open(name)
        const db = await new Promise(resolve => { open.onsuccess = () => resolve(open.result) })
        try {
          const req = db.transaction('commands').objectStore('commands').getAll()
          const [row] = await new Promise(resolve => { req.onsuccess = () => resolve(req.result) })
          return row?.state === 'pending' && row.uncertain && row.flights.length === 1
        } finally { db.close() }
      }, journal)
      await switchAccount(peer, aId)
      await retrySection(b).waitFor()
      await button(b, 'Оновити список').click()
      await plannerReady(b)
      await retry()
      await b.getByRole('status').filter({ hasText: /завдання відсутнє.*не підтверджено/ }).waitFor()
      await retrySection(b).waitFor({ state: 'hidden' })
      const [closed] = await rawRows(b)
      assert.deepEqual(marker(closed), { accountId: aId, id: original.p_request_id, state: 'reconciled' })
      assert.ok(closed.evidence.attempts.some(a => a.result?.type === 'reconciled'))
      assert.equal(db.calls.length, 6)
      assert.ok(db.calls.every(body => JSON.stringify(body) === JSON.stringify(original)))
      await b.reload()
      await plannerReady(b)
      assert.equal(await retrySection(b).count(), 0)
    })
    console.log('PASS: hard delete replay needs a direct owner-scoped read, with account switch and reload')

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      await button(a, 'Видалити назавжди').click()
      const confirm = a.getByRole('dialog', { name: 'Видалити завдання назавжди?' })
      db.next(() => 'lost')
      await button(confirm, 'Видалити назавжди').click()
      await visibleAlert(a, /Запит не підтверджено/)
      const target = db.rows.get(task)
      for (const changes of [
        { metric: 'duration', kind: 'once', archived_at: null },
        { metric: 'count', kind: 'recurring', archived_at: null },
        { metric: 'count', kind: 'once', archived_at: `${today}T10:00:00Z` },
      ]) {
        Object.assign(target, changes)
        if (changes.archived_at) db.next(() => 'unavailable')
        await (await retryButton(b, 'delete')).click()
        await visibleAlert(b, /Запит не підтверджено/)
        await plannerReady(b)
        assert.equal((await rawRows(b))[0].state, 'pending')
        assert.equal(await b.getByText(/Який запит його видалив/).count(), 0)
        assert.equal(db.rows.get(task), target)
      }
      assert.deepEqual(db.calls, Array(4).fill(db.calls[0]))
    })
    console.log('PASS: existing duration, recurring and archived tasks keep the exact delete pending')

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      const operate = (page, operation) => page.evaluate(async ({ operation, aId }) => {
        const { createCommandJournal, indexedCommandStore } = await import('/audit-command-journal.js')
        const store = indexedCommandStore({ name: 'audit-command-uuid' })
        const journal = createCommandJournal({ store })
        const entry = id => ({ group: 'test', kind: 'mutation',
          command: { id, taskId: 'target', action: 'add_execution', version: '1', payload: { amount: '2' } } })
        if (operation === 'retire') {
          const first = await journal.begin(aId, entry('retired'))
          return journal.settle(aId, 'retired', first.dispatchId, { type: 'confirmed' })
        }
        if (operation === 'collide') {
          const candidate = entry('retired')
          const attempt = journal.begin(aId, candidate)
          candidate.command.id = 'different'
          try { await attempt; return false } catch { return true }
        }
        if (operation === 'admit') {
          const candidate = entry('fresh')
          const attempt = journal.begin(aId, candidate)
          Object.assign(candidate.command, { id: 'retired', version: '999', payload: {} })
          return (await attempt).row.command
        }
        return store.transact(aId, rows => rows, false)
      }, { operation, aId })
      assert.equal(await operate(a, 'retire'), 'confirmed')
      assert.equal(await operate(b, 'collide'), true)
      assert.deepEqual(await operate(a, 'admit'), {
        id: 'fresh', taskId: 'target', action: 'add_execution', version: '1', payload: { amount: '2' },
      })
      const rows = await operate(b, 'list')
      assert.deepEqual(marker(rows.find(row => row.id === 'retired')), { accountId: aId, id: 'retired', state: 'confirmed' })
    })
    console.log('PASS: input UUID mutation cannot bypass collision checks in real IndexedDB')

    await scenario(async db => {
      const a = await db.page(), b = await db.page()
      const form = await beginExecution(a)
      const late = deferredRequest('applied', { commit: true })
      db.next(late.handle)
      await form.submit.click()
      const original = await arrived(late)
      await switchAccount(b, bId)
      await form.dialog.waitFor({ state: 'hidden' })
      await a.getByText('Fixture Quantity').waitFor({ state: 'hidden' })
      late.release.open()
      await a.waitForFunction(async ({ journal, id, account }) => {
        const row = await new Promise(resolveRow => {
          const open = indexedDB.open(journal)
          open.onsuccess = () => {
            const db = open.result, tx = db.transaction('commands')
            const query = tx.objectStore('commands').get([account, id])
            tx.oncomplete = () => { db.close(); resolveRow(query.result) }
          }
        })
        return row?.state === 'confirmed'
      }, { journal, id: original.p_request_id, account: aId })
      assert.equal(await retrySection(a).count(), 0)
      const [closed] = await rawRows(a)
      assert.deepEqual(marker(closed), { accountId: aId, id: original.p_request_id, state: 'confirmed' })
      assert.ok(closed.evidence.attempts.some(a => a.result.type === 'confirmed'))
      await switchAccount(b, aId)
      await a.getByText('Fixture Quantity').waitFor()
      assert.equal(await retrySection(a).count(), 0)
      assert.equal(db.calls.length, 1)
    })
    console.log('PASS: a late acknowledgement settles only the original account')
  } finally {
    if (browser) await browser.close()
    await new Promise(r => server.close(r))
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
