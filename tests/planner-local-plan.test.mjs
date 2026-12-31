import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const { createPlannerTimeZone } = await import(process.env.PLANNER_PLAN_VARIANT
  ? pathToFileURL(process.env.PLANNER_PLAN_VARIANT).href : '../src/composables/usePlannerTimeZone.js')

const profile = '11000000-0000-4000-8000-000000000001'
const alternative = '11000000-0000-4000-8000-000000000002'
const prior = '11000000-0000-4000-8000-000000000003'
const home = 'Etc/UTC', away = 'Asia/Tokyo'
const early = '2026-06-29T12:00:00Z', cutoff = '2026-06-29T12:00:10Z'
const automatic = /перевірить знову автоматично/
const checking = /Перевірка триває/
const turn = () => new Promise(resolve => setImmediate(resolve))
const latch = () => { let release; const promise = new Promise(r => { release = r }); return { promise, release } }
const setup = () => {
  const m = { id: profile, raw: home, now: early, calendar: 1, trip: 1, active: away, visible: true,
    row: { profile, version: '1', status: 'deferred', attempt: prior, until: cutoff },
    timers: new Map(), reads: [], http: [], trace: [], confirmed: new Map() }
  let serial = 0
  const step = name => {
    m.trace.push(name)
    assert.ok(m.trace.length <= 45, `unexpected repetition: ${m.trace.join(' ')}`)
  }
  const repo = {
    async accountZone(raw, id) {
      step('read')
      const snapshot = { temporary: m.active, primary: home, primary_key: home, active_key: m.active ?? home,
        detected_key: raw === 'unsupported' ? null : raw, initiator: id === profile && Boolean(m.active),
        zone_version: String(m.trip), calendar_version: String(m.calendar), server_now: m.now, next_close_at: cutoff }
      m.reads.push(snapshot)
      const hook = m.read
      m.read = undefined
      return hook ? hook(snapshot) : snapshot
    },
    async changeAccountZone(action, raw, id, snapshot) {
      step(`http:${action}`)
      const proof = m.row
      m.http.push({ action, proof, raw, id, snapshot })
      if (action !== 'auto_end') {
        if (m.manual === 'unknown') throw Error('manual response lost')
        return m.manual ?? 'deadline_passed'
      }
      assert.equal(id, profile)
      assert.equal(raw, home)
      assert.equal(proof?.status, 'sent')
      const reserved = m.confirmed.get(proof.attempt)
      assert.equal(reserved?.row, proof, 'HTTP needs its own completed reservation')
      assert.ok(!reserved.used, 'never reuse an admission')
      reserved.used = true
      if (reserved.previous?.status === 'deferred')
        assert.ok(Date.parse(snapshot.server_now) >= Date.parse(reserved.previous.until))
      if (String(m.trip) !== snapshot.zone_version || String(m.calendar) !== snapshot.calendar_version) return 'conflict'
      if (m.autoReply) return m.autoReply
      if (m.now < cutoff) return 'deadline_passed'
      m.active = null
      m.trip++
      m.calendar++
      return 'applied'
    },
  }
  const z = createPlannerTimeZone({
    detect: () => m.raw, visible: () => m.visible, storage: () => null,
    coordination: {
      async profile() { step('profile'); if (m.profileError) throw Error('profile unavailable'); return m.id },
      async transact(_, decide) {
        step('tx')
        await m.beforeTx?.()
        const { next, value } = decide(m.row, m.id)
        if (m.txFault?.(next, value) === 'abort') throw Error('aborted')
        if (next) m.row = next
        await m.afterTx?.(next, value)
        if (value?.reserved) m.confirmed.set(value.reserved.attempt, { row: value.reserved, previous: value.previous })
        return value
      },
    },
    setTimer(fn, ms) {
      const h = ++serial
      m.timers.set(h, { ms, fire: () => { m.timers.delete(h); return fn() } })
      return h
    },
    clearTimer(h) { m.timers.delete(h) },
  })
  z.changeContext('test', repo)
  m.z = z
  m.repo = repo
  m.auto = () => m.http.filter(x => x.action === 'auto_end')
  m.block = (reply = 'valid') => {
    const entered = latch(), proceed = latch()
    m.read = async snapshot => {
      entered.release()
      await proceed.promise
      if (reply === 'throw') throw Error('read unavailable')
      if (reply === 'null') return null
      if (reply === 'old') return { ...snapshot, zone_version: '0' }
      return snapshot
    }
    return { entered: entered.promise, release: proceed.release }
  }
  return m
}

