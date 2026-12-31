import assert from 'node:assert/strict'
import test from 'node:test'
import { createPlannerTimeZone } from '../src/composables/usePlannerTimeZone.js'
import { createPlannerRepository } from '../src/lib/planner.js'
import { orderPlannerZoneRead } from '../src/lib/planner-zone-read.js'
import { IDBFactory } from 'fake-indexeddb'
import { createPlannerReturnStorage, plannerProfileKey, plannerReturnDatabase, plannerReturnStore } from '../src/lib/planner-return-storage.js'
import { deferred } from './auth-test-utils.mjs'

const account = 'account-a'
const uuid = '12345678-0000-4000-8000-000000000001'
const key = zone => ({ UTC: 'Etc/UTC', 'US/Eastern': 'America/New_York' })[zone] ?? zone
const deviceStore = () => {
  const data = new Map()
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }
}

function fixture({ primary = 'UTC', detected = 'UTC', store = deviceStore(), blockAdmission } = {}) {
  let raw = detected, active = primary ?? 'UTC', ownerId = null
  let calendarVersion = 0, zoneVersion = 0
  const calls = [], controls = { blockEnd: false, lose: false, offline: false, dropEnd: false, beforeEnd: null }
  const timers = new Map()
  let timerId = 0
  const indexedDB = new IDBFactory()
  const connection = () => createPlannerReturnStorage({ factory: () => indexedDB })
  const native = connection()
  const coordination = { ...native, async transact(account, decide) {
    await blockAdmission?.wait
    await controls.beforeTransaction?.()
    const value = await native.transact(account, (saved, profile) => {
      const outcome = decide(saved, profile)
      controls.transactionDecision?.(saved, outcome.next)
      return outcome
    })
    await controls.afterTransaction?.(value)
    return value
  } }
  const zones = createPlannerTimeZone({ detect: () => raw, storage: () => store, makeId: () => uuid, coordination,
    setTimer: (callback, delay) => {
      const handle = ++timerId
      timers.set(handle, { delay, callback: () => { timers.delete(handle); return callback() } })
      return handle
    },
    clearTimer: handle => { timers.delete(handle) }, visible: () => controls.visible !== false,
  })
  const repo = {
    async accountZone(zone, profile) {
      calls.push(['read', zone, profile])
      if (controls.offline) throw Error('offline')
      const snapshot = { active, active_key: key(active), primary, primary_key: key(primary),
        temporary: ownerId ? active : null, initiator: Boolean(ownerId && ownerId === profile),
        detected_key: zone?.startsWith('Mars/') ? null : key(zone),
        server_now: controls.now ?? (controls.blockEnd ? '2026-06-29T12:00:00Z' : '2026-06-29T12:00:11Z'),
        next_close_at: controls.cutoff ?? (controls.blockEnd ? '2026-06-29T12:00:10Z' : '2026-07-06T12:00:10Z'),
        calendar_version: String(calendarVersion), zone_version: String(zoneVersion) }
      await controls.readReply?.(snapshot, profile)
      return snapshot
    },
    async changeAccountZone(action, zone, profile, snapshot) {
      calls.push(['write', action, zone, profile, snapshot.calendar_version, snapshot.zone_version])
      if (action === 'auto_end') {
        const override = await controls.beforeEnd?.()
        if (override) return override
        if (controls.dropEnd) throw Error('lost without commit')
      }
      if (action === 'end' && controls.dropManual) throw Error('manual response lost without commit')
      const finish = async result => {
        if (action === 'end') await controls.manualReply?.(result)
        return result
      }
      if (action === 'end' && controls.manualResult) return finish(controls.manualResult)
      if (snapshot.calendar_version !== String(calendarVersion)) return 'conflict'
      if (action === 'auto_end' || action === 'end') {
        if (controls.blockEnd) return finish('deadline_passed')
        active = primary
        ownerId = null
      } else if (action === 'temporary') {
        active = zone
        ownerId = profile
      } else {
        active = primary = zone
        ownerId = null
      }
      zoneVersion += 1
      calendarVersion += 1
      if (controls.lose) throw Error('response lost')
      return finish('applied')
    },
  }
  zones.changeContext(account, repo)
  const erase = key => new Promise((resolve, reject) => {
    const request = indexedDB.open(plannerReturnDatabase)
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction(plannerReturnStore, 'readwrite')
      tx.objectStore(plannerReturnStore).delete(key)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = reject
    }
    request.onerror = reject
  })
  return { zones, repo, store, controls, calls, timers, connection, erase, move: zone => { raw = zone },
    bumpCalendar: () => { calendarVersion++ },
    writes: () => calls.filter(([type]) => type === 'write'),
    external: zone => { active = primary = zone; ownerId = null; calendarVersion++; zoneVersion++ },
    replaceTrip: zone => { active = zone; ownerId = uuid; calendarVersion++; zoneVersion++ } }
}

test('read ordering treats only comparable observations as serial-ordered', () => {
  const current = { zone: 1n, calendar: 2n, projection: { profile: null, serial: 10 } }
  const reply = { zone: 1n, calendar: 2n, profile: uuid, serial: 9 }
  for (const [changes, expected] of [
    [{}, 'publish'], [{ calendar: 1n }, 'refresh'], [{ calendar: 3n }, 'publish'],
    [{ zone: 0n }, 'discard'], [{ zone: 2n, calendar: 3n }, 'publish'],
    [{ zone: 2n, calendar: 1n }, 'discard'], [{ calendar: null }, 'discard'],
    [{ profile: null, manual: true }, 'use'],
  ]) assert.equal(orderPlannerZoneRead(current, { ...reply, ...changes }), expected)
  const profiled = { ...current, projection: { profile: uuid, serial: 10 } }
  assert.equal(orderPlannerZoneRead(profiled, { ...reply, profile: null, serial: 11 }), 'use')
  assert.equal(orderPlannerZoneRead(profiled, reply), 'refresh')
  assert.equal(orderPlannerZoneRead(profiled, { ...reply, serial: 11 }), 'publish')
})

for (const first of ['manual', 'automatic']) {
  test(`concurrent zone reads: ${first} reply first`, async t => {
    for (const calendar of ['unchanged', 'both-new', 'split']) {
      for (const initiator of [true, false]) {
        for (const outcome of ['deadline', 'applied', 'unknown']) {
          await t.test(`${calendar}, initiator=${initiator}, manual=${outcome}`, async () => {
            const f = fixture({ detected: 'Asia/Tokyo' })
            const { zones, controls, calls, timers, writes, move, bumpCalendar } = f
            await zones.check()
            assert.equal(await zones.accept('temporary'), true)
            controls.blockEnd = true
            move('UTC')
            if (calendar === 'both-new') bumpCalendar()
            const seen = deferred(), release = deferred()
            controls.readReply = (snapshot, id) => {
              if (id) snapshot.initiator = initiator
              if (Boolean(id) !== (first === 'manual') || seen.held) return
              seen.held = true
              seen.resolve()
              return release.promise
            }
            const automatic = () => zones.check()
            const manual = () => zones.apply('end')
            const startManual = () => {
              controls.blockEnd = outcome !== 'applied'
              controls.dropManual = outcome === 'unknown'
              return manual()
            }
            const delayed = first === 'manual' ? automatic() : startManual()
            await seen.promise
            controls.blockEnd = true
            if (calendar === 'split') bumpCalendar()
            await (first === 'manual' ? startManual() : automatic())
            if (first === 'automatic') controls.blockEnd = outcome !== 'applied'
            const beforeRelease = calls.length
            release.resolve()
            await delayed
            const version = calendar === 'unchanged' ? '1' : '2'
            const end = writes().filter(row => row[1] === 'end')
            assert.deepEqual(end.map(row => row.slice(4)), [[version, '1']])
            const auto = () => writes().filter(row => row[1] === 'auto_end').map(row => row.slice(4))
            const autoExpected = initiator && (outcome !== 'applied' || first === 'automatic')
            assert.deepEqual(auto(), autoExpected ? [[version, '1']] : [])
            if (calendar === 'split' && !(first === 'manual' && outcome === 'applied')) {
              assert.equal(calls.slice(beforeRelease).filter(row =>
                row[0] === 'read' && Boolean(row[2]) === (first === 'manual')).length,
              first === 'automatic' && outcome !== 'deadline' ? 2 : 1)
            }
            if (outcome === 'applied' || !initiator) {
              assert.equal(timers.size, 0)
              return
            }
            assert.equal(timers.size, 1)
            assert.match(zones.notice.value, /відкладено/)
            const [timer] = timers.values()
            assert.equal(timer.delay, 10050)
            controls.blockEnd = false
            timer.callback()
            // Context joins the timer's flight; it cannot start a second check.
            await zones.check()
            assert.deepEqual(auto(), [[version, '1'], [version, '1']])
            assert.equal(zones.state.value.temporary, null)
            assert.equal(timers.size, 0)
          })
        }
      }
    }
  })
}

