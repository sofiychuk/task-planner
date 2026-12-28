// Production-browser smoke with playwright-core. The Supabase transport is
// synthetic and network is blocked.
const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { resolve, basename } = require('node:path')

async function run() {
  const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR, PLANNER_BROWSER_QUANTITY,
    PLANNER_ENGINE = 'chromium' } = process.env
  if (!PLANNER_BROWSER_MODULE || (PLANNER_ENGINE === 'chromium' && !PLANNER_CHROME)
    || !PLANNER_BUILD_DIR || !['true', 'false'].includes(PLANNER_BROWSER_QUANTITY)) {
    throw new Error('Set PLANNER_BROWSER_MODULE, PLANNER_BUILD_DIR, PLANNER_BROWSER_QUANTITY, and PLANNER_CHROME for Chromium.')
  }
  const engine = require(resolve(PLANNER_BROWSER_MODULE))[PLANNER_ENGINE]
  const types = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const asset = pathname.startsWith('/assets/')
    const name = asset ? basename(pathname) : 'index.html'
    try {
      const data = await readFile(asset ? resolve(PLANNER_BUILD_DIR, 'assets', name) : resolve(PLANNER_BUILD_DIR, name))
      res.writeHead(200, { 'content-type': types[name.split('.').at(-1)] ?? 'application/octet-stream' }).end(data)
    } catch { res.writeHead(404).end() }
  })
  await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready))
  let browser
  try {
    browser = await engine.launch(PLANNER_ENGINE === 'chromium'
      ? { executablePath: PLANNER_CHROME, args: ['--disable-background-networking'] } : {})
    const app = `http://127.0.0.1:${server.address().port}`
    const context = await browser.newContext({ serviceWorkers: 'block' })
    context.setDefaultTimeout(12000)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const account = '10000000-0000-4000-8000-000000000001'
    let day = '2026-12-08', item, entry, mode = 'detailed', revision = '1', missingHistory = false
    let rejectCreate = true, loseWrite, rejectExecution, archiveReads = 0, executionCommits = 0
    let loseCreateResponse = false, createCommits = 0, rejectRequest
    const calls = []
    const receipts = new Map()
    const archived = { id: 'archive', metric: 'count', title: 'Архівна книга', archived_at: '2026-12-01',
      quantity_unit_id: 'mock-archive-unit', quantity_unit_label: 'кг', quantity_step: '1', planner_version: '1',
      occurrence: { id: 'archive-occurrence' }, snapshot_compatible: true, execution_count: '1', result_total: '1' }
    const legacy = { id: 'legacy', metric: 'binary', title: 'Legacy zero', planner_version: '1',
      occurrence: { id: 'legacy-occurrence' }, snapshot_compatible: true, execution: null, has_executions: true }
    const mutate = action => calls.filter(c => c.name === 'planner_mutate_v2' && c.body.p_action === action)
    const { dbName, authRow, fixtureSession, primeAuth } = require('./auth-browser-fixture.cjs')
    const setSession = (page, id) => page.evaluate(authRow, { dbName, value: fixtureSession(id) })
    const mockSupabase = async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin === app) return route.continue()
      if (url.origin !== 'http://127.0.0.1:19873') return route.abort()
      const headers = { 'access-control-allow-origin': app,
        'access-control-allow-headers': request.headers()['access-control-request-headers'] ??
          'authorization, apikey, content-type, x-client-info, accept-profile, content-profile',
        'access-control-allow-methods': 'POST, GET, OPTIONS', 'content-type': 'application/json' }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      const json = (value, status = 200) => route.fulfill({ status, headers, body: JSON.stringify(value) })
      const body = request.postDataJSON()
      const name = url.pathname.split('/').at(-1)
      calls.push({ name, body })
      if (name === 'user') return json({ id: account })
      const jwt = (await request.headerValue('authorization')).split('.')[1]
      assert.equal(JSON.parse(Buffer.from(jwt, 'base64url').toString()).sub, body.p_account, `${name}: account and JWT`)
      assert.equal(body.p_account, account)
      if (name === 'planner_load') return json({ logical_day: day, items: [legacy], settings: {} })
      if (name === 'planner_mutate') {
        assert.equal(body.p_task_id, legacy.id)
        assert.equal(body.p_action, 'assign')
        assert.equal(body.p_version, legacy.planner_version)
        legacy.occurrence.planned_day = body.p_day
        legacy.planner_version = String(BigInt(legacy.planner_version) + 1n)
        return json('applied')
      }
      if (name === 'planner_load_v2') return json({ logical_day: day, items: [legacy, archived, ...(item ? [item] : [])],
        settings: { quantity_history_mode: mode, quantity_history_version: revision } })
      if (name === 'planner_quantity_history') {
        if (missingHistory) return json({ code: 'PGRST202', message: 'Not in schema cache' }, 404)
        if (!body.p_task_id) return json(null)
        if (body.p_task_id === archived.id) {
          archiveReads++
          return json({ status: 'ok', rows: [{ id: 'archived-reading', result_amount: '1', quantity_unit_label: 'кг', logical_day: day }] })
        }
        return json({ status: 'ok', rows: entry ? [entry] : [] })
      }
      if (name === 'planner_set_quantity_history_mode') {
        if (!body.p_mode) return json('invalid')
        assert.equal(body.p_version, revision)
        mode = body.p_mode
        revision = '2'
        return json('applied')
      }
      assert.equal(name, 'planner_mutate_v2')
      if (!body.p_task_id) return json('unavailable')
      if (rejectRequest?.action === body.p_action) {
        const { error } = rejectRequest
        rejectRequest = null
        return json(error, 400)
      }
      const p = body.p_payload
      const previous = receipts.get(body.p_request_id)
      if (previous) return json(JSON.stringify(body) === previous ? 'replayed' : 'request_conflict')
      if (body.p_action === 'create') {
        if (rejectCreate) { rejectCreate = false; return json('invalid') }
        item = { id: body.p_task_id, title: p.title, metric: 'count', snapshot_compatible: true,
          quantity_unit_id: 'u-1', quantity_unit_label: p.unit_label, quantity_step: p.step,
          target_min: p.target_min, target_max: p.target_max, occurrence: { id: body.p_task_id, target_max: p.target_max },
          planner_version: '0', execution_count: '0', result_total: null }
        createCommits++
        receipts.set(body.p_request_id, JSON.stringify(body))
        if (loseCreateResponse) { loseCreateResponse = false; return route.abort('failed') }
        return json('applied')
      }
      if (body.p_version !== item.planner_version) return json('conflict')
      const nextVersion = String(BigInt(item.planner_version) + 1n)
      if (['configure', 'configure_plan_goal'].includes(body.p_action)) {
        if (p.unit_change === 'replace') {
          assert.equal(p.target_min, null)
          assert.equal(p.target_max, null)
          item = { ...item, quantity_unit_id: 'u-2', occurrence: { ...item.occurrence, target_max: null } }
        }
        item = { ...item, quantity_unit_label: p.unit_label, quantity_step: p.step, target_min: p.target_min,
          target_max: p.target_max, planner_version: nextVersion }
        if (body.p_action === 'configure_plan_goal') item.occurrence = { ...item.occurrence, goal_override: p.plan_goal }
      } else if (body.p_action === 'correct_goal') {
        item = { ...item, planner_version: nextVersion, occurrence: { ...item.occurrence, goal_override: p } }
      } else {
        assert.equal(body.p_action, 'add_execution')
        if (loseWrite === 'before') { loseWrite = null; return route.abort('failed') }
        if (rejectExecution) { rejectExecution = false; return json('invalid') }
        if (!p.day_intent && p.day > day) return json(`choose_day:${day}`)
        entry = { id: p.execution_id, quantity_unit_label: item.quantity_unit_label,
          result_amount: p.amount, logical_day: p.day_intent === 'today' ? day : p.day }
        ++executionCommits
        item = { ...item, result_total: p.amount, execution_count: String(executionCommits),
          single_execution_id: executionCommits === 1 ? entry.id : null, planner_version: nextVersion }
      }
      receipts.set(body.p_request_id, JSON.stringify(body))
      if (loseWrite === 'after' && body.p_action === 'add_execution') { loseWrite = null; return route.abort('failed') }
      return json('applied')
    }
    const prepareContext = async browserContext => {
      await browserContext.route('**/*', mockSupabase)
      await primeAuth(browserContext, app, account)
    }
    await prepareContext(context)
    await page.goto(`${app}/planner`)
    const legacyCard = page.getByRole('listitem').filter({ hasText: 'Legacy zero' })
    await legacyCard.getByRole('button', { name: 'Призначити дату' }).click()
    await legacyCard.getByLabel('Дата завдання').fill(day)
    await legacyCard.getByRole('button', { name: 'Зберегти дату' }).click()
    await legacyCard.getByRole('button', { name: 'Перенести' }).waitFor()
    assert.equal(legacy.occurrence.planned_day, day)
    await page.reload()
    await legacyCard.getByRole('button', { name: 'Перенести' }).waitFor()
    if (PLANNER_BROWSER_QUANTITY === 'false') {
      assert.ok(calls.some(c => c.name === 'planner_load'))
      await page.goto(`${app}/settings`)
      await page.getByText('Кількісний облік ще недоступний.').waitFor()
      assert.ok(calls.every(c => !c.name.includes('quantity') && !c.name.endsWith('_v2')))
    } else {
      const archiveButton = page.getByRole('button', { name: 'Архів (1)' })
      await archiveButton.waitFor()
      assert.equal(archiveReads, 0)
      await archiveButton.click()
      await page.getByText('Архівна книга').waitFor()
      await page.getByText('1 кг', { exact: true }).nth(1).waitFor()
      assert.equal(archiveReads, 1)
      await archiveButton.click()

      await page.getByRole('button', { name: '+ Створити завдання', exact: true }).click()
      const create = page.getByRole('dialog', { name: 'Нове завдання' })
      const title = create.getByLabel('Назва завдання')
      await title.fill('ж'.repeat(8192))
      await create.getByText('Розширені налаштування', { exact: true }).click()
      await create.getByText('Кількість', { exact: true }).click()
      await create.getByLabel('Одиниця вимірювання').fill('кг')
      await create.getByLabel('Крок кнопок').fill('2,5')
      await create.getByLabel('Тип цілі').selectOption('max')
      await create.getByRole('textbox', { name: 'Максимум', exact: true }).fill('10')
      await create.getByRole('button', { name: 'Створити завдання', exact: true }).click()
      await create.getByText(/Запит завеликий/).waitFor()
      assert.equal(mutate('create').length, 0)
      await title.fill('До виправлення')
      await create.getByRole('button', { name: 'Створити завдання', exact: true }).click()
      await create.getByText(/Сервер відхилив чернетку/).waitFor()
      await create.getByRole('button', { name: 'Відкрити чернетку цієї спроби' }).click()
      await title.fill('Після виправлення')
      loseCreateResponse = true
      await create.getByRole('button', { name: 'Зберегти виправлену чернетку' }).click()
      await create.getByText(/Не вдалося підтвердити створення/).waitFor()
      assert.equal(createCommits, 1)
      await page.reload()
      await page.getByRole('button', { name: 'Повторити створення', exact: true }).click()
      const replayCreate = create.getByRole('button', { name: 'Повторити створення', exact: true })
      for (const error of [
        { code: 'PGRST102', message: 'Error in $: not enough input' },
        { code: '22P05', message: 'unsupported Unicode escape sequence' },
      ]) {
        rejectRequest = { action: 'create', error }
        await replayCreate.click()
        await create.getByText(/Не вдалося підтвердити створення/).waitFor()
        assert.equal(await title.getAttribute('readonly'), '')
        assert.equal(await title.inputValue(), 'Після виправлення')
        assert.equal(await create.getByRole('button', { name: 'Зберегти виправлену чернетку' }).count(), 0)
      }
      await replayCreate.click()
      await create.waitFor({ state: 'hidden' })
      const createWrites = mutate('create').map(c => c.body)
      assert.equal(createWrites.length, 5)
      assert.notEqual(createWrites[0].p_task_id, createWrites[1].p_task_id)
      for (const exactReplay of createWrites.slice(2)) assert.deepEqual(exactReplay, createWrites[1])
      assert.equal(createCommits, 1)
      const card = page.getByRole('listitem').filter({ hasText: 'Після виправлення' })
      await card.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      const configure = page.getByRole('dialog', { name: 'Налаштувати вимірювання' })
      const stepInput = configure.getByLabel('Крок кнопок')
      assert.equal(await stepInput.inputValue(), '2,5')
      await configure.getByLabel('Дія з одиницею').selectOption('rename')
      assert.equal(await stepInput.inputValue(), '2,5')
      await configure.getByLabel('Дія з одиницею').selectOption('replace')
      assert.equal(await stepInput.inputValue(), '1')
      await stepInput.fill('4')
      await configure.getByLabel('Дія з одиницею').selectOption('rename')
      assert.equal(await stepInput.inputValue(), '2,5')
      await configure.getByLabel('Дія з одиницею').selectOption('replace')
      assert.equal(await configure.getByLabel('Тип цілі').inputValue(), '')
      await configure.getByLabel('Одиниця вимірювання').fill('л')
      await configure.getByRole('button', { name: 'Зберегти', exact: true }).click()
      assert.equal(mutate('configure').length, 0)
      await configure.getByLabel('Тип цілі').selectOption('none')
      await configure.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await configure.waitFor({ state: 'hidden' })
      assert.equal(item.quantity_step, '1')
      const execute = page.getByRole('dialog', { name: 'Додати виконання' })
      await card.getByRole('button', { name: 'Додати виконання' }).click()
      await execute.getByRole('button', { name: 'Збільшити результат' }).click()
      assert.equal(await execute.getByRole('textbox', { name: /^Результат/ }).inputValue(), '1')
      await execute.getByRole('button', { name: 'Скасувати' }).click()

      // Separate browser contexts model two devices with independent draft storage.
      await card.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      await configure.getByLabel('Тип цілі').selectOption('max')
      await configure.getByRole('textbox', { name: 'Максимум', exact: true }).fill('20')
      const otherContext = await browser.newContext({ serviceWorkers: 'block' })
      otherContext.setDefaultTimeout(12000)
      await prepareContext(otherContext)
      const other = await otherContext.newPage()
      other.on('pageerror', error => errors.push(error.message))
      await other.goto(`${app}/planner`)
      await other.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      const otherConfig = other.getByRole('dialog', { name: 'Налаштувати вимірювання' })
      await otherConfig.getByLabel('Крок кнопок').fill('2')
      await otherConfig.getByLabel('Тип цілі').selectOption('max')
      await otherConfig.getByRole('textbox', { name: 'Максимум', exact: true }).fill('15')
      await otherConfig.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await otherConfig.waitFor({ state: 'hidden' })
      await configure.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await configure.getByText(/Дані змінилися/).waitFor()
      await configure.getByRole('button', { name: 'Скасувати' }).click()
      await page.getByRole('button', { name: 'Звірити збережену дію' }).click()
      const review = page.getByRole('dialog', { name: 'Звірити збережену дію' })
      assert.equal(await review.getByRole('button', { name: 'Підтвердити після звірки' }).isDisabled(), true)
      await review.getByText(/Початкове: без цілі/).waitFor()
      await review.getByRole('radio', { name: /Залишити актуальне.*15/ }).waitFor()
      await review.getByRole('radio', { name: /Застосувати запропоноване.*20/ }).check()
      const reviewedVersion = item.planner_version
      await other.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      await otherConfig.getByLabel('Крок кнопок').fill('3')
      await otherConfig.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await otherConfig.waitFor({ state: 'hidden' })
      const countBeforeConfirm = mutate('configure').length
      await review.getByRole('button', { name: 'Підтвердити після звірки' }).click()
      await review.waitFor({ state: 'hidden' })
      assert.equal(mutate('configure').length, countBeforeConfirm + 1)
      assert.equal(mutate('configure').at(-1).body.p_version, reviewedVersion)
      assert.equal(item.target_max, '15')
      await page.getByRole('button', { name: 'Звірити збережену дію' }).click()
      await review.getByRole('button', { name: 'Підтвердити після звірки' }).click()
      await review.waitFor({ state: 'hidden' })
      assert.equal(item.quantity_step, '3')
      assert.equal(item.target_max, '20')

      // Applying the old template to this occurrence must not roll back an independent template edit.
      await card.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      await configure.getByLabel('Явно застосувати нову ціль також до цього плану').check()
      await other.reload()
      await other.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      await otherConfig.getByRole('textbox', { name: 'Максимум', exact: true }).fill('21')
      await otherConfig.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await otherConfig.waitFor({ state: 'hidden' })
      await configure.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await configure.getByText(/Дані змінилися/).waitFor()
      await configure.getByRole('button', { name: 'Скасувати' }).click()
      await page.getByRole('button', { name: 'Звірити збережену дію' }).click()
      await review.getByRole('button', { name: 'Підтвердити після звірки' }).click()
      await review.waitFor({ state: 'hidden' })
      assert.deepEqual([item.target_max, item.occurrence.target_max, item.occurrence.goal_override.target_max], ['21', null, '20'])
      assert.equal(mutate('correct_goal').length, 2)
      await card.getByRole('button', { name: 'Налаштувати вимірювання' }).click()
      await configure.getByRole('textbox', { name: 'Максимум', exact: true }).fill('22')
      await configure.getByLabel('Явно застосувати нову ціль також до цього плану').check()
      await configure.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await configure.waitFor({ state: 'hidden' })
      assert.equal(mutate('configure_plan_goal').length, 1)
      assert.deepEqual([item.target_max, item.occurrence.target_max, item.occurrence.goal_override.target_max], ['22', null, '22'])
      await otherContext.close()

      // An unequivocal first RPC response can offer correction without losing input.
      await card.getByRole('button', { name: 'Додати виконання' }).click()
      await execute.getByRole('button', { name: 'Збільшити результат' }).click()
      assert.equal(mutate('add_execution').length, 0)
      await execute.getByRole('textbox', { name: /^Результат/ }).fill('2,3456')
      await execute.getByRole('combobox').selectOption('other')
      await execute.getByLabel('Оберіть фактичну дату').fill(day)
      day = '2026-12-07'
      await execute.getByRole('button', { name: 'Підтвердити виконання' }).click()
      await execute.getByText(/Оберіть день не пізніше/).waitFor()
      await page.reload()
      await page.getByRole('button', { name: 'Виправити збережену дію' }).click()
      const edit = page.getByRole('dialog', { name: 'Виправити збережену дію' })
      const [original] = mutate('add_execution').map(c => c.body)
      assert.equal(await edit.getByLabel('Результат · л').inputValue(), '2,3456')
      assert.equal(await edit.getByLabel('Фактична дата').inputValue(), original.p_payload.day)
      await edit.getByLabel('Фактична дата').fill(day)
      rejectExecution = true
      await edit.getByRole('button', { name: 'Підтвердити виправлення' }).click()
      await edit.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'Виправити збережену дію' }).click()
      await edit.getByText('Сервер відхилив збережене введення.').waitFor()
      assert.equal(await edit.getByLabel('Результат · л').inputValue(), '2,3456')
      await edit.getByLabel('Сьогодні за часом сервера').check()
      loseWrite = 'after'
      await edit.getByRole('button', { name: 'Підтвердити виправлення' }).click()
      await edit.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: '2,3456 л' }).waitFor()
      assert.notEqual(mutate('add_execution')[2].body.p_request_id, original.p_request_id)
      assert.equal(entry.logical_day, day)
      assert.equal(executionCommits, 1)

      // Stay on the same Planner instance through partial rollout and recovery.
      const reload = page.getByRole('button', { name: 'Оновити список' })
      missingHistory = true
      await reload.click()
      await card.waitFor({ state: 'hidden' })
      const replayButton = page.getByRole('button', { name: 'Повторити збережену дію' })
      assert.equal(await replayButton.isDisabled(), true)
      missingHistory = false
      await reload.click()
      await card.waitFor()
      await page.reload()
      day = '2026-12-09'
      rejectRequest = { action: 'add_execution', error: { code: '22P05', message: 'unsupported Unicode escape sequence' } }
      await replayButton.click()
      await page.getByRole('alert').getByText(/Запит не підтверджено/).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Виправити збережену дію' }).count(), 0)
      assert.equal(executionCommits, 1)
      await replayButton.click()
      await page.getByRole('region', { name: 'Непідтверджені кількісні дії' }).waitFor({ state: 'hidden' })
      const addWrites = mutate('add_execution').map(c => c.body)
      assert.equal(addWrites.length, 5)
      assert.deepEqual(addWrites[3], addWrites[2])
      assert.deepEqual(addWrites[4], addWrites[2])
      assert.equal(addWrites[2].p_payload.day_intent, 'today')
      assert.equal(entry.logical_day, '2026-12-07')
      assert.equal(executionCommits, 1)

      missingHistory = true
      await card.getByRole('button', { name: '2,3456 л' }).click()
      await page.getByRole('alert').getByText(/Кількісний облік недоступний. Оновіть список/).waitFor()
      assert.equal(await card.getByRole('button', { name: 'Додати виконання' }).count(), 0)
      missingHistory = false
      await reload.click()
      await card.getByRole('button', { name: 'Додати виконання' }).waitFor()

      await page.goto(`${app}/settings`)
      const historyMode = page.getByLabel('Історія кількісних виконань')
      const saveMode = page.getByRole('button', { name: 'Зберегти', exact: true })
      await historyMode.selectOption('simple')
      const beforeSettings = calls.length
      await setSession(page, '10000000-0000-4000-8000-000000000002')
      await saveMode.click()
      await page.getByRole('alert').getByText(/сесія ще не узгоджені/).waitFor()
      assert.equal(calls.length, beforeSettings)
      assert.equal(await historyMode.inputValue(), 'simple')
      const restored = await setSession(page, account)
      await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('auth').retryStorage())
      await page.waitForFunction(generation =>
        document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('auth').sessionGeneration === generation,
      restored.generation)
      await page.waitForFunction(() => document.querySelector('select')?.disabled === false)
      assert.equal(calls.slice(beforeSettings).filter(call => call.name === 'planner_set_quantity_history_mode' && call.body.p_mode).length, 0)
      await historyMode.selectOption('simple')
      await saveMode.click()
      await page.getByText('Налаштування збережено.').waitFor()
      missingHistory = true
      // The unavailable placeholder is also rendered while loading. Wait for
      // all capability responses before navigating, rather than cancelling
      // WebKit's in-flight cross-origin probes.
      const probes = ['planner_mutate_v2', 'planner_quantity_history', 'planner_set_quantity_history_mode']
        .map(name => page.waitForResponse(response => response.request().method() === 'POST' &&
          new URL(response.url()).pathname.endsWith(`/${name}`)).then(response => response.finished()))
      await page.reload()
      await Promise.all(probes)
      await page.getByText('Кількісний облік ще недоступний.').waitFor()
      await page.goto(`${app}/planner`)
      await page.getByRole('button', { name: '+ Створити завдання', exact: true }).waitFor()
      await page.locator('[aria-label="Завдання Planner"][aria-busy="true"]').waitFor({ state: 'hidden' })
      assert.equal(await page.getByText('Після виправлення', { exact: true }).count(), 0)
    }
    assert.deepEqual(errors, [])
    console.log(`PASS: ${PLANNER_ENGINE} production templates, Quantity ${PLANNER_BROWSER_QUANTITY}`)
  } finally {
    if (browser) await browser.close()
    await new Promise(done => server.close(done))
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
