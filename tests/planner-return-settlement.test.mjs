import assert from 'node:assert/strict'
import test from 'node:test'
import { createPlannerTimeZone } from '../src/composables/usePlannerTimeZone.js'
import { evaluated, failed, settleCheck, superseded } from '../src/lib/planner-return-settlement.js'
import { deferred } from './auth-test-utils.mjs'

test('settleCheck distinguishes actual evaluation, transfer, and termination', t => {
  const initial = { zone: null }, one = { zone: 1n }, two = { zone: 2n }, equivalent = { zone: 2n }
  const detach = scope => ({ kind: 'detached', scope })
  const rows = [
    [evaluated(two, 'timer-planned'), {}, 'ack'],
    [evaluated(two, 'sent'), {}, 'ack'],
    [evaluated(two, 'applied', true), { visible: false }, 'ack'],
    [evaluated(two, 'current'), { ownsDemand: false }, 'ignore'],
    [evaluated(two, 'current'), { sameContext: false }, 'drop'],
    [evaluated(one, 'conflict'), {}, 'carry'],
    [evaluated(one, 'applied', true), {}, 'carry'],
    [evaluated(two, 'own-CAS', true), { currentScope: equivalent }, 'drop'],
    [evaluated(two, 'old callback'), { currentScope: one }, 'drop'],
    [failed(two, 'read'), {}, 'ack'],
    [failed(one, 'old read'), {}, 'carry'],
    [failed(one, 'old read'), { visible: false }, 'drop'],
    [superseded(initial, 'clarification'), {}, 'carry'],
    [superseded(two, 'calendar advanced only'), {}, 'drop'],
    [superseded(two, 'zone cannot regress'), { currentScope: one }, 'drop'],
    [detach(one), { detached: true }, 'carry'],
    [detach(two), { detached: true }, 'carry'],
    [detach(two), { detached: false }, 'drop'],
    [detach(two), { detached: true, visible: false }, 'drop'],
    [detach(two), { detached: true, ownsDemand: false }, 'ignore'],
    [detach(two), { detached: true, sameContext: false }, 'drop'],
    [{ kind: 'context-ended' }, {}, 'drop'],
    [{ kind: 'context-ended' }, { ownsDemand: false }, 'ignore'],
  ]
  for (const [outcome, overrides, expected] of rows)
    assert.equal(settleCheck({ outcome, sameContext: true, ownsDemand: true, currentScope: two,
      visible: true, detached: false, ...overrides }), expected, JSON.stringify([outcome.kind, outcome.reason, expected]))
  t.diagnostic(`settlement table: ${rows.length} rows`)
})

const profile = '10000000-0000-4000-8000-000000000001'
const previous = '10000000-0000-4000-8000-000000000002'
const account = 'a'
const home = 'UTC'
const la = 'America/Los_Angeles', hawaii = 'Pacific/Honolulu'
const early = '2026-06-29T12:00:00Z', cutoff = '2026-06-29T12:00:10Z', late = '2026-06-29T12:00:11Z'
const tick = () => new Promise(resolve => setImmediate(resolve))
const at = (version, status) => status === 'missing' ? undefined : ({
  profile, version: `${version}`, status, attempt: status === 'armed' ? null : previous,
  until: status === 'deferred' ? cutoff : null,
})
const point = () => ({ entered: deferred(), proceed: deferred() })
const hold = async (barrier, value) => { barrier.entered.resolve(value); await barrier.proceed.promise }