test('calendar changes while an automatic reservation is in flight', async t => {
  for (const change of ['calendar', 'calendar-twice', 'trip']) {
    for (const stage of ['admission', 'commit']) {
      await t.test(`${change} during ${stage}`, async () => {
        const admission = {}
        const { zones, controls, calls, writes, move, bumpCalendar, replaceTrip, timers, connection } =
          fixture({ detected: 'Asia/Tokyo', blockAdmission: admission })
        await zones.check()
        await zones.accept('temporary')
        move('UTC')
        controls.blockEnd = true
        const seen = deferred(), release = deferred()
        if (stage === 'admission') {
          let held = false
          Object.defineProperty(admission, 'wait', { get() {
            if (held) return undefined
            held = true
            seen.resolve()
            return release.promise
          } })
        } else {
          controls.afterTransaction = row => {
            if (!row?.reserved) return
            seen.resolve()
            return release.promise
          }
        }
        const automatic = zones.check()
        await seen.promise
        if (change === 'trip') replaceTrip('Pacific/Honolulu')
        else bumpCalendar()
        const beforeManual = calls.length
        assert.equal(await zones.apply('end'), false)
        const manualWrites = change === 'trip' ? [] : [['end', '2', '1']]
        assert.deepEqual(writes().slice(1).map(row => [row[1], ...row.slice(4)]), manualWrites)
        if (change === 'calendar-twice') {
          let hold = true
          controls.readReply = async (_snapshot, id) => {
            if (!id || !hold) return
            hold = false
            bumpCalendar()
            await zones.apply('end')
          }
        }
        if (change === 'trip') {
          // The ordinary demand is now handled on the new scope before any
          // old admission/commit response. A read is not authority to write.
          await automatic
          assert.deepEqual(calls.slice(beforeManual), [['read', 'UTC', null], ['read', 'UTC', uuid]])
        }
        const beforeRelease = calls.length
        release.resolve()
        await automatic
        assert.equal(calls.slice(beforeRelease).filter(row => row[0] === 'read' && row[2]).length,
          change === 'trip' ? 0 : 1)
        assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row.slice(4)),
          change === 'calendar' ? [['2', '1']] : [])
        const row = await connection().transact(account, value => ({ value }))
        assert.equal(row.status, change === 'calendar' ? 'deferred'
          : change === 'trip' && stage === 'commit' ? 'sent' : 'armed')
        assert.equal(timers.size, change === 'calendar' ? 1 : 0)
        if (change === 'calendar-twice') {
          controls.blockEnd = false
          await zones.check()
          assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row.slice(4)), [['3', '1']])
        }
      })
    }
  }
})

test('pre-handoff clarification failure can restore only its exact prior proof', async t => {
  for (const scenario of ['armed', 'deferred', 'overlapping-event', 'other-tab', 'newer-claim',
    'lost-proof', 'changed-profile', 'abort', 'manual-during-release']) {
    await t.test(scenario, async () => {
      const f = fixture({ detected: 'Asia/Tokyo' })
      const { zones, controls, move, bumpCalendar, writes, connection, repo, timers } = f
      await zones.check()
      await zones.accept('temporary')
      move('UTC')
      const count = () => writes().filter(row => row[1] === 'auto_end').length
      const db = connection()
      const row = () => db.transact(account, value => ({ value }))
      if (scenario === 'deferred') {
        controls.blockEnd = true
        await zones.check()
        controls.blockEnd = false
      }
      const prior = await row(), initialCount = count()
      const committed = deferred(), delivery = deferred()
      controls.afterTransaction = value => {
        if (value?.reserved) { committed.resolve(value.reserved); return delivery.promise }
      }
      const original = scenario === 'deferred' ? [...timers.values()][0].callback() : zones.check()
      const claim = await committed.promise
      assert.deepEqual(await row(), claim)
      controls.blockEnd = true
      bumpCalendar()
      assert.equal(await zones.apply('end'), false)
      const readFailed = deferred(), finishRead = deferred()
      controls.readReply = async (_snapshot, id) => {
        if (!id) return
        controls.readReply = null
        readFailed.resolve()
        await finishRead.promise
        throw Error('clarification network failure')
      }
      delivery.resolve()
      await readFailed.promise
      assert.equal(count(), initialCount)
      const releaseEntered = deferred(), allowRelease = deferred()
      if (['newer-claim', 'lost-proof', 'changed-profile', 'manual-during-release'].includes(scenario)) {
        controls.beforeTransaction = () => {
          releaseEntered.resolve()
          return allowRelease.promise
        }
      }
      if (scenario === 'abort') controls.transactionDecision = (_saved, next) => {
        if (next?.status === 'armed') throw Error('Abort release')
      }
      if (scenario === 'other-tab') controls.afterTransaction = value => {
        if (value?.status === 'armed') { releaseEntered.resolve(); return allowRelease.promise }
      }
      if (scenario === 'overlapping-event') void zones.check()
      finishRead.resolve()
      let newer
      if (scenario === 'newer-claim') {
        await releaseEntered.promise
        newer = { ...claim, attempt: globalThis.crypto.randomUUID() }
        await db.transact(account, () => ({ next: newer }))
      }
      if (scenario === 'lost-proof' || scenario === 'changed-profile') {
        await releaseEntered.promise
        await f.erase(scenario === 'lost-proof' ? account : plannerProfileKey)
      }
      controls.blockEnd = false
      if (scenario === 'manual-during-release') {
        await releaseEntered.promise
        assert.equal(await zones.apply('end'), true)
        assert.equal(zones.state.value.temporary, null)
      }
      if (scenario === 'other-tab') {
        await releaseEntered.promise
        assert.deepEqual(await row(), prior)
        const other = createPlannerTimeZone({ detect: () => 'UTC', coordination: connection() })
        other.changeContext(account, repo)
        assert.equal(await other.check(), true)
      }
      allowRelease.resolve()
      await original
      controls.transactionDecision = null
      if (scenario === 'overlapping-event') {
        await zones.check() // joins the queued event's recheck
        assert.equal(count(), initialCount + 1)
      } else if (['armed', 'deferred'].includes(scenario)) {
        assert.deepEqual(await row(), prior)
        assert.equal(count(), initialCount, 'no synthetic retry on release')
        if (scenario === 'deferred') assert.equal(timers.size, 0, 'do not rearm an expired retry timer')
        await zones.check()
        assert.equal(count(), initialCount + 1)
        assert.notEqual((await row()).attempt, claim.attempt)
      } else if (scenario === 'other-tab') {
        assert.equal(count(), initialCount + 1, 'only the other tab dispatched')
        assert.notEqual((await row()).attempt, claim.attempt)
      } else {
        const expected = scenario === 'lost-proof' ? undefined : newer ?? claim
        assert.deepEqual(await row(), expected)
        await zones.check()
        assert.equal(count(), initialCount)
      }
    })
  }
})

test('a synchronous failure at transport handoff never releases the reservation', async () => {
  const f = fixture({ detected: 'Asia/Tokyo' })
  const { zones, repo, move, connection } = f
  let handoffs = 0
  zones.changeContext(account, {
    ...repo,
    changeAccountZone(...args) {
      if (args[0] !== 'auto_end') return repo.changeAccountZone(...args)
      handoffs++
      throw Error('handoff outcome not known')
    },
  })
  await zones.check()
  await zones.accept('temporary')
  move('UTC')
  await zones.check()
  const db = connection()
  const row = () => db.transact(account, value => ({ value }))
  const sent = await row()
  assert.equal(sent.status, 'sent')
  await zones.check()
  const other = createPlannerTimeZone({ detect: () => 'UTC', coordination: connection() })
  other.changeContext(account, repo)
  await other.check()
  assert.equal(handoffs, 1)
  assert.equal(f.writes().filter(row => row[1] === 'auto_end').length, 0)
  assert.deepEqual(await row(), sent)
})

test('pending general events survive every pre-handoff stage and coalesce', async t => {
  for (const stage of ['initial-read', 'reservation', 'clarification', 'release', 'no-event', 'release-abort']) {
    await t.test(stage, async () => {
      const { zones, controls, move, bumpCalendar, calls, writes, connection } = fixture({ detected: 'Asia/Tokyo' })
      await zones.check()
      await zones.accept('temporary')
      move('UTC')
      const commit = deferred(), allowCommit = deferred(), initial = deferred(), allowInitial = deferred()
      const clarify = deferred(), failRead = deferred(), released = deferred(), allowRelease = deferred()
      const db = connection(), start = calls.length
      const row = () => db.transact(account, proof => ({ value: proof }))
      const prior = await row()
      controls.readReply = async (_snapshot, id) => {
        if (!id) return
        initial.resolve()
        await allowInitial.promise
      }
      controls.afterTransaction = async value => {
        if (value?.reserved) { commit.resolve(); await allowCommit.promise }
        if (value?.status === 'armed') { released.resolve(); await allowRelease.promise }
      }
      if (stage === 'release-abort') controls.transactionDecision = (_saved, next) => {
        if (next?.status === 'armed') throw Error('abort')
      }
      let events = []
      const emit = () => {
        events = [zones.check(), zones.check(), zones.check()]
        assert.ok(events.every(event => event === events[0]), 'coalescing also shares one completion promise')
      }
      const original = zones.check()
      await initial.promise
      if (stage === 'initial-read') emit()
      allowInitial.resolve()
      await commit.promise
      if (stage === 'reservation') emit()
      controls.blockEnd = true
      bumpCalendar()
      await zones.apply('end')
      controls.readReply = async (_snapshot, id) => {
        if (!id) return
        controls.readReply = null
        clarify.resolve()
        await failRead.promise
        throw Error('read, not mutation, failed')
      }
      allowCommit.resolve()
      await clarify.promise
      if (stage === 'clarification' || stage === 'release-abort') emit()
      failRead.resolve()
      if (stage !== 'release-abort') {
        await released.promise
        assert.deepEqual(await row(), prior)
        if (stage === 'release') emit()
      }
      controls.blockEnd = false
      allowRelease.resolve()
      await original
      await Promise.all(events)
      const expectedAuto = !['no-event', 'release-abort'].includes(stage)
      assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row.slice(4)),
        expectedAuto ? [['2', '1']] : [])
      assert.equal(calls.slice(start).filter(row => row[0] === 'read').length,
        expectedAuto ? 5 : stage === 'release-abort' ? 4 : 3)
      if (!expectedAuto) assert.equal((await row()).status, stage === 'release-abort' ? 'sent' : 'armed')
    })
  }
})

