import { computed, onScopeDispose, ref, toRaw, watch } from 'vue'
import { completionChoices, createDraftFingerprint, createPlannerRepository, isCalendarDay, plannerWriteMessage } from '../lib/planner.js'
import { isPlannerNotSent } from '../lib/planner-transport.js'
import { checkQuantityPayload, quantityDecimal } from '../lib/planner-quantity.js'
import { correctionReasonRules, plannerText, taskTitleRules, unitLabelRules } from '../lib/planner-text.js'
import { plannerQuantityEnabled } from '../lib/planner-features.js'
import { acquirePlannerJournal, isCommandJournalConflict, isCommandJournalUnavailable, isStaleJournalCorrection } from '../lib/command-journal.js'
import { booleanCreateEntry, booleanCreateGroup, booleanCreateOutcome, isBooleanCreate, readLegacyBoolean } from '../lib/planner-boolean-journal.js'
import { isHistoricalBooleanCorrection, quantityCreateEntry, quantityCreateGroup, quantityMutationGroup, quantityOutcome, readLegacyQuantity, staleActionBlock } from '../lib/planner-quantity-journal.js'
import { journalId } from '../lib/command-identity.js'

const applied = result => ['applied', 'unchanged', 'replayed'].includes(result)
const refreshError = 'Не вдалося оновити список. Оновіть його перед наступною дією.'
const snapshotError = 'Збережені параметри планування не відповідають завданню. Історію не змінено.'
const draftProtocol = 1
const quantityDraftProtocol = 2
const quantityDraft = draft => draft?.protocol === quantityDraftProtocol
const draftChanged = 'Чернетку вже змінено в іншій вкладці. Оновіть список. Введення не надіслано.'
const deleteReconciled = 'Після звірки завдання відсутнє у вашому акаунті. Який запит його видалив, не підтверджено.'
const consumedDraftMessage = 'Попередній UUID більше недоступний. Чернетку збережено. Її можна відкинути або явно створити нове завдання.'
const correctionStorageError = 'Історичне виправлення не надіслано: для безпечного повтору потрібен IndexedDB. Введення залишено у формі.'
const staleMessage = 'Початкову зміну не зафіксовано: версія завдання вже застаріла. Перегляньте актуальні дані або архівуйте спробу.'
const unresolvedBooleanCreate = new Map([
  ['unavailable', 'Завдання або акаунт недоступні. Перевірте акаунт і оновіть список; введення збережено.'],
  ['conflict', 'Сервер повідомив про конфлікт. Оновіть список перед точним повтором; введення збережено.'],
  ['incompatible_snapshot', 'Збережений план несумісний. Звірте його перед повтором; введення збережено.'],
  ['invalid', 'Сервер відхилив дані, але не підтвердив недоступність UUID. Чернетку можна відкласти для звірки.'],
])

