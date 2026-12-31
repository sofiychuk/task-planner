import { computed, onScopeDispose, ref, shallowRef, triggerRef, watch } from 'vue'
import { createPlannerRepository } from '../lib/planner.js'
import { plannerReturnStorage } from '../lib/planner-return-storage.js'
import { evaluated, failed, settleCheck, superseded } from '../lib/planner-return-settlement.js'
import { orderPlannerZoneRead } from '../lib/planner-zone-read.js'

export const plannerTimeZoneKey = Symbol('planner-time-zone')
const deferredReason = 'Повернення до основного поясу відкладено: ця зміна закрила б ще відкритий тиждень.'
const deferredMessage = `${deferredReason} Planner перевірить знову автоматично.`
const deadlineMessage = 'Зміну не застосовано: вона закрила б ще відкритий тиждень. Спробуйте після його закриття.'
const storageMessage = 'Не вдалося зберегти ідентифікатор браузера. Тимчасовий пояс не ввімкнено.'
const conflictMessage = 'Налаштування змінилися. Перевірте актуальний пояс перед новою дією.'
const readError = 'Не вдалося перевірити часовий пояс. Календар використовує останній підтверджений сервером стан.'
const writeError = 'Не вдалося підтвердити зміну поясу. Перевірте актуальний стан перед новою дією.'
const invalidMessage = 'Цей часовий пояс не підтримується сервером.'
const manualReturn = 'Автоматичне повернення не виконано. Тимчасовий режим можна завершити вручну в Налаштуваннях.'
const sentReturn = 'Автоматичне повернення: спробу вже розпочато, результат тут не підтверджено.'
const storageReturn = 'Автоматичне повернення недоступне: не вдалося скористатися сховищем браузера. Завершіть тимчасовий режим вручну в Налаштуваннях.'
const profileReturn = 'Автоматичне повернення недоступне: ідентифікатор цього профілю браузера відсутній або недоступний. Завершіть тимчасовий режим вручну в Налаштуваннях.'
const replacedProfileReturn = 'Автоматичне повернення недоступне: ідентифікатор профілю браузера змінився. Завершіть тимчасовий режим вручну в Налаштуваннях.'
const proofReturn = 'Автоматичне повернення недоступне: немає локального підтвердження цієї поїздки. Завершіть тимчасовий режим вручну в Налаштуваннях.'
const detectionWait = 'Часовий пояс пристрою змінився під час перевірки. Поверніться до вкладки або відкрийте Planner чи Налаштування для нової перевірки.'
const conflictDetectionWait = `${conflictMessage} ${detectionWait}`
const retryOnEvent = 'Для нової перевірки поверніться до вкладки або відкрийте Planner чи Налаштування.'
const hiddenWait = 'Автоматичне повернення призупинено, поки вкладку приховано. Planner перевірить пояс після повернення до вкладки.'
const staleReadWait = `Не вдалося підтвердити актуальний стан для автоматичного повернення. ${retryOnEvent}`
const timeWait = `Не вдалося підтвердити час закриття тижня. ${retryOnEvent}`
const clockWait = `Серверний час не просунувся. ${retryOnEvent}`
const refusalWait = `Сервер ще не дозволив повернення після розрахованого часу закриття. ${retryOnEvent}`
const unknownZone = 'Не вдалося визначити часовий пояс пристрою.'
const profileMissing = Symbol('profile absent at admission')
const profileReplaced = Symbol('profile changed at admission')
const deadlineUnknown = Symbol('deadline receipt could not be persisted')
const deadlineProofReturn = 'Не вдалося підтвердити відкладене повернення після відповіді сервера. Перевірте актуальний стан або завершіть тимчасовий режим вручну в Налаштуваннях.'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const revision = /^\d+$/
const numberVersion = value => revision.test(value ?? '') ? BigInt(value) : null
const refreshRead = Symbol('refresh zone read')
const detectionStale = Symbol('device changed during check')
const staleRetry = Symbol('stale timer proof')
const unknownReturnTime = Symbol('unconfirmed return time')
const restoreFutureReturn = Symbol('reservation before the refreshed cutoff')
const releaseNotOwned = Symbol('reservation no longer owned')
const releaseUnknown = Symbol('reservation rollback not confirmed')
const admissionUnknown = Symbol('admission transaction not confirmed')
const destinationStale = Symbol('device changed during destination observation')
const destinationUnavailable = Symbol('destination proof transaction not confirmed')
const remainingReturnTime = (snapshot, proof) => Date.parse(proof.until) - Date.parse(snapshot.server_now)
const minRetryDelay = 100

export function detectPlannerZone() {
  try { return new Intl.DateTimeFormat().resolvedOptions().timeZone || null } catch { return null }
}

