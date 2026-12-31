// Production UI, Chromium IndexedDB, and an intercepted loopback API only.
const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { basename, resolve } = require('node:path')
const { dbName, authRow, primeAuth } = require('./auth-browser-fixture.cjs')

async function run() {
  const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR, PLANNER_OTHER_BUILD_DIR, PLANNER_BROWSER_QUANTITY,
    PLANNER_ENGINE = 'chromium', PLANNER_D4_ONLY } = process.env
  assert.ok(PLANNER_BROWSER_MODULE && PLANNER_BUILD_DIR && ['true', 'false'].includes(PLANNER_BROWSER_QUANTITY))
  const quantity = PLANNER_BROWSER_QUANTITY === 'true'
  const engine = require(resolve(PLANNER_BROWSER_MODULE))[PLANNER_ENGINE]
  const types = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
  const server = createServer(async (req, res) => {
    const asset = new URL(req.url, 'http://localhost').pathname.startsWith('/assets/')
    const name = asset ? basename(req.url) : 'index.html'
    try {
      const file = asset ? ['assets', name] : [name]
      const data = await readFile(resolve(PLANNER_BUILD_DIR, ...file)).catch(cause => {
        if (!asset || !PLANNER_OTHER_BUILD_DIR) throw cause
        return readFile(resolve(PLANNER_OTHER_BUILD_DIR, ...file))
      })
      res.writeHead(200, { 'content-type': types[name.split('.').at(-1)] ?? 'application/octet-stream' }).end(data)
    } catch { res.writeHead(404).end() }
  })
  await new Promise((ok, reject) => server.once('error', reject).listen(0, '127.0.0.1', ok))
  let browser
  try {
    browser = await engine.launch(PLANNER_ENGINE === 'chromium'
      ? { executablePath: PLANNER_CHROME, headless: true, args: ['--disable-background-networking'] } : {})
    const app = `http://127.0.0.1:${server.address().port}`, api = 'http://127.0.0.1:19873'
    const context = await browser.newContext({ serviceWorkers: 'block' })
    context.setDefaultTimeout(12000)
    await context.addInitScript(() => {
      const Channel = window.BroadcastChannel
      window.BroadcastChannel = class extends Channel {
        constructor(name) {
          if (name === 'planner-command-journal') throw new Error('test: no journal notifications')
          super(name)
        }
      }
      window.addEventListener('focus', event => event.stopImmediatePropagation(), true)
      window.addEventListener('storage', event => event.stopImmediatePropagation(), true)
    })
    const page = await context.newPage()
    const errors = [], writes = []
    page.on('pageerror', error => errors.push(error))
    const today = '2026-06-29', prior = '2026-06-28'
    const account = '10000000-0000-4000-8000-000000000001'
    const binary = { id: 'b', metric: 'binary', title: 'Boolean історичний', planner_version: '0',
      occurrence: { id: 'b-o' }, execution: { id: 'b-f', logical_day: prior },
      lifecycle: { state: 'completed_manual', week_closed: true }, execution_count: '1', effective_result: true }
    let fact = { id: 'b-f', logical_day: prior, result_amount: '1', historical: true, corrections: [] }
    const counter = { id: 'q', metric: 'count', title: 'Quantity життєвий цикл', planner_version: '0',
      quantity_unit_id: 'q-u', quantity_unit_label: 'кг', quantity_step: '1', snapshot_compatible: true,
      occurrence: { id: 'q-o', target_min: '5' }, lifecycle: { state: 'open', week_closed: false },
      execution_count: '0', history_count: '0', result_total: null }
    let rejection
    const booleanWrites = [], binaryCreated = new Map(), retiredBinary = new Map(), deletedBinary = new Set()
    let rejectBinary = true, loseBinary = '', hideBinary = false, failConsumedTransport = false, heldCreate
    const visibleBinary = () => hideBinary ? [] : [...binaryCreated.values()]
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      if (url.origin === app && url.pathname === '/fixture/delete-context') return route.fulfill({
        contentType: 'text/html', body: '<!doctype html><title>Deletion fixture</title>',
      })
      if (url.origin === app) return route.continue()
      if (url.origin !== api) return route.abort()
      const headers = { 'access-control-allow-origin': app, 'access-control-allow-headers': '*',
        'access-control-allow-methods': 'POST, GET, OPTIONS', 'content-type': 'application/json' }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      const json = value => route.fulfill({ status: 200, headers, body: JSON.stringify(value) })
      const name = url.pathname.split('/').at(-1), body = request.postDataJSON()
      if (name === 'user') return json({ id: account })
      const jwt = (await request.headerValue('authorization'))?.split('.')[1]
      assert.ok(jwt, `${name}: missing authenticated JWT`)
      assert.equal(JSON.parse(Buffer.from(jwt, 'base64url').toString()).sub, body.p_account, `${name}: account and JWT`)
      assert.equal(body.p_account, account)
      if (name === 'planner_read_account_zone') return route.fulfill({
        status: 404, headers, body: JSON.stringify({ code: 'PGRST202' }),
      })
      if (name === 'planner_load' || name === 'planner_load_v2') return json({
        logical_day: today, oldest_open_week: today,
        settings: { quantity_history_mode: 'simple', planner_calendar_version: '0' },
        items: name === 'planner_load_v2' ? [binary, counter, ...visibleBinary()] : [binary, ...visibleBinary()],
      })
      if (name === 'planner_execution_history') return json({ status: 'ok', rows: [fact] })
      if (name === 'planner_quantity_history' && !body.p_task_id) return json(null)
      if (name === 'planner_set_quantity_history_mode' && !body.p_mode) return json('invalid')
      if (name === 'planner_mutate_v2' && !body.p_task_id) return json('unavailable')
      if (name === 'planner_mutate') {
        const id = body.p_task_id
        if (body.p_action === 'delete') {
          assert.ok(binaryCreated.delete(id))
          deletedBinary.add(id)
          return json('applied')
        }
        assert.equal(body.p_action, 'create')
        booleanWrites.push(body)
        if (deletedBinary.has(id)) {
          if (failConsumedTransport) return route.fulfill({ status: 503, headers,
            body: JSON.stringify({ message: 'creation_consumed' }) })
          return json('creation_consumed')
        }
        if (binaryCreated.has(id)) return json('unchanged')
        if (retiredBinary.has(id)) return json(retiredBinary.get(id) === JSON.stringify(body) ? 'week_closed' : 'creation_consumed')
        if (rejectBinary && body.p_day === prior) {
          retiredBinary.set(id, JSON.stringify(body))
          if (loseBinary === 'refused') { loseBinary = ''; return route.abort('failed') }
          return json('week_closed')
        }
        binaryCreated.set(id, { id, metric: 'binary', title: body.p_title, planner_version: '0',
          occurrence: { id, planned_day: body.p_day }, execution: null, snapshot_compatible: true })
        if (loseBinary === 'applied') {
          loseBinary = ''
          const hold = heldCreate
          heldCreate = null
          if (hold) await hold
          return route.abort('failed')
        }
        return json('applied')
      }
      assert.equal(name, 'planner_mutate_v2')
      writes.push(body)
      const item = body.p_task_id === 'b' ? binary : counter
      assert.equal(body.p_version, item.planner_version)
      const p = body.p_payload
      if (body.p_action === 'add_execution' && rejection === 'transport') {
        rejection = 'closed'
        return route.abort('failed')
      }
      if (body.p_action === 'add_execution' && rejection === 'closed') {
        counter.lifecycle = { state: 'closed_auto', week_closed: true }
        return json('week_closed')
      }
      item.planner_version = String(Number(item.planner_version) + 1)
      if (body.p_action === 'correct_execution') {
        assert.deepEqual(p, { execution_id: 'b-f', change_kind: 'amount', amount: '0', reason: 'Помилкова\nпозначка' })
        binary.effective_result = false
        binary.result_corrected = true
        fact = { ...fact, result_amount: '0', corrected: true, corrections: [{ sequence: '1', change_kind: 'amount',
          old_amount: '1', new_amount: '0', changed_at: '2026-06-29T12:00Z', reason: p.reason }] }
      } else if (body.p_action === 'complete_manual') item.lifecycle.state = 'completed_manual'
      else if (body.p_action === 'reopen') item.lifecycle.state = 'open'
      else {
        assert.equal(body.p_action, 'add_execution')
        Object.assign(counter, { execution_count: '1', history_count: '1', result_total: p.amount })
      }
      return json('applied')
    })
    await primeAuth(context, app, account)
    await page.goto(`${app}/planner`)
    const b = page.getByRole('listitem').filter({ hasText: 'Boolean історичний' })
    await b.getByText('Плановий тиждень закрито').waitFor()
    assert.ok(await b.getByRole('checkbox').isDisabled())
    assert.ok(await b.getByRole('checkbox').isChecked())
    await b.getByRole('button', { name: 'Історія виконань' }).click()
    await b.getByRole('button', { name: 'Виправити історичний запис' }).click()
    const otherCorrection = await context.newPage()
    otherCorrection.on('pageerror', error => errors.push(error))
    if (PLANNER_OTHER_BUILD_DIR) {
      const body = await readFile(resolve(PLANNER_OTHER_BUILD_DIR, 'index.html'))
      await otherCorrection.route(`${app}/planner`, route => route.fulfill({ contentType: 'text/html', body }))
    }
    await otherCorrection.goto(`${app}/planner`)
    const staleCard = otherCorrection.getByRole('listitem').filter({ hasText: 'Boolean історичний' })
    await staleCard.getByRole('button', { name: 'Історія виконань' }).click()
    await staleCard.getByRole('button', { name: 'Виправити історичний запис' }).click()
    const staleCorrection = otherCorrection.getByRole('dialog', { name: 'Історична корекція' })
    await staleCorrection.getByLabel('Новий результат').selectOption('0')
    await staleCorrection.getByLabel('Пояснення').fill('Зберегти введення без нового RPC')
    const correction = page.getByRole('dialog', { name: 'Історична корекція' })
    await correction.getByLabel('Новий результат').selectOption('0')
    const tooLongReason = '📚'.repeat(2001)
    await correction.getByLabel('Пояснення').fill(tooLongReason)
    await correction.getByRole('button', { name: 'Зберегти корекцію' }).click()
    await correction.getByRole('alert').filter({ hasText: /2000/ }).waitFor()
    assert.equal(await correction.getByLabel('Пояснення').inputValue(), tooLongReason)
    assert.equal(writes.length, 0)
    const explanation = correction.getByLabel('Пояснення')
    await explanation.fill('Помилкова')
    await explanation.press('End')
    await explanation.press('Enter')
    await page.keyboard.insertText('позначка')
    assert.equal(await explanation.inputValue(), 'Помилкова\nпозначка')
    await correction.getByRole('button', { name: 'Зберегти корекцію' }).click()
    await correction.waitFor({ state: 'hidden' })
    await staleCorrection.getByRole('button', { name: 'Зберегти корекцію' }).click()
    await staleCorrection.getByText(/Оновіть список і відкрийте корекцію заново/).waitFor()
    assert.equal(writes.length, 1, 'a stale form after confirmed must not send a new request')
    assert.equal(await staleCorrection.getByLabel('Пояснення').inputValue(), 'Зберегти введення без нового RPC')
    assert.ok(await staleCorrection.getByRole('button', { name: 'Зберегти корекцію' }).isDisabled())
    await otherCorrection.close()
    await b.getByText('Не виконано · Скориговано', { exact: true }).waitFor()
    assert.ok(await b.getByRole('checkbox').isChecked())
    await b.getByText('Історія корекцій', { exact: true }).click()
    await b.getByText(/Помилкова\s+позначка/).waitFor()
    if (PLANNER_D4_ONLY === 'true') {
      await context.unrouteAll({ behavior: 'wait' })
      assert.deepEqual(errors, [])
      console.log(`PASS: ${PLANNER_ENGINE} D4 multiline correction reason, Quantity=${quantity}`)
      return
    }
    if (quantity) {
      const q = page.getByRole('listitem').filter({ hasText: 'Quantity життєвий цикл' })
      await q.getByRole('button', { name: 'Завершити завдання' }).click()
      const warning = q.getByRole('group', { name: 'Завершити з поточним результатом?' })
      await warning.getByRole('button', { name: 'Скасувати' }).waitFor()
      assert.equal(writes.length, 1)
      await warning.getByRole('button', { name: 'Завершити з поточним результатом' }).click()
      await q.getByRole('button', { name: 'Повторно відкрити' }).click()
      await q.getByRole('button', { name: 'Завершити завдання' }).click()
      await warning.getByRole('button', { name: 'Додати виконання' }).click()
      const execute = page.getByRole('dialog', { name: 'Додати виконання' })
      await execute.getByRole('textbox', { name: /^Результат/ }).fill('5')
      await execute.getByRole('button', { name: 'Підтвердити виконання' }).click()
      await execute.waitFor({ state: 'hidden' })
      await q.getByText('У межах цілі', { exact: true }).waitFor()
      await q.getByRole('button', { name: 'Завершити завдання' }).click()
      await q.getByRole('button', { name: 'Повторно відкрити' }).waitFor()
      assert.equal(await warning.count(), 0)
      assert.match(await q.getByText('Quantity життєвий цикл', { exact: true }).getAttribute('class'), /line-through/)
      await q.getByRole('button', { name: 'Повторно відкрити' }).click()
      await q.getByRole('button', { name: 'Додати виконання' }).click()
      await execute.getByRole('textbox', { name: /^Результат/ }).fill('2,375')
      rejection = 'transport'
      await execute.getByRole('button', { name: 'Підтвердити виконання' }).click()
      await execute.getByText(/Запит не підтверджено/).waitFor()
      await page.reload()
      await page.getByRole('button', { name: 'Повторити збережену дію' }).click()
      await q.getByText('Плановий тиждень закрито').waitFor()
      assert.equal(await q.getByRole('button', { name: 'Додати виконання' }).count(), 0)
      assert.deepEqual(writes.at(-1), writes.at(-2))
      await page.getByRole('button', { name: 'Звірити збережену дію' }).click()
      const review = page.getByRole('dialog', { name: 'Звірити збережену дію' })
      await review.getByText(/2,375/).waitFor()
      assert.ok(await review.getByRole('button', { name: 'Підтвердити після звірки' }).isDisabled())
      await review.getByRole('button', { name: 'Закрити', exact: true }).click()
    }
    const createForm = p => p.getByRole('dialog', { name: 'Нове завдання' })
    async function editDate(form, day) {
      await form.locator('input[type=date]').evaluate((input, value) => {
        input.value = value
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }, day)
    }
    const openNew = async p => {
      await p.getByRole('button', { name: '+ Створити завдання', exact: true }).click()
      const form = createForm(p)
      await form.getByLabel('Назва завдання').fill('Boolean відхилена чернетка')
      await editDate(form, prior)
      return form
    }
    let form = await openNew(page)
    loseBinary = 'refused'
    await form.getByRole('button', { name: 'Створити завдання', exact: true }).click()
    await form.getByText(/Не вдалося підтвердити створення/).waitFor()
    await page.reload()
    await page.getByRole('button', { name: 'Повторити створення', exact: true }).click()
    form = createForm(page)
    assert.ok(await form.locator('input[type=date]').isDisabled())
    await form.getByRole('button', { name: 'Повторити створення', exact: true }).click()
    await form.getByText(/Відкрийте збережену чернетку/).waitFor()
    assert.deepEqual(booleanWrites[0], booleanWrites[1])
    const noJournal = await context.newPage()
    noJournal.on('pageerror', error => errors.push(error))
    await noJournal.addInitScript(() => {
      const open = IDBFactory.prototype.open
      IDBFactory.prototype.open = function (name, ...args) {
        if (name === 'planner-command-journal') throw new DOMException('journal denied', 'SecurityError')
        return open.call(this, name, ...args)
      }
    })
    await noJournal.goto(`${app}/planner`)
    await noJournal.getByRole('button', { name: '+ Створити завдання', exact: true }).click()
    const unavailableForm = createForm(noJournal)
    await unavailableForm.getByLabel('Назва завдання').fill('Без IndexedDB')
    await editDate(unavailableForm, today)
    await unavailableForm.getByRole('status').filter({ hasText: 'Журнал Planner недоступний' }).waitFor()
    assert.ok(await unavailableForm.getByRole('button', { name: 'Створити завдання', exact: true }).isDisabled())
    await unavailableForm.locator('form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    assert.equal(await unavailableForm.getByLabel('Назва завдання').inputValue(), 'Без IndexedDB')
    assert.equal(await unavailableForm.locator('input[type=date]').inputValue(), today)
    assert.equal(booleanWrites.length, 2)
    await unavailableForm.getByRole('button', { name: 'Закрити діалог' }).click()
    const unavailableCard = noJournal.getByRole('listitem').filter({ hasText: 'Boolean історичний' })
    await unavailableCard.getByRole('button', { name: 'Історія виконань' }).click()
    await unavailableCard.getByRole('button', { name: 'Виправити історичний запис' }).click()
    const protectedCorrection = noJournal.getByRole('dialog', { name: 'Історична корекція' })
    await protectedCorrection.getByLabel('Новий результат').selectOption('1')
    await protectedCorrection.getByLabel('Пояснення').fill('Зберегти введене пояснення')
    const priorWrites = writes.length
    await protectedCorrection.getByRole('status').filter({ hasText: 'Журнал Planner недоступний' }).waitFor()
    assert.ok(await protectedCorrection.getByRole('button', { name: 'Зберегти корекцію' }).isDisabled())
    await protectedCorrection.locator('form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    assert.equal(await protectedCorrection.getByLabel('Пояснення').inputValue(), 'Зберегти введене пояснення')
    assert.equal(writes.length, priorWrites, 'no unjournaled historical correction')
    await noJournal.close()
    await page.reload()
    await page.getByRole('button', { name: 'Відкрити збережену чернетку', exact: true }).click()
    form = createForm(page)
    await form.getByLabel('Назва завдання').fill('Введення при відмові сховища')
    await editDate(form, today)
    for (const failure of ['unavailable', 'abort']) {
      await page.evaluate(mode => {
        const tx = IDBDatabase.prototype.transaction
        const put = IDBObjectStore.prototype.put
        IDBDatabase.prototype.transaction = function (...args) {
          if (mode === 'unavailable' && this.name === 'planner-command-journal' && args[1] === 'readwrite') {
            throw new DOMException('IndexedDB write unavailable', 'InvalidStateError')
          }
          return tx.apply(this, args)
        }
        IDBObjectStore.prototype.put = function (...args) {
          const request = put.apply(this, args)
          if (mode === 'abort' && this.transaction.db.name === 'planner-command-journal') {
            const transaction = this.transaction
            request.addEventListener('success', () => transaction.abort(), { once: true })
            IDBObjectStore.prototype.put = put
          }
          return request
        }
        window.restoreJournalTest = () => {
          IDBDatabase.prototype.transaction = tx
          IDBObjectStore.prototype.put = put
        }
      }, failure)
      await form.getByRole('button', { name: 'Зберегти виправлену чернетку' }).click()
      await form.getByText(/Введення залишено у формі/).waitFor()
      assert.equal(await form.getByLabel('Назва завдання').inputValue(), 'Введення при відмові сховища')
      assert.equal(await form.locator('input[type=date]').inputValue(), today)
      assert.equal(booleanWrites.length, 2)
      await page.evaluate(() => window.restoreJournalTest())
    }
    await page.reload()
    const other = await context.newPage()
    other.on('pageerror', error => errors.push(error))
    await other.goto(`${app}/planner`)
    for (const p of [page, other]) {
      await p.getByRole('button', { name: 'Відкрити збережену чернетку', exact: true }).click()
      assert.equal(await createForm(p).getByLabel('Назва завдання').inputValue(), 'Boolean відхилена чернетка')
      assert.equal(await createForm(p).locator('input[type=date]').isDisabled(), false)
    }
    await createForm(page).getByLabel('Назва завдання').fill('Виправлення A')
    await createForm(other).getByLabel('Назва завдання').fill('Виправлення B')
    await editDate(createForm(page), today)
    await editDate(createForm(other), '2026-06-30')
    // Both forms are pinned to the same old revision, with journal
    // notifications muted. Hold the first RPC while the stale tab submits.
    loseBinary = 'applied'
    hideBinary = true
    let release
    heldCreate = new Promise(resolve => { release = resolve })
    const savedName = 'Зберегти виправлену чернетку'
    try {
      // A click finishing does not imply that IndexedDB committed admission.
      // Observe the first outgoing RPC before exercising the other form's stale revision.
      await Promise.all([
        page.waitForRequest(request => request.method() === 'POST' && request.url() === `${api}/rest/v1/rpc/planner_mutate`
          && request.postDataJSON().p_title === 'Виправлення A'),
        createForm(page).getByRole('button', { name: savedName }).click(),
      ])
      await createForm(other).getByRole('button', { name: savedName }).click()
      await createForm(other).getByText(/Спершу звірте попередню/).waitFor()
    } finally { release() }
    await createForm(page).getByText(/Не вдалося підтвердити створення/).waitFor()
    assert.equal(binaryCreated.size, 1)
    assert.equal(booleanWrites.length, 3)
    assert.notEqual(booleanWrites[2].p_task_id, booleanWrites[0].p_task_id)
    assert.equal(booleanWrites[2].p_day, today)
    await other.close()
    await page.evaluate(({ account, original }) => {
      localStorage.setItem(`planner:pending:${account}:${original.p_task_id}`, JSON.stringify({
        id: original.p_task_id, title: original.p_title, day: original.p_day, protocol: 1, rejected: 'week_closed',
      }))
    }, { account, original: booleanWrites[0] })
    await page.reload()
    await page.getByRole('button', { name: 'Повторити створення', exact: true }).click()
    form = createForm(page)
    assert.equal(await form.getByLabel('Назва завдання').inputValue(), booleanWrites[2].p_title)
    assert.equal(await form.locator('input[type=date]').inputValue(), booleanWrites[2].p_day)
    assert.ok(await form.locator('input[type=date]').isDisabled())
    hideBinary = false
    await form.getByRole('button', { name: 'Повторити створення', exact: true }).click()
    await form.getByText(/Збережений намір не підтверджено/).waitFor()
    await form.getByRole('button', { name: 'Закрити діалог' }).click()
    await page.getByRole('button', { name: 'Звірити зі списком', exact: true }).click()
    await page.getByRole('button', { name: 'Прийняти збіг і закрити чернетку', exact: true }).click()
    await page.getByRole('region', { name: 'Чернетки для звірки' }).waitFor({ state: 'hidden' })
    assert.deepEqual(booleanWrites[3], booleanWrites[2])
    assert.equal(binaryCreated.size, 1)

    // Losing the response to a successful write must not open date editing,
    // even when the client now considers the original week closed.
    form = await openNew(page)
    await form.getByLabel('Назва завдання').fill('Boolean вже застосована')
    rejectBinary = false
    hideBinary = true
    loseBinary = 'applied'
    await form.getByRole('button', { name: 'Створити завдання', exact: true }).click()
    await form.getByText(/Не вдалося підтвердити створення/).waitFor()
    rejectBinary = true
    await page.reload()
    await page.getByRole('button', { name: 'Повторити створення', exact: true }).click()
    form = createForm(page)
    assert.ok(await form.locator('input[type=date]').isDisabled())
    hideBinary = false
    await form.getByRole('button', { name: 'Повторити створення', exact: true }).click()
    await form.getByText(/Збережений намір не підтверджено/).waitFor()
    await form.getByRole('button', { name: 'Закрити діалог' }).click()
    await page.getByRole('button', { name: 'Звірити зі списком', exact: true }).click()
    await page.getByRole('button', { name: 'Прийняти збіг і закрити чернетку', exact: true }).click()
    await page.getByRole('region', { name: 'Чернетки для звірки' }).waitFor({ state: 'hidden' })
    assert.deepEqual(booleanWrites.at(-1), booleanWrites.at(-2))
    assert.equal(binaryCreated.size, 2)
    assert.equal(booleanWrites.length, 6)
    const abortJournalWrite = (p, state, count = 1) => p.evaluate(({ state, count }) => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (...args) {
        const req = put.apply(this, args)
        if (this.transaction.db.name === 'planner-command-journal' && (!state || args[0].state === state)) {
          const tx = this.transaction
          req.addEventListener('success', () => tx.abort(), { once: true })
          if (--count === 0) IDBObjectStore.prototype.put = put
        }
        return req
      }
    }, { state, count })
    for (const [origin, choice] of [['corrected', 'recover'], ['corrected', 'discard'], ['ordinary', 'recover'], ['ordinary', 'discard']]) {
      form = await openNew(page)
      if (origin === 'corrected') {
        await form.getByRole('button', { name: 'Створити завдання', exact: true }).click()
        await form.getByText(/Відкрийте збережену чернетку/).waitFor()
        await form.getByRole('button', { name: 'Відкрити чернетку цієї спроби' }).click()
      }
      const title = `Boolean: ${origin} ${choice}`
      await form.getByLabel('Назва завдання').fill(title)
      await editDate(form, today)
      hideBinary = true
      loseBinary = 'applied'
      await form.getByRole('button', {
        name: origin === 'corrected' ? 'Зберегти виправлену чернетку' : 'Створити завдання', exact: true,
      }).click()
      await form.getByText(/Не вдалося підтвердити створення/).waitFor()
      const consumed = booleanWrites.at(-1)
      const deletingTab = await context.newPage()
      // Just the deletion RPC: do not reconcile the draft from a Planner load.
      await deletingTab.goto(`${app}/fixture/delete-context`)
      const { session: { access_token } } = await deletingTab.evaluate(authRow, { dbName })
      assert.equal(await deletingTab.evaluate(async ({ api, account, id, access_token }) => {
        const result = await fetch(`${api}/rest/v1/rpc/planner_mutate`, {
          method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${access_token}` },
          body: JSON.stringify({ p_account: account, p_action: 'delete', p_task_id: id, p_version: '0' }),
        })
        return result.json()
      }, { api, account, id: consumed.p_task_id, access_token }), 'applied')
      assert.ok(deletedBinary.has(consumed.p_task_id))
      hideBinary = false
      await deletingTab.close()
      await page.reload()
      await page.getByRole('button', { name: 'Повторити створення', exact: true }).click()
      form = createForm(page)
      failConsumedTransport = true
      await form.getByRole('button', { name: 'Повторити створення', exact: true }).click()
      await form.getByText(/Не вдалося підтвердити створення/).waitFor()
      assert.equal(await form.getByRole('button', { name: 'Зберегти як нове завдання' }).count(), 0)
      failConsumedTransport = false
      if (origin === 'ordinary' && choice === 'recover') {
        await abortJournalWrite(page, 'recovery', 2)
        await form.getByRole('button', { name: 'Повторити створення', exact: true }).click()
        await form.getByText(/Введення залишено у формі/).waitFor()
        assert.deepEqual(booleanWrites.at(-1), consumed)
        await page.reload()
        await page.getByRole('button', { name: 'Повторити створення', exact: true }).click()
        form = createForm(page)
      }
      await form.getByRole('button', { name: 'Повторити створення', exact: true }).click()
      await form.getByText(/Попередній UUID більше недоступний/).waitFor()
      assert.deepEqual(booleanWrites.at(-1), consumed)
      assert.deepEqual(booleanWrites.at(-2), consumed)
      const calls = booleanWrites.length
      await page.reload()
      await page.getByRole('button', { name: 'Відкрити збережену чернетку', exact: true }).click()
      form = createForm(page)
      assert.equal(await form.getByLabel('Назва завдання').inputValue(), title)
      assert.equal(await form.locator('input[type=date]').inputValue(), today)
      assert.equal(await form.getByRole('button', { name: 'Повторити створення', exact: true }).count(), 0)
      const action = choice === 'recover' ? 'Зберегти як нове завдання' : 'Видалити лише чернетку'
      await abortJournalWrite(page)
      await form.getByRole('button', { name: action, exact: true }).click()
      // For discard, an error from manageCreate is rendered by PlannerView.
      await page.getByText(/Введення залишено у формі/).first().waitFor()
      assert.equal(booleanWrites.length, calls)
      await page.reload()
      await page.getByRole('button', { name: 'Відкрити збережену чернетку', exact: true }).click()
      form = createForm(page)
      assert.equal(await form.getByLabel('Назва завдання').inputValue(), title)
      assert.equal(await form.locator('input[type=date]').inputValue(), today)
      await form.getByRole('button', { name: action, exact: true }).click()
      await form.waitFor({ state: 'hidden' })
      assert.equal(booleanWrites.length, calls + Number(choice === 'recover'))
      if (choice === 'recover') {
        const recovered = booleanWrites.at(-1)
        assert.notEqual(recovered.p_task_id, consumed.p_task_id)
        assert.deepEqual([recovered.p_title, recovered.p_day], [title, today])
      }
      await page.reload()
      await page.getByRole('button', { name: '+ Створити завдання', exact: true }).waitFor()
    }
    // Let outstanding fixture routes finish before closing their browser.
    await context.unrouteAll({ behavior: 'wait' })
    assert.deepEqual(errors, [])
    console.log(`PASS: lifecycle ${PLANNER_ENGINE}, Quantity=${quantity}, ${writes.length} v2 and ${booleanWrites.length} v1 mutation requests`)
  } finally {
    try { await browser?.close() } finally { await new Promise(ok => server.close(ok)) }
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
