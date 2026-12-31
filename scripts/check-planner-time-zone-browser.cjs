// Desktop production UI, real browser storage, and loopback RPC fixtures only.
const assert = require('node:assert/strict')
const { readFile, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { basename, resolve } = require('node:path')
const { primeAuth } = require('./auth-browser-fixture.cjs')

async function run() {
  const { PLANNER_BROWSER_MODULE, PLANNER_CHROME, PLANNER_BUILD_DIR } = process.env
  const { chromium } = require(resolve(PLANNER_BROWSER_MODULE))
  const api = 'http://127.0.0.1:19873'
  const account = '10000000-0000-4000-8000-000000000001'
  const types = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const asset = url.pathname.startsWith('/assets/')
    const path = asset ? basename(url.pathname) : 'index.html'
    try {
      const file = await readFile(resolve(PLANNER_BUILD_DIR, ...(asset ? ['assets', path] : [path])))
      res.writeHead(200, { 'content-type': types[path.split('.').at(-1)] }).end(file)
    } catch { res.writeHead(404).end() }
  })
  await new Promise((ok, reject) => server.once('error', reject).listen(0, '127.0.0.1', ok))
  const app = `http://127.0.0.1:${server.address().port}`
  let browser, first
  const calls = [], errors = []
  try {
    browser = await chromium.launch({ executablePath: PLANNER_CHROME, args: ['--disable-background-networking'] })
    let primary = null, temporary = null, initiator = null, rev = 0, safe = false
    let dropAuto = false, holdAuto = null
    const active = () => temporary ?? primary ?? 'UTC'
    const zoneKey = zone => ({ UTC: 'Etc/UTC', 'US/Eastern': 'America/New_York' })[zone] ?? zone
    const now = () => safe ? '2026-06-29T12:00:12Z' : '2026-06-29T12:00:00Z'
    const cutoff = () => temporary && !safe ? '2026-06-29T12:00:10Z' : null
    const wait = (page, predicate) => page.waitForFunction(predicate)

    async function contextFor(device) {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      context.setDefaultTimeout(12000)
      await context.addInitScript(() => {
        window.fixtureZone = sessionStorage.getItem('fixture-zone') ?? 'UTC'
        const resolved = Intl.DateTimeFormat.prototype.resolvedOptions
        Intl.DateTimeFormat.prototype.resolvedOptions = function () {
          return { ...resolved.call(this), timeZone: window.fixtureZone }
        }
      })
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.origin === app) return route.continue()
        if (url.origin !== api) return route.abort()
        const headers = { 'access-control-allow-origin': app, 'access-control-allow-headers': '*',
          'access-control-allow-methods': 'POST, GET, OPTIONS', 'content-type': 'application/json' }
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
        const json = value => route.fulfill({ status: 200, headers, body: JSON.stringify(value) })
        const name = url.pathname.split('/').at(-1)
        const claims = JSON.parse(Buffer.from((await request.headerValue('authorization')).split('.')[1], 'base64url'))
        if (name === 'user') return json({ id: account })
        const body = request.postDataJSON()
        assert.equal(claims.sub, account)
        assert.equal(body.p_account, account)
        calls.push({ device, name, body })
        switch (name) {
          case 'planner_read_account_zone': return json({
            primary, active: active(), temporary, primary_key: zoneKey(primary), active_key: zoneKey(active()),
            detected_key: zoneKey(body.p_detected), initiator: Boolean(initiator && initiator === body.p_profile),
            calendar_version: String(rev), zone_version: String(rev),
            server_now: now(), next_close_at: cutoff(),
          })
          case 'planner_change_account_zone':
            if (body.p_action === 'auto_end' && holdAuto) {
              const pending = holdAuto
              holdAuto = null
              pending.seen(body)
              await pending.release
            }
            if (body.p_version !== String(rev) || body.p_zone_version !== String(rev)) return json('conflict')
            if (body.p_action === 'auto_end') {
              assert.equal(device, 'A')
              assert.equal(body.p_profile, initiator)
              assert.equal(zoneKey(body.p_zone), zoneKey(primary))
              if (dropAuto) { dropAuto = false; return route.abort('failed') }
              if (!safe) return json('deadline_passed')
              temporary = initiator = null
            } else if (body.p_action === 'temporary') {
              assert.match(body.p_profile, /^[0-9a-f-]{36}$/i)
              initiator = body.p_profile
              temporary = body.p_zone
            } else if (body.p_action === 'end') {
              temporary = initiator = null
            } else {
              primary = body.p_zone
              temporary = initiator = null
            }
            rev++
            return json('applied')
          case 'planner_load':
          case 'planner_load_v2': return json({
            logical_day: temporary ? '2026-06-27' : '2026-06-28',
            oldest_open_week: '2026-06-22',
            server_now: now(), next_close_at: cutoff(),
            settings: { time_zone: active(), quantity_history_mode: 'simple', quantity_history_version: '0' },
            items: [],
          })
          case 'planner_mutate_v2':
            assert.equal(body.p_action, null, 'opened draft must not send a task write')
            return json('unavailable')
          case 'planner_quantity_history': return json(null)
          case 'planner_set_quantity_history_mode': return json('invalid')
          default: assert.fail(`Unexpected API: ${name}`)
        }
      })
      await primeAuth(context, app, account)
      const page = await context.newPage()
      page.on('pageerror', error => errors.push(error))
      return page
    }

    first = await contextFor('A')
    await first.clock.install()
    const initialize = first.waitForResponse(response => response.url().endsWith('/planner_change_account_zone'))
    await first.goto(app)
    await initialize
    assert.equal(primary, 'UTC')
    const read = /\/planner_read_account_zone$/
    const onOpen = first.waitForResponse(read)
    await first.getByRole('link', { name: 'Мої завдання' }).click()
    await onOpen
    const chosen = first.locator('#selected-heading + [role=group] time')
    await first.locator('#selected-heading + [role=group] time[datetime="2026-06-28"]').waitFor()

    async function foreground(page, zone) {
      const response = page.waitForResponse(read)
      await page.evaluate(value => {
        window.fixtureZone = value
        sessionStorage.setItem('fixture-zone', value)
        window.dispatchEvent(new Event('blur'))
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      }, zone)
      return response
    }
    await foreground(first, 'America/New_York')
    await first.getByRole('button', { name: 'Залишити поточний' }).click()
    await foreground(first, 'US/Eastern')
    const next = first.waitForResponse(read)
    await first.reload()
    await next
    await first.getByRole('heading', { name: 'Обраний день' }).waitFor()
    await first.getByRole('button', { name: 'Залишити поточний' }).waitFor({ state: 'hidden' })
    await foreground(first, 'America/Los_Angeles')
    await first.getByRole('button', { name: 'Використовувати тимчасово' }).click()
    await first.locator('#selected-heading + [role=group] time[datetime="2026-06-27"]').waitFor()
    await first.getByRole('button', { name: 'Попередній день' }).click()
    await first.getByRole('button', { name: '+ Створити завдання', exact: true }).click()
    const draft = first.getByRole('dialog').getByRole('textbox').first()
    await draft.fill('Чернетка під час подорожі')
    await foreground(first, 'UTC')
    await first.getByText(/Повернення до основного поясу відкладено/).waitFor()
    assert.equal(active(), 'America/Los_Angeles')

    const second = await contextFor('B')
    await second.goto(`${app}/settings`)
    await second.getByRole('heading', { name: 'Часовий пояс Planner' }).waitFor()
    assert.match(await second.locator('dl').innerText(), /Активний: America\/Los_Angeles/)
    assert.equal(calls.some(call => call.device === 'B' && call.name === 'planner_change_account_zone'), false)

    await first.bringToFront()
    await first.getByText(/Повернення до основного поясу відкладено/).waitFor()
    // The global return check must coexist with Planner's deadline refresh.
    const automatic = first.waitForResponse(response => response.url().endsWith('/planner_change_account_zone') &&
      response.request().postDataJSON().p_action === 'auto_end' && safe)
    safe = true
    await first.clock.runFor(10500)
    assert.equal(await (await automatic).json(), 'applied')
    await first.getByText(/Повернення до основного поясу відкладено/).waitFor({ state: 'hidden' })
    assert.equal(await draft.inputValue(), 'Чернетка під час подорожі')
    assert.equal(await chosen.getAttribute('datetime'), '2026-06-26')
    assert.equal(active(), 'UTC')
    await foreground(second, 'UTC')
    await wait(second, () => document.querySelector('dl')?.textContent.includes('Активний: UTC'))
    console.log('PASS: R1 desktop – account initialization, suppressed alias, travel, two profiles, deadline retry, date and draft retention')
    await first.context().close()
    await second.context().close()

    const writes = () => calls.filter(call => call.name === 'planner_change_account_zone').map(call => call.body)
    const waitZone = (page, zone) => page.locator('dl dd').last().filter({ hasText: zone }).waitFor()
    const returnNotice = page => page.getByText(/Повернення до основного поясу відкладено/)
    const manualEnd = page => page.getByRole('button', { name: 'Завершити тимчасовий режим' })
    async function settingsTrip() {
      primary = 'UTC'
      temporary = initiator = null
      rev = 0
      safe = false
      first = await contextFor('A')
      await first.clock.install()
      await first.goto(`${app}/settings`)
      await waitZone(first, 'UTC')
      await foreground(first, 'America/Los_Angeles')
      await first.getByRole('button', { name: 'Використовувати тимчасово' }).click()
      await waitZone(first, 'America/Los_Angeles')
      return first
    }

    const settings = await settingsTrip()
    const timingStart = writes().length
    await foreground(settings, 'UTC')
    await returnNotice(settings).waitFor()
    const afterDeadline = settings.waitForResponse(response => response.url().endsWith('/planner_change_account_zone'))
    safe = true
    await settings.clock.runFor(10500)
    assert.equal(await (await afterDeadline).json(), 'applied')
    await waitZone(settings, 'UTC')
    assert.deepEqual(writes().slice(timingStart).map(intent => [intent.p_action, intent.p_zone_version]),
      [['auto_end', '1'], ['auto_end', '1']])
    assert.equal(settings.url(), `${app}/settings`)
    await settings.context().close()
    console.log('PASS: audit – Settings crosses the deadline without focus, Planner or confirmation')

    const uncertain = await settingsTrip()
    const unknownStart = writes().length
    safe = true
    dropAuto = true
    await foreground(uncertain, 'UTC')
    await uncertain.getByText(/Не вдалося підтвердити зміну поясу/).waitFor()
    for (let i = 0; i < 2; i++) {
      await foreground(uncertain, 'UTC')
      await waitZone(uncertain, 'America/Los_Angeles')
      await uncertain.waitForFunction(() => [...document.querySelectorAll('button')].some(
        button => button.textContent.trim() === 'Завершити тимчасовий режим' && !button.disabled))
    }
    assert.equal(writes().length, unknownStart + 1)
    await manualEnd(uncertain).click()
    await waitZone(uncertain, 'UTC')
    assert.deepEqual(writes().slice(unknownStart).map(intent => intent.p_action), ['auto_end', 'end'])
    await uncertain.context().close()
    console.log('PASS: audit – unknown return is not repeated on focus; manual end works')

    const stale = await settingsTrip()
    await stale.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => false })
      for (const [target, type] of [[window, 'focus'], [window, 'blur'], [document, 'visibilitychange']])
        target.addEventListener(type, event => { if (event.isTrusted) event.stopImmediatePropagation() }, true)
    })
    // This is the negative control: an old timer alone must not carry. A
    // pending ordinary wake is tested separately in the native R1 suite.
    await foreground(stale, 'UTC')
    await returnNotice(stale).waitFor()
    await stale.locator('input[list="planner-zones"]:enabled').waitFor()
    const conflictStart = writes().length
    const otherTab = await stale.context().newPage()
    let signal, release
    const admitted = new Promise(ok => { signal = ok })
    holdAuto = { seen: signal, release: new Promise(ok => { release = ok }) }
    safe = true
    await stale.bringToFront()
    await stale.clock.fastForward(10500)
    const old = await admitted
    await otherTab.goto(`${app}/settings`)
    await waitZone(otherTab, 'America/Los_Angeles')
    await foreground(otherTab, 'Pacific/Honolulu')
    await otherTab.getByRole('button', { name: 'Використовувати тимчасово' }).click()
    await waitZone(otherTab, 'Pacific/Honolulu')
    await otherTab.locator('input[list="planner-zones"]:enabled').waitFor()
    release()
    await stale.getByText(/Налаштування змінилися/).waitFor()
    await waitZone(stale, 'Pacific/Honolulu')
    await stale.waitForFunction(() => [...document.querySelectorAll('button')].some(
      button => button.textContent.trim() === 'Завершити тимчасовий режим' && !button.disabled))
    const sent = writes().slice(conflictStart)
    assert.deepEqual(sent.map(intent => [intent.p_action, intent.p_zone_version]), [['auto_end', '1'], ['temporary', '1']])
    assert.equal(old.p_profile, sent[1].p_profile)
    assert.equal(active(), 'Pacific/Honolulu')
    // The delayed v1 result did not end v2. A separate online event now
    // checks the still-current proof and sends exactly one v2 mutation.
    await stale.evaluate(() => window.dispatchEvent(new Event('online')))
    await waitZone(stale, 'UTC')
    assert.deepEqual(writes().slice(conflictStart).map(intent => [intent.p_action, intent.p_zone_version, intent.p_version]),
      [['auto_end', '1', '1'], ['temporary', '1', '1'], ['auto_end', '2', '2']])
    assert.deepEqual(errors, [])
    console.log('PASS: audit – delayed CAS conflict cannot close a newer trip from another tab of the same profile')
  } catch (error) {
    const artifacts = process.env.PLANNER_R1_ARTIFACT_DIR
    if (artifacts && first && !first.isClosed()) {
      await writeFile(resolve(artifacts, 'r1-browser-failure.json'),
        JSON.stringify({ url: first.url(), text: await first.locator('body').innerText(),
          calls, errors: errors.map(item => item.stack) }, null, 2))
    }
    throw error
  } finally {
    await browser?.close()
    await new Promise(ok => server.close(ok))
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