// The production coordinator runs unchanged. The model's storage decision is
// synchronous and atomic; a barrier can delay delivery only after commit.
// External authorities advance both revisions and replace/loss the durable
// proof. The real IDB and two-tab CAS paths are exercised in separate suites.
function world(origin = 'armed') {
  const m = { version: 1, calendar: 1, active: la, now: early, raw: la, visible: true,
    row: at(1, origin), reads: [], writes: [], commits: new Map(), receipts: new Set(), timers: new Map(),
    schedule: [], trace: [] }
  let clock = 0, turn = 0
  const step = kind => {
    m.trace.push(kind)
    // Bound per trace, independent of a wall clock. A retry loop is a failure.
    assert.ok(++turn <= 55, `unexpected internal repetition: ${m.trace.join(' ')}`)
  }
  const snapshot = (raw, id) => ({
    primary: home, primary_key: home, active: m.active ?? home, active_key: m.active ?? home,
    temporary: m.active, initiator: Boolean(m.active && id === profile), detected_key: raw,
    zone_version: `${m.version}`, calendar_version: `${m.calendar}`, server_now: m.now, next_close_at: cutoff,
  })
  const repo = {
    async accountZone(raw, id) {
      step(`read${id ? ':profile' : ':unprofiled'}`)
      await m.beforeRead?.(id)
      const value = snapshot(raw, id)
      m.reads.push([value.zone_version, value.calendar_version, id])
      await m.readReply?.(value, id)
      return value
    },
    async changeAccountZone(action, raw, id, reviewed) {
      step(`http:${action}:${reviewed.zone_version}`)
      const sent = m.row
      m.writes.push({ action, reviewed, sent, admissible: action === 'end' || Boolean(
        raw === home && id === profile && sent?.status === 'sent' && sent.profile === profile
        && sent.version === reviewed.zone_version && m.receipts.has(sent.attempt)) })
      if (action === 'end') {
        assert.equal(id, null)
        return 'deadline_passed'
      }
      const result = await m.http?.(reviewed)
      if (result) return result
      if (reviewed.zone_version !== `${m.version}` || reviewed.calendar_version !== `${m.calendar}`) return 'conflict'
      if (Date.parse(m.now) < Date.parse(cutoff)) return 'deadline_passed'
      m.active = null
      m.version++
      m.calendar++
      return 'applied'
    },
  }
  const zones = createPlannerTimeZone({
    detect: () => m.raw, visible: () => m.visible,
    coordination: {
      async profile() { step('profile'); await m.open?.(); return profile },
      async transact(key, decide) {
        step('tx')
        const fault = await m.beforeTx?.()
        const { next, value } = decide(key === account ? m.row : undefined, profile)
        if (fault) throw Error('transaction aborted before commit')
        if (next) m.row = next
        if (value?.reserved) {
          assert.equal(m.commits.has(next.attempt), false)
          m.commits.set(next.attempt, { previous: value.previous, sent: next })
        }
        await m.afterTx?.(value, next)
        if (value?.reserved) m.receipts.add(next.attempt)
        return value
      },
    },
    setTimer(cb, delay) {
      const handle = ++clock
      m.schedule.push(delay)
      m.timers.set(handle, () => { m.timers.delete(handle); return cb() })
      return handle
    },
    clearTimer: handle => m.timers.delete(handle),
  })
  m.zones = zones
  m.repo = repo
  m.autos = () => m.writes.filter(x => x.action === 'auto_end')
  m.replace = status => { m.version++; m.calendar++; m.active = m.active === la ? hawaii : la; m.row = at(m.version, status) }
  m.hide = () => { m.visible = false; zones.pauseRetry() }
  m.endContext = kind => zones.changeContext(kind === 'account' ? 'b' : account, repo)
  m.validate = () => {
    const attempts = new Set()
    for (const { reviewed, sent, admissible } of m.autos()) {
      assert.equal(admissible, true, 'I3: handoff must use its own confirmed matching reservation')
      const commit = m.commits.get(sent.attempt)
      assert.deepEqual(commit.sent, sent)
      assert.ok(['armed', 'deferred'].includes(commit.previous.status), 'I2/I3: sent and missing cannot be reserved')
      assert.equal(commit.previous.version, reviewed.zone_version)
      assert.equal(attempts.has(sent.attempt), false, 'I3: no reservation can dispatch twice')
      attempts.add(sent.attempt)
      if (commit.previous.status === 'deferred')
        assert.ok(Date.parse(reviewed.server_now) >= Date.parse(commit.previous.until), 'I5: no early deferred HTTP')
    }
    assert.ok(m.timers.size <= 1, 'I5: one current timer identity')
  }
  zones.changeContext(account, repo)
  return m
}

function tracked(promise) {
  const state = { settled: false, promise: promise.then(ok => { state.settled = true; return ok }) }
  return state
}

async function assertPlan(m, version, proof, phase) {
  const { zones } = m
  if (proof === 'deferred' && phase === 'early') {
    assert.equal(m.autos().filter(x => x.reviewed.zone_version === version).length, 0)
    assert.equal(m.timers.size, 1, 'I5: a current usable deferred proof requires its timer')
    assert.equal(m.schedule.at(-1), 10050)
    assert.match(zones.notice.value, /відкладено/)
    const prior = m.row, wake = [...m.timers.values()][0]
    m.now = cutoff
    assert.equal(await wake(), true)
    const settledReads = m.reads.length
    await wake()
    assert.equal(m.reads.length, settledReads, 'I5: old callback has no authority')
    assert.notEqual(m.row.attempt, prior.attempt)
  } else if (['missing', 'sent'].includes(proof)) {
    assert.equal(m.timers.size, 0)
    assert.equal(m.autos().filter(x => x.reviewed.zone_version === version).length, 0)
    assert.match(zones.error.value, proof === 'missing' ? /немає локального підтвердження/ : /Автоматичне повернення/)
    assert.equal(m.row?.status ?? 'missing', proof)
  }
  if (['armed', 'deferred'].includes(proof)) {
    const writes = m.autos().filter(x => x.reviewed.zone_version === version)
    assert.equal(writes.length, 1, 'I3/I5: fresh authorized return, exactly once')
    assert.equal(m.active, null, 'the modeled CAS actually applied')
  }
}