test('a queued general event uses durable state after release, not an inherited quarantine', async t => {
  for (const kind of ['replacement-deferred', 'restored-without-receipt', 'still-sent', 'not-owned']) {
    await t.test(kind, async () => {
      const f = fixture({ detected: 'Asia/Tokyo' })
      const { zones: a, controls, move, bumpCalendar, calls, writes, connection, repo, timers } = f
      const db = connection(), row = () => db.transact(account, value => ({ value }))
      const autos = () => writes().filter(item => item[1] === 'auto_end')
      await a.check()
      await a.accept('temporary')
      const armed = await row()
      move('UTC')
      const committed = deferred(), resume = deferred(), releasing = deferred(), finish = deferred()
      controls.afterTransaction = async value => {
        if (value?.reserved) { committed.resolve(value.reserved); await resume.promise }
        if (value?.status === 'armed' && kind !== 'not-owned') {
          releasing.resolve()
          await finish.promise
          throw Error('rollback completion not received')
        }
      }
      const old = a.check()
      const claim = await committed.promise
      controls.blockEnd = true
      bumpCalendar()
      await a.apply('end')
      controls.readReply = (_snapshot, id) => {
        if (!id) return
        controls.readReply = null
        throw Error('clarification failed before HTTP')
      }
      if (['still-sent', 'not-owned'].includes(kind)) {
        controls.beforeTransaction = () => { releasing.resolve(); return finish.promise }
      }
      resume.resolve()
      await releasing.promise
      if (kind === 'still-sent') {
        controls.transactionDecision = (_saved, next) => { if (next?.status === 'armed') throw Error('rollback aborted') }
      }
      if (kind === 'not-owned') {
        // The stale release sees another row and commits no write, without timing out.
        await db.transact(account, () => ({ next: armed }))
      }
      let proof
      if (kind === 'replacement-deferred') {
        let raw = 'Pacific/Honolulu'
        const b = createPlannerTimeZone({ detect: () => raw, coordination: connection(),
          setTimer: () => 1, clearTimer() {} })
        b.changeContext(account, repo)
        await b.check()
        assert.equal(await b.accept('temporary'), true)
        raw = 'UTC'
        await b.check()
        proof = await row()
        assert.deepEqual([proof.version, proof.status], ['2', 'deferred'])
        b.changeContext()
      }
      const start = calls.length, before = autos().length
      const event = a.check()
      assert.notEqual(event, old)
      assert.equal(a.check(), event)
      if (!proof) controls.blockEnd = false
      finish.resolve()
      assert.equal(await old, false)
      if (proof) {
        assert.equal(await event, false)
        assert.equal(autos().length, before)
        assert.deepEqual(await row(), proof)
        assert.equal(timers.size, 1)
        assert.match(a.notice.value, /відкладено/)
        assert.equal(calls.slice(start).filter(item => item[0] === 'read').length, 1)
        controls.blockEnd = false
        controls.now = proof.until
        await [...timers.values()][0].callback()
        assert.deepEqual(autos().slice(before).map(item => item.slice(4)), [['3', '2']])
        assert.notEqual((await row()).attempt, proof.attempt)
      } else if (kind === 'still-sent') {
        assert.equal(await event, false)
        assert.deepEqual(await row(), claim)
        assert.equal(autos().length, before)
        assert.equal(timers.size, 0)
        assert.match(a.error.value, /Автоматичне повернення/)
      } else {
        assert.equal(await event, true)
        assert.deepEqual(autos().slice(before).map(item => item.slice(4)), [['2', '1']])
        assert.notEqual((await row()).attempt, claim.attempt)
        assert.equal(a.state.value.temporary, null)
      }
    })
  }
})

test('an old deferred timer never consumes the ordinary event of a releasing tab', async t => {
  for (const order of ['timer-first', 'general-first', 'interleaved', 'timer-only']) {
    await t.test(order, async () => {
      const { zones: a, controls, calls, writes, timers, move, connection, repo, bumpCalendar } =
        fixture({ detected: 'Asia/Tokyo' })
      await a.check()
      await a.accept('temporary')
      move('UTC')
      controls.blockEnd = true
      await a.check()
      const [stale] = timers.values()
      const db = connection()
      const row = () => db.transact(account, proof => ({ value: proof }))
      const old = await row()
      controls.now = '2026-06-29T12:00:11Z'
      controls.cutoff = '2026-06-29T12:00:20Z'
      bumpCalendar()
      const b = createPlannerTimeZone({ detect: () => 'UTC', coordination: connection(), setTimer: () => 1, clearTimer() {} })
      b.changeContext(account, repo)
      await b.check()
      const newer = await row()
      assert.equal(newer.status, 'deferred')
      assert.notEqual(newer.attempt, old.attempt)

      const committed = deferred(), deliver = deferred(), released = deferred(), finish = deferred()
      controls.now = '2026-06-29T12:00:21Z'
      controls.afterTransaction = async value => {
        if (value?.reserved) { committed.resolve(); await deliver.promise }
        if (value?.status === 'deferred') { released.resolve(); await finish.promise }
      }
      const start = calls.length
      const active = a.check()
      await committed.promise
      bumpCalendar()
      await a.apply('end')
      controls.readReply = (_snap, id) => {
        if (!id) return
        controls.readReply = null
        throw Error('clarification failure')
      }
      deliver.resolve()
      await released.promise
      assert.deepEqual(await row(), newer)
      const events = []
      if (order === 'general-first' || order === 'interleaved') events.push(a.check())
      events.push(stale.callback())
      if (order === 'interleaved') events.push(stale.callback(), a.check(), a.check())
      if (order === 'timer-first') events.push(a.check())
      controls.blockEnd = false
      finish.resolve()
      await active
      await Promise.all(events)
      const auto = writes().filter(row => row[1] === 'auto_end').map(row => row.slice(4))
      assert.deepEqual(auto, order === 'timer-only' ? [['1', '1'], ['2', '1']]
        : [['1', '1'], ['2', '1'], ['3', '1']])
      assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, order === 'timer-only' ? 4 : 5)
      if (order === 'timer-only') assert.deepEqual(await row(), newer)
    })
  }
})

test('an obsolete timer cannot clear a newer plan or its notice', async t => {
  for (const scenario of ['queued-D1', 'late-D1', 'D1-D2-D3', 'same-UUID', 'manual-refused', 'manual-applied', 'unknown']) {
    await t.test(scenario, async () => {
      const f = fixture({ detected: 'Asia/Tokyo' })
      const { zones: a, controls, calls, writes, timers, move, connection, repo, bumpCalendar } = f
      const db = connection()
      const row = () => db.transact(account, proof => ({ value: proof }))
      await a.check()
      await a.accept('temporary')
      move('UTC')
      controls.blockEnd = true
      await a.check()
      const old = await row(), [timerD1] = timers.values()
      assert.match(a.notice.value, /відкладено/)
      const b = createPlannerTimeZone({ detect: () => 'UTC', coordination: connection(), setTimer: () => 1, clearTimer() {} })
      b.changeContext(account, repo)
      bumpCalendar()
      let expected = old
      if (scenario !== 'same-UUID') {
        controls.now = '2026-06-29T12:00:11Z'
        controls.cutoff = '2026-06-29T12:00:30Z'
        await b.check()
        expected = await row()
        assert.notEqual(expected.attempt, old.attempt)
      }
      const savedNotice = a.notice.value, before = calls.length
      const snapshot = deferred(), reply = deferred()
      controls.readReply = (_snap, id) => {
        if (!id) return
        controls.readReply = null
        snapshot.resolve()
        return reply.promise
      }
      const foreground = a.check()
      await snapshot.promise
      const queued = ['queued-D1', 'same-UUID'].includes(scenario) ? timerD1.callback() : undefined
      reply.resolve()
      await foreground
      await queued
      const [timerD2] = timers.values()
      assert.ok(timerD2)
      assert.notEqual(timerD2, timerD1)
      assert.equal(timers.size, 1)
      await timerD1.callback() // an already-delivered or canceled callback runs late
      assert.deepEqual([...timers.values()], [timerD2])
      assert.equal(a.notice.value, savedNotice)
      assert.deepEqual(await row(), expected)
      assert.deepEqual(calls.slice(before).map(row => row[0]), ['read'], 'no request from the superseded token')
      let timer = timerD2
      if (scenario === 'D1-D2-D3') {
        bumpCalendar()
        controls.now = '2026-06-29T12:00:31Z'
        controls.cutoff = '2026-06-29T12:00:50Z'
        await b.check()
        const third = await row()
        assert.notEqual(third.attempt, expected.attempt)
        expected = third
        await a.check()
        timer = timers.values().next().value
        const start = calls.length
        await timerD2.callback()
        await timerD1.callback()
        assert.equal(calls.length, start)
        assert.deepEqual([...timers.values()], [timer])
        assert.equal(a.notice.value, savedNotice)
      }
      if (scenario.startsWith('manual-')) {
        controls.blockEnd = scenario === 'manual-refused'
        assert.equal(await a.apply('end'), !controls.blockEnd)
        assert.equal(timers.size, controls.blockEnd ? 1 : 0)
        assert.equal(a.notice.value, controls.blockEnd ? savedNotice : '')
        if (!controls.blockEnd) {
          const start = calls.length
          await timer.callback()
          assert.equal(calls.length, start)
          return
        }
      }
      controls.blockEnd = false
      controls.now = '2026-06-29T12:01:00Z'
      controls.dropEnd = scenario === 'unknown'
      const originalWrites = writes().length, readStart = calls.length
      await timer.callback()
      assert.deepEqual(writes().slice(originalWrites).map(row => row[1]), ['auto_end'])
      assert.equal(calls.slice(readStart).filter(row => row[0] === 'read').length, 2)
      assert.notEqual((await row()).attempt, expected.attempt)
      assert.equal(timers.size, 0)
      assert.equal(a.notice.value, '')
      if (controls.dropEnd) {
        assert.equal((await row()).status, 'sent')
        await timer.callback()
        await a.check()
        assert.equal(writes().length, originalWrites + 1)
      } else assert.equal(a.state.value.temporary, null)
    })
  }
})