export function createPlannerTimeZone({
  detect = detectPlannerZone, storage = () => globalThis.localStorage,
  makeId = () => globalThis.crypto.randomUUID(), coordination = plannerReturnStorage,
  setTimer = (callback, delay) => setTimeout(callback, delay), clearTimer = handle => clearTimeout(handle),
  visible = () => !globalThis.document?.hidden,
} = {}) {
  const state = shallowRef(null)
  const offer = shallowRef(null)
  const error = ref('')
  const manualIssue = shallowRef(null)
  const userError = computed(() => [...new Set([manualIssue.value?.message, error.value].filter(Boolean))].join(' '))
  // The notice and local timer share one scheduling identity. The handle
  // may be consumed without discarding the notice or the queued token.
  const deferred = shallowRef(null)
  const checking = ref(false)
  const manualBusy = ref(false)
  const busy = computed(() => checking.value || manualBusy.value)
  const calendarEpoch = ref(0)
  const notice = computed(() => !deferred.value ? ''
    : deferred.value.waiting ? `${deferredReason} ${deferred.value.waiting}`
      : deferred.value.handle !== undefined ? deferredMessage : `${deferredReason} Перевірка триває.`)
  let context
  let flight
  let manualFlight
  let writeNotice
  let dismissals = new Set()

  function replaceDeferred(target, next = null) {
    if (deferred.value !== target) return
    const handle = target?.handle
    if (target) target.handle = undefined
    deferred.value = next
    if (handle !== undefined) clearTimer(handle)
  }

  function pauseRetry() {
    const target = deferred.value
    if (!target) return
    // Visibility revokes even a fired-but-queued token, but keeps the notice.
    waitForEvent(target, target.waiting ?? hiddenWait)
  }

  function waitForEvent(target, waiting) {
    replaceDeferred(target, { ...target, handle: undefined, waiting })
  }

  function finishCheck(op, outcome) {
    if (!live(op) || outcome.scope !== op.scope) return
    const target = op.planToFinish?.scope === op.scope ? op.planToFinish : undefined
    // This is not fromRetry: an ordinary demand can finish a consumed plan
    // without inheriting that callback's restrictions or authority.
    if (target && target !== deferred.value) return
    const reason = outcome.reason
    const diagnostic = {
      'profile-missing': profileReturn, 'profile-replaced': replacedProfileReturn, 'profile-storage': storageReturn,
      'unsupported-detection': outcome.message, 'no-proof': proofReturn, 'already-sent': sentReturn,
      'admission-unavailable': manualReturn, 'admission-storage-unavailable': storageReturn,
      'release-unknown': storageReturn, 'release-not-owned': manualReturn, 'release-skipped': manualReturn,
    }[op.releaseFailure ?? reason]
    if (diagnostic) {
      if (outcome.kind === 'evaluated' && !op.releaseFailure) clearInheritedConflict(op)
      const retryablePlan = ['profile-missing', 'profile-replaced', 'profile-storage', 'unsupported-detection'].includes(reason)
      if (target && retryablePlan && !op.releaseFailure) waitForEvent(target, diagnostic)
      else {
        if (target) replaceDeferred(target)
        if (!(reason === 'already-sent' && error.value === writeError && writeNotice?.scope === op.scope))
          showCheckIssue(diagnostic)
      }
      return
    }
    if (outcome.deviceAway || ['device-away', 'no-deferred-proof'].includes(reason)) {
      if (target) replaceDeferred(target)
      return
    }
    const waiting = ['detection-changed', 'destination-detection-changed'].includes(reason) ? detectionWait
      : ['read-failed', 'read-unavailable'].includes(reason) ? `${readError} ${retryOnEvent}`
      : reason === 'unconfirmed-server-time' ? timeWait
      : ['read-discarded', 'stale-clarification'].includes(reason) ? staleReadWait : undefined
    if (!waiting) return
    if (target && target.handle === undefined && op.retry?.token !== target) waitForEvent(target, waiting)
    else if (reason === 'detection-changed' && deferred.value?.waiting !== detectionWait && error.value !== storageReturn)
      showCheckIssue(detectionWait)
    else if (!target && ['read-discarded', 'stale-clarification'].includes(reason)) showCheckIssue(waiting)
  }

  function showCheckIssue(message) {
    if (automaticConflict() || error.value === conflictMessage)
      error.value = `${conflictMessage} ${message}`
    else error.value = message
  }

  function changeContext(account, repo) {
    if (context) {
      if (flight) settleDemand(flight, { kind: 'context-ended' })
      discardPending(context)
      flight?.retry?.waiter?.resolve(false)
    }
    context = account && repo ? { account, repo, scope: { zone: null }, calendar: null, reads: 0,
      projection: null, checks: {} } : null
    flight = manualFlight = undefined
    replaceDeferred(deferred.value)
    dismissals = new Set()
    state.value = offer.value = null
    checking.value = manualBusy.value = false
    error.value = ''
    manualIssue.value = null
    writeNotice = undefined
  }

  const current = ctx => context === ctx
  const live = op => current(op.ctx) && op.ctx.scope === op.scope && (flight === op || manualFlight === op)
  const owns = (op, snapshot) => live(op) && op.scope.zone === numberVersion(snapshot?.zone_version)
  const fresh = (op, snapshot) => owns(op, snapshot) && op.ctx.calendar === numberVersion(snapshot?.calendar_version)
  const automaticConflict = () => error.value.startsWith(conflictMessage)
    && writeNotice?.automaticConflict === true
  function clearInheritedConflict(op) {
    if (!live(op) || !automaticConflict()) return
    if (writeNotice.scope !== op.scope) clearError()
    else if (error.value === conflictDetectionWait) error.value = conflictMessage
  }
  function clearError() {
    error.value = ''
    writeNotice = undefined
  }
  const dismissalKey = ctx => `planner:zone:dismissed:${ctx.account}`
  const atHome = snapshot => snapshot?.temporary && snapshot.initiator && snapshot.detected_key
    && snapshot.detected_key === snapshot.primary_key

  // One admission record per account in this browser profile, not a queue.
  // Write "sent" BEFORE dispatch. Only the live owner can undo a confirmed
  // reservation before handoff; after handoff only deadline_passed can
  // authorize another attempt. A newer trip needs its own destination proof.
  async function withReturnGate(op, id, snapshot, action, unconfirmed, diagnoseProfile = false) {
    if (!revision.test(snapshot.zone_version ?? '')) return undefined
    try {
      return await coordination.transact(op.ctx.account, (saved, profile) => {
        if (!owns(op, snapshot)) return {}
        if (profile !== id)
          return diagnoseProfile ? { value: uuid.test(profile ?? '') ? profileReplaced : profileMissing } : {}
        if (saved !== undefined && (!revision.test(saved?.version ?? '')
            || !['armed', 'sent', 'deferred'].includes(saved.status)
            || (saved.status !== 'armed' && !uuid.test(saved.attempt ?? ''))))
          throw new Error('Invalid R1 return record')
        let next
        const update = (status, attempt = null, until = null) =>
          (next = { profile: id, version: snapshot.zone_version, status, attempt, until })
        const value = action(saved, update)
        return { next, value }
      })
    } catch {
      if (owns(op, snapshot) && !unconfirmed) error.value = storageReturn
      return unconfirmed
    }
  }

  async function observeDestination(op, raw, id, snapshot) {
    const scope = op.scope
    if (!id || !snapshot?.temporary || !snapshot.initiator || !snapshot.detected_key
        || snapshot.detected_key !== snapshot.active_key || snapshot.detected_key === snapshot.primary_key)
      return evaluated(scope, 'no-return-required', true)
    const observed = await withReturnGate(op, id, snapshot, saved =>
      detect() !== raw ? destinationStale : saved?.profile === id && saved.version === snapshot.zone_version,
    destinationUnavailable)
    if (!current(op.ctx)) return { kind: 'context-ended', ok: false }
    if (!owns(op, snapshot)) return superseded(scope, 'destination-detached')
    if (observed === destinationStale || detect() !== raw) return superseded(scope, 'destination-detection-changed')
    if (observed === destinationUnavailable) return failed(scope, 'destination-storage-unavailable')
    return observed ? evaluated(scope, 'destination-observed', true) : failed(scope, 'destination-proof-unavailable')
  }

  async function armActivatedTrip(op, id, before, actual, destination) {
    // Only this confirmed, explicit activation can create the first proof.
    // A read, missing row, or an uncertain write never creates one.
    if (!id || !actual?.temporary || !actual.initiator || actual.active_key !== destination
        || !revision.test(before.zone_version ?? '') || !revision.test(actual.zone_version ?? '')
        || BigInt(actual.zone_version) !== BigInt(before.zone_version) + 1n) return
    await withReturnGate(op, id, actual, (saved, update) => {
      if (saved && BigInt(saved.version) >= BigInt(actual.zone_version)) return
      return update('armed')
    })
  }

  function scheduleRetry(op, id, snapshot, gate, expected, {
    wake, deadlineReceipt = false, serverTime = Date.parse(snapshot.server_now), waiting,
  } = {}) {
    if (!owns(op, snapshot) || deferred.value !== expected) return 'plan-replaced'
    const { ctx, scope } = op
    const { until, attempt } = gate
    const sample = serverTime
    const remaining = Date.parse(until) - sample
    const sameProof = expected?.scope === scope && expected.attempt === attempt
      && expected.id === id && expected.until === until
    if (sameProof && expected.handle !== undefined && !waiting) return 'timer-kept'
    // One bounded confirmation of a non-advancing clock is enough. Further
    // early wakes for this proof require progress, not perpetual polling.
    const sameWake = sameProof && expected === wake
    const stalled = sameWake && sample <= expected.sample
    const unavailable = waiting ? 'waiting-event'
      : !Number.isFinite(remaining) ? 'invalid-cutoff'
      : !visible() ? 'hidden'
      : stalled && expected.stalled ? 'clock-stalled'
      : deadlineReceipt && remaining <= 0 ? 'server-refused-at-cutoff' : undefined
    const target = { ctx, scope, id, version: snapshot.zone_version, attempt, until,
      sample: sameWake ? Math.max(expected.sample, sample) : sample, stalled,
      waiting: waiting ?? ({
        'invalid-cutoff': timeWait, hidden: hiddenWait, 'clock-stalled': clockWait,
        'server-refused-at-cutoff': refusalWait,
      })[unavailable] }
    replaceDeferred(expected, target)
    if (deferred.value !== target) return 'plan-replaced'
    if (unavailable) return unavailable
    // A replacement proof that's already due gets its own wake, not the
    // old token's mutation permission. The floor also absorbs clock rounding.
    target.handle = setTimer(() => {
      if (deferred.value !== target || target.handle === undefined) return
      target.handle = undefined
      triggerRef(deferred)
      if (current(ctx) && ctx.scope === scope) {
        if (visible()) return check(target)
        waitForEvent(target, hiddenWait)
      }
    }, Math.min(Math.max(minRetryDelay, remaining + 50), 2147483647))
    triggerRef(deferred)
    return 'timer-planned'
  }

  function evaluateDeferred(op, id, snapshot, proof, expected, options) {
    const plan = scheduleRetry(op, id, snapshot, proof, expected, options)
    if (plan === 'invalid-cutoff') error.value = readError
    else if (plan !== 'plan-replaced') clearInheritedConflict(op)
    return evaluated(op.scope, plan)
  }

  async function attemptReturn(op, raw, id, snapshot, fromRetry) {
    const scope = op.scope
    const stopped = reason => superseded(scope, reason)
    const expected = deferred.value
    const acceptsTimer = () => !fromRetry || deferred.value === fromRetry
    if (!owns(op, snapshot) || !acceptsTimer()) return stopped('stale-admission')
    const reviewed = snapshot
    let gate, claim, future, release
    try {
      for (;;) {
        if (!fresh(op, snapshot)) snapshot = await reread(op, raw, id)
        if (snapshot === detectionStale || detect() !== raw) return stopped('detection-changed')
        if (!snapshot || !fresh(op, snapshot) || !atHome(snapshot) || !acceptsTimer())
          return stopped('stale-clarification')
        gate = await withReturnGate(op, id, snapshot, (saved, update) => {
          if (!acceptsTimer()) return staleRetry
          if (!fresh(op, snapshot)) return refreshRead
          // The matching durable proof, not an earlier home observation in
          // this tab, binds eligibility to this trip and browser profile.
          if (!saved || saved.profile !== id || saved.version !== snapshot.zone_version) return { status: 'no-proof' }
          if (detect() !== raw) return detectionStale
          if (claim) {
            if (!matchesReservation(saved, claim)) return undefined
            if (!Number.isFinite(Date.parse(snapshot.server_now))) return unknownReturnTime
            if (claim.previous.status === 'deferred' && remainingReturnTime(snapshot, claim.previous) > 0)
              return restoreFutureReturn
            return saved
          }
          if (saved.status === 'sent') return { status: 'already-sent' }
          if (fromRetry && saved.status !== 'deferred') return { status: 'no-deferred-proof' }
          if (saved.status === 'deferred') {
            const remaining = remainingReturnTime(snapshot, saved)
            if (!Number.isFinite(remaining) || remaining > 0
                || (fromRetry && (saved.attempt !== fromRetry.attempt || saved.until !== fromRetry.until))) return saved
          }
          if (!Number.isFinite(Date.parse(snapshot.server_now))) return unknownReturnTime
          return { reserved: update('sent', globalThis.crypto.randomUUID()), previous: saved }
        }, admissionUnknown, true)
        if (gate?.reserved) {
          // Only a confirmed commit gives this invocation a local capability.
          claim = { ...gate, phase: 'reserved' }
          gate = claim.reserved
        }
        if (!owns(op, snapshot) || !acceptsTimer()) return stopped('stale-admission')
        if (gate === profileMissing || gate === profileReplaced)
          return evaluated(scope, gate === profileMissing ? 'profile-missing' : 'profile-replaced')
        if (gate === admissionUnknown) {
          error.value = storageReturn
          if (detect() !== raw) return failed(scope, 'admission-storage-unavailable')
          gate = undefined
        }
        if (gate === detectionStale || detect() !== raw) return stopped('detection-changed')
        // The operation has at most one clarification read, never a write replay.
        if (gate !== refreshRead && fresh(op, snapshot)) break
      }
      if (gate === staleRetry) {
        return evaluated(scope, 'stale-timer')
      }
      if (gate === restoreFutureReturn) {
        future = snapshot
      } else if (gate === unknownReturnTime) {
        if (!error.value || automaticConflict()) error.value = readError
        return evaluated(scope, 'unconfirmed-server-time')
      } else if (gate?.status === 'deferred') {
        return evaluateDeferred(op, id, snapshot, gate, expected, { wake: fromRetry })
      } else if (claim?.phase === 'reserved' && matchesReservation(gate, claim)) {
        replaceDeferred(expected)
        return await write(op, 'auto_end', raw, id, snapshot, { claim })
      } else return evaluated(scope, gate?.status ?? (error.value === storageReturn
        ? 'admission-storage-unavailable' : 'admission-unavailable'))
    } finally {
      if (claim?.phase === 'reserved') {
        release = await releaseReservation(op, reviewed, id, claim)
        if (!future && release.kind !== 'restored' && owns(op, reviewed) && acceptsTimer())
          op.releaseFailure = `release-${release.kind}`
      }
    }
    // The rollback never renews the abandoned claim. A newer calendar can
    // invalidate the sample for timing, but not the owner of this evaluation.
    if (!owns(op, future) || !acceptsTimer()) return stopped('restore-detached')
    if (release.kind !== 'restored') {
      return failed(scope, `release-${release.kind}`)
    }
    if (detect() !== raw) return stopped('detection-changed')
    let proof = release.proof, serverTime
    if (!fresh(op, future)) {
      // Recheck once, without writing to IndexedDB. A different calendar
      // publication during this transaction only changes the time sample.
      // A replacement deferred proof can get a wake, never a dispatch.
      proof = await withReturnGate(op, id, future, saved =>
        saved?.profile === id && saved.version === future.zone_version ? saved : null, releaseUnknown, true)
      if (!owns(op, future) || !acceptsTimer()) return stopped('restore-detached')
      if (proof?.status !== 'deferred') {
        if ([releaseUnknown, profileMissing, profileReplaced].includes(proof)) {
          // The release was confirmed, but the later observation cannot
          // authorize a timer. Keep the reason with the restored plan.
          const waiting = proof === releaseUnknown ? storageReturn
            : proof === profileReplaced ? replacedProfileReturn : profileReturn
          return evaluateDeferred(op, id, future, release.proof, expected, { waiting })
        }
        return evaluated(scope, proof?.status === 'sent' ? 'already-sent' : 'no-proof')
      }
      if (detect() !== raw) return stopped('detection-changed')
      // This may be an unprofiled manual projection. Use only its server
      // time, not membership or write authority. The wake samples anew.
      serverTime = Date.parse(state.value?.server_now)
    }
    return evaluateDeferred(op, id, future, proof, expected, { wake: fromRetry, serverTime })
  }

  function matchesReservation(saved, { reserved }) {
    return saved?.status === 'sent' && saved.profile === reserved.profile
      && saved.version === reserved.version && saved.attempt === reserved.attempt
  }

  async function releaseReservation(op, reviewed, id, claim) {
    // Revoke local dispatch permission before waiting for storage, even if
    // rollback fails or a newer operation takes ownership of the row.
    claim.phase = 'abandoned'
    if (!owns(op, reviewed)) return { kind: 'skipped' }
    const { previous } = claim
    const result = await withReturnGate(op, id, reviewed, (saved, update) =>
      matchesReservation(saved, claim) ? update(previous.status, previous.attempt, previous.until) : releaseNotOwned,
    releaseUnknown)
    if (result === releaseUnknown) return { kind: 'unknown' }
    if (result === releaseNotOwned) return { kind: 'not-owned' }
    return result ? { kind: 'restored', proof: result } : { kind: 'skipped' }
  }

  function dismissed(ctx, snapshot) {
    const key = snapshot.detected_key
    if (dismissals.has(key)) return true
    try {
      const saved = JSON.parse(storage()?.getItem(dismissalKey(ctx)) ?? 'null')
      return saved?.version === snapshot.zone_version && Array.isArray(saved.keys) && saved.keys.includes(key)
    } catch { return false }
  }

  function decide(ctx, raw, snapshot) {
    if (!snapshot?.primary || !snapshot.detected_key || snapshot.detected_key === snapshot.active_key
        || (snapshot.initiator && snapshot.detected_key === snapshot.primary_key) || dismissed(ctx, snapshot)) {
      offer.value = null
      return
    }
    offer.value = { raw, key: snapshot.detected_key, atPrimary: snapshot.detected_key === snapshot.primary_key }
  }

  function keep() {
    const ctx = context
    const snapshot = state.value
    if (!ctx || !offer.value || busy.value || !snapshot) return
    const key = offer.value.key
    dismissals.add(key)
    try {
      const store = storage()
      const saved = JSON.parse(store?.getItem(dismissalKey(ctx)) ?? 'null')
      const keys = saved?.version === snapshot.zone_version && Array.isArray(saved.keys) ? saved.keys : []
      store?.setItem(dismissalKey(ctx), JSON.stringify({ version: snapshot.zone_version, keys: [...new Set([...keys, key])] }))
    } catch { /* Keep the decision for this session if persistence is blocked. */ }
    offer.value = null
  }

  function resolveManualIssue(snapshot) {
    const issue = manualIssue.value
    if (!issue) return
    if ((issue.action === 'end' && !snapshot.temporary)
        || (issue.action === 'primary' && snapshot.primary === issue.zone)
        || (issue.action === 'temporary' && snapshot.temporary
          && (snapshot.temporary === issue.zone || snapshot.active_key === issue.destination)
          && snapshot.initiator)) manualIssue.value = null
  }

  // A new authority version ends the previous client scope. Only the owner
  // of that publication may continue (e.g. a foreground read discovering it,
  // or the reconciliation of a confirmed write). Other lanes are detached.
  function advanceMode(ctx, zone, owner) {
    ctx.scope = { zone }
    ctx.projection = null
    if (flight && flight !== owner) detachCheck(ctx)
    if (manualFlight !== owner) { manualFlight = undefined; manualBusy.value = false }
    if (owner) owner.scope = ctx.scope
    replaceDeferred(deferred.value)
    state.value = offer.value = null
    dismissals.clear()
    if (!automaticConflict()) clearError()
  }

  async function read(op, raw, id = null, { transitionNotice = '', forDecision = false } = {}) {
    const ownsRead = () => live(op) && (!op.fromRetry || op.autoHandedOff || deferred.value === op.fromRetry)
    if (!ownsRead()) return undefined
    const { ctx, manual } = op
    const scope = op.scope
    const serial = ++ctx.reads
    let snapshot = await ctx.repo.accountZone(raw, id)
    if (!ownsRead() || scope !== op.scope) return undefined
    if (!manual && detect() !== raw) return forDecision ? detectionStale : undefined
    if (!snapshot) return null
    const zoneVersion = numberVersion(snapshot.zone_version), calendarVersion = numberVersion(snapshot.calendar_version)
    const decision = orderPlannerZoneRead({ zone: scope.zone, calendar: ctx.calendar, projection: ctx.projection },
      { zone: zoneVersion, calendar: calendarVersion, profile: id ?? null, manual, serial })
    if (decision === 'discard') return undefined
    if (decision === 'refresh') return forDecision ? refreshRead : undefined
    // false with an ID is verified non-membership. Without an ID it means
    // unknown; never copy a profile observation across calendar revisions.
    snapshot = { ...snapshot, initiator: id ? snapshot.initiator === true : null }
    if (decision === 'use') return snapshot
    const sampled = detect() === raw
    if (manual && !sampled) snapshot = { ...snapshot, detected_key: null }
    if (zoneVersion !== scope.zone) {
      advanceMode(ctx, zoneVersion, manual ? undefined : op)
      if (transitionNotice || !automaticConflict()) error.value = transitionNotice
    }
    ctx.projection = { profile: id ?? null, serial }
    if (ctx.calendar !== null && calendarVersion !== ctx.calendar) calendarEpoch.value += 1
    ctx.calendar = calendarVersion
    state.value = snapshot
    resolveManualIssue(snapshot)
    if (sampled) decide(ctx, raw, snapshot)
    else offer.value = null
    return snapshot
  }

  async function reread(op, raw, id, options) {
    if (!live(op) || op.rereadUsed) return undefined
    const scope = op.scope
    op.rereadUsed = true
    const snapshot = await read(op, raw, id, { ...options, forDecision: true })
    // Publishing a newer trip is fine; this recheck cannot act on it.
    return live(op) && op.scope === scope && snapshot !== refreshRead ? snapshot : undefined
  }

  async function readForDecision(op, raw, id, options) {
    const snapshot = await read(op, raw, id, { ...options, forDecision: true })
    return snapshot === refreshRead ? reread(op, raw, id, options) : snapshot
  }

  async function write(op, action, zone, id, snapshot, { claim, destination } = {}) {
    const scope = op.scope
    if (!owns(op, snapshot)) return failed(scope, 'stale-write')
    if (!fresh(op, snapshot)) {
      error.value ||= conflictMessage
      return failed(scope, 'stale-calendar')
    }
    const { ctx } = op
    let result
    if (action === 'auto_end') {
      if (claim?.phase !== 'reserved') return failed(scope, 'no-confirmed-reservation')
      // No await between consuming the capability and handing off the RPC.
      // A synchronous throw is already on the uncertain side of this line.
      claim.phase = 'handed-off'
      op.autoHandedOff = true
    }
    try {
      const reply = await ctx.repo.changeAccountZone(action, zone, id, snapshot)
      if (['applied', 'unchanged', 'deadline_passed', 'conflict', 'invalid', 'unavailable'].includes(reply)) result = reply
    } catch { /* Outcome unknown. */ }
    const applied = result === 'applied'
    if (!owns(op, snapshot)) return evaluated(scope, result ?? 'unknown-write', applied || result === 'unchanged')
    if (result === 'deadline_passed' && action === 'auto_end') {
      const until = snapshot.next_close_at ?? null
      const saved = await withReturnGate(op, id, snapshot, (gate, update) =>
        matchesReservation(gate, claim)
          ? update('deferred', gate.attempt, until) : undefined, deadlineUnknown, true)
      if (!owns(op, snapshot)) return superseded(scope, 'deadline-detached')
      if (saved?.status !== 'deferred') {
        showCheckIssue(saved === deadlineUnknown ? storageReturn : saved === profileMissing ? profileReturn
          : saved === profileReplaced ? replacedProfileReturn : deadlineProofReturn)
        return failed(scope, 'deadline-proof-unconfirmed')
      }
      if (detect() !== zone) {
        scheduleRetry(op, id, snapshot, saved, null, { waiting: detectionWait })
        return superseded(scope, 'detection-changed')
      }
      return evaluateDeferred(op, id, snapshot, saved, null, { deadlineReceipt: true })
    }
    if (applied) {
      // Successful zone RPCs advance both revisions exactly once under CAS.
      // Fence old reads immediately, even if reconciliation later fails.
      advanceMode(ctx, numberVersion(snapshot.zone_version) + 1n, op)
      const floor = numberVersion(snapshot.calendar_version) + 1n
      if (ctx.calendar < floor) ctx.calendar = floor
      calendarEpoch.value += 1
    }
    const message = {
      deadline_passed: deadlineMessage,
      conflict: conflictMessage,
      invalid: invalidMessage,
      unavailable: conflictMessage,
      applied: '',
      unchanged: '',
    }[result] ?? writeError
    if (!(action === 'end' && message && automaticConflict())) {
      error.value = message
      writeNotice = { scope, automaticConflict: action === 'auto_end' && message === conflictMessage }
    }
    if (!['auto_end', 'initialize'].includes(action) && message)
      manualIssue.value = { action, zone, destination, message }
    if (applied && action === 'auto_end' && manualIssue.value?.action === 'end') manualIssue.value = null
    // A confirmed CAS ends the operation for its own publication. Any newer
    // publication made by the reconciliation read is not an evaluation.
    const completedScope = op.scope
    if (applied || ['conflict', 'unavailable', undefined].includes(result)) {
      try {
        const raw = detect()
        const readCurrent = action === 'temporary' && applied ? readForDecision : read
        const actual = await readCurrent(op, raw, id, { transitionNotice: message })
        if (action === 'temporary' && applied && owns(op, actual))
          await armActivatedTrip(op, id, snapshot, actual, destination)
        if (actual === null && live(op)) error.value ||= readError
      } catch {
        if (live(op)) error.value ||= readError
      }
    }
    return evaluated(completedScope, result ?? 'unknown-write', applied || result === 'unchanged')
  }

  function run(ctx, work, { automatic = false, fromRetry, raw, demand, planToFinish } = {}) {
    if (!ctx || flight || (!automatic && manualBusy.value)) return Promise.resolve(false)
    const op = flight = { ctx, scope: ctx.scope, fromRetry, raw, planToFinish }
    if (demand) ctx.checks.active = { owner: op, token: demand }
    let outcome = failed(op.scope, 'executor-did-not-start')
    const promise = Promise.resolve().then(async () => {
      op.started = true
      if (live(op)) outcome = await work(op)
      return outcome.ok
    }).finally(() => {
      if (flight !== op) return
      if (automatic) finishCheck(op, outcome)
      flight = undefined
      settleDemand(op, outcome)
      drainChecks(op)
      if (!flight) checking.value = false
    })
    checking.value = true
    return promise
  }

  function followup() {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
  }

  function discardPending(ctx) {
    ctx.checks.pending?.resolve(false)
    ctx.checks.pending = undefined
  }

  function settleDemand(op, outcome, { detached = false } = {}) {
    const { ctx } = op
    const { active, pending } = ctx.checks
    const decision = settleCheck({ outcome, sameContext: current(ctx), ownsDemand: active?.owner === op,
      currentScope: ctx.scope, visible: visible(), detached })
    if (decision === 'ignore') return
    ctx.checks.active = undefined
    if (decision === 'carry') {
      if (pending) active.token.resolve(pending.promise)
      else ctx.checks.pending = active.token
    } else active.token.resolve(decision === 'ack' && outcome.ok)
  }

  function detachCheck(ctx) {
    const old = flight
    flight = undefined
    settleDemand(old, { kind: 'detached', scope: old.scope, reason: 'mode-published', ok: false }, { detached: true })
    old.retry?.waiter?.resolve(false)
    // The publisher is synchronous. Wait for its state to be installed, not
    // for the detached request (which may never settle).
    queueMicrotask(() => {
      if (!current(ctx) || flight || !ctx.checks.pending) return
      if (visible()) void check()
      else discardPending(ctx)
    })
    checking.value = false
  }

  function drainChecks(op) {
    const { ctx, retry } = op
    const general = ctx.checks.pending
    const timer = retry?.token === deferred.value && retry?.token.scope === ctx.scope ? retry.token : undefined
    const canCheck = visible() && (general || timer)
    const result = canCheck ? check(general ? undefined : timer, timer) : false
    if (!canCheck && timer) waitForEvent(timer, hiddenWait)
    if (!canCheck && general) discardPending(ctx)
    retry?.waiter?.resolve(timer ? result : false)
  }

  function check(fromRetry, consumedPlan = fromRetry) {
    const ctx = context
    if (!ctx || (fromRetry && (fromRetry.ctx !== ctx || fromRetry.scope !== ctx.scope
        || fromRetry !== deferred.value))) return Promise.resolve(false)
    const raw = detect()
    if (flight) {
      const op = flight
      if (fromRetry) {
        if (op.retry?.token !== fromRetry) {
          op.retry?.waiter?.resolve(false)
          op.retry = { token: fromRetry, waiter: ctx.checks.pending ? undefined : followup() }
        }
        return (ctx.checks.pending ?? op.retry.waiter).promise
      }
      // Calls before an ordinary check has started sampling can share it.
      // Once it starts, keep one genuine event through every awaited stage.
      const active = ctx.checks.active
      if (active?.owner === op && !op.started && op.raw === raw) return active.token.promise
      if (!ctx.checks.pending) {
        // Promotion preserves the shared Promise but makes it exclusively a
        // general demand: invalidating the timer can no longer settle it.
        ctx.checks.pending = op.retry?.waiter ?? followup()
        if (op.retry) op.retry.waiter = undefined
      }
      return ctx.checks.pending.promise
    }
    const demand = fromRetry ? undefined : ctx.checks.pending ?? followup()
    if (demand) ctx.checks.pending = undefined
    const planToFinish = consumedPlan ?? deferred.value
    const promise = run(ctx, async op => {
      let scope = op.scope
      const stopped = reason => superseded(scope, reason)
      try {
        let id, localFailed = false
        const loadProfile = async () => {
          try { const value = await coordination.profile(); return uuid.test(value ?? '') ? value : null }
          catch { localFailed = true; return null }
        }
        // Publish a first snapshot without waiting for IndexedDB so a manual
        // end can start even if opening the database stalls.
        const knownTrip = state.value?.temporary
        if (knownTrip) id = await loadProfile()
        if (!live(op)) return stopped('executor-detached')
        let snapshot = await readForDecision(op, raw, id)
        if (!knownTrip && snapshot?.temporary) {
          scope = op.scope
          id = await loadProfile()
          if (!owns(op, snapshot)) return stopped('profile-scope-changed')
          if (id) snapshot = await readForDecision(op, raw, id)
        }
        if (snapshot === detectionStale || (live(op) && detect() !== raw)) return stopped('detection-changed')
        if (snapshot === null && live(op) && op.scope === scope) {
          error.value ||= readError
          return failed(scope, 'read-unavailable')
        }
        if (!snapshot || !owns(op, snapshot)) return stopped('read-discarded')
        scope = op.scope
        if (fromRetry) {
          if (fromRetry.scope !== op.scope || fromRetry.version !== snapshot.zone_version
              || fromRetry !== deferred.value) return stopped('stale-timer')
        }
        if (snapshot.temporary && !id)
          return evaluated(scope, localFailed ? 'profile-storage' : 'profile-missing')
        if (!snapshot.detected_key)
          return { ...evaluated(scope, 'unsupported-detection'), message: raw ? invalidMessage : unknownZone }
        if (snapshot.temporary && planToFinish && id !== planToFinish.id && (fromRetry || !snapshot.initiator))
          return evaluated(scope, 'profile-replaced')
        if (fromRetry && !atHome(snapshot))
          return evaluated(scope, snapshot.detected_key === snapshot.primary_key ? 'no-proof' : 'device-away')
        if (!automaticConflict() && (!atHome(snapshot) || ![conflictMessage, writeError].includes(error.value))) clearError()
        if (!snapshot.primary) return await write(op, 'initialize', raw, null, snapshot)
        if (id && atHome(snapshot)) return await attemptReturn(op, raw, id, snapshot, fromRetry)
        const priorConflict = automaticConflict() ? writeNotice : undefined
        const observation = await observeDestination(op, raw, id, snapshot)
        if (!current(ctx)) return { kind: 'context-ended', ok: false }
        if (!owns(op, snapshot)) return superseded(scope, 'destination-detached')
        if (observation.kind === 'superseded' || detect() !== raw) {
          // No evaluation of the new detection. A genuine event, not a
          // same-scope retry, can start a fresh check.
          error.value = automaticConflict() ? conflictDetectionWait : detectionWait
          return superseded(scope, 'destination-detection-changed')
        }
        if (observation.kind === 'failed') {
          error.value = observation.reason === 'destination-storage-unavailable' ? storageReturn : proofReturn
        } else if (priorConflict && writeNotice === priorConflict && automaticConflict()) clearError()
        return { ...observation, deviceAway: snapshot.detected_key !== snapshot.primary_key }
      } catch {
        if (!live(op) || op.scope !== scope) return stopped('read-detached')
        if (detect() !== raw) return stopped('detection-changed')
        if (!automaticConflict() && !(fromRetry && deferred.value !== fromRetry
          && [storageReturn, manualReturn].includes(error.value))) error.value = readError
        return failed(scope, 'read-failed')
      }
    }, { automatic: true, fromRetry, raw, demand, planToFinish })
    return demand?.promise ?? promise
  }

  function apply(action, zone = null, detectedOffer = null) {
    const ctx = context
    const snapshot = state.value
    if (!snapshot || (detectedOffer && detectedOffer !== offer.value)) return Promise.resolve(false)
    if (action === 'end') return endManually(ctx, snapshot)
    return run(ctx, async op => {
      clearError()
      manualIssue.value = null
      let id = null
      if (action === 'temporary') {
        try { id = await coordination.ensureProfile(makeId) } catch { /* No durable participant. */ }
        if (!owns(op, snapshot)) return failed(op.scope, 'activation-detached')
        if (!uuid.test(id ?? '')) {
          error.value = storageMessage
          return failed(op.scope, 'profile-unavailable')
        }
      }
      if (detectedOffer && detect() !== detectedOffer.raw) {
        offer.value = null
        error.value = conflictMessage
        return failed(op.scope, 'offer-expired')
      }
      return write(op, action, zone, id, snapshot, { destination: detectedOffer?.key })
    })
  }

  async function endManually(ctx, reviewed) {
    if (!ctx || !reviewed.temporary || manualFlight || ctx.scope.zone !== numberVersion(reviewed.zone_version)) return false
    // Manual failure is not evidence about the automatic attempt. Only a
    // confirmed change of mode invalidates it. CAS arbitrates concurrent writes.
    const op = manualFlight = { ctx, scope: ctx.scope, manual: true }
    manualBusy.value = true
    if (!automaticConflict()) clearError()
    manualIssue.value = null
    try {
      const options = { transitionNotice: conflictMessage }
      let latest = await readForDecision(op, detect(), null, options)
      if (latest && owns(op, latest) && !fresh(op, latest)) latest = await reread(op, detect(), null, options)
      if (!live(op) || latest === undefined) return false
      if (!latest) { manualIssue.value = { action: 'end', message: readError }; return false }
      if (!latest.temporary) return true
      if (latest.zone_version !== reviewed.zone_version) {
        error.value = conflictMessage
        manualIssue.value = { action: 'end', message: conflictMessage }
        return false
      }
      return (await write(op, 'end', null, null, latest)).ok
    } catch {
      if (live(op)) manualIssue.value = { action: 'end', message: readError }
      return false
    } finally {
      if (manualFlight === op) {
        manualFlight = undefined
        manualBusy.value = false
      }
    }
  }

  const accept = action => {
    const candidate = offer.value
    if (!candidate || (candidate.atPrimary && action === 'temporary')) return Promise.resolve(false)
    return apply(action, action === 'end' ? null : candidate.raw, candidate)
  }
  return { state, offer, error: userError, notice, busy, manualBusy, calendarEpoch, changeContext, check: () => check(), pauseRetry, keep, accept, apply }
}