async function handoff({ source, receipt, landing, proof, phase, step2, interrupt }) {
  const m = world(source === 'timer' ? 'deferred' : 'armed'), { zones } = m
  if (source === 'timer') m.raw = home
  await zones.check()
  const oldHttp = point(), successor = point(), nextWake = point(), proofDelivery = point()
  m.http = async snapshot => {
    if (snapshot.zone_version !== '1') return
    await hold(oldHttp)
    if (receipt === 'unknown') throw Error('v1 result lost')
    return 'conflict'
  }
  m.raw = home
  m.now = cutoff
  const old = tracked(source === 'timer' ? [...m.timers.values()][0]() : zones.check())
  await oldHttp.entered.promise
  const oldSent = m.row
  let queued
  if (landing === 'overlap') {
    const first = zones.check()
    assert.equal(zones.check(), first)
    queued = tracked(first)
  }
  m.replace(step2 ? 'deferred' : proof)
  m.now = phase === 'early' ? early : phase === 'cutoff' ? cutoff : late
  if (landing === 'hidden') m.hide()
  if (['account', 'generation'].includes(landing)) {
    m.endContext(landing)
    if (source === 'general') assert.equal(await old.promise, false)
  }
  const carries = landing === 'overlap' || (source === 'general' && landing === 'ordinary')
  const applies = proof === 'armed' || (proof === 'deferred' && phase !== 'early')
  const inspectNotice = carries && step2 && receipt === 'conflict'
  let heldProof = false
  if (inspectNotice) m.afterTx = async () => {
    if (m.version === 3 && !heldProof) { heldProof = true; await hold(proofDelivery) }
  }
  let post = 0
  m.beforeRead = async id => {
    if (!id && interrupt === 'manual' && m.version === 3) return
    if (++post === 2 && carries) {
      if (step2) m.replace(proof)
      await hold(successor)
    } else if (carries && step2 && post === (applies ? 4 : 3)) await hold(nextWake)
  }
  const before = m.reads.length
  oldHttp.proceed.resolve()
  let newer
  if (carries) {
    await Promise.race([successor.entered.promise, (queued ?? old).promise])
    assert.equal(post, 2, 'I1: reconciliation is not the second, actual evaluation')
    assert.equal(queued?.settled ?? old.settled, false, 'I1: do not ACK the successor before it evaluates')
    if (source === 'general') assert.equal(old.settled, false)
    assert.equal(m.autos().length, 1, 'the old handoff did not acquire the new proof')
    assert.match(zones.error.value, receipt === 'unknown' ? /Не вдалося підтвердити/ : /Налаштування змінилися/)
    if (step2) newer = tracked(zones.check())
    successor.proceed.resolve()
    if (inspectNotice) {
      await Promise.race([proofDelivery.entered.promise, (queued ?? old).promise])
      assert.equal(zones.state.value.zone_version, '3')
      assert.equal(queued?.settled ?? old.settled, false)
      assert.equal(m.timers.size, 0)
      assert.equal(m.autos().length, 1)
      assert.match(zones.error.value, /Налаштування змінилися/, 'publishing v3 is not an evaluation')
      if (interrupt === 'manual') {
        assert.equal(await zones.apply('end'), false)
        assert.match(zones.error.value, /Налаштування змінилися/)
        assert.match(zones.error.value, /Спробуйте після його закриття/)
      } else if (interrupt) {
        m.endContext(interrupt)
        assert.equal(await old.promise, false)
        assert.equal(await newer.promise, false)
        assert.equal(zones.error.value, '')
        proofDelivery.proceed.resolve()
        await tick()
        assert.equal(zones.error.value, '')
        assert.equal(zones.state.value, null)
        assert.equal(m.timers.size, 0)
        assert.equal(m.autos().length, 1)
        m.validate()
        zones.changeContext()
        return
      }
      proofDelivery.proceed.resolve()
    }
    if (newer) {
      await Promise.race([nextWake.entered.promise, newer.promise])
      assert.equal(post, applies ? 4 : 3, 'I1: successor cannot ACK an event queued after it started')
      assert.equal(newer.settled, false)
      nextWake.proceed.resolve()
    }
  }
  await Promise.all([old.promise, queued?.promise, newer?.promise])
  if (!carries) {
    assert.equal(m.reads.length - before, ['account', 'generation'].includes(landing) ? 0 : 1)
    assert.equal(m.timers.size, 0)
    assert.equal(m.autos().length, 1, 'I2: no implicit general demand from a timer, hidden tab or ended session')
    assert.notEqual(m.row?.attempt, oldSent.attempt)
  } else {
    const version = step2 ? '3' : '2'
    assert.equal(m.reads.length - before, (applies ? 3 : 2) + Number(Boolean(newer)) + Number(interrupt === 'manual'))
    if (interrupt === 'manual') {
      assert.doesNotMatch(zones.error.value, /Налаштування змінилися/)
      assert.match(zones.error.value, /Спробуйте після його закриття/)
    }
    await assertPlan(m, version, proof, phase)
    if (['armed', 'deferred'].includes(proof)) assert.equal(zones.error.value, '')
  }
  const stable = m.trace.length
  await tick()
  assert.equal(m.trace.length, stable, 'I4: no work without another signal')
  m.validate()
  zones.changeContext()
  return m
}

