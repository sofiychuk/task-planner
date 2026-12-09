// Production UI + real Supabase SDK and Chromium IndexedDB. All HTTP is local or synthetic.
const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { basename, resolve } = require('node:path')

const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR } = process.env
const { chromium } = require(resolve(PLANNER_BROWSER_MODULE))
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

function seed({ account, journal, legacy, silent, unavailable }) {
  window.auditSession = id => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const b64 = data => btoa(JSON.stringify(data)).replace(/=+$/, '')
    return { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: id, exp })}.local`,
      refresh_token: 'local', expires_at: exp, user: { id, aud: 'authenticated', email: 'fixture@example.test' } }
  }
  if (!localStorage.getItem('sb-127-auth-token')) {
    localStorage.setItem('sb-127-auth-token', JSON.stringify(window.auditSession(account)))
  }
  if (legacy && !localStorage.getItem('audit:seeded')) {
    for (const [key, raw] of legacy) localStorage.setItem(key, raw)
    localStorage.setItem('audit:seeded', 'true')
  }
  // Prevent notifications from masking stale UI in tests that must exercise the
  // transaction guard. The real Auth BroadcastChannel remains active.
  if (silent) {
    const Channel = window.BroadcastChannel
    window.BroadcastChannel = class extends Channel {
      constructor(name) {
        if (name === journal) throw new Error('audit: mute optional notification')
        super(name)
      }
    }
    window.addEventListener('focus', event => event.stopImmediatePropagation(), true)
  }
  const open = IDBFactory.prototype.open
  if (unavailable) IDBFactory.prototype.open = function (name, ...args) {
    if (name === journal) throw new DOMException('audit: IndexedDB unavailable', 'SecurityError')
    return open.call(this, name, ...args)
  }
  const put = IDBObjectStore.prototype.put
  IDBObjectStore.prototype.put = function (row, ...args) {
    const request = put.call(this, row, ...args)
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

const button = (page, name) => page.getByRole('button', { name, exact: true })
const visibleAlert = (page, text) => page.getByRole('alert').getByText(text).first().waitFor()
const retrySection = page => page.getByRole('region', { name: 'Непідтверджені кількісні дії' })
const plannerReady = page => button(page, 'Оновити список').waitFor().then(() =>
  page.getByText('Зберігаємо або завантажуємо…').waitFor({ state: 'hidden' }))
const createDialog = page => page.getByRole('dialog', { name: 'Нове завдання' })
const openOwnDraft = page => button(createDialog(page), 'Відкрити чернетку цієї спроби')
const continueCreate = page => button(createDialog(page), 'Продовжити з цим введенням')
const switchAccount = (page, id) => page.evaluate(id => {
  const session = window.auditSession(id)
  localStorage.setItem('sb-127-auth-token', JSON.stringify(session))
  const channel = new BroadcastChannel('sb-127-auth-token')
  channel.postMessage({ event: 'SIGNED_IN', session })
  channel.close()
}, id)

async function beginBoolean(page, title) {
  await button(page, '+ Створити завдання').click()
  const dialog = createDialog(page)
  await dialog.getByLabel('Назва завдання').fill(title)
  return { dialog, submit: button(dialog, 'Створити завдання') }
}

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
      if (pathname === '/audit-command-journal.js') {
        const source = await readFile(resolve(__dirname, '../src/lib/command-journal.js'))
        return res.writeHead(200, { 'content-type': type.js }).end(source)
      }
      const data = await readFile(resolve(PLANNER_BUILD_DIR, ...(asset ? ['assets', name] : [name])))
      res.writeHead(200, { 'content-type': type[name.split('.').at(-1)] ?? 'application/octet-stream' }).end(data)
    } catch { res.writeHead(404).end() }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const app = `http://127.0.0.1:${server.address().port}`
  let browser
  try {
    browser = await chromium.launch({ executablePath: PLANNER_CHROME, args: ['--disable-background-networking'] })
    async function scenario(test, { silent = false, unavailable = false, legacy = null, taskFixture = true } = {}) {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      context.setDefaultTimeout(10000)
      let day = today
      const rows = new Map(taskFixture ? [[task, makeItem()]] : [])
      const executions = new Set(), receipts = new Map(), calls = [], queue = [], taskReads = [], errors = []
      const controls = {
        rows, executions, calls, day: value => { day = value }, next: handler => queue.push(handler),
        nextTaskRead: handler => taskReads.push(handler),
        async page({ goto = true } = {}) {
          const page = await context.newPage()
          page.on('pageerror', error => errors.push(error.message))
          if (goto) { await page.goto(`${app}/planner`); await plannerReady(page) }
          return page
        },
      }
      await context.addInitScript(seed, { account: aId, journal, legacy, silent, unavailable })
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.origin === app) return route.continue()
        if (url.origin !== 'http://127.0.0.1:19873') return route.abort()
        const headers = { 'access-control-allow-origin': app, 'access-control-allow-headers': '*',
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
          const item = rows.get(task)
          const data = item && account === aId ? [{ id: item.id }] : []
          const handler = taskReads.shift()
          const result = handler ? await handler({ account, data }) : { data }
          return json(result.data, result.status)
        }
        const body = request.postDataJSON()
        assert.equal(body.p_account, account)
        if (name === 'planner_load_v2') {
          const items = [...rows.values()].filter(row => row.kind !== 'recurring' && ['binary', 'count'].includes(row.metric))
          return json({ logical_day: day, items: account === aId ? items : [], settings: {} })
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
          if (name === 'planner_mutate') {
            assert.equal(body.p_action, 'create')
            if (!rows.has(id)) rows.set(id, { id, title: body.p_title, metric: 'binary', planner_version: '0',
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
      try { await test(controls); assert.deepEqual(errors, []) }
      finally { await context.close() }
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
          assert.deepEqual((await rawRows(a)).find(row => row.state === 'confirmed'), {
            accountId: aId, id: db.calls.at(-1).p_request_id, state: 'confirmed',
          })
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
      assert.deepEqual(await rawRows(a), [{ accountId: aId, id: original.p_request_id, state: 'confirmed' }])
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
          if (!unavailable) await a.evaluate(() => { window.auditMode = 'abort' })
          await form.submit.click()
          await visibleAlert(a, /журнал/)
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
      assert.deepEqual(await rawRows(b), imported.map(row => ({ accountId: aId, id: row.id, state: 'confirmed' })))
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
      await retry()
      await b.getByRole('status').filter({ hasText: /завдання відсутнє.*не підтверджено/ }).waitFor()
      await retrySection(b).waitFor({ state: 'hidden' })
      assert.deepEqual(await rawRows(b), [{ accountId: aId, id: original.p_request_id, state: 'reconciled' }])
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
      assert.deepEqual(rows.find(row => row.id === 'retired'), { accountId: aId, id: 'retired', state: 'confirmed' })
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
      assert.deepEqual(await rawRows(a), [{ accountId: aId, id: original.p_request_id, state: 'confirmed' }])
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