function observe(m, { inFlight = false, reason } = {}) {
  assert.ok(m.timers.size <= 1, 'one local timer')
  if (automatic.test(m.z.notice.value)) assert.equal(m.timers.size, 1, 'automatic promise requires a live handle')
  if (inFlight) assert.match(m.z.notice.value, checking, 'consumed callback still has an executor')
  else assert.doesNotMatch(m.z.notice.value, checking, 'no orphaned consumed plan after quiescence')
  if (reason) assert.match(`${m.z.notice.value} ${m.z.error.value}`, reason)
}

async function startPlan(m) {
  assert.equal(await m.z.check(), false)
  observe(m)
  assert.equal(m.timers.size, 1)
  return [...m.timers.values()][0]
}

const reasons = {
  null: /Не вдалося перевірити/, throw: /Не вдалося перевірити/, old: /Не вдалося підтвердити актуальний стан/,
  detection: /Часовий пояс пристрою змінився/, profile: /ідентифікатор цього профілю браузера відсутній/,
  storage: /сховищем/, replaced: /ідентифікатор.*змінився/, undefined: /Не вдалося визначити/,
  unsupported: /не підтримується/, missing: /немає локального підтвердження/, sent: /спробу вже розпочато, результат тут не підтверджено/,
}

async function absorb({ order, first = 'null', next = 'null', entry = 'check', peer, boundary }) {
  const m = setup(), { z } = m
  const timer = await startPlan(m)
  let firstDemand, firstGap
  if (entry === 'apply') {
    const http = latch(), release = latch()
    const repo = m.repo.changeAccountZone
    m.manual = 'conflict'
    m.repo.changeAccountZone = async (...args) => {
      const result = await repo(...args)
      if (args[0] === 'primary') { http.release(); await release.promise }
      return result
    }
    firstGap = { entered: http.promise, release: release.release }
    firstDemand = z.apply('primary', 'Europe/Kyiv')
  } else {
    firstGap = m.block(first)
    firstDemand = z.check()
  }
  await firstGap.entered
  m.now = cutoff
  const before = order === 'general-first' ? z.check() : undefined
  const timerWaiter = timer.fire()
  const general = before ?? z.check()
  assert.equal(timerWaiter, general)
  assert.notEqual(firstDemand, general)
  let intermediate
  try { observe(m, { inFlight: true }) } catch (cause) { intermediate = cause }
  let done = false
  general.then(() => { done = true })
  // A manual conflict has a reconciliation read before the queued check.
  const second = m.block(entry === 'apply' ? 'valid' : next === 'detection' ? 'valid' : next)
  if (peer === 'due-replacement') m.row = { ...m.row, attempt: alternative }
  firstGap.release()
  await second.entered
  if (entry === 'apply') {
    const third = m.block(next)
    second.release()
    await third.entered
    assert.equal(await firstDemand, false)
    assert.equal(done, false)
    third.release()
  } else {
    assert.equal(await firstDemand, false)
    assert.equal(done, false, 'first waiter cannot complete the next general event')
    if (next === 'detection') m.raw = away
    if (boundary === 'hide') { m.visible = false; z.pauseRetry() }
    if (boundary === 'context') z.changeContext('new-session', m.repo)
    second.release()
  }
  const proceeds = peer === 'due-replacement' && next === 'valid' && !boundary
  assert.equal(await general, proceeds, 'general evaluation must not inherit the stale timer admission constraint')
  await turn()
  assert.equal(m.auto().length, Number(proceeds))
  observe(m, { reason: boundary === 'hide' ? /вкладку приховано/ : !boundary && !proceeds ? reasons[next] : undefined })
  assert.equal(m.timers.size, 0)
  const stable = m.trace.length
  await timer.fire()
  await turn()
  assert.equal(m.trace.length, stable, 'old callback and quiet time cannot repeat the check')
  z.changeContext()
  if (intermediate) throw intermediate
  return m.trace.length
}

