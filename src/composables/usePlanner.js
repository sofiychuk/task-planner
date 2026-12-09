import { computed, onScopeDispose, ref, toRaw, watch } from 'vue'
import { booleanDraftFingerprint, completionChoices, createDraftFingerprint, createPlannerRepository, isCalendarDay, recoveryDraftId } from '../lib/planner.js'
import { checkQuantityPayload, quantityDecimal } from '../lib/planner-quantity.js'
import { plannerQuantityEnabled } from '../lib/planner-features.js'
import { createCommandJournal, isCommandJournalConflict } from '../lib/command-journal.js'
import { quantityCreateEntry, quantityCreateGroup, quantityMutationGroup, quantityOutcome, readLegacyQuantity } from '../lib/planner-quantity-journal.js'

const applied = result => ['applied', 'unchanged', 'replayed'].includes(result)
const refreshError = 'Не вдалося оновити список. Оновіть його перед наступною дією.'
const snapshotError = 'Збережені параметри планування не відповідають завданню. Історію не змінено.'
const draftProtocol = 1
const quantityDraftProtocol = 2
const modernDraft = draft => draft.protocol === draftProtocol
const quantityDraft = draft => draft?.protocol === quantityDraftProtocol
const draftChanged = 'Чернетку вже змінено в іншій вкладці. Оновіть список. Введення не надіслано.'
const deleteReconciled = 'Після звірки завдання відсутнє у вашому акаунті. Який запит його видалив, не підтверджено.'