async function restoredCutoff({ advances, proof = 'restored', phase = 'early', during, receipt = 'confirmed' }) {
  const m = world('deferred'), { zones } = m
  await zones.check()
  const reservation = point(), rollback = point(), reconcile = point()
  let claim, abortRollback = false
  m.beforeTx = async () => {
    if (!abortRollback) return false
    abortRollback = false
    await hold(rollback)
    return true
  }
  m.afterTx = async (value, next) => {
    if (value?.reserved && !claim) { claim = value.reserved; await hold(reservation) }
    if (receipt === 'abort' && typeof value === 'symbol') abortRollback = true
    if (next?.status === 'deferred') {
      await hold(rollback)
      if (receipt === 'lost') throw Error('rollback receipt lost')
    }
    if (during && !next && value?.status === 'deferred') await hold(reconcile)
  }
  m.raw = home
  m.now = cutoff
  const demand = tracked(zones.check())
  await reservation.entered.promise
  assert.equal(m.row, claim)
  m.calendar++
  m.now = '2026-06-29T12:00:09.950Z'
  assert.equal(await zones.apply('end'), false)
  reservation.proceed.resolve()
  await rollback.entered.promise
  assert.deepEqual(m.row, receipt === 'abort' ? claim : at(1, 'deferred'))
  assert.equal(m.autos().length, 0)
  const sample = { early: '2026-06-29T12:00:08Z', imminent: m.now, cutoff, late }[phase]
  m.now = sample
  for (let i = 0; i < advances; i++) {
    m.calendar++
    assert.equal(await zones.apply('end'), false)
  }
  if (proof === 'new-trip') {
    m.now = early
    m.replace('deferred')
    assert.equal(await zones.apply('end'), false)
  } else if (proof === 'missing') m.row = undefined
  else if (proof === 'sent') m.row = claim
  else if (proof === 'replacement') m.row = { ...m.row, attempt: '10000000-0000-4000-8000-000000000003' }
  const readCount = m.reads.length
  rollback.proceed.resolve()
  const contextEnded = ['account', 'generation'].includes(during)
  if (during) {
    await Promise.race([reconcile.entered.promise, demand.promise])
    assert.equal(demand.settled, false, 'the proof recheck has not delivered its result')
    assert.equal(m.timers.size, 0)
    if (contextEnded) m.endContext(during)
    else {
      m.calendar++
      m.now = late
      assert.equal(await zones.apply('end'), false)
    }
    reconcile.proceed.resolve()
  }
  await demand.promise
  if (contextEnded) await tick()
  if (proof === 'new-trip') {
    await assertPlan(m, '2', 'deferred', phase)
  } else {
    assert.equal(m.reads.length, readCount + Number(during === 'calendar'), 'no retry read inside reconciliation')
    assert.equal(m.autos().length, 0)
    if (receipt !== 'confirmed' || proof === 'missing' || proof === 'sent' || contextEnded) {
      assert.equal(m.timers.size, 0)
      if (receipt === 'abort') assert.equal(m.row, claim, 'uncommitted rollback leaves sent fenced')
      if (!contextEnded) assert.match(zones.error.value,
        receipt !== 'confirmed' ? /сховищем/ : proof === 'missing' ? /немає локального підтвердження/ : /Автоматичне повернення/)
      else assert.equal(zones.state.value, null)
    } else {
      const restored = m.row
      assert.equal(restored.status, 'deferred')
      assert.equal(m.timers.size, 1, 'a confirmed current deferred proof needs a timer without another general event')
      assert.equal(m.schedule.at(-1), !advances || during === 'calendar' || phase !== 'early' ? 100 : 2050)
      const [wake] = m.timers.values()
      m.now = cutoff
      assert.equal(await wake(), true)
      assert.equal(m.autos().length, 1)
      assert.equal(m.autos()[0].reviewed.calendar_version, String(m.calendar - 1))
      assert.notEqual(m.row.attempt, claim.attempt)
      assert.notEqual(m.row.attempt, restored.attempt)
      const settledReads = m.reads.length
      await wake()
      assert.equal(m.reads.length, settledReads, 'the consumed timer cannot start another read')
    }
  }
  const stable = m.trace.length
  await tick()
  assert.equal(m.trace.length, stable, 'I4: no additional work without a new signal')
  m.validate()
  zones.changeContext()
}