export function usePlannerTimeZone({ auth, route, createTransport, ...options }) {
  const zones = createPlannerTimeZone(options)
  let generation = 0
  const account = computed(() => auth.isReady && route.meta?.requiresAuth ? auth.user?.id ?? null : null)
  watch([account, () => auth.sessionGeneration], ([id, sessionGeneration]) => {
    const version = ++generation
    const repo = id && createPlannerRepository(createTransport(id, () =>
      generation === version && account.value === id && auth.sessionGeneration === sessionGeneration,
    sessionGeneration), id)
    zones.changeContext(id, repo)
    if (id) void zones.check()
  }, { immediate: true, flush: 'sync' })
  watch(() => route.name, name => {
    if (name === 'planner' || name === 'settings') void zones.check()
  })
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    // Browsers often emit both visibilitychange and focus for one return.
    let active = !document.hidden && document.hasFocus()
    const onBlur = () => { active = false }
    const onReturn = () => {
      if (document.hidden) { active = false; zones.pauseRetry(); return }
      if (!active) {
        active = true
        void zones.check()
      }
    }
    const onOnline = () => { if (!document.hidden) void zones.check() }
    document.addEventListener('visibilitychange', onReturn)
    window.addEventListener('focus', onReturn)
    window.addEventListener('blur', onBlur)
    window.addEventListener('online', onOnline)
    onScopeDispose(() => {
      document.removeEventListener('visibilitychange', onReturn)
      window.removeEventListener('focus', onReturn)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('online', onOnline)
    })
  }
  onScopeDispose(() => {
    generation += 1
    zones.changeContext()
  })
  return zones
}