async function localFacts({ source, fact, newer, manual }) {
  const m = setup(), { z } = m
  const timer = await startPlan(m)
  if (newer) m.calendar++
  if (manual) {
    m.manual = manual
    const before = z.notice.value
    assert.equal(await z.apply('primary', 'Europe/Kyiv'), false)
    assert.equal([...m.timers.values()][0], timer, 'unprofiled reconciliation is not profile loss')
    assert.equal(z.notice.value, before)
    assert.equal(m.auto().length, 0)
    z.changeContext()
    return m.trace.length
  }
  if (fact === 'profile') m.id = undefined
  if (fact === 'storage') m.profileError = true
  if (fact === 'replaced') m.id = alternative
  if (fact === 'unsupported') m.raw = fact
  if (fact === 'undefined') m.raw = null
  if (fact === 'missing') m.row = undefined
  if (fact === 'sent') m.row = { ...m.row, status: 'sent', until: null }
  if (fact === 'visible-null') {
    m.visible = false
    z.pauseRetry()
    m.visible = true
    m.read = () => null
  }
  m.now = cutoff
  assert.equal(await (source === 'wake' ? timer.fire() : z.check()), false)
  assert.equal(m.timers.size, 0)
  assert.equal(m.auto().length, 0)
  observe(m, { reason: fact === 'visible-null' ? reasons.null : reasons[fact] })
  if (fact === 'visible-null') assert.doesNotMatch(z.notice.value, /вкладку приховано/)
  if (!['missing', 'sent'].includes(fact)) {
    assert.equal(m.row?.status, 'deferred')
    const notice = z.notice.value
    assert.ok(notice, 'a known deferred carries its waiting reason on the plan')
    m.manual = 'conflict'
    await z.apply('primary', 'Europe/Kyiv')
    assert.equal(z.notice.value, notice, 'manual errors do not erase the reason for the automatic plan')
  }
  z.changeContext()
  return m.trace.length
}

async function promotedRollback({ order, release }) {
  const m = setup(), { z } = m
  const timer = await startPlan(m)
  const first = m.block('null')
  const active = z.check()
  await first.entered
  m.now = cutoff
  const before = order === 'general-first' ? z.check() : undefined
  const wake = timer.fire(), general = before ?? z.check()
  assert.equal(wake, general)
  const claim = latch(), deliver = latch()
  m.afterTx = async (next, value) => {
    if (value?.reserved) { claim.release(); await deliver.promise }
    else if (next?.status === 'deferred' && release === 'lost') throw Error('rollback receipt lost')
  }
  m.txFault = next => next?.status === 'deferred' && release === 'abort' ? 'abort' : undefined
  first.release()
  assert.equal(await active, false)
  await claim.promise
  const reserved = m.row
  assert.equal(reserved.status, 'sent')
  m.raw = away
  if (release === 'not-owned') m.row = { ...reserved, attempt: alternative }
  deliver.release()
  assert.equal(await general, false)
  assert.equal(m.auto().length, 0)
  assert.equal(m.timers.size, 0)
  observe(m, { reason: release === 'restored' ? reasons.detection : release === 'not-owned'
    ? /Автоматичне повернення не виконано/ : reasons.storage })
  if (['restored', 'lost'].includes(release)) assert.equal(m.row.attempt, prior)
  else assert.equal(m.row.status, 'sent')
  m.afterTx = m.txFault = undefined
  m.raw = home
  const applies = release === 'restored' || release === 'lost'
  assert.equal(await z.check(), applies)
  assert.equal(m.auto().length, Number(applies))
  if (applies) {
    assert.notEqual(m.auto()[0].proof.attempt, reserved.attempt)
    assert.notEqual(m.auto()[0].proof.attempt, prior)
  }
  z.changeContext()
  return m.trace.length
}

async function knownNewPlan() {
  const m = setup(), { z } = m
  const timer = await startPlan(m)
  const first = m.block('null')
  const active = z.check()
  await first.entered
  const wake = timer.fire()
  const general = z.check()
  assert.equal(wake, general)
  const stale = m.block('null')
  first.release()
  assert.equal(await active, false)
  await stale.entered
  m.trip++
  m.calendar++
  m.active = 'Europe/London'
  m.row = { ...m.row, version: String(m.trip), attempt: alternative }
  assert.equal(await z.apply('end'), false)
  assert.equal(await general, false, 'the carried event evaluates the independently known trip')
  const [newer] = m.timers.values()
  assert.ok(newer && newer !== timer)
  stale.release()
  await turn()
  await timer.fire()
  assert.deepEqual([...m.timers.values()], [newer])
  observe(m)
  assert.equal(m.auto().length, 0)
  z.changeContext()
  return m.trace.length
}