test('F1: a second calendar publication cannot strand a confirmed deferred restore', { timeout: 2000 },
  () => restoredCutoff({ advances: 1, phase: 'imminent' }))

test('F2: an inherited conflict stays visible through v3 proof delivery', { timeout: 2000 },
  () => handoff({ source: 'general', receipt: 'conflict', landing: 'ordinary', proof: 'deferred', phase: 'early', step2: true }))

async function rollback({ position, receipt, landing, proof, phase }) {
  const m = world(), { zones } = m
  await zones.check()
  const claim = point(), release = point()
  let old, rollbackTx = false, held = false
  m.afterTx = async (value, next) => {
    if (value?.reserved?.version === '1' && !old) {
      old = value.reserved
      await hold(claim)
    } else if (next?.version === '1' && next.status === 'armed' && position === 'commit') {
      await hold(release)
      if (receipt === 'lost') throw Error('rollback committed, notification lost')
    }
  }
  m.beforeTx = async () => {
    if (!rollbackTx || held || position !== 'transaction') return
    held = true
    await hold(release)
    return receipt === 'abort'
  }
  m.raw = home
  const work = tracked(zones.check())
  await claim.entered.promise
  assert.equal(m.row, old)
  // Calendar changes without a mode change. Manual end must not wait for the
  // held automatic storage notification and never presents a profile.
  m.calendar++
  assert.equal(await zones.apply('end'), false)
  m.readReply = (_snapshot, id) => {
    if (!id) return
    m.readReply = undefined
    rollbackTx = true
    throw Error('bounded clarification failed before handoff')
  }
  claim.proceed.resolve()
  await release.entered.promise
  const before = m.reads.length
  if (landing === 'replacement') m.replace(proof)
  const event = landing === 'quiet' ? undefined : tracked(zones.check())
  assert.equal(event?.settled ?? false, false)
  assert.equal(m.autos().length, 0)
  if (landing === 'hidden') m.hide()
  m.now = phase === 'early' ? early : phase === 'cutoff' ? cutoff : late
  release.proceed.resolve()
  assert.equal(await work.promise, false)
  await event?.promise
  if (['quiet', 'hidden'].includes(landing)) {
    assert.equal(m.reads.length, before)
    assert.equal(m.autos().length, 0)
    assert.equal(m.timers.size, 0)
  } else {
    const version = landing === 'replacement' ? '2' : '1'
    const actual = landing === 'replacement' ? proof : receipt === 'abort' ? 'sent' : 'armed'
    assert.ok(m.reads.slice(before).some(x => x[0] === version && x[2] === profile))
    if (landing === 'same' && actual === 'sent') assert.equal(m.row, old, 'I2: failed release did not restore sent')
    await assertPlan(m, version, actual, phase)
  }
  const stable = m.trace.length
  await tick()
  assert.equal(m.trace.length, stable, 'I4: rollback completion cannot synthesize a new signal')
  m.validate()
  zones.changeContext()
  return m
}

async function earlyStage({ stage, transition, landing }) {
  const m = world(), { zones } = m
  await zones.check()
  const barrier = point()
  let held = false
  const stop = async () => {
    if (held) return
    held = true
    await hold(barrier)
  }
  if (stage === 'profile') m.open = stop
  if (stage === 'read-request') m.beforeRead = stop
  if (stage === 'read-reply') m.readReply = stop
  if (stage === 'gate') m.beforeTx = async () => { await stop(); return false }
  if (stage === 'reservation-commit') m.afterTx = stop
  m.raw = home
  m.now = late
  const first = tracked(zones.check())
  await barrier.entered.promise
  const next = tracked(zones.check())
  if (transition === 'replace') m.replace('deferred')
  if (transition === 'loss') m.row = undefined
  if (landing === 'session') {
    m.endContext('generation')
    assert.equal(await first.promise, false)
    assert.equal(await next.promise, false)
  }
  barrier.proceed.resolve()
  await Promise.all([first.promise, next.promise])
  const expected = landing === 'session' || transition === 'loss' ? 0 : 1
  assert.equal(m.autos().length, expected, 'I1/I3: newer demand evaluates durable proof before any dispatch')
  if (landing === 'live' && transition === 'replace') assert.equal(m.autos()[0].reviewed.zone_version, '2')
  if (landing === 'live' && transition === 'loss') assert.match(zones.error.value, /немає локального підтвердження/)
  assert.equal(m.timers.size, 0)
  m.validate()
  zones.changeContext()
  return m
}

async function successive({ versions, last }) {
  const m = world(), { zones } = m
  await zones.check()
  m.raw = home
  m.now = late
  m.http = snapshot => {
    if (Number(snapshot.zone_version) >= versions) return
    m.replace(Number(snapshot.zone_version) === versions - 1 ? last : 'armed')
    return 'conflict'
  }
  const lastVersion = `${versions}`
  assert.equal(await zones.check(), last !== 'missing')
  assert.deepEqual(m.autos().map(x => x.reviewed.zone_version),
    Array.from({ length: versions - Number(last === 'missing') }, (_, i) => `${i + 1}`))
  assert.equal(m.reads.filter(x => x[0] === lastVersion).length, 2,
    'I4: the final published scope is separately evaluated once')
  await assertPlan(m, lastVersion, last, 'late')
  m.validate()
  zones.changeContext()
  return m
}