export function usePlanner({ auth, client, createTransport, storage, enableQuantity = plannerQuantityEnabled, journal }) {
  const lease = journal ? null : acquirePlannerJournal()
  journal ??= lease.journal
  const title = ref('')
  const explicitDay = ref('')
  const items = ref([])
  const error = ref('')
  const busy = ref(false)
  const ready = ref(false)
  const needsReload = ref(false)
  const journalStatus = ref('opening')
  const journalChecking = ref(false)
  const journalMessage = computed(() => ({
    blocked: 'Журнал Planner заблоковано. Закрийте або оновіть старі вкладки та натисніть «Перевірити журнал».',
    timeout: 'Журнал Planner не відповідає. Закрийте або оновіть старі вкладки, якщо вони відкриті, та натисніть «Перевірити журнал».',
    unavailable: 'Журнал Planner недоступний. Перевірте доступ до сховища браузера та натисніть «Перевірити журнал».',
  }[journalStatus.value] ?? ''))
  const pending = ref(null)
  const postponedDrafts = ref([])
  const draftChecks = ref([])
  const draftConflicts = ref([])
  const journalEntries = ref([])
  const reconciliationCandidate = ref(null)
  const draftNeedsRecovery = ref(false)
  const completion = ref(null)
  const logicalDay = ref('')
  const selectedDay = computed({
    get: () => explicitDay.value || logicalDay.value,
    set: day => { explicitDay.value = day },
  })
  const oldestOpenWeek = ref('')
  const quantityAvailable = ref(false)
  const quantityHistoryMode = ref('simple')
  const quantityAttempts = ref([])
  const staleAttemptHistory = ref([])
  const quantityAcknowledged = ref(null)
  const quantityNotice = ref('')
  let completionAttempt
  let generation = 0
  let repository
  let journalRows = []
  let journalRead = 0
  let journalDirty = false
  let journalCheck
  const visibleCreateGroups = enableQuantity ? [booleanCreateGroup, quantityCreateGroup] : [booleanCreateGroup]
  const legacyStorage = () => storage ?? globalThis.localStorage
  let channel
  let deadlineTimer
  if (typeof window !== 'undefined') {
    try { channel = new BroadcastChannel('planner-command-journal') } catch { /* focus and reload still work */ }
    if (channel) channel.onmessage = ({ data }) => {
      if (data?.accountId === auth.user?.id) updateOnNotification()
    }
    window.addEventListener('focus', onFocus)
  }
  onScopeDispose(() => {
    generation += 1
    repository = null
    lease?.release()
    channel?.close()
    clearTimeout(deadlineTimer)
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onFocus)
    }
  })

  const active = computed(() => items.value.filter(item => !item.archived_at))
  const undated = computed(() => active.value.filter(item => !isCalendarDay(item.occurrence?.planned_day)))
  const selected = computed(() => active.value.filter(item => item.occurrence?.planned_day === selectedDay.value))
  const archived = computed(() => items.value.filter(item => item.archived_at)
    .sort((a, b) => Date.parse(b.archived_at) - Date.parse(a.archived_at)))

  function setPending(draft) {
    pending.value = draft
    draftNeedsRecovery.value = Boolean(draft?.recoverable)
    title.value = draft?.title ?? ''
  }

  function manageCreate(id, action, accountId = auth.user?.id, expected) {
    if (!id || accountId !== auth.user?.id || (action === 'postpone' && pending.value?.id !== id)) return false
    const draft = pending.value?.id === id ? pending.value : postponedDrafts.value.find(row => row.id === id)
    if (!draft) return false
    if (quantityDraft(draft)) return manageQuantity(id, action)
    const revision = expected ?? draft.journalVersion
    return run(async (_repo, version) => {
      await importJournal(accountId)
      if (version !== generation) return false
      return changeCreateJournal(accountId, version, () =>
        journal.manageBoolean(accountId, id, action, revision, visibleCreateGroups))
    }, 'Не вдалося змінити збережену чернетку.', { loading: true, requiresJournal: true })
  }
  const postponeDraft = (id = pending.value?.id, accountId, expected) => manageCreate(id, 'postpone', accountId, expected)
  const resumeDraft = (id, accountId, expected) => pending.value ? false : manageCreate(id, 'resume', accountId, expected)
  const discardDraft = (id, accountId, expected) => manageCreate(id, 'discard', accountId, expected)

  function showDraft(row) {
    if (isBooleanCreate(row)) return {
      id: row.id, protocol: draftProtocol, journalVersion: row.journalVersion,
      draftRevision: row.draftRevision ?? 0,
      ...row.command.payload,
      ...(row.state === 'rejected' && { rejected: row.reason }),
      ...(row.state === 'recovery' && { recoverable: true }),
      ...(row.state === 'disputed' && { disputed: true }),
    }
    const { title, day, ...quantity } = row.command.payload
    return { id: row.id, protocol: quantityDraftProtocol, title, day, quantity,
      ...(row.state === 'rejected' && { rejected: true }) }
  }

  async function importJournal(accountId, correctionTask) {
    let source, legacy, quantity
    try {
      source = legacyStorage()
      legacy = readLegacyBoolean(source, accountId)
      // Scan for collisions even with the feature off; unrelated Quantity
      // entries stay in their legacy slots until the feature is enabled.
      quantity = readLegacyQuantity(source, accountId)
    } catch {
      // Reconsider already saved inactive variants with this tab's feature
      // flags even when its browser cannot read the legacy source.
      legacy = { entries: [], retired: [] }
      quantity = []
    }
    // There is no atomic compare-and-delete across localStorage and IndexedDB.
    // Keep both legacy sources read-only; journaled provenance recognizes a
    // repeat of the exact Quantity intent even after its terminal transition.
    if (correctionTask) await journal.importLegacyCorrections(accountId, { ...legacy, quantity }, correctionTask)
    else await journal.importLegacyBoolean(accountId, { ...legacy, quantity }, visibleCreateGroups)
  }

  async function readJournal(accountId, version, preserveTitle = false) {
    const seq = ++journalRead
    const { active: rows, checks = [], conflicts = [], unresolved = [], staleHistory = [] } = await journal.snapshot(accountId)
    if (version !== generation || seq !== journalRead) return
    journalRows = rows
    draftChecks.value = checks.map(row => ({ ...showDraft(row), state: row.state, observed: row.observed,
      reason: row.reason, action: row.command.action }))
    draftConflicts.value = conflicts
    journalEntries.value = unresolved
    const candidate = reconciliationCandidate.value
    if (candidate && ![...rows, ...checks].some(row => row.id === candidate.id
      && row.journalVersion === candidate.expectedVersion)) reconciliationCandidate.value = null
    quantityAttempts.value = rows.filter(row => row.kind === 'mutation'
      && (enableQuantity || isHistoricalBooleanCorrection(row))).map(row => ({
      ...row.command, id: row.id, taskId: journalId(row.command.taskId), base: row.base,
      ...(row.state !== 'pending' && { status: row.state, reason: row.reason }),
      ...(row.state === 'stale' && { accountId, journalVersion: row.journalVersion, reviewRequired: row.reviewRequired }),
    }))
    staleAttemptHistory.value = staleHistory.filter(({ row }) => enableQuantity || isHistoricalBooleanCorrection(row))
    const creates = rows.filter(row => row.kind === 'create' && visibleCreateGroups.includes(row.group))
    postponedDrafts.value = creates.filter(row => row.postponed).map(showDraft)
    const active = creates.filter(row => !row.postponed)
    const row = active.find(entry => entry.id === pending.value?.id)
    if (row) {
      // Updating metadata must not overwrite title edits in an open form.
      pending.value = showDraft(row)
      draftNeedsRecovery.value = row.state === 'recovery'
    } else {
      const draft = active[0] ? showDraft(active[0]) : null
      const input = title.value
      if (draft || pending.value) setPending(draft)
      if (preserveTitle) title.value = input
    }
  }

  function notifyJournal(accountId) {
    try { channel?.postMessage({ accountId }) } catch { /* not a correctness primitive */ }
  }

  function updateOnNotification() {
    if (!repository || journalStatus.value !== 'ready') return
    if (busy.value || journalChecking.value) { journalDirty = true; return }
    const version = generation
    readJournal(auth.user.id, version, true).catch(cause => {
      if (version !== generation) return
      if (isCommandJournalUnavailable(cause)) markJournalUnavailable(cause)
      else if (!error.value) error.value = 'Не вдалося прочитати журнал Planner.'
    })
  }

  function markJournalUnavailable(cause) {
    journalStatus.value = cause?.openFailure ?? 'unavailable'
  }

  function checkJournal() {
    if (!repository) return Promise.resolve(false)
    if (journalCheck) return journalCheck
    const version = generation, accountId = auth.user.id
    journalChecking.value = true
    journalCheck = (async () => {
      try {
        try { await importJournal(accountId) } catch (cause) {
          if (version !== generation) return false
          if (isCommandJournalUnavailable(cause)) throw cause
          // An unrelated legacy source failure must not bar task-scoped
          // historical correction import; that path has its own durable gate.
          if (!error.value) error.value = cause.message
        }
        if (version !== generation) return false
        await readJournal(accountId, version, Boolean(title.value))
        if (version !== generation) return false
        journalStatus.value = 'ready'
        return true
      } catch (cause) {
        if (version === generation) markJournalUnavailable(cause)
        return false
      } finally {
        if (version === generation) {
          journalCheck = undefined
          journalChecking.value = false
          if (journalDirty) { journalDirty = false; updateOnNotification() }
        }
      }
    })()
    return journalCheck
  }

  function onFocus() {
    if (oldestOpenWeek.value && !busy.value) reload()
    else updateOnNotification()
  }

  function scheduleDeadline(result, repo, version) {
    clearTimeout(deadlineTimer)
    if (typeof window === 'undefined' || !result.server_now) return
    const serverNow = Date.parse(result.server_now)
    const deadlines = [result.next_close_at, ...result.items.filter(item => !item.lifecycle?.week_closed)
      .map(item => item.lifecycle?.closes_at)].map(value => Date.parse(value)).filter(time => time > serverNow)
    if (!deadlines.length) return
    const delay = Math.min(...deadlines) - serverNow
    deadlineTimer = setTimeout(() => {
      if (version !== generation || repo !== repository) return
      if (!busy.value) reload()
      // In-flight mutations already refresh; do not interrupt or replace a draft.
    }, Math.min(delay + 50, 2147483647))
  }

  function observationRevisions(verifyId) {
    const toReconcile = new Map(journalRows.filter(row => isBooleanCreate(row) && row.state === 'pending')
      .map(row => [row.id, row.journalVersion]))
    for (const draft of draftChecks.value) if (draft.state === 'observed' || draft.id === verifyId) {
      toReconcile.set(draft.id, draft.journalVersion)
    }
    return toReconcile
  }

  async function observeBoolean(items, toReconcile, accountId, version) {
    if (version !== generation || journalStatus.value !== 'ready' || !toReconcile.size) return
    const matches = items.filter(item => toReconcile.has(journalId(item.id)) && item.occurrence && item.snapshot_compatible)
      .map(item => snapshotObservation(item, toReconcile.get(journalId(item.id))))
    if (!matches.length) return
    try {
      if (await journal.reconcileBoolean(accountId, matches)) {
        notifyJournal(accountId)
        if (version === generation) await readJournal(accountId, version, true)
      }
    } catch (cause) {
      if (version !== generation) return
      if (isCommandJournalUnavailable(cause) && cause.openFailure) markJournalUnavailable(cause)
      else if (!error.value) error.value = cause.message
    }
  }

  async function refresh(repo, version, { probe = false, verifyId = null, waitForJournal = true } = {}) {
    const accountId = auth.user.id
    const toReconcile = journalStatus.value === 'ready' ? observationRevisions(verifyId) : new Map()
    const result = await repo.load({ probe })
    if (version !== generation) return false
    if (!result || !isCalendarDay(result.logical_day)) throw new Error(refreshError)
    items.value = result.items
    logicalDay.value = result.logical_day
    oldestOpenWeek.value = isCalendarDay(result.oldest_open_week) ? result.oldest_open_week : ''
    scheduleDeadline(result, repo, version)
    quantityAvailable.value = repo.quantityAvailable()
    quantityHistoryMode.value = result.settings?.quantity_history_mode === 'detailed' ? 'detailed' : 'simple'
    ready.value = true
    needsReload.value = false
    const observation = observeBoolean(result.items, toReconcile, accountId, version)
    if (waitForJournal) await observation
    return version === generation
  }

  async function sync(repo, version, verifyId, waitForJournal) {
    try {
      return await refresh(repo, version, { verifyId, waitForJournal })
    } catch {
      if (version === generation) needsReload.value = true
      return false
    }
  }

  async function run(action, fallback, { loading = false, requiresJournal = false } = {}) {
    if (busy.value || !repository || (!loading && (!ready.value || needsReload.value))) return false
    if (requiresJournal && journalStatus.value !== 'ready') {
      error.value = typeof requiresJournal === 'string' ? requiresJournal
        : journalMessage.value || 'Дочекайтеся перевірки журналу Planner. Введення не надіслано.'
      return false
    }
    const version = generation
    const repo = repository
    busy.value = true
    error.value = ''
    quantityNotice.value = ''
    try {
      return await action(repo, version)
    } catch (cause) {
      if (version === generation) {
        const storageFailure = cause?.openFailure ? cause : cause?.cause
        if (isCommandJournalUnavailable(storageFailure) && storageFailure.openFailure) markJournalUnavailable(storageFailure)
        error.value = cause instanceof Error ? cause.message : fallback
      }
      return false
    } finally {
      if (version === generation) {
        busy.value = false
        if (journalDirty) { journalDirty = false; updateOnNotification() }
      }
    }
  }

  function reload() {
    if (busy.value || !repository) return Promise.resolve(false)
    const repo = repository, version = generation, accountId = auth.user.id
    const previous = observationRevisions()
    const load = run(async (repo, version) => {
      try {
        return await refresh(repo, version, { probe: true, waitForJournal: false })
      } catch (cause) {
        if (version === generation) {
          needsReload.value = true
          quantityAvailable.value = repo.quantityAvailable()
        }
        throw cause
      }
    }, refreshError, { loading: true })
    if (journalMessage.value) return load // Only the explicit check retries unavailable storage.
    const journalLoad = checkJournal()
    return load.then(async loaded => {
      if (!loaded || !await journalLoad || version !== generation) return loaded && version === generation
      // Never compare a list response with a journal revision discovered after
      // that request started. Read fresh observations for newly discovered rows.
      const revisions = observationRevisions()
      for (const [id, revision] of previous) if (revisions.get(id) === revision) revisions.delete(id)
      if (revisions.size) {
        try {
          const snapshot = await repo.load()
          if (snapshot && isCalendarDay(snapshot.logical_day)) await observeBoolean(snapshot.items, revisions, accountId, version)
        } catch { /* Optional observation; the server list already loaded. */ }
      }
      return version === generation
    })
  }

  // Only the form's own admission may repin it to a new draft. Comparing
  // again at submit keeps a Vue update or storage notification from retargeting it.
  function matchesCreateForm(expected, draft) {
    return !expected || (expected.accountId === auth.user?.id
      && expected.id === (draft?.id ?? null)
      && (!draft || expected.quantity === quantityDraft(draft))
      && (!draft || expected.fingerprint === createDraftFingerprint(draft))
      && (!draft || quantityDraft(draft) || expected.draftRevision === draft.draftRevision)
      && (!draft || expected.mode === 'correct'
        || (expected.title === draft.title && (expected.day || null) === (draft.day ?? null)))
      && expected.mode === (draftNeedsRecovery.value ? 'recover' : draft?.rejected ? 'correct' : draft ? 'retry' : 'new'))
  }

  const snapshotObservation = (item, expectedVersion) => ({
    id: journalId(item.id), expectedVersion, title: item.title, day: item.occurrence?.planned_day ?? null,
    compatible: item.metric === 'binary' && Boolean(item.occurrence && item.snapshot_compatible),
  })

  function checkDraft(id, accountId, expectedVersion) {
    if (accountId !== auth.user?.id) return false
    return run(async (repo, version) => {
      reconciliationCandidate.value = null
      await importJournal(accountId)
      if (version !== generation) return false
      const { active, checks = [] } = await journal.snapshot(accountId)
      const row = [...active, ...checks].find(candidate => isBooleanCreate(candidate) && candidate.id === id
        && candidate.journalVersion === expectedVersion && ['pending', 'acknowledged', 'observed', 'needs_review'].includes(candidate.state))
      if (!row) throw new Error(draftChanged)
      // Do not run refresh's automatic reducer on this snapshot. The user
      // must first see it and then explicitly accept the observed state.
      const result = await repo.load()
      if (version !== generation) return false
      if (!result || !isCalendarDay(result.logical_day)) throw new Error(refreshError)
      const item = result.items.find(item => journalId(item.id) === id)
      const observed = item && snapshotObservation(item, expectedVersion)
      if (!observed?.compatible || observed.title !== row.command.payload.title.trim() || observed.day !== row.command.payload.day) {
        if (observed) await journal.reconcileBoolean(accountId, [observed])
        if (version !== generation) return false
        await readJournal(accountId, version, true)
        if (version === generation) error.value = 'У списку немає сумісного збігу. Збережений намір не закрито.'
        return false
      }
      reconciliationCandidate.value = { ...observed, accountId }
      return true
    }, 'Не вдалося звірити збережену чернетку.', { requiresJournal: true })
  }

  function confirmDraft(id, accountId) {
    const candidate = reconciliationCandidate.value
    if (candidate?.id !== id || candidate.accountId !== accountId || accountId !== auth.user?.id) return false
    return run(async (_repo, version) => {
      reconciliationCandidate.value = null
      await importJournal(accountId)
      if (version !== generation) return false
      const changed = await changeCreateJournal(accountId, version, () =>
        journal.reconcileBoolean(accountId, [{ ...toRaw(candidate), explicit: true }]))
      if (!changed && version === generation) throw new Error(draftChanged)
      return changed
    }, 'Не вдалося зберегти звірку.', { loading: true, requiresJournal: true })
  }

  async function changeCreateJournal(accountId, version, change) {
    try {
      const changed = await change()
      if (changed) notifyJournal(accountId)
      if (version !== generation) return false
      await readJournal(accountId, version)
      return version === generation && changed
    } catch (cause) {
      if (version === generation && isCommandJournalConflict(cause)) {
        await readJournal(accountId, version, true)
      }
      throw cause
    }
  }

  async function sendBoolean(repo, version, accountId, { row, dispatchId }, expected, verifying = false) {
    notifyJournal(accountId)
    if (version !== generation) {
      // This continuation knows it never sent the RPC, unlike a crashed tab.
      await journal.settleBoolean(accountId, row.id, dispatchId, 'not_sent', visibleCreateGroups)
      return false
    }
    const draft = showDraft(row)
    if (!verifying) setPending(draft)
    expected?.admitted?.(draft.id, createDraftFingerprint(draft))
    let result, notSent
    try { result = await repo.booleanCreateCommand(row.command) } catch (cause) {
      if (isPlannerNotSent(cause)) notSent = cause
    }
    const outcome = booleanCreateOutcome(row.command.action, result)
    // Even a delayed reply after switching accounts is scoped to the original flight.
    const settle = () => journal.settleBoolean(accountId, row.id, dispatchId,
      notSent ? 'not_sent' : { kind: outcome, ...(typeof result === 'string' && { response: result }) }, visibleCreateGroups)
    let state
    // Retry the *local write*, never the RPC, after an interrupted commit.
    // Reapplying the same dispatch is safe even if the first commit won.
    try { state = await settle() } catch {
      try { state = await settle() } catch (cause) {
        if (version === generation) await readJournal(accountId, version, true).catch(() => {})
        throw cause
      }
    }
    notifyJournal(accountId)
    if (version !== generation) return false
    await readJournal(accountId, version, verifying)
    if (version !== generation) return false
    if (notSent) throw notSent
    const loaded = await sync(repo, version, verifying && result === 'unchanged' ? row.id : null)
    if (version !== generation) return false
    if (state !== 'replaced' && state !== 'discarded') {
      state = await journal.booleanState(accountId, row.id)
      if (version !== generation) return false
    }
    if (state === 'confirmed' || state === 'reconciled' || (state === 'acknowledged' && outcome === 'success')) {
      if (!loaded) error.value = `Завдання створено. ${refreshError}`
      return true
    }
    if (state === 'replaced' || state === 'discarded') {
      error.value = 'Інша вкладка вже замінила або відкинула цю чернетку.'
      return false
    }
    error.value = state === 'rejected'
      ? 'Тиждень закрито. Відкрийте збережену чернетку й оберіть іншу дату.'
      : state === 'recovery'
        ? consumedDraftMessage
        : ['disputed', 'needs_review', 'observed', 'quarantined', 'acknowledged'].includes(state)
          ? 'Збережений намір не підтверджено. Перегляньте чернетки для звірки.'
        : (unresolvedBooleanCreate.get(result) ?? plannerWriteMessage(result)
          ?? 'Не вдалося підтвердити створення. Повторна спроба використає той самий UUID.')
          + (loaded ? '' : ` ${refreshError}`)
    return false
  }

  function verifyDraft(id, accountId, revision) {
    const draft = draftChecks.value.find(row => row.id === id)
    if (!draft || auth.user?.id !== accountId || revision !== draft.draftRevision) return false
    return run(async (repo, version) => {
      await importJournal(accountId)
      if (version !== generation) return false
      try {
        const flight = await journal.admitBoolean(accountId, { source: toRaw(draft), mode: 'verify', groups: visibleCreateGroups })
        return await sendBoolean(repo, version, accountId, flight, undefined, true)
      } catch (cause) {
        if (version === generation && isCommandJournalConflict(cause)) await readJournal(accountId, version, true)
        throw cause
      }
    }, 'Не вдалося звірити збережену чернетку.', { requiresJournal: true })
  }

  async function submitDraft(day, recover, expected) {
    return run(async (repo, version) => {
      const accountId = auth.user.id
      const draft = pending.value
      if (!matchesCreateForm(expected, draft) || quantityDraft(draft)) throw new Error(draftChanged)
      if (recover !== Boolean(draft?.recoverable) || draft?.disputed) return false
      const mode = recover ? 'recover' : draft?.rejected ? 'correct' : draft ? 'retry' : 'new'
      let entry
      if (mode !== 'retry') {
        const text = plannerText(recover ? draft.title : expected?.title ?? draft?.title ?? title.value, taskTitleRules)
        const selected = recover ? draft.day : day || null
        if (selected && !isCalendarDay(selected)) throw new Error('Оберіть коректну дату.')
        if (mode === 'correct' && selected === draft.day) throw new Error('Оберіть іншу дату або залиште завдання без дати.')
        entry = booleanCreateEntry(crypto.randomUUID(), text, selected)
      }
      await importJournal(accountId)
      if (version !== generation) return false
      let flight
      try {
        flight = await journal.admitBoolean(accountId, { source: draft && toRaw(draft), entry, mode,
          version: items.value.find(item => item.id === draft?.id)?.planner_version, groups: visibleCreateGroups })
      } catch (cause) {
        if (version === generation && isCommandJournalConflict(cause)) {
          expected?.onJournalConflict?.()
          await readJournal(accountId, version, true)
        }
        throw cause
      }
      return sendBoolean(repo, version, accountId, flight, expected)
    }, 'Не вдалося створити завдання.', { requiresJournal: true })
  }

  const create = (day = '', config = null, expected = undefined) => {
    const draft = pending.value
    if (expected ? expected.quantity : quantityDraft(draft) || (config && !draft)) {
      return submitQuantityCreate(day, config, expected ? expected.id : draft?.id, false, expected)
    }
    return submitDraft(day, false, expected)
  }
  const recoverDraft = (expected = undefined) => (expected ? expected.quantity : quantityDraft(pending.value))
    ? submitQuantityCreate('', null, expected ? expected.id : pending.value?.id, true, expected) : submitDraft('', true, expected)

  async function write(repo, version, change, matches = () => false) {
    let result
    try {
      result = await change(repo)
    } catch (cause) {
      if (isPlannerNotSent(cause)) throw cause
      const loaded = await sync(repo, version, null, false)
      if (version !== generation) return false
      if (loaded && matches(items.value)) return true
      error.value = 'Не вдалося підтвердити зміну.'
      if (!loaded) error.value += ` ${refreshError}`
      else if (cause instanceof Error) error.value = cause.message
      return false
    }
    if (version !== generation) return false
    if (result?.startsWith('choose_day:')) return result
    const loaded = await sync(repo, version, null, false)
    if (version !== generation) return false
    if (applied(result)) {
      if (!loaded) error.value = `Зміну збережено. ${refreshError}`
      return true
    }
    if (result === 'unavailable' && loaded && matches(items.value)) return true
    error.value = plannerWriteMessage(result) ?? (result === 'incompatible_snapshot' ? snapshotError : loaded
      ? 'Стан завдання змінився або воно недоступне. Перевірте список і повторіть дію.' : refreshError)
    return false
  }

  const mutation = (change, matches) => run(
    (repo, version) => write(repo, version, change, matches),
    'Не вдалося зберегти зміну.',
  )
  async function sendQuantity(repo, version, accountId, { row, dispatchId }, replay = false) {
    const cmd = row.command
    notifyJournal(accountId)
    const cancelUnsent = async () => {
      await journal.settle(accountId, row.id, dispatchId, { type: 'not_sent' })
      return false
    }
    if (version !== generation) return cancelUnsent()
    try { await readJournal(accountId, version) } catch (cause) {
      await cancelUnsent()
      throw cause
    }
    if (version !== generation) return cancelUnsent()
    let result, loaded, notSent, absent = false
    try { result = await repo.quantityCommand(cmd) } catch (cause) {
      if (isPlannerNotSent(cause)) notSent = cause
    }
    if (result === 'unavailable' && version === generation) {
      if (cmd.action !== 'delete') loaded = await sync(repo, version)
      else if (replay) {
        try { absent = await repo.quantityTaskAbsent(cmd.taskId) } catch { /* no proof of absence */ }
      }
    }
    const missing = loaded && version === generation && quantityAvailable.value && !items.value.some(item => item.id === cmd.taskId)
    const outcome = notSent ? { type: 'not_sent' } : quantityOutcome(cmd, result, missing, absent && version === generation)
    // Settle for the captured owner even when the original view no longer exists.
    const evidence = { ...outcome, ...(typeof result === 'string' && { response: result }),
      ...(outcome.type === 'reconciled' && { source: 'owner_scoped_absence' }) }
    const settle = () => journal.settle(accountId, row.id, dispatchId, evidence,
      () => version === generation && accountId === auth.user?.id)
    let state
    try { state = await settle() } catch { state = await settle() }
    notifyJournal(accountId)
    if (version !== generation) return false
    await readJournal(accountId, version)
    if (version !== generation) return false
    if (notSent) throw notSent
    if (loaded === undefined) loaded = await sync(repo, version)
    if (version !== generation) return false
    if (state === 'reconciled') {
      quantityNotice.value = deleteReconciled + (loaded ? '' : ` ${refreshError}`)
      return true
    }
    if (state === 'confirmed' || (state === 'acknowledged' && outcome.type === 'confirmed')) {
      if (row.kind === 'mutation') quantityAcknowledged.value = cmd
      if (!loaded) error.value = `${row.kind === 'create' ? 'Завдання створено.' : 'Зміну збережено.'} ${refreshError}`
      return true
    }
    if (state === 'quarantined') {
      error.value = 'Збережений намір суперечить іншій чернетці. Перегляньте збережені варіанти.'
    } else if (state === 'recovery') {
      error.value = 'Попередній UUID уже використано, тому точне створення не можна повторити. Введення збережено.'
    } else if (state === 'stale') {
      error.value = staleMessage + (loaded ? '' : ` ${refreshError}`)
    } else if (state !== 'review' && state !== 'rejected') {
      error.value = (row.kind === 'create'
        ? 'Не вдалося підтвердити створення. Повторна спроба використає той самий UUID.'
        : 'Запит не підтверджено. Повторіть збережену дію, а не створюйте нову.') + (loaded ? '' : ` ${refreshError}`)
    } else if (outcome.reason?.startsWith('choose_day:')) {
      error.value = 'Оберіть день не пізніше поточного логічного дня.'
    } else error.value = plannerWriteMessage(outcome.reason) ?? ({
      invalid: row.kind === 'create' ? 'Сервер відхилив чернетку. Виправте введення перед наступною спробою.' : 'Перевірте значення та дату.',
      incompatible_snapshot: snapshotError,
      metric_has_history: 'Метрику не можна змінити, поки є виконання або інші залежні історичні дані.',
      unit_has_history: 'Спершу усуньте виконання, виправлення цілі та інші залежності.',
      execution_consumed: 'Цей запис уже видалено. Щоб додати інший, підтвердьте новий запис.',
      confirm_unit_rename: 'Підтвердьте перейменування одиниці без конвертації.',
      confirm_unit_replace: 'Для заміни одиниці явно оберіть нову ціль або «Без цілі».',
    }[outcome.reason] ?? (loaded ? 'Дані змінилися. Звірте актуальний стан перед повтором.' : refreshError))
    return false
  }

  function submitQuantityCreate(day, config, expectedId, recover, form) {
    const fingerprint = form?.fingerprint
    return run(async (repo, version) => {
      const accountId = auth.user.id
      if (!quantityAvailable.value) throw new Error('Кількісний облік ще недоступний.')
      const current = pending.value
      const expectedVersion = journalRows.find(row => row.id === current?.id)?.journalVersion
      if ((expectedId ?? null) !== (current?.id ?? null) || (current && !quantityDraft(current))
        || !matchesCreateForm(form, current)) throw new Error(draftChanged)
      let entry
      if (recover || current?.rejected || !current) {
        const text = plannerText(recover ? current?.title : form?.title ?? title.value, taskTitleRules)
        const selected = recover ? current?.day : day || null
        const quantity = recover ? current?.quantity : config
        if (selected && !isCalendarDay(selected)) throw new Error('Оберіть коректну дату.')
        if (!quantity) throw new Error('Виправте налаштування кількісного завдання.')
        const next = { ...toRaw(quantity), unit_label: plannerText(quantity.unit_label, unitLabelRules) }
        checkQuantityPayload({ ...next, title: text, day: selected })
        entry = quantityCreateEntry({ id: crypto.randomUUID(), title: text, day: selected, quantity: next })
      }
      await importJournal(accountId)
      if (version !== generation) return false
      let flight
      try {
        flight = entry
          ? await journal.begin(accountId, {
            ...entry,
            replaces: current?.id, expectedVersion, allowedStates: recover ? ['recovery'] : ['rejected'],
            visibleCreateGroups,
          })
          : await journal.retry(accountId, current.id, quantityCreateGroup,
            form ? row => createDraftFingerprint(showDraft(row)) === fingerprint : undefined)
      } catch (cause) {
        if (version === generation && isCommandJournalConflict(cause)) form?.onJournalConflict?.()
        throw cause
      }
      if (version === generation) form?.admitted?.(flight.row.id, createDraftFingerprint(showDraft(flight.row)))
      return sendQuantity(repo, version, accountId, flight)
    }, 'Не вдалося створити кількісне завдання.', { requiresJournal: true })
  }

  const canSend = (action, metric) => action === 'correct_execution' && metric === 'binary'
    ? Boolean(oldestOpenWeek.value) : quantityAvailable.value
  const canSendAttempt = attempt => canSend(attempt.action, attempt.base?.metric)

  function changeQuantity(action, item, payload = {}, reviewedId = null, admitted, onStale, reviewedStale) {
    const historicalBoolean = action === 'correct_execution' && item.metric === 'binary'
    return run(async (repo, version) => {
      const accountId = auth.user.id
      if (!canSend(action, item.metric)) throw new Error('Облік виконань ще недоступний.')
      const attempts = quantityAttempts.value.filter(cmd => cmd.taskId === item.id)
      const reviewed = attempts.find(cmd => cmd.id === reviewedId && ['review', 'rejected', 'stale'].includes(cmd.status)
        && (cmd.action === action || (cmd.action === 'configure' && action === 'correct_goal'
           && (cmd.payload.apply_goal || cmd.payload.plan_goal))))
      const expectedVersion = reviewedStale?.journalVersion ?? journalRows.find(row => row.id === reviewedId)?.journalVersion
      if (reviewedId && !reviewed) {
        throw new Error('Спершу підтвердьте результат попередньої збереженої дії для цього завдання.')
      }
      if ((reviewedStale || reviewed?.status === 'stale') && (!reviewedStale || reviewed?.status !== 'stale'
        || reviewedStale.id !== reviewedId || reviewedStale.accountId !== accountId
        || reviewedStale.journalVersion !== reviewed.journalVersion || reviewed.reviewRequired)) {
        throw new Error('Збережена спроба змінилася. Відкрийте звірку повторно.')
      }
      const latest = items.value.find(row => row.id === item.id)
      if (action === 'correct_execution' && latest?.planner_version !== item.planner_version) {
        onStale?.()
        throw new Error('Версія завдання вже застаріла. Оновіть список і відкрийте корекцію заново.')
      }
      if (reviewed && (!latest || latest.planner_version !== item.planner_version)) {
        throw new Error('Дані знову змінилися. Звірте їх перед новим підтвердженням.')
      }
      if (reviewedStale) {
        const unavailable = staleActionBlock(action, latest)
        if (unavailable) throw new Error(unavailable)
      }
      if (reviewed && ['configure', 'correct_goal', 'add_execution', 'edit_execution', 'delete_execution', 'correct_execution'].includes(action)) {
        const base = reviewed.base
        const replacing = action === 'configure' && reviewed.payload.unit_change === 'replace'
          && payload.unit_change === 'replace' && base?.metric === 'count' && latest.metric === 'count'
        if (!base || (!replacing && (base.metric !== latest.metric || base.quantity_unit_id !== latest.quantity_unit_id))
          || (action !== 'configure' && base.occurrence?.id !== latest.occurrence?.id)) {
          throw new Error('Метрика, одиниця або план змінилися. Відкрийте нову дію.')
        }
      }
      // Validate the final input to a new command, including a reviewed successor.
      // Exact retries below use the journal's command without this preflight.
      const raw = toRaw(payload)
      let next = raw
      if (action === 'rename') {
        next = { ...raw, title: plannerText(raw.title, taskTitleRules) }
      } else if (['configure', 'configure_plan_goal'].includes(action) && raw.metric === 'count') {
        next = { ...raw, unit_label: plannerText(raw.unit_label, unitLabelRules) }
      } else if (action === 'correct_execution') {
        next = { ...raw, reason: plannerText(raw.reason, correctionReasonRules) }
      }
      checkQuantityPayload(next)
      const cmd = {
        id: crypto.randomUUID(), taskId: item.id, action, version: item.planner_version, payload: next,
      }
      let flight
      try {
        // Import this task's legacy corrections before the same durable gate,
        // without depending on the import of unrelated creation drafts.
        await importJournal(accountId, historicalBoolean ? item.id : undefined)
        if (version !== generation) return false
        flight = await journal.begin(accountId, { command: cmd, group: quantityMutationGroup(item.id),
          kind: 'mutation', base: toRaw(item), replaces: reviewedId, expectedVersion,
          allowedStates: reviewedStale ? ['stale'] : ['review', 'rejected'] })
      } catch (cause) {
        if (version === generation && isStaleJournalCorrection(cause)) onStale?.()
        if (historicalBoolean && isCommandJournalUnavailable(cause)) {
          throw new Error(correctionStorageError, { cause })
        }
        if (historicalBoolean && isCommandJournalConflict(cause) && version === generation) {
          await readJournal(accountId, version, true)
        }
        throw cause
      }
      if (version === generation) admitted?.()
      return sendQuantity(repo, version, accountId, flight)
    }, 'Не вдалося зберегти кількісні дані.', { requiresJournal: historicalBoolean ? correctionStorageError : true })
  }

  function retryQuantityAttempt(id) {
    const cmd = quantityAttempts.value.find(row => row.id === id)
    const historicalBoolean = cmd?.action === 'correct_execution' && cmd.base?.metric === 'binary'
    return run(async (repo, version) => {
      const accountId = auth.user.id
      if (!cmd || !canSendAttempt(cmd)) return false
      let flight
      try {
        await importJournal(accountId, historicalBoolean ? cmd.taskId : undefined)
        if (version !== generation) return false
        flight = await journal.retry(accountId, id, quantityMutationGroup(cmd.taskId))
      } catch (cause) {
        if (historicalBoolean && isCommandJournalUnavailable(cause)) throw new Error(correctionStorageError, { cause })
        if (historicalBoolean && isCommandJournalConflict(cause) && version === generation) {
          await readJournal(accountId, version, true)
        }
        throw cause
      }
      return sendQuantity(repo, version, accountId, flight, true)
    }, 'Не вдалося підтвердити дію.', { requiresJournal: historicalBoolean ? correctionStorageError : true })
  }

  function manageQuantity(id, action) {
    return run(async (_repo, version) => {
      const accountId = auth.user.id
      await importJournal(accountId)
      if (version !== generation) return false
      return changeCreateJournal(accountId, version, () => journal.manage(accountId, id, action, visibleCreateGroups))
    }, 'Не вдалося змінити збережену кількісну дію.', { loading: true, requiresJournal: true })
  }
  const discardQuantityAttempt = id => manageQuantity(id, 'discard')
  function archiveStaleAttempt({ id, accountId, journalVersion }) {
    return run(async (_repo, version) => {
      if (accountId !== auth.user.id) return false
      await importJournal(accountId)
      if (version !== generation) return false
      return changeCreateJournal(accountId, version, () => journal.archiveStale(accountId, id, journalVersion))
    }, 'Не вдалося архівувати збережену спробу.', { loading: true, requiresJournal: true })
  }

  async function readQuantityHistory(item, offset = 0, id = null) {
    const version = generation
    if (!repository || !canSend('correct_execution', item.metric)) return null
    const repo = repository
    try {
      const result = item.metric === 'binary'
        ? await repo.executionHistory(item, offset, id) : await repo.quantityHistory(item, offset, id)
      return version === generation ? result : null
    } catch (cause) {
      if (item.metric === 'count' && version === generation && cause?.code === 'PGRST202') {
        quantityAvailable.value = false
        needsReload.value = true
        error.value = 'Кількісний облік недоступний. Оновіть список перед наступною дією.'
      }
      throw cause
    }
  }

  const configureMetric = (item, payload, admitted) => changeQuantity('configure', item, payload, null, admitted)
  const correctQuantityGoal = (item, payload, admitted) => changeQuantity('correct_goal', item, payload, null, admitted)
  function saveQuantityExecution(item, raw, day, id = null, today = false, admitted) {
    if (!isCalendarDay(day)) { error.value = 'Оберіть фактичний день.'; return false }
    let amount
    try { amount = quantityDecimal(raw) } catch (cause) { error.value = cause.message; return false }
    return changeQuantity(id ? 'edit_execution' : 'add_execution', item, {
      execution_id: id ?? crypto.randomUUID(), amount, day, ...(today && { day_intent: 'today' }),
    }, null, admitted)
  }
  const deleteQuantityExecution = (item, id, admitted) => changeQuantity('delete_execution', item, { execution_id: id }, null, admitted)
  const completeQuantity = item => changeQuantity('complete_manual', item)
  const reopenQuantity = item => changeQuantity('reopen', item)
  const correctExecution = (item, payload, admitted, onStale) =>
    changeQuantity('correct_execution', item, payload, null, admitted, onStale)

  const repair = item => item.metric === 'count' ? changeQuantity('repair', item, { day: null }) : mutation(
    repo => repo.repair(item, pending.value?.id === item.id ? pending.value.day : null),
    rows => Boolean(rows.find(row => row.id === item.id)?.occurrence),
  )
  const rename = (item, text) => {
    if (item.metric === 'count') return changeQuantity('rename', item, { title: text })
    let title
    try { title = plannerText(text, taskTitleRules) } catch (cause) { error.value = cause.message; return false }
    return mutation(repo => repo.rename(item, title), rows => rows.find(row => row.id === item.id)?.title === title)
  }
  const assign = (item, day) => {
    if (day && !isCalendarDay(day)) { error.value = 'Оберіть коректну дату.'; return false }
    if (item.metric === 'count') return changeQuantity('assign', item, { day: day || null })
    return mutation(repo => repo.assign(item, day),
      rows => rows.find(row => row.id === item.id)?.occurrence?.planned_day === (day || null))
  }
  const archive = item => item.metric === 'count' ? changeQuantity('archive', item)
    : mutation(repo => repo.archive(item), rows => Boolean(rows.find(row => row.id === item.id)?.archived_at))
  const restore = item => item.metric === 'count' ? changeQuantity('restore', item)
    : mutation(repo => repo.restore(item), rows => rows.find(row => row.id === item.id)?.archived_at === null)
  const remove = item => item.metric === 'count' ? changeQuantity('delete', item)
    : mutation(repo => repo.remove(item), rows => !rows.some(row => row.id === item.id))
  const undo = item => mutation(repo => repo.undo(item), rows => rows.find(row => row.id === item.id)?.execution === null)

  function cancelCompletion() {
    completion.value = null
    completionAttempt = null
  }

  function complete(item, day = null) {
    return run(async (repo, version) => {
      if (!item.occurrence || item.execution || item.archived_at) return false
      if (day !== null && (!isCalendarDay(day) || !completion.value || day > completion.value.today)) {
        throw new Error('Оберіть день не пізніше сьогоднішнього.')
      }
      if (completionAttempt?.task !== item.id || completionAttempt?.version !== item.planner_version
          || completionAttempt?.day !== day) {
        completionAttempt = { task: item.id, version: item.planner_version, day, id: crypto.randomUUID() }
      }
      const id = completionAttempt.id
      const result = await write(repo, version, r => r.complete(item, id, day),
        rows => rows.find(row => row.id === item.id)?.execution?.id === id)
      if (version !== generation) return false
      if (typeof result === 'string') {
        const today = result.slice('choose_day:'.length)
        completion.value = { item, ...completionChoices(item.occurrence.planned_day, today) }
        return false
      }
      if (result === true) cancelCompletion()
      else if (!needsReload.value && items.value.find(row => row.id === item.id)?.planner_version !== item.planner_version) {
        cancelCompletion()
      }
      return result
    }, 'Не вдалося зберегти виконання.')
  }

  watch([() => auth.user?.id, () => auth.sessionGeneration], async ([userId, sessionGeneration]) => {
    const version = ++generation
    repository = null
    items.value = []
    selectedDay.value = ''
    logicalDay.value = ''
    oldestOpenWeek.value = ''
    clearTimeout(deadlineTimer)
    quantityAvailable.value = false
    quantityHistoryMode.value = 'simple'
    quantityAttempts.value = []
    staleAttemptHistory.value = []
    quantityAcknowledged.value = null
    quantityNotice.value = ''
    journalRows = []
    journalDirty = false
    journalCheck = undefined
    journalChecking.value = false
    journalStatus.value = 'opening'
    title.value = ''
    pending.value = null
    postponedDrafts.value = []
    draftChecks.value = []
    draftConflicts.value = []
    journalEntries.value = []
    reconciliationCandidate.value = null
    draftNeedsRecovery.value = false
    cancelCompletion()
    busy.value = false
    ready.value = false
    needsReload.value = false
    error.value = ''
    if (!userId) return
    const isCurrent = () => version === generation && auth.user?.id === userId &&
      auth.sessionGeneration === sessionGeneration
    repository = createPlannerRepository(createTransport ? createTransport(userId, isCurrent, sessionGeneration) : client,
      userId, { quantity: enableQuantity })
    if (version === generation) await reload()
  }, { immediate: true, flush: 'sync' })

  return {
    title, selectedDay, items, undated, selected, archived, error, busy, ready, needsReload, pending, completion,
    postponedDrafts, postponeDraft, resumeDraft, discardDraft, draftChecks, draftConflicts, verifyDraft,
    journalEntries, reconciliationCandidate, checkDraft, confirmDraft,
    draftNeedsRecovery, reload, create, recoverDraft, repair, rename, assign, archive, restore, remove,
    complete, undo, cancelCompletion,
    logicalDay, oldestOpenWeek, quantityAvailable, quantityHistoryMode, quantityAttempts, quantityAcknowledged, quantityNotice,
    retryQuantityAttempt, discardQuantityAttempt, staleAttemptHistory, archiveStaleAttempt,
    readQuantityHistory, configureMetric, correctQuantityGoal, saveQuantityExecution, deleteQuantityExecution, changeQuantity,
    completeQuantity, reopenQuantity, correctExecution, canSendAttempt,
    journalStatus, journalChecking, journalMessage, checkJournal,
  }
}