test('timer reconciliation follows current proof without borrowing mutation permission', async t => {
  for (const scenario of ['replacement-future', 'replacement-due', 'replacement-during-read', 'same-UUID-new-cutoff']) {
    await t.test(scenario, async () => {
      const { zones: a, controls, calls, writes, timers, move, connection, repo, bumpCalendar } =
        fixture({ detected: 'Asia/Tokyo' })
      await a.check()
      await a.accept('temporary')
      move('UTC')
      controls.blockEnd = true
      await a.check()
      const db = connection()
      const row = () => db.transact(account, proof => ({ value: proof }))
      const d1 = await row(), [wakeD1] = timers.values()
      const b = createPlannerTimeZone({ detect: () => 'UTC', coordination: connection(), setTimer: () => 1, clearTimer() {} })
      b.changeContext(account, repo)
      bumpCalendar()
      controls.now = '2026-06-29T12:00:11Z'
      controls.cutoff = '2026-06-29T12:00:30Z'
      if (scenario === 'same-UUID-new-cutoff') {
        await db.transact(account, saved => ({ next: { ...saved, until: controls.cutoff } }))
      } else await b.check()
      const d2 = await row()
      let expected = d2
      if (scenario === 'replacement-due') {
        controls.now = '2026-06-29T12:00:30Z'
        controls.blockEnd = false
      }
      const start = calls.length
      const mutations = () => writes().filter(row => row[1] === 'auto_end')
      let before = mutations().length
      if (scenario === 'replacement-during-read') {
        const seen = deferred(), release = deferred()
        controls.readReply = (_snapshot, id) => {
          if (!id) return
          controls.readReply = null
          seen.resolve()
          return release.promise
        }
        const running = wakeD1.callback()
        await seen.promise
        bumpCalendar()
        controls.now = '2026-06-29T12:00:31Z'
        controls.cutoff = '2026-06-29T12:00:50Z'
        await b.check()
        expected = await row()
        assert.notEqual(expected.attempt, d2.attempt)
        before++
        b.changeContext()
        release.resolve()
        await running
      } else {
        b.changeContext()
        await wakeD1.callback()
      }
      assert.deepEqual(await row(), expected)
      assert.equal(expected.attempt === d1.attempt, scenario === 'same-UUID-new-cutoff')
      assert.equal(mutations().length, before)
      assert.equal(timers.size, 1)
      assert.match(a.notice.value, /відкладено/)
      const [next] = timers.values()
      assert.equal(next.delay, scenario === 'replacement-due' ? 100
        : scenario === 'replacement-during-read' ? 39050 : 19050)
      await wakeD1.callback()
      assert.deepEqual([...timers.values()], [next])
      const priorReads = calls.slice(start).filter(row => row[0] === 'read').length
      assert.equal(priorReads, scenario === 'replacement-during-read' ? 2 : 1)
      controls.blockEnd = false
      controls.now = expected.until
      await next.callback()
      assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, priorReads + 2)
      assert.equal(mutations().length, before + 1)
      assert.deepEqual(mutations().at(-1).slice(4), [scenario === 'replacement-during-read' ? '3' : '2', '1'])
      assert.equal(a.state.value.temporary, null)
      assert.equal(timers.size, 0)
      assert.equal(a.notice.value, '')
    })
  }
})

test('deferred timers use authoritative time and stop without confirmed progress', async t => {
  for (const scenario of ['early-exact', 'early-late', 'non-advancing', 'invalid-time', 'invalid-cutoff',
    'lost-proof', 'lost-profile', 'mode-changed', 'hidden-reading', 'unknown-write']) {
    await t.test(scenario, async () => {
      const f = fixture({ detected: 'Asia/Tokyo' })
      const { zones, controls, calls, writes, timers, move, connection } = f
      await zones.check()
      await zones.accept('temporary')
      move('UTC')
      controls.blockEnd = true
      await zones.check()
      const db = connection()
      const row = () => db.transact(account, proof => ({ value: proof }))
      const prior = await row(), [first] = timers.values()
      const start = calls.length
      const mutationCount = () => writes().filter(row => row[1] === 'auto_end').length
      controls.now = '2026-06-29T12:00:09.950Z'
      if (scenario === 'invalid-time') controls.now = 'invalid'
      if (scenario === 'invalid-cutoff') await db.transact(account, saved => ({ next: { ...saved, until: null } }))
      if (scenario === 'lost-proof' || scenario === 'lost-profile')
        await f.erase(scenario === 'lost-proof' ? account : plannerProfileKey)
      if (scenario === 'mode-changed') f.replaceTrip('Pacific/Honolulu')
      if (scenario === 'hidden-reading') {
        const seen = deferred(), release = deferred()
        controls.readReply = (_snapshot, id) => {
          if (!id) return
          controls.readReply = null
          seen.resolve()
          return release.promise
        }
        const reading = first.callback()
        await seen.promise
        zones.pauseRetry()
        release.resolve()
        await reading
      } else await first.callback()
      assert.equal(mutationCount(), 1)
      assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, 1)
      if (['invalid-time', 'invalid-cutoff', 'lost-proof', 'lost-profile', 'mode-changed', 'hidden-reading'].includes(scenario)) {
        assert.equal(timers.size, 0)
        const retained = ['invalid-time', 'invalid-cutoff', 'lost-profile', 'hidden-reading'].includes(scenario)
        assert.equal(Boolean(zones.notice.value), retained)
        if (scenario === 'lost-profile') {
          assert.match(zones.notice.value, /ідентифікатор цього профілю браузера відсутній/)
          assert.doesNotMatch(zones.notice.value, /перевірить знову автоматично/)
          assert.deepEqual(await row(), prior)
        }
        await first.callback()
        assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, 1)
        if (scenario === 'hidden-reading') {
          await zones.check()
          assert.equal(timers.size, 1)
          assert.notEqual(timers.values().next().value, first)
          assert.deepEqual(await row(), prior)
        }
        return
      }
      const [second] = timers.values()
      assert.equal(second.delay, 100)
      assert.notEqual(second, first)
      assert.deepEqual(await row(), prior)
      assert.match(zones.notice.value, /відкладено/)
      if (scenario !== 'non-advancing') controls.now = '2026-06-29T12:00:09.990Z'
      await second.callback()
      const [third] = timers.values()
      assert.equal(third.delay, 100)
      assert.equal(mutationCount(), 1)
      assert.deepEqual(await row(), prior)
      controls.blockEnd = false
      if (scenario === 'non-advancing') {
        controls.now = '2026-06-29T12:00:09.850Z'
        await third.callback()
        assert.equal(timers.size, 0)
        assert.equal(mutationCount(), 1)
        assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, 3)
        assert.match(zones.notice.value, /відкладено/)
        return
      }
      controls.now = scenario === 'early-exact' ? prior.until : '2026-06-29T12:00:12Z'
      controls.dropEnd = scenario === 'unknown-write'
      await third.callback()
      assert.equal(mutationCount(), 2)
      assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, 4)
      assert.equal(timers.size, 0)
      assert.equal(zones.notice.value, '')
      if (controls.dropEnd) {
        const sent = await row()
        assert.equal(sent.status, 'sent')
        await zones.check()
        assert.equal(mutationCount(), 2)
        assert.deepEqual(await row(), sent)
      } else assert.equal(zones.state.value.temporary, null)
    })
  }
})

test('calendar refresh before the restored cutoff replans only after confirmed restore', async t => {
  for (const lost of [false, true]) {
    await t.test(lost ? 'lost rollback notification' : 'confirmed rollback', async () => {
      const { zones, controls, timers, move, bumpCalendar, writes, connection } = fixture({ detected: 'Asia/Tokyo' })
      await zones.check()
      await zones.accept('temporary')
      move('UTC')
      controls.blockEnd = true
      await zones.check()
      const db = connection(), row = () => db.transact(account, proof => ({ value: proof }))
      const prior = await row(), [timer] = timers.values()
      const reserved = deferred(), commit = deferred()
      controls.afterTransaction = value => {
        if (value?.reserved) { reserved.resolve(); return commit.promise }
        if (lost && value?.status === 'deferred') {
          controls.afterTransaction = null
          throw Error('the restored cutoff was not acknowledged')
        }
      }
      controls.now = prior.until
      const firing = timer.callback()
      await reserved.promise
      assert.equal((await row()).status, 'sent')
      bumpCalendar()
      controls.now = '2026-06-29T12:00:09.950Z'
      await zones.apply('end')
      commit.resolve()
      await firing
      assert.deepEqual(await row(), prior)
      assert.equal(writes().filter(row => row[1] === 'auto_end').length, 1)
      if (lost) {
        assert.equal(timers.size, 0, 'the old timer owner cannot infer a confirmed restore')
        assert.match(zones.error.value, /не вдалося скористатися сховищем/)
        await zones.check()
      }
      const [next] = timers.values()
      assert.equal(next.delay, 100)
      controls.now = prior.until
      controls.blockEnd = false
      await next.callback()
      assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row.slice(4)), [['1', '1'], ['2', '1']])
    })
  }
})

test('a definitive deadline receipt does not loop on a cutoff already reported due', async () => {
  const { zones, controls, timers, move, writes, connection } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  move('UTC')
  controls.blockEnd = true
  await zones.check()
  const db = connection()
  const row = () => db.transact(account, proof => ({ value: proof }))
  const old = await row()
  controls.now = controls.cutoff = old.until
  await timers.values().next().value.callback()
  const newer = await row()
  assert.equal(newer.status, 'deferred')
  assert.notEqual(newer.attempt, old.attempt)
  assert.equal(newer.until, old.until)
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 2)
  assert.equal(timers.size, 0)
  assert.match(zones.notice.value, /відкладено/)
})

test('visibility replan and generation change revoke old local callbacks', async () => {
  const { zones, controls, calls, timers, writes, move, repo } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  move('UTC')
  controls.blockEnd = true
  await zones.check()
  const [old] = timers.values()
  zones.pauseRetry()
  assert.equal(timers.size, 0)
  assert.match(zones.notice.value, /відкладено/)
  await zones.check()
  const [replanned] = timers.values()
  assert.notEqual(replanned, old)
  const before = calls.length
  await old.callback()
  assert.equal(calls.length, before)
  assert.deepEqual([...timers.values()], [replanned])
  zones.changeContext(account, repo)
  assert.equal(zones.notice.value, '')
  assert.equal(timers.size, 0)
  await replanned.callback()
  assert.equal(calls.length, before)
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 1)
})

test('the current timer and a general event share one handoff in either order', async t => {
  for (const timerFirst of [true, false]) {
    await t.test(timerFirst ? 'timer first' : 'general first', async () => {
      const { zones, controls, calls, timers, writes, move } = fixture({ detected: 'Asia/Tokyo' })
      await zones.check()
      await zones.accept('temporary')
      move('UTC')
      controls.blockEnd = true
      await zones.check()
      const [timer] = timers.values()
      const seen = deferred(), release = deferred()
      controls.readReply = (_snapshot, id) => {
        if (!id) return
        controls.readReply = null
        seen.resolve()
        return release.promise
      }
      const start = calls.length
      const original = zones.check()
      await seen.promise
      controls.blockEnd = false
      const first = timerFirst ? timer.callback() : zones.check()
      const second = timerFirst ? zones.check() : timer.callback()
      assert.equal(first, second)
      release.resolve()
      await Promise.all([original, first, second])
      assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, 3)
      assert.equal(writes().filter(row => row[1] === 'auto_end').length, 2) // initial deadline + one applied
      assert.equal(timers.size, 0)
      assert.equal(zones.notice.value, '')
    })
  }
})