async function profileDuringAdmission(change) {
  const m = setup(), { z } = m
  const timer = await startPlan(m)
  m.now = cutoff
  m.beforeTx = () => { m.id = change === 'missing' ? undefined : alternative }
  assert.equal(await timer.fire(), false)
  assert.equal(m.timers.size, 0)
  assert.equal(m.auto().length, 0)
  assert.equal(m.row.attempt, prior)
  observe(m, { reason: reasons[change === 'missing' ? 'profile' : 'replaced'] })
  z.changeContext()
  return m.trace.length
}

async function deadlineUnconfirmed(cause) {
  const m = setup(), { z } = m
  const timer = await startPlan(m)
  m.now = cutoff
  m.autoReply = 'deadline_passed'
  // After HTTP, interrupt only the conversion of sent to deferred.
  m.txFault = next => next?.status === 'deferred' && cause === 'abort' ? 'abort' : undefined
  // Keep the competing sent after dispatch, not before the admission.
  if (cause === 'not-owned') {
    const http = m.repo.changeAccountZone
    m.repo.changeAccountZone = async (...args) => {
      const result = await http(...args)
      m.row = { ...m.row, attempt: alternative }
      return result
    }
  }
  assert.equal(await timer.fire(), false)
  assert.equal(m.auto().length, 1)
  assert.equal(m.row.status, 'sent')
  assert.equal(m.timers.size, 0)
  observe(m, { reason: cause === 'abort' ? reasons.storage : /Не вдалося підтвердити відкладене повернення/ })
  m.now = '2026-06-29T12:00:20Z'
  assert.equal(await z.check(), false)
  assert.equal(m.auto().length, 1)
  z.changeContext()
  return m.trace.length
}

async function oldAfterAway(raw) {
  const m = setup(), { z } = m
  await startPlan(m)
  m.raw = away
  await z.check()
  assert.equal(m.timers.size, 0)
  assert.equal(z.notice.value, '')
  m.raw = raw
  m.read = s => ({ ...s, zone_version: '0' })
  assert.equal(await z.check(), false)
  observe(m, { reason: reasons.old })
  assert.equal(m.auto().length, 0)
  z.changeContext()
  return m.trace.length
}

test('local plan: A when wake queues before the general event, and in reverse order', async () => {
  for (const order of ['wake-first', 'general-first']) await absorb({ order })
})

test('local plan: B and profile diagnostics are equivalent for publish and use', async () => {
  for (const newer of [true, false]) await localFacts({ source: 'wake', fact: 'profile', newer })
})