export function usePlanner({ auth, client, storage = globalThis.localStorage, enableQuantity = plannerQuantityEnabled,
  journal = createCommandJournal() }) {
  const title = ref('')
  const selectedDay = ref('')
  const items = ref([])
  const error = ref('')
  const busy = ref(false)
  const ready = ref(false)
  const needsReload = ref(false)
  const pending = ref(null)
  const postponedDrafts = ref([])
  const draftNeedsRecovery = ref(false)
  const completion = ref(null)
  const logicalDay = ref('')
  const quantityAvailable = ref(false)
  const quantityHistoryMode = ref('simple')
  const quantityAttempts = ref([])
  const quantityAcknowledged = ref(null)
  const quantityNotice = ref('')
  let completionAttempt
  let generation = 0
  let repository
  let storageKey
  let journalRows = []
  let journalRead = 0
  let journalDirty = false
  const imported = new Set()
  let channel
  if (enableQuantity && typeof window !== 'undefined') {
    try { channel = new BroadcastChannel('planner-command-journal') } catch { /* focus and reload still work */ }
    if (channel) channel.onmessage = ({ data }) => {
      if (data?.accountId === auth.user?.id) updateOnNotification()
    }
    window.addEventListener('focus', updateOnNotification)
    window.addEventListener('storage', onDraftStorage)
  }
  onScopeDispose(() => {
    generation += 1
    repository = null
    channel?.close()
    if (enableQuantity && typeof window !== 'undefined') {
      window.removeEventListener('focus', updateOnNotification)
      window.removeEventListener('storage', onDraftStorage)
    }
  })

  const active = computed(() => items.value.filter(item => !item.archived_at))
  const undated = computed(() => active.value.filter(item => !isCalendarDay(item.occurrence?.planned_day)))
  const selected = computed(() => active.value.filter(item => item.occurrence?.planned_day === selectedDay.value))
  const archived = computed(() => items.value.filter(item => item.archived_at)
    .sort((a, b) => Date.parse(b.archived_at) - Date.parse(a.archived_at)))

  const draftKey = draft => `${storageKey}:${draft.id}`

  function draftEntries() {
    const keys = Array.from({ length: storage.length ?? 0 }, (_, i) => storage.key(i))
      .filter(key => key?.startsWith(`${storageKey}:`))
    const drafts = []
    for (const key of [...keys.sort(), storageKey]) {
      const raw = storage.getItem(key)
      try {
        const saved = JSON.parse(raw ?? 'null')
        if (saved && typeof saved.id === 'string' && typeof saved.title === 'string'
          && !quantityDraft(saved)) {
          drafts.push({ key, saved })
        }
      } catch {
        // Leave a malformed slot untouched; it must not block other drafts.
      }
    }
    return drafts
  }

  function readDrafts() {
    const entries = draftEntries()
    const replaced = new Set(entries.flatMap(({ saved }) => replacedIds(saved)))
    const byId = new Map()
    for (const entry of entries) {
      const { key, saved: { id } } = entry
      if (!replaced.has(id) && (!byId.has(id) || key === draftKey(entry.saved))) byId.set(id, entry)
    }
    const current = [...byId.values()]
    postponedDrafts.value = [
      ...current.filter(({ saved }) => saved.postponed).map(({ saved }) => saved),
      ...journalRows.filter(row => row.kind === 'create' && row.postponed).map(showDraft),
    ]
    return current
  }

  function replacedIds(draft) {
    return modernDraft(draft) && Array.isArray(draft.replacedIds)
      ? draft.replacedIds.filter(id => typeof id === 'string')
      : []
  }

  function setPending(draft) {
    pending.value = draft
    draftNeedsRecovery.value = false
    title.value = draft?.title ?? ''
  }

  function persistDraft(draft) {
    storage.setItem(draftKey(draft), JSON.stringify(draft))
    setPending(draft)
  }

  function deleteStoredDraft(draft) {
    const ancestors = new Set(replacedIds(draft))
    const entries = draftEntries()
    const canonicalKey = draftKey(draft)
    // The replacement suppresses older copies until they are removed.
    for (const { key, saved } of entries) {
      if (ancestors.has(saved.id)) storage.removeItem(key)
    }
    for (const { key, saved } of entries) {
      if (saved.id === draft.id && key !== canonicalKey) storage.removeItem(key)
    }
    if (entries.some(({ key, saved }) => key === canonicalKey && saved.id === draft.id)) storage.removeItem(canonicalKey)
  }

  function clearDraft(draft) {
    try {
      deleteStoredDraft(draft)
      readDrafts()
    } catch {
      // A later load can reconcile a leftover draft by UUID.
    }
    setPending(null)
  }

  function manageDraft(id, action) {
    if (!id || !repository || busy.value || (action === 'resume' && pending.value)) return false
    error.value = ''
    try {
      const entry = readDrafts().find(({ saved }) => saved.id === id)
      if (!entry || (action === 'postpone' && pending.value?.id !== id)
          || (action === 'resume' && !entry.saved.postponed)) {
        if (pending.value?.id === id && !entry) setPending(null)
        return false
      }
      if (action === 'discard') deleteStoredDraft(entry.saved)
      else {
        const updated = { ...entry.saved, postponed: action === 'postpone' }
        if (action === 'resume') persistDraft(updated)
        else storage.setItem(draftKey(updated), JSON.stringify(updated))
      }
      if (action !== 'resume' && pending.value?.id === id) setPending(null)
      readDrafts()
      return true
    } catch {
      error.value = 'Не вдалося змінити збережену чернетку в цьому браузері.'
      return false
    }
  }

  function manageCreate(id, action, accountId = auth.user?.id) {
    if (!id || accountId !== auth.user?.id || (action === 'postpone' && pending.value?.id !== id)) return false
    return journalRows.some(row => row.id === id && row.kind === 'create')
      || (pending.value?.id === id && quantityDraft(pending.value))
      ? manageQuantity(id, action) : manageDraft(id, action)
  }
  const postponeDraft = (id = pending.value?.id, accountId) => manageCreate(id, 'postpone', accountId)
  const resumeDraft = id => pending.value ? false : manageCreate(id, 'resume')
  const discardDraft = (id, accountId) => manageCreate(id, 'discard', accountId)

  function showDraft(row) {
    const { title, day, ...quantity } = row.command.payload
    return { id: row.id, protocol: quantityDraftProtocol, title, day, quantity,
      ...(row.state === 'rejected' && { rejected: true }) }
  }

  async function importJournal(accountId) {
    if (imported.has(accountId)) return
    let entries
    try { entries = readLegacyQuantity(storage, accountId) } catch {
      throw new Error('Не вдалося прочитати старі кількісні чернетки. Введення залишено у формі.')
    }
    if (entries.length) await journal.importLegacy(accountId, entries.map(entry => entry.row))
    imported.add(accountId)
    // Leave any changed legacy slot and let a future mount inspect it. Existing
    // journal rows (including terminal markers) are never overwritten by import.
    for (const { key, raw } of entries) {
      try { if (storage.getItem(key) === raw) storage.removeItem(key) } catch { /* idempotent next mount */ }
    }
  }

  async function readJournal(accountId, version, preserveTitle = false) {
    if (!enableQuantity) return
    const seq = ++journalRead
    await importJournal(accountId)
    const rows = await journal.list(accountId)
    if (version !== generation || seq !== journalRead) return
    journalRows = rows
    quantityAttempts.value = rows.filter(row => row.kind === 'mutation').map(row => ({
      ...row.command, base: row.base, ...(row.state !== 'pending' && { status: row.state, reason: row.reason }),
    }))
    const drafts = readDrafts().filter(({ saved }) => !saved.postponed)
    const active = rows.filter(row => row.kind === 'create' && !row.postponed)
    const row = active.find(entry => entry.id === pending.value?.id)
    const binary = !quantityDraft(pending.value) && drafts.find(({ saved }) => saved.id === pending.value?.id)?.saved
    if (row) {
      // Updating metadata must not overwrite title edits in an open form.
      pending.value = showDraft(row)
      draftNeedsRecovery.value = row.state === 'recovery'
    } else if (binary) {
      if (booleanDraftFingerprint(binary) !== booleanDraftFingerprint(pending.value)) {
        pending.value = binary
        draftNeedsRecovery.value = false
      }
    } else {
      const next = active[0]
      const draft = next ? showDraft(next) : drafts[0]?.saved ?? null
      const input = title.value
      if (draft || pending.value) setPending(draft)
      if (preserveTitle) title.value = input
      draftNeedsRecovery.value = next?.state === 'recovery'
    }
  }

  function notifyJournal(accountId) {
    try { channel?.postMessage({ accountId }) } catch { /* not a correctness primitive */ }
  }

  function onDraftStorage({ key }) {
    if (storageKey && (key === storageKey || key?.startsWith(`${storageKey}:`))) updateOnNotification()
  }

  function updateOnNotification() {
    if (!repository || !enableQuantity) return
    if (busy.value) { journalDirty = true; return }
    const version = generation
    readJournal(auth.user.id, version, true).catch(() => {
      if (version === generation) error.value = 'Не вдалося прочитати журнал кількісних дій.'
    })
  }

  async function refresh(repo, version, probe = false) {
    const result = await repo.load({ probe })
    if (version !== generation) return false
    if (!result || !isCalendarDay(result.logical_day)) throw new Error(refreshError)
    items.value = result.items
    logicalDay.value = result.logical_day
    quantityAvailable.value = repo.quantityAvailable()
    quantityHistoryMode.value = result.settings?.quantity_history_mode === 'detailed' ? 'detailed' : 'simple'
    if (!selectedDay.value) selectedDay.value = result.logical_day
    ready.value = true
    needsReload.value = false
    const draft = pending.value
    if (draft && !quantityDraft(draft) && result.items.some(item => item.id === draft.id
      && item.metric === 'binary' && item.occurrence && item.snapshot_compatible)) {
      clearDraft(draft)
    }
    return true
  }

  async function sync(repo, version) {
    try {
      return await refresh(repo, version)
    } catch {
      if (version === generation) needsReload.value = true
      return false
    }
  }

  async function run(action, fallback, { loading = false } = {}) {
    if (busy.value || !repository || (!loading && (!ready.value || needsReload.value))) return false
    const version = generation
    const repo = repository
    busy.value = true
    error.value = ''
    quantityNotice.value = ''
    try {
      return await action(repo, version)
    } catch (cause) {
      if (version === generation) error.value = cause instanceof Error ? cause.message : fallback
      return false
    } finally {
      if (version === generation) {
        busy.value = false
        if (journalDirty) { journalDirty = false; updateOnNotification() }
      }
    }
  }

  function reload() {
    return run(async (repo, version) => {
      try {
        const drafts = readDrafts().filter(({ saved }) => !saved.postponed)
        if (!quantityDraft(pending.value) && !drafts.some(({ saved }) => saved.id === pending.value?.id)
          && (pending.value || drafts.length)) {
          setPending(drafts[0]?.saved ?? null)
        }
      } catch {
        error.value = 'Не вдалося прочитати збережену чернетку.'
      }
      try { await readJournal(auth.user.id, version) } catch {
        if (version === generation) error.value = 'Не вдалося прочитати журнал кількісних дій у цьому браузері.'
      }
      if (version !== generation) return false
      try {
        return await refresh(repo, version, true)
      } catch (cause) {
        if (version === generation) {
          needsReload.value = true
          quantityAvailable.value = repo.quantityAvailable()
        }
        throw cause
      }
    }, refreshError, { loading: true })
  }

  // Only the form's own admission may repin it to a new draft. Comparing
  // again at submit keeps a Vue update or storage notification from retargeting it.
  function matchesCreateForm(expected, draft) {
    return !expected || (expected.accountId === auth.user?.id
      && expected.id === (draft?.id ?? null)
      && (!draft || expected.quantity === quantityDraft(draft))
      && (!draft || expected.fingerprint === createDraftFingerprint(draft))
      && (!draft || expected.mode === 'correct'
        || (expected.title === draft.title && (expected.day || null) === (draft.day ?? null)))
      && expected.mode === (draftNeedsRecovery.value ? 'recover' : draft?.rejected ? 'correct' : draft ? 'retry' : 'new'))
  }

  async function submitDraft(day, recover, expected) {
    return run(async (repo, version) => {
      if (!matchesCreateForm(expected, pending.value) || quantityDraft(pending.value)) throw new Error(draftChanged)
      if (expected?.id === null && enableQuantity) {
        // Check for a not-yet-notified Quantity draft without making Boolean
        // creation depend on IndexedDB availability.
        try { await readJournal(expected.accountId, version, true) } catch { /* Boolean uses its own storage */ }
        if (version !== generation) return false
        if (!matchesCreateForm(expected, pending.value)) throw new Error(draftChanged)
      }
      let draft = pending.value
      if (recover) {
        if (!draft || !draftNeedsRecovery.value) return false
        const original = draft
        const id = await recoveryDraftId(auth.user.id, original.id)
        if (version !== generation) return false
        const drafts = readDrafts()
        const replacement = drafts.find(({ saved }) => saved.id === id)?.saved
        const source = drafts.find(({ saved }) => saved.id === original.id)?.saved
        if (expected && ((source && booleanDraftFingerprint(source) !== expected.fingerprint)
          || (replacement && (!modernDraft(replacement) || replacement.title !== original.title
            || (replacement.day ?? null) !== (original.day ?? null))))) {
          throw new Error(draftChanged)
        }
        if (replacement?.postponed || (!replacement && (!source || source.postponed))) {
          setPending(null)
          throw new Error('Чернетку вже змінено в іншій вкладці. Оновіть список.')
        }
        if (replacement) setPending(replacement)
        else persistDraft({ id, title: source.title, day: source.day ?? null, protocol: draftProtocol,
          replacedIds: [...replacedIds(source), source.id] })
        draft = pending.value
      } else if (draftNeedsRecovery.value) {
        return false
      } else if (draft) {
        const latest = readDrafts().find(({ saved }) => saved.id === draft.id)?.saved
        if (!latest || latest.postponed) {
          setPending(null)
          throw new Error('Чернетку вже змінено в іншій вкладці. Оновіть список.')
        }
        if (expected && booleanDraftFingerprint(latest) !== expected.fingerprint) throw new Error(draftChanged)
        draft = latest
      }
      if (!draft) {
        if (expected && readDrafts().some(({ saved }) => !saved.postponed)) throw new Error(draftChanged)
        const text = (expected?.title ?? title.value).trim()
        if (!text) throw new Error('Введіть назву завдання.')
        if (day && !isCalendarDay(day)) throw new Error('Оберіть коректну дату.')
        draft = { id: crypto.randomUUID(), title: text, day: day || null, protocol: draftProtocol }
        persistDraft(draft)
      }
      expected?.admitted?.(draft.id, booleanDraftFingerprint(draft))
      let result
      try {
        result = modernDraft(draft) ? await repo.create(draft)
          : await repo.resumeCreate(draft, items.value.find(item => item.id === draft.id))
      } catch {
        if (version !== generation) return false
        quantityAvailable.value = repo.quantityAvailable()
        const loaded = await sync(repo, version)
        if (version !== generation) return false
        if (loaded && !pending.value) return true
        error.value = 'Не вдалося підтвердити створення. Повторна спроба використає той самий UUID.'
        if (!loaded) error.value += ` ${refreshError}`
        return false
      }
      if (version !== generation) return false
      if (result === 'draft_missing' || result === 'creation_consumed' || result === 'request_conflict') {
        draftNeedsRecovery.value = true
        throw new Error('Попереднє створення не можна відновити за тим самим UUID. Текст чернетки збережено.')
      }
      if (result === 'incompatible_snapshot') throw new Error(snapshotError)
      if (result === 'conflict') await sync(repo, version)
      if (version !== generation) return false
      if (!pending.value) return true
      if (!applied(result)) throw new Error('Не вдалося зберегти чернетку. Перевірте актуальний стан завдання.')
      clearDraft(draft)
      const loaded = await sync(repo, version)
      if (version !== generation) return false
      if (!loaded) error.value = `Завдання створено. ${refreshError}`
      return true
    }, 'Не вдалося створити завдання.')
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
      const loaded = await sync(repo, version)
      if (version !== generation) return false
      if (loaded && matches(items.value)) return true
      error.value = 'Не вдалося підтвердити зміну.'
      if (!loaded) error.value += ` ${refreshError}`
      else if (cause instanceof Error) error.value = cause.message
      return false
    }
    if (version !== generation) return false
    if (result?.startsWith('choose_day:')) return result
    const loaded = await sync(repo, version)
    if (version !== generation) return false
    if (applied(result)) {
      if (!loaded) error.value = `Зміну збережено. ${refreshError}`
      return true
    }
    if (result === 'unavailable' && loaded && matches(items.value)) return true
    error.value = result === 'incompatible_snapshot' ? snapshotError : loaded
      ? 'Стан завдання змінився або воно недоступне. Перевірте список і повторіть дію.' : refreshError
    return false
  }

  const mutation = (change, matches) => run(
    (repo, version) => write(repo, version, change, matches),
    'Не вдалося зберегти зміну.',
  )
  async function sendQuantity(repo, version, accountId, { row, dispatchId }, replay = false) {
    const cmd = row.command
    notifyJournal(accountId)
    if (version !== generation) return false
    await readJournal(accountId, version)
    if (version !== generation) return false
    let result, loaded, absent = false
    try { result = await repo.quantityCommand(cmd) } catch { /* ambiguous */ }
    if (result === 'unavailable' && version === generation) {
      if (cmd.action !== 'delete') loaded = await sync(repo, version)
      else if (replay) {
        try { absent = await repo.quantityTaskAbsent(cmd.taskId) } catch { /* no proof of absence */ }
      }
    }
    const missing = loaded && version === generation && quantityAvailable.value && !items.value.some(item => item.id === cmd.taskId)
    const outcome = quantityOutcome(cmd, result, missing, absent && version === generation)
    // Settle for the captured owner even when the original view no longer exists.
    const state = await journal.settle(accountId, row.id, dispatchId, outcome,
      () => version === generation && accountId === auth.user?.id)
    notifyJournal(accountId)
    if (version !== generation) return false
    await readJournal(accountId, version)
    if (version !== generation) return false
    if (loaded === undefined) loaded = await sync(repo, version)
    if (version !== generation) return false
    if (state === 'reconciled') {
      quantityNotice.value = deleteReconciled + (loaded ? '' : ` ${refreshError}`)
      return true
    }
    if (state === 'confirmed') {
      if (row.kind === 'mutation') quantityAcknowledged.value = cmd
      if (!loaded) error.value = `${row.kind === 'create' ? 'Завдання створено.' : 'Зміну збережено.'} ${refreshError}`
      return true
    }
    if (state === 'recovery') {
      error.value = 'Попередній UUID уже використано, тому точне створення не можна повторити. Введення збережено.'
    } else if (state !== 'review' && state !== 'rejected') {
      error.value = (row.kind === 'create'
        ? 'Не вдалося підтвердити створення. Повторна спроба використає той самий UUID.'
        : 'Запит не підтверджено. Повторіть збережену дію, а не створюйте нову.') + (loaded ? '' : ` ${refreshError}`)
    } else if (outcome.reason?.startsWith('choose_day:')) {
      error.value = 'Оберіть день не пізніше поточного логічного дня.'
    } else error.value = {
      invalid: row.kind === 'create' ? 'Сервер відхилив чернетку. Виправте введення перед наступною спробою.' : 'Перевірте значення та дату.',
      incompatible_snapshot: snapshotError,
      metric_has_history: 'Метрику не можна змінити, поки є виконання або інші залежні історичні дані.',
      unit_has_history: 'Спершу усуньте виконання, виправлення цілі та інші залежності.',
      execution_consumed: 'Цей запис уже видалено. Щоб додати інший, підтвердьте новий запис.',
      confirm_unit_rename: 'Підтвердьте перейменування одиниці без конвертації.',
      confirm_unit_replace: 'Для заміни одиниці явно оберіть нову ціль або «Без цілі».',
    }[outcome.reason] ?? (loaded ? 'Дані змінилися. Звірте актуальний стан перед повтором.' : refreshError)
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
      const titleInput = form?.title ?? title.value
      const quantity = recover ? current?.quantity : config
      const text = recover ? current?.title : titleInput.trim()
      const selected = recover ? current?.day : day || null
      if (recover || current?.rejected || !current) {
        if (!text) throw new Error('Введіть назву завдання.')
        if (selected && !isCalendarDay(selected)) throw new Error('Оберіть коректну дату.')
        if (!quantity) throw new Error('Виправте налаштування кількісного завдання.')
        checkQuantityPayload({ ...quantity, title: text, day: selected })
      }
      await importJournal(accountId)
      if (version !== generation) return false
      if (form && !current && readDrafts().some(({ saved }) => !saved.postponed)) throw new Error(draftChanged)
      let flight
      try {
        flight = (recover || current?.rejected || !current)
          ? await journal.begin(accountId, {
            ...quantityCreateEntry({ id: crypto.randomUUID(), title: text, day: selected, quantity: toRaw(quantity) }),
            replaces: current?.id, expectedVersion, allowedStates: recover ? ['recovery'] : ['rejected'],
          })
          : await journal.retry(accountId, current.id, quantityCreateGroup,
            form ? row => createDraftFingerprint(showDraft(row)) === fingerprint : undefined)
      } catch (cause) {
        if (version === generation && isCommandJournalConflict(cause)) form?.onJournalConflict?.()
        throw cause
      }
      if (version === generation) form?.admitted?.(flight.row.id, createDraftFingerprint(showDraft(flight.row)))
      return sendQuantity(repo, version, accountId, flight)
    }, 'Не вдалося створити кількісне завдання.')
  }

  function changeQuantity(action, item, payload = {}, reviewedId = null, admitted) {
    return run(async (repo, version) => {
      const accountId = auth.user.id
      if (!quantityAvailable.value) throw new Error('Кількісний облік ще недоступний.')
      const attempts = quantityAttempts.value.filter(cmd => cmd.taskId === item.id)
      const reviewed = attempts.find(cmd => cmd.id === reviewedId && ['review', 'rejected'].includes(cmd.status)
        && (cmd.action === action || (cmd.action === 'configure' && action === 'correct_goal'
           && (cmd.payload.apply_goal || cmd.payload.plan_goal))))
      const expectedVersion = journalRows.find(row => row.id === reviewedId)?.journalVersion
      if (reviewedId && !reviewed) {
        throw new Error('Спершу підтвердьте результат попередньої збереженої дії для цього завдання.')
      }
      const latest = items.value.find(row => row.id === item.id)
      if (reviewed && (!latest || latest.planner_version !== item.planner_version)) {
        throw new Error('Дані знову змінилися. Звірте їх перед новим підтвердженням.')
      }
      if (reviewed && ['configure', 'correct_goal', 'add_execution', 'edit_execution', 'delete_execution'].includes(action)) {
        const base = reviewed.base
        const replacing = action === 'configure' && reviewed.payload.unit_change === 'replace'
          && payload.unit_change === 'replace' && base?.metric === 'count' && latest.metric === 'count'
        if (!base || (!replacing && (base.metric !== latest.metric || base.quantity_unit_id !== latest.quantity_unit_id))
          || (action !== 'configure' && base.occurrence?.id !== latest.occurrence?.id)) {
          throw new Error('Метрика, одиниця або план змінилися. Відкрийте нову дію.')
        }
      }
      checkQuantityPayload(payload)
      const cmd = {
        id: crypto.randomUUID(), taskId: item.id, action, version: item.planner_version, payload: toRaw(payload),
      }
      await importJournal(accountId)
      if (version !== generation) return false
      const flight = await journal.begin(accountId, { command: cmd, group: quantityMutationGroup(item.id),
        kind: 'mutation', base: toRaw(item), replaces: reviewedId, expectedVersion, allowedStates: ['review', 'rejected'] })
      if (version === generation) admitted?.()
      return sendQuantity(repo, version, accountId, flight)
    }, 'Не вдалося зберегти кількісні дані.')
  }

  function retryQuantityAttempt(id) {
    return run(async (repo, version) => {
      const accountId = auth.user.id
      if (!quantityAvailable.value) return false
      const cmd = quantityAttempts.value.find(row => row.id === id)
      if (!cmd) return false
      await importJournal(accountId)
      if (version !== generation) return false
      const flight = await journal.retry(accountId, id, quantityMutationGroup(cmd.taskId))
      return sendQuantity(repo, version, accountId, flight, true)
    }, 'Не вдалося підтвердити дію.')
  }

  function manageQuantity(id, action) {
    return run(async (_repo, version) => {
      const accountId = auth.user.id
      await importJournal(accountId)
      if (version !== generation) return false
      const changed = await journal.manage(accountId, id, action)
      if (changed) notifyJournal(accountId)
      if (version !== generation) return false
      await readJournal(accountId, version)
      return version === generation && changed
    }, 'Не вдалося змінити збережену кількісну дію.', { loading: true })
  }
  const discardQuantityAttempt = id => manageQuantity(id, 'discard')

  async function readQuantityHistory(item, offset = 0, id = null) {
    const version = generation
    if (!repository || !quantityAvailable.value) return null
    const repo = repository
    try {
      const result = await repo.quantityHistory(item, offset, id)
      return version === generation ? result : null
    } catch (cause) {
      if (version === generation && cause?.code === 'PGRST202') {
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

  const repair = item => item.metric === 'count' ? changeQuantity('repair', item, { day: null }) : mutation(
    repo => repo.repair(item, pending.value?.id === item.id ? pending.value.day : null),
    rows => Boolean(rows.find(row => row.id === item.id)?.occurrence),
  )
  const rename = (item, text) => {
    if (!text.trim()) { error.value = 'Введіть назву завдання.'; return false }
    if (item.metric === 'count') return changeQuantity('rename', item, { title: text.trim() })
    return mutation(repo => repo.rename(item, text), rows => rows.find(row => row.id === item.id)?.title === text.trim())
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

  watch(() => auth.user?.id, async userId => {
    const version = ++generation
    repository = null
    items.value = []
    selectedDay.value = ''
    logicalDay.value = ''
    quantityAvailable.value = false
    quantityHistoryMode.value = 'simple'
    quantityAttempts.value = []
    quantityAcknowledged.value = null
    quantityNotice.value = ''
    journalRows = []
    journalDirty = false
    title.value = ''
    pending.value = null
    postponedDrafts.value = []
    draftNeedsRecovery.value = false
    cancelCompletion()
    busy.value = false
    ready.value = false
    needsReload.value = false
    error.value = ''
    if (!userId) return
    repository = createPlannerRepository(client, userId, { quantity: enableQuantity })
    storageKey = `planner:pending:${userId}`
    if (version === generation) await reload()
  }, { immediate: true, flush: 'sync' })

  return {
    title, selectedDay, items, undated, selected, archived, error, busy, ready, needsReload, pending, completion,
    postponedDrafts, postponeDraft, resumeDraft, discardDraft,
    draftNeedsRecovery, reload, create, recoverDraft, repair, rename, assign, archive, restore, remove,
    complete, undo, cancelCompletion,
    logicalDay, quantityAvailable, quantityHistoryMode, quantityAttempts, quantityAcknowledged, quantityNotice,
    retryQuantityAttempt, discardQuantityAttempt,
    readQuantityHistory, configureMetric, correctQuantityGoal, saveQuantityExecution, deleteQuantityExecution, changeQuantity,
  }
}