test('a real event during a drained check starts the next check, with no polling', async () => {
  const { zones, controls, calls, writes } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  const seen = [deferred(), deferred()], release = [deferred(), deferred()]
  let reads = 0
  controls.readReply = async (_snapshot, id) => {
    assert.ok(id)
    const index = reads++
    if (index < 2) { seen[index].resolve(); await release[index].promise }
  }
  const start = calls.length, initial = zones.check()
  await seen[0].promise
  const next = zones.check()
  release[0].resolve()
  await seen[1].promise
  const later = zones.check()
  release[1].resolve()
  await Promise.all([initial, next, later])
  assert.equal(calls.length - start, 3)
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 0)
})

test('events pending at an uncertain write do not authorize a second handoff', async () => {
  const { zones, controls, calls, writes, move } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  move('UTC')
  controls.dropEnd = true
  const dispatch = deferred(), response = deferred()
  controls.beforeEnd = () => { dispatch.resolve(); return response.promise }
  const start = calls.length, initial = zones.check()
  await dispatch.promise
  const next = [zones.check(), zones.check()]
  response.resolve()
  await Promise.all([initial, ...next])
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 1)
  assert.equal(calls.slice(start).filter(row => row[0] === 'read').length, 3)
})

test('general events cross modes as fresh reads, but never cross account or generation boundaries', async t => {
  for (const boundary of ['mode', 'account', 'generation']) {
    await t.test(boundary, async () => {
      const { zones, controls, calls, writes, move, replaceTrip, repo } = fixture({ detected: 'Asia/Tokyo' })
      await zones.check()
      await zones.accept('temporary')
      move('UTC')
      const seen = deferred(), release = deferred()
      controls.readReply = (_snap, id) => {
        if (!id) return
        controls.readReply = null
        seen.resolve()
        return release.promise
      }
      const initial = zones.check()
      await seen.promise
      const pending = zones.check()
      if (boundary === 'mode') {
        replaceTrip('Pacific/Honolulu')
        assert.equal(await zones.apply('end'), false)
      } else {
        zones.changeContext(boundary === 'account' ? 'account-b' : account, repo)
      }
      const before = calls.length
      release.resolve()
      await Promise.all([initial, pending])
      assert.deepEqual(calls.slice(before), boundary === 'mode' ? [['read', 'UTC', uuid]] : [])
      assert.equal(writes().filter(row => row[1] === 'auto_end').length, 0)
    })
  }
})

test('only the current executor can acknowledge a general wake', async t => {
  for (const scenario of ['detached', 'preempt', 'multiple-detach', 'armed', 'missing', 'sent',
    'read-error', 'hidden', 'generation', 'account', 'dispose']) {
    await t.test(scenario, async () => {
      const { zones: a, controls, calls, writes, move, connection, repo, timers, erase } =
        fixture({ detected: 'America/Los_Angeles' })
      const inspect = connection()
      const row = () => inspect.transact(account, value => ({ value }))
      const auto = () => writes().filter(item => item[1] === 'auto_end')
      const reads = start => calls.slice(start).filter(item => item[0] === 'read')
      function holdProfile() {
        const seen = deferred(), release = deferred()
        controls.readReply = (snapshot, id) => {
          if (!id) return
          controls.readReply = null
          seen.resolve(snapshot)
          return release.promise
        }
        return { seen: seen.promise, release }
      }
      let raw = 'Pacific/Honolulu'
      const b = createPlannerTimeZone({ detect: () => raw, coordination: connection(), setTimer: () => 1, clearTimer() {} })
      b.changeContext(account, repo)
      const activate = async destination => {
        raw = destination
        await b.check()
        assert.equal(await b.accept('temporary'), true)
        if (scenario !== 'armed' && scenario !== 'missing') {
          raw = 'UTC'
          controls.dropEnd = scenario === 'sent'
          await b.check()
          controls.dropEnd = false
        }
      }
      await a.check()
      await a.accept('temporary')
      controls.blockEnd = true
      move('UTC')
      await a.check()
      const [d1] = timers.values()
      controls.now = '2026-06-29T12:00:11Z'
      controls.cutoff = '2026-06-29T12:00:30Z'
      await activate('Pacific/Honolulu')
      const first = holdProfile()
      const d1Work = d1.callback()
      assert.equal((await first.seen).zone_version, '2')
      const promote = ['preempt', 'multiple-detach'].includes(scenario)
      if (promote) await activate('Pacific/Pago_Pago')
      if (scenario !== 'multiple-detach') b.changeContext()
      if (scenario === 'missing') await erase(account)
      let proof = await row(), previousWrites = auto().length
      let version = promote ? '3' : '2'
      assert.equal(proof?.status, scenario === 'missing' ? undefined
        : scenario === 'armed' ? 'armed' : scenario === 'sent' ? 'sent' : 'deferred')
      const general = a.check()
      const burst = a.check()
      assert.equal(general, burst)
      let acknowledged = false
      void general.then(() => { acknowledged = true })
      let obsolete = first
      if (promote) {
        obsolete = holdProfile()
        first.release.resolve()
        await d1Work
        assert.equal((await obsolete.seen).zone_version, version)
      }
      if (scenario === 'hidden') { controls.visible = false; a.pauseRetry() }
      const authChange = ['generation', 'account', 'dispose'].includes(scenario)
      const start = calls.length
      const successor = holdProfile()
      assert.equal(await a.apply('end'), false, 'manual read discovers a new trip; no manual mutation')
      if (scenario === 'hidden') {
        assert.equal(await general, false)
        assert.equal(reads(start).length, 1)
        obsolete.release.resolve()
        await d1Work
        assert.equal(timers.size, 0)
        controls.visible = true
        controls.readReply = null
        await a.check()
        assert.equal(timers.size, 1)
        return
      }
      // No detached response was released to allow this request to happen.
      assert.equal((await successor.seen).zone_version, version)
      assert.deepEqual(reads(start), [['read', 'UTC', null], ['read', 'UTC', uuid]])
      assert.equal(acknowledged, false)
      assert.equal(auto().length, previousWrites)
      if (authChange) {
        if (scenario === 'dispose') a.changeContext()
        else a.changeContext(scenario === 'account' ? 'account-b' : account, repo)
        assert.equal(await general, false)
        successor.release.resolve()
        obsolete.release.resolve()
        await d1Work
        assert.equal(reads(start).length, 2)
        assert.equal(auto().length, previousWrites)
        assert.deepEqual(await row(), proof)
        return
      }
      if (scenario === 'multiple-detach') {
        await activate('Asia/Tokyo')
        b.changeContext()
        proof = await row()
        version = '4'
        previousWrites = auto().length
        const duringTransfer = a.check()
        const next = holdProfile()
        const secondStart = calls.length
        assert.equal(await a.apply('end'), false)
        assert.equal((await next.seen).zone_version, version)
        assert.equal(acknowledged, false)
        // Either old finally must be harmless while the v4 owner is busy.
        obsolete.release.resolve()
        successor.release.resolve()
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(a.busy.value, true)
        assert.equal(acknowledged, false)
        const later = a.check()
        next.release.resolve()
        await Promise.all([general, duringTransfer, later])
        assert.equal(reads(secondStart).length, 3) // v4 manual, resumed demand, later event
      } else {
        if (scenario === 'read-error') successor.release.reject(Error('replacement read failed'))
        else {
          if (scenario === 'armed') controls.blockEnd = false
          successor.release.resolve()
        }
        await general
        assert.equal(acknowledged, true)
        obsolete.release.resolve()
        await d1Work
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(reads(start).length, scenario === 'armed' ? 3 : 2)
      }
      if (scenario === 'armed') {
        assert.deepEqual(auto().slice(previousWrites).map(item => item.slice(4)), [[version, version]])
        assert.equal(a.state.value.temporary, null)
        return
      }
      assert.equal(auto().length, previousWrites)
      assert.deepEqual(await row(), proof)
      if (['read-error', 'missing', 'sent'].includes(scenario)) {
        assert.equal(timers.size, 0)
        assert.equal(a.notice.value, '')
        return
      }
      const [timer] = timers.values()
      assert.ok(timer)
      assert.match(a.notice.value, /відкладено/)
      controls.blockEnd = false
      controls.now = proof.until
      const wake = calls.length
      await timer.callback()
      assert.equal(reads(wake).length, 2)
      assert.deepEqual(auto().slice(previousWrites).map(item => item.slice(4)), [[version, version]])
      assert.notEqual((await row()).attempt, proof.attempt)
      assert.equal(a.state.value.temporary, null)
    })
  }
})

test('a clarification that abandons the old trip preserves the ordinary demand', async () => {
  const { zones, controls, repo, connection, writes, move, bumpCalendar, calls } =
    fixture({ detected: 'America/Los_Angeles' })
  await zones.check()
  await zones.accept('temporary')
  const committed = deferred(), deliver = deferred()
  controls.afterTransaction = value => {
    if (!value?.reserved) return
    controls.afterTransaction = null
    committed.resolve()
    return deliver.promise
  }
  move('UTC')
  controls.blockEnd = true
  const work = zones.check()
  await committed.promise
  bumpCalendar()
  assert.equal(await zones.apply('end'), false)
  const b = createPlannerTimeZone({ detect: () => 'Pacific/Honolulu', coordination: connection() })
  b.changeContext(account, repo)
  await b.check()
  assert.equal(await b.accept('temporary'), true)
  b.changeContext()
  const row = () => connection().transact(account, saved => ({ value: saved }))
  const armed = await row()
  assert.deepEqual([armed.version, armed.status], ['2', 'armed'])
  assert.equal(writes().filter(item => item[1] === 'auto_end').length, 0)
  const start = calls.length
  controls.blockEnd = false
  deliver.resolve()
  await work
  assert.equal(calls.slice(start).filter(item => item[0] === 'read').length, 3)
  assert.deepEqual(writes().filter(item => item[1] === 'auto_end').map(item => item.slice(4)), [['3', '2']])
  assert.equal((await row()).status, 'sent')
  assert.equal(zones.state.value.temporary, null)
})