async function destinationObservation(interrupt) {
  const m = world(), { zones } = m
  await zones.check()
  const successor = point(), observation = point()
  m.raw = home
  m.http = snapshot => {
    if (snapshot.zone_version !== '1') return
    m.replace('deferred')
    return 'conflict'
  }
  let reads = 0
  m.readReply = async () => { if (++reads === 3) await hold(successor) }
  const original = tracked(zones.check())
  await Promise.race([successor.entered.promise, original.promise])
  assert.equal(original.settled, false)
  assert.equal(zones.state.value.zone_version, '2')
  assert.match(zones.error.value, /Налаштування змінилися/)
  m.replace('deferred')
  m.raw = m.active
  const latest = tracked(zones.check())
  let observing = true
  m.afterTx = async () => {
    if (!observing) return
    observing = false
    await hold(observation)
    if (interrupt === 'storage') throw Error('observation receipt failed')
  }
  if (interrupt === 'missing') m.row = undefined
  successor.proceed.resolve()
  await Promise.race([observation.entered.promise, latest.promise])
  assert.equal(zones.state.value.zone_version, '3')
  assert.equal(latest.settled, false)
  assert.match(zones.error.value, /Налаштування змінилися/)
  assert.equal(m.timers.size, 0)

  const ended = ['account', 'generation'].includes(interrupt)
  let followup
  if (ended) m.endContext(interrupt)
  else if (interrupt === 'trip') {
    m.raw = home
    m.replace('deferred')
    assert.equal(await zones.apply('end'), false)
    assert.equal(await latest.promise, false, 'the detached waiter returns the v4 evaluation, not the old observation')
    assert.equal(m.timers.size, 1)
  } else if (['changed', 'newer', 'hidden', 'manual'].includes(interrupt)) {
    if (interrupt === 'manual') {
      assert.equal(await zones.apply('end'), false)
      assert.match(zones.error.value, /Спробуйте після його закриття/)
    }
    m.raw = home
    if (interrupt === 'hidden') m.hide()
    if (interrupt === 'newer') followup = tracked(zones.check())
  }

  const readCount = m.reads.length
  observation.proceed.resolve()
  assert.equal(await latest.promise, interrupt === 'ordinary')
  await original.promise
  if (interrupt === 'newer') {
    assert.equal(await followup.promise, false)
    assert.equal(m.timers.size, 1)
    assert.equal(m.reads.length, readCount + 1)
    assert.equal(zones.error.value, '')
  } else {
    await tick()
    assert.equal(m.reads.length, readCount, 'discarding a sample does not synthesize a check')
    assert.equal(m.timers.size, Number(interrupt === 'trip'))
    if (['changed', 'hidden', 'manual'].includes(interrupt)) {
      assert.match(zones.error.value, /Налаштування змінилися/)
      assert.match(zones.error.value, /Часовий пояс пристрою змінився/)
      assert.deepEqual(m.row, at(3, 'deferred'))
      if (interrupt === 'manual') assert.match(zones.error.value, /Спробуйте після його закриття/)
      m.visible = true
      assert.equal(await zones.check(), false)
      assert.equal(m.timers.size, 1)
      assert.doesNotMatch(zones.error.value, /Налаштування змінилися|Часовий пояс пристрою змінився/)
    } else if (interrupt === 'missing') assert.match(zones.error.value, /немає локального підтвердження/)
    else if (interrupt === 'storage') assert.match(zones.error.value, /сховищем/)
    else {
      assert.equal(zones.error.value, '')
      if (ended) assert.equal(zones.state.value, null)
    }
  }
  assert.deepEqual(m.autos().map(x => x.reviewed.zone_version), ['1'])
  m.validate()
  zones.changeContext()
}

test('S1: a discarded destination observation neither acknowledges nor clears conflict', { timeout: 2000 },
  () => destinationObservation('changed'))