async function destinationDelivery(branch) {
  const m = setup(), { z } = m
  m.row = { ...m.row, status: 'armed', attempt: null, until: null }
  const timer = await startPlan(m)
  const proof = m.row
  const before = m.reads.length
  assert.equal(proof.status, 'deferred')
  assert.equal(m.auto().length, 1, 'initial deadline refusal')
  assert.match(z.notice.value, automatic)
  const hidden = /поки вкладку приховано/
  const held = latch(), deliver = latch()
  m.afterTx = async (next, value) => {
    assert.equal(next, undefined, 'destination observation does not write proof')
    assert.equal(value, true, 'observation ran before detection changed')
    held.release()
    await deliver.promise
  }
  m.now = cutoff
  let demand, first
  if (branch === 'consumed') {
    const gap = m.block('null')
    first = z.check()
    await gap.entered
    const wake = timer.fire()
    assert.match(z.notice.value, checking)
    m.raw = away
    demand = z.check()
    assert.equal(wake, demand)
    assert.notEqual(first, demand)
    gap.release()
  } else {
    m.visible = false
    z.pauseRetry()
    assert.match(z.notice.value, hidden)
    m.raw = away
    m.visible = true
    demand = z.check()
  }
  await Promise.race([held.promise, demand.then(() => assert.fail('settled before IDB delivery'))])
  if (first) assert.equal(await first, false)
  const during = z.notice.value
  assert.match(during, branch === 'consumed' ? checking : hidden)
  assert.doesNotMatch(during, automatic)
  assert.equal(m.timers.size, 0)
  assert.equal(m.reads.at(-1).detected_key, away)
  assert.deepEqual(m.row, proof)
  m.raw = home
  let replacement
  if (branch === 'replaced') {
    m.visible = false
    z.pauseRetry() // Same scope and proof, but not the executor's plan object.
    replacement = z.notice.value
    assert.match(replacement, hidden)
  }
  deliver.release()
  assert.equal(await demand, false)
  assert.equal(z.busy.value, false)
  assert.match(z.error.value, reasons.detection)
  assert.deepEqual(m.row, proof)
  assert.equal(m.timers.size, 0)
  assert.equal(m.auto().length, 1)
  assert.equal(m.reads.length, before + (branch === 'consumed' ? 2 : 1))
  if (branch === 'replaced') {
    assert.equal(z.notice.value, replacement, 'late result must not finish a replacement in the same scope')
  } else {
    assert.doesNotMatch(z.notice.value, /Перевірка триває|поки вкладку приховано|перевірить знову автоматично/)
    assert.match(z.notice.value, reasons.detection, 'reason belongs to the plan, not just error')
  }
  const quiet = m.trace.length
  m.raw = away
  await turn()
  m.raw = home
  await timer.fire() // Replaying a delivered or canceled callback is inert.
  await turn()
  assert.equal(m.trace.length, quiet)
  m.afterTx = undefined
  m.visible = true
  assert.equal(await z.check(), true, 'a genuinely new event independently evaluates the home zone')
  assert.equal(m.reads.length, before + (branch === 'consumed' ? 4 : 3))
  assert.equal(m.auto().length, 2)
  assert.notEqual(m.auto()[1].proof.attempt, proof.attempt)
  assert.equal(m.confirmed.get(m.auto()[1].proof.attempt).used, true)
  assert.equal(z.notice.value, '')
  z.changeContext()
}

test('local plan: destination delivery finishes an absorbed wake', { timeout: 2000 },
  () => destinationDelivery('consumed'))

test('local plan: destination delivery replaces the hidden reason after resuming', { timeout: 2000 },
  () => destinationDelivery('resumed'))

test('local plan: destination delivery cannot modify a replacement in the same scope', { timeout: 2000 },
  () => destinationDelivery('replaced'))

test('local plan: bounded lifecycle schedules', { timeout: 10000 }, async t => {
  const counts = { absorb: 0, facts: 0, rollback: 0, boundary: 0 }
  const failures = []
  let longest = 0
  const run = async (family, execute, input) => {
    counts[family]++
    try { longest = Math.max(longest, await execute(input)) }
    catch (cause) { failures.push({ family, input, reason: cause.message }) }
  }
  for (const order of ['wake-first', 'general-first'])
    for (const first of ['null', 'throw', 'old'])
      for (const next of ['null', 'throw', 'old', 'detection'])
        await run('absorb', absorb, { order, first, next })
  for (const order of ['wake-first', 'general-first']) {
    await run('absorb', absorb, { order, next: 'valid', peer: 'due-replacement' })
    await run('absorb', absorb, { order, entry: 'apply' })
  }
  for (const boundary of ['hide', 'context']) await run('absorb', absorb, { order: 'wake-first', boundary })
  for (const source of ['wake', 'general'])
    for (const newer of [false, true])
      for (const fact of ['profile', 'storage', 'replaced', 'undefined', 'unsupported', 'missing', 'sent', 'visible-null']) {
        if (source === 'wake' && fact === 'visible-null') continue
        await run('facts', localFacts, { source, newer, fact })
      }
  for (const manual of ['conflict', 'unavailable', 'unknown'])
    await run('facts', localFacts, { newer: true, manual })
  for (const order of ['wake-first', 'general-first'])
    for (const release of ['restored', 'abort', 'lost', 'not-owned'])
      await run('rollback', promotedRollback, { order, release })
  await run('boundary', knownNewPlan, 'known-new-plan')
  for (const profileChange of ['missing', 'replaced']) await run('boundary', profileDuringAdmission, profileChange)
  for (const cause of ['abort', 'not-owned']) await run('boundary', deadlineUnconfirmed, cause)
  for (const raw of [home, away]) await run('boundary', oldAfterAway, raw)
  t.diagnostic(JSON.stringify({ schedules: Object.values(counts).reduce((sum, n) => sum + n, 0), counts,
    longestObservedTrace: longest, failures }))
  assert.equal(failures.length, 0, 'lifecycle invariants')
})