test('a general wake discovers independently proved travel in the same session', async t => {
  for (const scenario of ['deferred-timer', 'deferred-online', 'deferred-no-event', 'deferred-fresh',
    'armed', 'armed-fresh', 'missing', 'sent', 'foreign-profile', 'same-destination-v3',
    'generation-during-followup', 'account-during-followup']) {
    await t.test(scenario, async () => {
      const la = 'America/Los_Angeles', hawaii = 'Pacific/Honolulu'
      const f = fixture({ detected: la })
      const { zones: a, controls, connection, repo, calls, writes, timers, move } = f
      const inspect = connection()
      const row = () => inspect.transact(account, saved => ({ value: saved }))
      const auto = () => writes().filter(item => item[1] === 'auto_end')
      const countReads = start => calls.slice(start).filter(item => item[0] === 'read').length
      const at = n => `2026-06-29T12:00:${n}Z`
      await a.check()
      assert.equal(await a.accept('temporary'), true)
      controls.blockEnd = true
      move('UTC')
      await a.check()
      const d1 = await row(), [wakeD1] = timers.values()
      assert.equal(d1.status, 'deferred')
      let destination = hawaii, rawB = hawaii
      const foreign = scenario === 'foreign-profile'
      const separate = new IDBFactory()
      const b = createPlannerTimeZone({
        detect: () => rawB, setTimer: () => 1, clearTimer() {},
        coordination: foreign ? createPlannerReturnStorage({ factory: () => separate }) : connection(),
        ...(foreign && { makeId: () => '22345678-0000-4000-8000-000000000002' }),
      })
      b.changeContext(account, repo)
      await b.check()
      assert.equal(await b.accept('temporary'), true)
      assert.equal((await row()).version, foreign ? '1' : '2')
      controls.now = at('11')
      controls.cutoff = at('30')
      const future = scenario.startsWith('deferred-') || scenario === 'same-destination-v3'
      if (future || scenario === 'sent') {
        rawB = 'UTC'
        controls.dropEnd = scenario === 'sent'
        await b.check()
        controls.dropEnd = false
      }
      if (scenario === 'missing') await f.erase(account)
      if (scenario !== 'same-destination-v3') b.changeContext()
      let proof = await row()
      if (future) assert.equal(proof.status, 'deferred')
      if (scenario === 'sent') assert.equal(proof.status, 'sent')

      const fresh = scenario.endsWith('-fresh')
      const invalid = ['missing', 'sent', 'foreign-profile'].includes(scenario)
      let baseline = auto().length
      const ready = () => { controls.blockEnd = false; controls.now = controls.cutoff }
      if (!future || fresh) ready()
      const start = calls.length
      if (fresh) {
        a.changeContext()
        const tab = createPlannerTimeZone({ detect: () => 'UTC', coordination: connection() })
        tab.changeContext(account, repo)
        await tab.check()
        assert.equal(tab.state.value.temporary, null)
        assert.equal(countReads(start), 3)
        assert.deepEqual(auto().slice(baseline).map(item => item.slice(4)), [['2', '2']])
        assert.notEqual((await row()).attempt, proof.attempt)
        return
      }

      const seen = deferred(), release = deferred(), followupRead = deferred(), followupReply = deferred()
      const changeAuth = scenario.endsWith('-during-followup')
      let profiled = 0
      controls.readReply = async (snapshot, id) => {
        if (id && ++profiled === 1) { seen.resolve(snapshot); await release.promise }
        else if (id && changeAuth) { followupRead.resolve(); await followupReply.promise }
      }
      const old = wakeD1.callback()
      assert.equal((await seen.promise).zone_version, '2')
      const noEvent = scenario === 'deferred-no-event'
      const pending = noEvent ? [] : [a.check(), a.check()]
      if (!noEvent) assert.equal(pending[0], pending[1])
      if (scenario === 'same-destination-v3') {
        controls.readReply = null
        rawB = destination = la
        await b.check()
        assert.equal(await b.accept('temporary'), true)
        rawB = 'UTC'
        await b.check()
        b.changeContext()
        proof = await row()
        assert.equal(proof.version, '3')
        assert.equal(proof.status, 'deferred')
        baseline = auto().length
      }
      const duringOldRead = calls.length
      release.resolve()
      await old
      if (changeAuth) {
        await followupRead.promise
        a.changeContext(scenario.startsWith('account') ? 'account-b' : account, repo)
        followupReply.resolve()
        await Promise.all(pending)
        assert.equal(countReads(duringOldRead), 1)
        assert.equal(auto().length, baseline)
        assert.deepEqual(await row(), proof)
        assert.equal(timers.size, 0)
        return
      }
      await Promise.all(pending)
      assert.equal(countReads(duringOldRead), noEvent ? 0 : scenario === 'armed' ? 2 : 1)
      if (scenario === 'armed') {
        assert.equal(a.state.value.temporary, null)
        assert.deepEqual(auto().slice(baseline).map(item => item.slice(4)), [['2', '2']])
        return
      }
      assert.equal(a.state.value.temporary, destination)
      assert.equal(auto().length, baseline, 'old timer cannot reserve a new trip')
      assert.deepEqual(await row(), proof)
      if (invalid) {
        assert.equal(timers.size, 0)
        assert.equal(a.notice.value, '')
        await a.check()
        assert.equal(auto().length, baseline)
        assert.deepEqual(await row(), proof)
        return
      }
      assert.equal(timers.size, noEvent ? 0 : 1)
      assert.equal(Boolean(a.notice.value), !noEvent)
      const readsBefore = calls.length
      await wakeD1.callback()
      assert.equal(calls.length, readsBefore)
      ready()
      if (scenario === 'deferred-online' || noEvent) await a.check()
      else await timers.values().next().value.callback()
      assert.equal(countReads(readsBefore), 2)
      assert.deepEqual(auto().slice(baseline).map(item => item.slice(4)), [[proof.version, proof.version]])
      assert.equal(a.state.value.temporary, null)
      assert.notEqual((await row()).attempt, proof.attempt)
      assert.equal(timers.size, 0)
    })
  }
})

test('new UTC is installed once; login and foreground bursts share one check; aliases do not prompt', async () => {
  const { zones, calls, writes } = fixture({ primary: null, detected: 'UTC' })
  await Promise.all([zones.check(), zones.check(), zones.check()])
  assert.equal(writes().length, 1)
  assert.deepEqual(writes()[0].slice(1), ['initialize', 'UTC', null, '0', '0'])
  assert.equal(zones.state.value.primary, 'UTC')
  const count = calls.length
  await Promise.all([zones.check(), zones.check()])
  assert.equal(calls.length, count + 1)
  assert.equal(zones.offer.value, null)
})

test('keep is persisted per account, canonical zone and zone revision; another detected zone still prompts', async () => {
  const { zones, move, repo, external, writes } = fixture({ detected: 'US/Eastern' })
  await zones.check()
  assert.equal(zones.offer.value.key, 'America/New_York')
  zones.keep()
  zones.changeContext(account, repo)
  move('America/New_York')
  await zones.check()
  assert.equal(zones.offer.value, null)
  move('Asia/Tokyo')
  await zones.check()
  assert.equal(zones.offer.value.raw, 'Asia/Tokyo')
  zones.keep()
  move('US/Eastern')
  await zones.check()
  assert.equal(zones.offer.value, null)
  assert.equal(writes().length, 0)
  zones.changeContext('other-account', repo)
  await zones.check()
  assert.equal(zones.offer.value.key, 'America/New_York')
  zones.changeContext(account, repo)
  external('Europe/Kyiv')
  await zones.check()
  assert.equal(zones.offer.value.key, 'America/New_York')
})

test('multiple travel zones, other browser at home, deferred automatic return, and fresh revision', async () => {
  const { zones, move, repo, controls, connection, writes } = fixture({ detected: 'America/New_York' })
  await zones.check()
  await zones.accept('temporary')
  assert.equal(await connection().profile(), uuid)
  move('Asia/Tokyo')
  await zones.check()
  await zones.accept('temporary')
  const other = createPlannerTimeZone({ detect: () => 'UTC', storage: deviceStore })
  other.changeContext(account, repo)
  await other.check()
  assert.equal(other.state.value.active, 'Asia/Tokyo')
  assert.equal(other.offer.value.atPrimary, true)
  assert.equal(writes().length, 2)
  assert.equal(await other.accept('temporary'), false)
  controls.blockEnd = true
  move('UTC')
  await zones.check()
  const notice = zones.notice.value
  assert.match(notice, /ще відкритий тиждень/)
  assert.equal(zones.state.value.active, 'Asia/Tokyo')
  await zones.check()
  assert.equal(zones.notice.value, notice)
  move('Europe/Kyiv')
  await zones.check()
  assert.equal(zones.notice.value, '')
  assert.equal(zones.offer.value.raw, 'Europe/Kyiv')
  controls.blockEnd = false
  move('UTC')
  await zones.check()
  assert.equal(zones.state.value.active, 'UTC')
  assert.equal(zones.state.value.temporary, null)
  assert.deepEqual(writes().at(-1).slice(1), ['auto_end', 'UTC', uuid, '2', '2'])
})

test('lost local ID requires manual end and blocked storage does not admit a temporary change', async () => {
  const { zones, move, erase, writes, repo } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  await erase(plannerProfileKey)
  move('UTC')
  await zones.check()
  assert.equal(writes().length, 1)
  assert.equal(zones.state.value.temporary, 'Asia/Tokyo')
  assert.match(zones.error.value, /ідентифікатор цього профілю/)
  await zones.apply('end')
  assert.equal(zones.state.value.temporary, null)
  const blocked = createPlannerTimeZone({ detect: () => 'Asia/Tokyo',
    coordination: { ensureProfile() { throw Error('blocked') } } })
  blocked.changeContext(account, repo)
  await blocked.check()
  assert.equal(await blocked.accept('temporary'), false)
  assert.match(blocked.error.value, /ідентифікатор/)
  assert.equal(writes().length, 2)
  await blocked.accept('primary')
  assert.equal(blocked.state.value.primary, 'Asia/Tokyo')
})