async function interruptedWake(stage, landing = 'quiet') {
  const m = world('deferred'), { zones } = m
  if (stage !== 'general') m.raw = home
  await zones.check()
  const prior = m.row, [old] = m.timers.values()
  const gap = point()
  let reserved
  m.now = cutoff
  m.raw = home
  if (stage === 'reserve') m.afterTx = async value => {
    if (value?.reserved && !reserved) { reserved = value.reserved; await hold(gap) }
  }
  else m.readReply = async snapshot => {
    m.readReply = undefined
    await hold(gap)
    if (landing === 'offline') throw Error('read unavailable')
    if (landing === 'ordered-discard') snapshot.zone_version = '0'
  }
  const waking = tracked(old ? old() : zones.check())
  await Promise.race([gap.entered.promise, waking.promise])
  assert.equal(waking.settled, false)
  assert.equal(m.timers.size, 0)
  const expected = ['missing', 'sent', 'account', 'generation', 'new-trip', 'hidden', 'offline', 'ordered-discard']
  if (landing === 'manual') {
    assert.equal(await zones.apply('end'), false)
    assert.match(zones.error.value, /Спробуйте після його закриття/)
  }
  if (!expected.includes(landing)) m.raw = la
  if (landing === 'rollback-abort') m.beforeTx = () => true
  if (landing === 'rollback-lost') m.afterTx = async (_value, next) => {
    if (next?.status === 'deferred') throw Error('late rollback delivery lost')
  }
  if (landing === 'missing') m.row = undefined
  if (landing === 'sent') m.row = at(1, 'sent')
  if (landing === 'hidden') m.hide()
  if (['account', 'generation'].includes(landing)) m.endContext(landing)
  let successor, newPlan
  if (landing === 'new-trip') {
    m.replace('deferred')
    m.now = early
    assert.equal(await zones.apply('end'), false)
    assert.equal(await zones.check(), false)
    newPlan = m.timers.keys().next().value
  }
  if (landing === 'queued') {
    m.raw = home
    const next = point()
    m.readReply = async () => { m.readReply = undefined; await hold(next) }
    successor = { next, demand: tracked(zones.check()) }
    // The not-yet-started successor must sample the current detection later.
    m.raw = la
  }
  gap.proceed.resolve()
  assert.equal(await waking.promise, false)
  assert.equal(m.autos().length, 0)
  if (landing === 'new-trip') {
    assert.ok(m.timers.has(newPlan), 'late v1 wake cannot replace the known v2 plan')
  } else if (['account', 'generation'].includes(landing)) {
    assert.equal(zones.state.value, null)
    assert.equal(zones.notice.value, '')
    assert.equal(zones.error.value, '')
  } else if (['missing', 'sent'].includes(landing)) {
    assert.equal(zones.notice.value, '')
    assert.equal(m.timers.size, 0)
  } else {
    assert.doesNotMatch(zones.notice.value, /перевірить знову автоматично/)
    const message = `${zones.notice.value} ${zones.error.value}`
    assert.match(message, landing.startsWith('rollback-') ? /сховищем/
      : landing === 'hidden' ? /вкладки/ : landing === 'offline' ? /Не вдалося перевірити/
      : landing === 'ordered-discard' ? /Не вдалося підтвердити актуальний стан/
      : /Часовий пояс пристрою змінився/)
    if (landing === 'manual') assert.match(zones.error.value, /Спробуйте після його закриття/)
    assert.deepEqual(m.row, landing === 'rollback-abort' ? reserved : prior)
    if (successor) {
      await Promise.race([successor.next.entered.promise, successor.demand.promise])
      assert.equal(successor.demand.settled, false)
      successor.next.proceed.resolve()
      assert.equal(await successor.demand.promise, true, 'the newer event owns its separate destination evaluation')
    }
    m.raw = home
    m.visible = true
    const before = m.trace.length
    await tick()
    assert.equal(m.trace.length, before, 'a silent return of detection is not a new event')
    assert.equal(m.timers.size, 0)
    m.beforeTx = undefined
    m.afterTx = undefined
    const allowed = landing !== 'rollback-abort'
    assert.equal(await zones.check(), allowed)
    assert.equal(m.autos().length, Number(allowed))
    if (allowed) {
      const [{ sent }] = m.autos()
      assert.notEqual(sent.attempt, prior.attempt)
      assert.notEqual(sent.attempt, reserved?.attempt)
    } else assert.equal(m.row.status, 'sent')
  }
  m.validate()
  zones.changeContext()
}

test('an interrupted timer wake reports waiting and recovers only on a new event', { timeout: 3000 }, async t => {
  for (const stage of ['read', 'reserve', 'general']) await t.test(stage, () => interruptedWake(stage))
})

async function interruptedDeadlineReceipt() {
  const m = world('deferred'), { zones } = m
  m.raw = home
  await zones.check()
  const [wake] = m.timers.values(), receipt = point()
  m.now = cutoff
  m.http = () => 'deadline_passed'
  m.afterTx = (_value, next) => next?.status === 'deferred' ? hold(receipt) : undefined
  const event = tracked(wake())
  await Promise.race([receipt.entered.promise, event.promise])
  assert.equal(event.settled, false)
  assert.equal(m.autos().length, 1)
  assert.equal(m.row.status, 'deferred')
  m.raw = la
  receipt.proceed.resolve()
  assert.equal(await event.promise, false)
  assert.match(zones.notice.value, /Часовий пояс пристрою змінився/)
  assert.doesNotMatch(zones.notice.value, /перевірить знову автоматично/)
  assert.equal(m.timers.size, 0)
  m.raw = home
  const before = m.trace.length
  await tick()
  assert.equal(m.trace.length, before)
  m.http = m.afterTx = undefined
  assert.equal(await zones.check(), true)
  assert.equal(m.autos().length, 2)
  m.validate()
  zones.changeContext()
}