test('unsupported detection, offline, conflict, and unknown outcome do not queue or retry writes', async () => {
  const { zones, move, external, controls, writes } = fixture({ detected: 'Mars/Olympus' })
  await zones.check()
  assert.match(zones.error.value, /не підтримується/)
  assert.equal(zones.offer.value, null)
  controls.offline = true
  move('Asia/Tokyo')
  await zones.check()
  assert.equal(writes().length, 0)
  assert.match(zones.error.value, /Не вдалося перевірити/)
  controls.offline = false
  await zones.check()
  const before = zones.calendarEpoch.value
  external('Europe/Kyiv')
  assert.equal(await zones.accept('primary'), false)
  assert.equal(zones.state.value.primary, 'Europe/Kyiv')
  assert.equal(zones.calendarEpoch.value, before + 1)
  assert.equal(writes().length, 1)
  controls.lose = true
  assert.equal(await zones.accept('primary'), false)
  assert.equal(zones.state.value.primary, 'Asia/Tokyo')
  assert.equal(zones.offer.value, null)
  assert.equal(writes().length, 2)
})

test('delayed read is ignored after an account/session change', async () => {
  const { zones, repo, writes } = fixture({ primary: null, detected: 'Asia/Tokyo' })
  const blocked = deferred()
  zones.changeContext(account, { ...repo, accountZone: () => blocked.promise })
  const old = zones.check()
  await Promise.resolve()
  zones.changeContext('other-account', { ...repo, accountZone: async () => null })
  await zones.check()
  blocked.resolve(await repo.accountZone('Asia/Tokyo', null))
  await old
  assert.equal(zones.state.value, null)
  assert.equal(zones.offer.value, null)
  assert.equal(writes().length, 0)
})

test('unknown automatic return is not resent after focus, re-entry or in a second tab; manual end stays available', async () => {
  const { zones, move, store, repo, controls, writes, connection } = fixture({ detected: 'America/New_York' })
  await zones.check()
  await zones.accept('temporary')
  controls.dropEnd = true
  move('UTC')
  await zones.check()
  assert.match(zones.error.value, /Не вдалося підтвердити зміну/)
  assert.equal(zones.state.value.temporary, 'America/New_York')
  controls.dropEnd = false
  await zones.check()
  zones.changeContext(account, repo)
  await zones.check()
  const second = createPlannerTimeZone({ detect: () => 'UTC', storage: () => store, coordination: connection() })
  second.changeContext(account, repo)
  await second.check()
  assert.deepEqual(writes().map(row => row[1]), ['temporary', 'auto_end'])
  assert.equal(second.state.value.temporary, 'America/New_York')
  assert.equal(await second.apply('end'), true)
  assert.equal(second.state.value.temporary, null)
})

test('a same-profile replacement requires a fresh check and its own armed proof', async () => {
  const { zones, move, store, repo, controls, writes, connection } = fixture({ detected: 'America/Los_Angeles' })
  await zones.check()
  await zones.accept('temporary')
  const second = createPlannerTimeZone({ detect: () => 'Pacific/Honolulu', storage: () => store, coordination: connection() })
  second.changeContext(account, repo)
  controls.beforeEnd = async () => {
    controls.beforeEnd = null
    await second.check()
    await second.accept('temporary') // Other tab wins the server CAS first.
  }
  move('UTC')
  const successor = deferred(), finish = deferred()
  let utcReads = 0
  controls.readReply = async (snapshot, id) => {
    if (id && snapshot.detected_key === 'Etc/UTC' && ++utcReads === 3) {
      successor.resolve()
      await finish.promise
    }
  }
  let settled = false
  const demand = zones.check().then(result => { settled = true; return result })
  await Promise.race([successor.promise, demand])
  assert.equal(utcReads, 3, 'the original general demand starts a separate profiled verification')
  assert.equal(settled, false, 'publication of v2 is not an ACK')
  assert.match(zones.error.value, /Налаштування змінилися/)
  assert.equal(zones.state.value.temporary, 'Pacific/Honolulu')
  // Reconciliation of the old dispatch may publish v2, but may not send v2.
  assert.deepEqual(writes().map(row => row[1]), ['temporary', 'auto_end', 'temporary'])
  const proof = await connection().transact(account, value => ({ value }))
  assert.deepEqual(proof, { profile: uuid, version: '2', status: 'armed', attempt: null, until: null })
  finish.resolve()
  assert.equal(await demand, true)
  assert.equal(zones.state.value.temporary, null)
  assert.equal(zones.error.value, '', 'confirmed v2 return resolves the obsolete v1 conflict')
  assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row[5]), ['1', '2'])
  assert.notEqual((await connection().transact(account, value => ({ value }))).attempt, proof.attempt)
})

test('a carried evaluation reports its own refusal without hiding an unresolved manual end', async t => {
  for (const manual of [false, true]) {
    await t.test(manual ? 'manual issue remains visible' : 'automatic conflict is superseded', async () => {
      const { zones, controls, move, store, repo, connection, writes } = fixture({ detected: 'America/Los_Angeles' })
      await zones.check()
      await zones.accept('temporary')
      const second = createPlannerTimeZone({ detect: () => 'Pacific/Honolulu', storage: () => store,
        coordination: connection() })
      second.changeContext(account, repo)
      controls.beforeEnd = async () => {
        controls.beforeEnd = null
        await second.check()
        assert.equal(await second.accept('temporary'), true)
        if (manual) {
          // Even a manual user action issued against the current mode can
          // fail. A separate automatic read must not erase that problem.
          controls.manualResult = 'deadline_passed'
        }
      }
      move('UTC')
      const db = connection()
      let v2Reads = 0
      controls.readReply = async (snapshot, id) => {
        if (snapshot.zone_version !== '2' || snapshot.detected_key !== 'Etc/UTC' || !id) return
        if (++v2Reads === 1) {
          await db.transact(account, () => ({ next: { profile: uuid, version: '2', status: 'sent',
            attempt: '22345678-0000-4000-8000-000000000002', until: null } }))
        } else if (manual) assert.equal(await zones.apply('end'), false)
      }
      assert.equal(await zones.check(), false)
      assert.equal(zones.state.value.temporary, 'Pacific/Honolulu')
      assert.match(zones.error.value, /спробу вже розпочато, результат тут не підтверджено/)
      if (manual) assert.match(zones.error.value, /Спробуйте після його закриття/)
      else assert.doesNotMatch(zones.error.value, /Налаштування змінилися/)
      assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row[5]), ['1'])
      controls.manualResult = null
      assert.equal(await zones.apply('end'), true)
      assert.equal(zones.error.value, '')
      second.changeContext()
    })
  }
})

test('a refused or uncertain manual end preserves both an existing timer and a pending deadline receipt', async () => {
  for (const order of ['timer', 'pending', 'manual-unknown']) {
    const { zones, move, controls, timers, writes, connection } = fixture({ detected: 'America/Los_Angeles' })
    await zones.check()
    await zones.accept('temporary')
    controls.blockEnd = true
    const reply = deferred(), arrived = deferred()
    if (order === 'pending') controls.beforeEnd = () => { arrived.resolve(); return reply.promise }
    if (order === 'manual-unknown') controls.dropManual = true
    move('UTC')
    const automatic = zones.check()
    if (order === 'pending') await arrived.promise
    else await automatic
    assert.equal(await zones.apply('end'), false)
    if (order === 'pending') { controls.beforeEnd = null; reply.resolve('deadline_passed'); await automatic }
    assert.match(zones.notice.value, /відкладено/)
    assert.equal(await connection().transact(account, saved => ({ value: saved.status })), 'deferred')
    controls.blockEnd = false
    const [scheduled] = timers.values()
    scheduled.callback()
    await zones.check()
    assert.equal(zones.state.value.temporary, null)
    assert.deepEqual(writes().map(row => row[1]), ['temporary', 'auto_end', 'end', 'auto_end'])
  }
})

test('old manual outcomes cannot affect a newer trip timer, notice, or pending manual button', async () => {
  for (const outcome of ['applied', 'deadline_passed', 'conflict', 'transport']) {
    const initial = 'America/Los_Angeles'
    const next = outcome === 'applied' ? initial : 'Pacific/Honolulu'
    const { zones, move, controls, timers, writes, repo, connection } = fixture({ detected: initial })
    await zones.check()
    await zones.accept('temporary')
    const arrived = deferred(), release = deferred()
    controls.blockEnd = outcome === 'deadline_passed'
    if (['conflict', 'transport'].includes(outcome)) controls.manualResult = 'conflict'
    controls.manualReply = async () => {
      arrived.resolve()
      await release.promise
      if (outcome === 'transport') throw Error('lost without reply')
    }
    const old = zones.apply('end')
    await arrived.promise
    const other = createPlannerTimeZone({ detect: () => next, coordination: connection() })
    other.changeContext(account, repo)
    await other.check()
    assert.equal(await other.accept('temporary'), true)
    move(next)
    await zones.check()
    assert.equal(zones.manualBusy.value, false, 'adopting the newer mode releases only the old slot')
    controls.blockEnd = true
    move('UTC')
    await zones.check()
    const [timer] = timers.values()
    const snapshot = zones.state.value, notice = zones.notice.value
    assert.ok(timer)
    assert.match(notice, /відкладено/)

    // The old finally must not enable the button of a newer outstanding end.
    const newArrival = deferred(), newReply = deferred()
    controls.manualResult = null
    controls.manualReply = () => { newArrival.resolve(); return newReply.promise }
    const newManual = zones.apply('end')
    await newArrival.promise
    const visibleError = zones.error.value
    release.resolve()
    assert.equal(await old, outcome === 'applied')
    assert.equal(zones.manualBusy.value, true)
    assert.deepEqual([...timers.values()], [timer])
    assert.equal(zones.notice.value, notice)
    assert.deepEqual(zones.state.value, snapshot)
    assert.equal(zones.error.value, visibleError)
    newReply.resolve()
    await newManual
    controls.blockEnd = false
    timer.callback()
    await zones.check()
    assert.equal(zones.state.value.temporary, null)
    assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row[5]),
      [snapshot.zone_version, snapshot.zone_version])
  }
})

test('a delayed manual read cannot restore an old snapshot or write against it', async () => {
  const { zones, move, controls, writes, repo, connection, timers } = fixture({ detected: 'America/Los_Angeles' })
  await zones.check()
  await zones.accept('temporary')
  const arrived = deferred(), release = deferred()
  controls.readReply = (_snapshot, profile) => {
    if (profile !== null) return
    controls.readReply = null
    arrived.resolve()
    return release.promise
  }
  const old = zones.apply('end')
  await arrived.promise
  const other = createPlannerTimeZone({ detect: () => 'Pacific/Honolulu', coordination: connection() })
  other.changeContext(account, repo)
  await other.check()
  await other.accept('temporary')
  move('Pacific/Honolulu')
  await zones.check()
  controls.blockEnd = true
  move('UTC')
  await zones.check()
  const snapshot = zones.state.value
  const [timer] = timers.values()
  release.resolve()
  await old
  assert.equal(zones.state.value, snapshot)
  assert.equal(writes().some(row => row[1] === 'end'), false)
  controls.blockEnd = false
  timer.callback()
  await zones.check()
  assert.equal(zones.state.value.temporary, null)
})

test('an equal-version ID-less manual read does not suppress a pending profile-aware check', async () => {
  const { zones, move, controls, writes, timers } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  move('UTC')
  controls.blockEnd = true
  const arrived = deferred(), release = deferred()
  controls.readReply = (_snapshot, profile) => {
    if (!profile) return
    controls.readReply = null
    arrived.resolve()
    return release.promise
  }
  const automatic = zones.check()
  await arrived.promise
  assert.equal(await zones.apply('end'), false)
  release.resolve()
  await automatic
  assert.match(zones.notice.value, /відкладено/)
  const [retry] = timers.values()
  controls.blockEnd = false
  retry.callback()
  await zones.check()
  assert.equal(zones.state.value.temporary, null)
  assert.deepEqual(writes().map(row => row[1]), ['temporary', 'end', 'auto_end', 'auto_end'])
})

test('a prior auto deadline reply cannot replace the new timer after a manual read adopts a newer mode', async () => {
  const { zones, move, controls, writes, timers, repo, connection } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  await zones.accept('temporary')
  move('UTC')
  controls.blockEnd = true
  const arrived = deferred(), release = deferred()
  controls.beforeEnd = () => { arrived.resolve(); return release.promise }
  const old = zones.check()
  await arrived.promise
  controls.beforeEnd = null
  const other = createPlannerTimeZone({ detect: () => 'Pacific/Honolulu', coordination: connection() })
  other.changeContext(account, repo)
  await other.check()
  await other.accept('temporary')
  assert.equal(await zones.apply('end'), false, 'the reviewed trip was replaced before the manual RPC')
  move('Pacific/Honolulu')
  await zones.check()
  move('UTC')
  await zones.check()
  const saved = await connection().transact(account, row => ({ value: row }))
  const [retry] = timers.values()
  release.resolve('deadline_passed')
  await old
  assert.deepEqual([...timers.values()], [retry])
  assert.deepEqual(await connection().transact(account, row => ({ value: row })), saved)
  controls.blockEnd = false
  retry.callback()
  await zones.check()
  assert.equal(zones.state.value.temporary, null)
  assert.deepEqual(writes().filter(row => row[1] === 'auto_end').map(row => row[5]), ['1', '2', '2'])
})

test('account and same-account session changes fence prior replies and their finally handlers', async () => {
  for (const nextAccount of [account, 'account-b']) {
    const { zones, controls, repo } = fixture({ detected: 'Asia/Tokyo' })
    await zones.check()
    await zones.accept('temporary')
    const arrived = deferred(), release = deferred()
    controls.manualReply = () => { arrived.resolve(); return release.promise }
    const old = zones.apply('end')
    await arrived.promise
    const nextState = { ...await repo.accountZone('UTC', null), active: 'Europe/Kyiv',
      temporary: 'Europe/Kyiv', zone_version: '8', calendar_version: '8' }
    const newArrival = deferred(), newReply = deferred()
    zones.changeContext(nextAccount, {
      accountZone: async () => nextState,
      changeAccountZone: async () => { newArrival.resolve(); await newReply.promise; return 'deadline_passed' },
    })
    await zones.check()
    const newer = zones.apply('end')
    await newArrival.promise
    const currentSnapshot = zones.state.value
    const epoch = zones.calendarEpoch.value
    release.resolve()
    assert.equal(await old, true)
    assert.equal(zones.state.value, currentSnapshot)
    assert.equal(zones.calendarEpoch.value, epoch)
    assert.equal(zones.manualBusy.value, true)
    newReply.resolve()
    await newer
    assert.equal(zones.manualBusy.value, false)
  }
})

test('missing trip proof cannot be recreated by observing the destination, including after reload', async () => {
  const { zones, move, controls, repo, erase, writes, connection } = fixture({ detected: 'America/Los_Angeles' })
  await zones.check()
  await zones.accept('temporary')
  controls.dropEnd = true
  move('UTC')
  await zones.check()
  controls.dropEnd = false
  await erase(account)
  const next = createPlannerTimeZone({ detect: () => raw, coordination: connection() })
  let raw = 'America/Los_Angeles'
  next.changeContext(account, repo)
  await next.check()
  raw = 'UTC'
  await next.check()
  assert.match(next.error.value, /немає локального підтвердження/)
  assert.equal(await connection().transact(account, saved => ({ value: saved })), undefined)
  assert.deepEqual(writes().map(row => row[1]), ['temporary', 'auto_end'])
  assert.equal(await next.apply('end'), true)
})

test('a committed activation with an uncertain reply never creates first-return evidence', async () => {
  const { zones, move, controls, writes, connection } = fixture({ detected: 'Asia/Tokyo' })
  await zones.check()
  controls.lose = true
  assert.equal(await zones.accept('temporary'), false)
  assert.equal(zones.state.value.temporary, 'Asia/Tokyo')
  assert.equal(await connection().transact(account, saved => ({ value: saved })), undefined)
  controls.lose = false
  move('UTC')
  await zones.check()
  assert.match(zones.error.value, /немає локального підтвердження/)
  assert.deepEqual(writes().map(row => row[1]), ['temporary'])
  assert.equal(await zones.apply('end'), true)
})

test('only deadline_passed schedules one retry; account switches and newer modes cannot inherit the timer', async () => {
  const { zones, move, store, controls, repo, timers, writes, replaceTrip, connection } = fixture({ detected: 'America/New_York' })
  await zones.check()
  await zones.accept('temporary')
  controls.blockEnd = true
  move('UTC')
  await zones.check()
  assert.equal(timers.size, 1)
  const [old] = timers.values()
  assert.equal(old.delay, 10050)
  await zones.check()
  assert.deepEqual([...timers.values()], [old])
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 1)
  zones.changeContext('other-account', { ...repo, accountZone: async () => null })
  assert.equal(timers.size, 0)
  old.callback()
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 1)

  zones.changeContext(account, repo)
  await zones.check()
  const [scheduled] = timers.values()
  assert.ok(scheduled)
  replaceTrip('Asia/Tokyo')
  const another = createPlannerTimeZone({ detect: () => 'Asia/Tokyo', storage: () => store, coordination: connection() })
  another.changeContext(account, repo)
  await another.check()
  controls.blockEnd = false
  scheduled.callback()
  await zones.check() // Join the timer's read, which must refuse the replacement mode.
  assert.equal(zones.state.value.temporary, 'Asia/Tokyo')
  assert.equal(writes().filter(row => row[1] === 'auto_end').length, 1)
  assert.equal(zones.notice.value, '')
})

test('manual end does not wait for automatic storage; a late admission cannot dispatch', async () => {
  const blockAdmission = {}
  const { zones, move, writes, connection } = fixture({ detected: 'America/New_York', blockAdmission })
  await zones.check()
  await zones.accept('temporary')
  const suspended = deferred()
  blockAdmission.wait = suspended.promise
  move('UTC')
  const auto = zones.check()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(zones.busy.value, true)
  assert.equal(zones.manualBusy.value, false)
  await zones.apply('end')
  assert.equal(zones.state.value.temporary, null)
  suspended.resolve()
  await auto
  assert.deepEqual(writes().map(row => row[1]), ['temporary', 'end'])
  assert.equal(await connection().transact(account, saved => ({ value: saved.status })), 'armed')
})

test('atomic R1 storage only admits one reservation from two independent connections', async () => {
  const factory = new IDBFactory()
  const left = createPlannerReturnStorage({ factory: () => factory })
  const right = createPlannerReturnStorage({ factory: () => factory })
  const reserve = saved => saved ? {} : { next: { status: 'sent' }, value: 'granted' }
  assert.deepEqual((await Promise.all([left.transact(account, reserve), right.transact(account, reserve)])).filter(Boolean),
    ['granted'])
  assert.equal(await createPlannerReturnStorage({ factory: () => factory }).transact(account, reserve), undefined)
})

test('R1 RPC uses the existing account-scoped repository and both string versions; missing migration is read-only', async () => {
  const seen = []
  const repo = createPlannerRepository({
    async rpc(name, args) {
      seen.push([name, args])
      return name === 'planner_read_account_zone' ? { error: { code: 'PGRST202' } } : { data: 'applied' }
    },
  }, account)
  assert.equal(await repo.accountZone('UTC', null), null)
  assert.equal(await repo.changeAccountZone('auto_end', 'UTC', uuid, { calendar_version: '15', zone_version: '4' }), 'applied')
  assert.deepEqual(seen, [
    ['planner_read_account_zone', { p_account: account, p_detected: 'UTC', p_profile: null }],
    ['planner_change_account_zone', { p_account: account, p_action: 'auto_end', p_zone: 'UTC', p_profile: uuid,
      p_version: '15', p_zone_version: '4' }],
  ])
})