test('bounded schedules exercise I1–I5 across coordinator await boundaries', { timeout: 10000 }, async t => {
  const counts = { early: 0, handoff: 0, rollback: 0, successive: 0, restoredCutoff: 0, destination: 0, wake: 0 }
  const check = async (family, execute, input) => {
    try { await execute(input) }
    catch (cause) { throw new Error(`${family} ${JSON.stringify(input)}: ${cause.message}`, { cause }) }
    counts[family]++
  }
  for (const stage of ['profile', 'read-request', 'read-reply', 'gate', 'reservation-commit'])
    for (const transition of ['same', 'replace', 'loss'])
      for (const landing of ['live', 'session'])
        // Once a reservation committed, an external replacement that the
        // server has not yet reported still allows old CAS to be attempted;
        // the post-handoff family separately exercises that CAS conflict.
        if (stage !== 'reservation-commit' || transition === 'same' || landing === 'session')
          await check('early', earlyStage, { stage, transition, landing })

  for (const source of ['general', 'timer'])
    for (const receipt of ['conflict', 'unknown'])
      for (const landing of ['ordinary', 'overlap', 'hidden', 'account', 'generation']) {
        if (landing === 'overlap' || (landing === 'ordinary' && source === 'general')) {
          for (const [proof, phase] of [['armed', 'late'], ['deferred', 'early'], ['deferred', 'cutoff'],
            ['deferred', 'late'], ['missing', 'late'], ['sent', 'late']])
            for (const step2 of [false, true]) await check('handoff', handoff, { source, receipt, landing, proof, phase, step2 })
        } else await check('handoff', handoff, { source, receipt, landing, proof: 'deferred', phase: 'early' })
      }

  for (const [position, receipt] of [['commit', 'confirmed'], ['commit', 'lost'], ['transaction', 'abort'], ['transaction', 'not-owned']])
    for (const landing of ['same', 'replacement', 'quiet', 'hidden']) {
      if (receipt === 'not-owned' && landing !== 'replacement') continue
      if (landing === 'replacement') {
        for (const [proof, phase] of [['armed', 'late'], ['deferred', 'early'], ['deferred', 'cutoff'],
          ['deferred', 'late'], ['sent', 'late'], ['missing', 'late']])
          await check('rollback', rollback, { position, receipt, landing, proof, phase })
      } else await check('rollback', rollback, { position, receipt, landing, phase: 'late' })
    }
  for (const versions of [3, 4])
    for (const last of ['armed', 'missing']) await check('successive', successive, { versions, last })
  for (const input of [
    { advances: 0 },
    { advances: 1, phase: 'cutoff' },
    { advances: 3, phase: 'late' },
    { advances: 1, proof: 'new-trip' },
    { advances: 1, proof: 'missing' },
    { advances: 1, proof: 'sent' },
    { advances: 2, proof: 'replacement' },
    { advances: 1, receipt: 'lost' },
    { advances: 1, receipt: 'abort' },
    { advances: 2, during: 'calendar' },
    { advances: 1, during: 'account' },
    { advances: 1, during: 'generation' },
  ]) await check('restoredCutoff', restoredCutoff, input)
  for (const interrupt of ['manual', 'account', 'generation'])
    await check('handoff', handoff, { source: 'general', receipt: 'conflict', landing: 'ordinary',
      proof: 'deferred', phase: 'early', step2: true, interrupt })
  for (const interrupt of ['ordinary', 'missing', 'storage', 'newer', 'trip', 'account', 'generation', 'hidden', 'manual'])
    await check('destination', destinationObservation, interrupt)
  for (const [stage, landing] of [
    ['read', 'quiet'], ['reserve', 'quiet'], ['general', 'quiet'],
    ['reserve', 'rollback-abort'], ['reserve', 'rollback-lost'],
    ['read', 'offline'], ['read', 'ordered-discard'], ['read', 'sent'], ['read', 'missing'],
    ['read', 'account'], ['reserve', 'generation'], ['reserve', 'new-trip'],
    ['read', 'hidden'], ['reserve', 'manual'], ['reserve', 'queued'],
  ]) await check('wake', ({ stage, landing }) => interruptedWake(stage, landing), { stage, landing })
  await check('wake', interruptedDeadlineReceipt, 'deadline-receipt')
  t.diagnostic(`reachable schedules ${Object.values(counts).reduce((a, b) => a + b, 0)}; ${JSON.stringify(counts)}; violations 0`)
})
