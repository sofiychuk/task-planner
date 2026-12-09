import { computed, onScopeDispose, ref, watch } from 'vue'
import { completionChoices, createPlannerRepository, isCalendarDay, recoveryDraftId } from '../lib/planner.js'
import { quantityDecimal } from '../lib/planner-quantity.js'
import { plannerQuantityEnabled } from '../lib/planner-features.js'

const applied = result => ['applied', 'unchanged', 'replayed'].includes(result)
const refreshError = 'Не вдалося оновити список. Оновіть його перед наступною дією.'
const snapshotError = 'Збережені параметри планування не відповідають завданню. Історію не змінено.'
const draftProtocol = 1
const quantityDraftProtocol = 2
const modernDraft = draft => [draftProtocol, quantityDraftProtocol].includes(draft.protocol)
const quantityDraft = draft => draft.protocol === quantityDraftProtocol

export function usePlanner({ auth, client, storage = globalThis.localStorage, enableQuantity = plannerQuantityEnabled }) {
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
  let completionAttempt
  let generation = 0
  let repository
  let storageKey
  onScopeDispose(() => { generation += 1; repository = null })

  const active = computed(() => items.value.filter(item => !item.archived_at))
  const undated = computed(() => active.value.filter(item => !isCalendarDay(item.occurrence?.planned_day)))
  const selected = computed(() => active.value.filter(item => item.occurrence?.planned_day === selectedDay.value))
  const archived = computed(() => items.value.filter(item => item.archived_at)
    .sort((a, b) => Date.parse(b.archived_at) - Date.parse(a.archived_at)))

  const quantityCreatePrefix = () => storageKey.replace('planner:pending:', 'planner:quantity-create:')
  const draftKey = draft => `${quantityDraft(draft) ? quantityCreatePrefix() : storageKey}:${draft.id}`

  function draftEntries() {
    const keys = Array.from({ length: storage.length ?? 0 }, (_, i) => storage.key(i))
      .filter(key => key?.startsWith(`${storageKey}:`) || key?.startsWith(`${quantityCreatePrefix()}:`))
    const drafts = []
    for (const key of [...keys.sort(), storageKey]) {
      const raw = storage.getItem(key)
      try {
        const saved = JSON.parse(raw ?? 'null')
        if (saved && typeof saved.id === 'string' && typeof saved.title === 'string'
          && (key.startsWith(`${quantityCreatePrefix()}:`) === quantityDraft(saved))) drafts.push({ key, saved })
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
    postponedDrafts.value = current.filter(({ saved }) => saved.postponed).map(({ saved }) => saved)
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

  const postponeDraft = () => manageDraft(pending.value?.id, 'postpone')
  const resumeDraft = id => manageDraft(id, 'resume')
  const discardDraft = id => manageDraft(id, 'discard')

  async function refresh(repo, version) {
    const result = await repo.load()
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
    try {
      return await action(repo, version)
    } catch (cause) {
      if (version === generation) error.value = cause instanceof Error ? cause.message : fallback
      return false
    } finally {
      if (version === generation) busy.value = false
    }
  }

  function reload() {
    return run(async (repo, version) => {
      try {
        readQuantityAttempts()
        const drafts = readDrafts().filter(({ saved }) => !saved.postponed)
        if (!drafts.some(({ saved }) => saved.id === pending.value?.id) && (pending.value || drafts.length)) {
          setPending(drafts[0]?.saved ?? null)
        }
      } catch {
        error.value = 'Не вдалося прочитати збережену чернетку.'
      }
      return refresh(repo, version)
    }, refreshError, { loading: true })
  }

  async function submitDraft(day, recover, config = null) {
    return run(async (repo, version) => {
      let draft = pending.value
      if (recover) {
        if (!draft || !draftNeedsRecovery.value) return false
        const original = draft
        const id = await recoveryDraftId(auth.user.id, original.id)
        if (version !== generation) return false
        const drafts = readDrafts()
        const replacement = drafts.find(({ saved }) => saved.id === id)?.saved
        const source = drafts.find(({ saved }) => saved.id === original.id)?.saved
        if (replacement?.postponed || (!replacement && (!source || source.postponed))) {
          setPending(null)
          throw new Error('Чернетку вже змінено в іншій вкладці. Оновіть список.')
        }
        if (replacement) setPending(replacement)
        else persistDraft({
          id, title: source.title, day: source.day ?? null,
          protocol: quantityDraft(source) ? quantityDraftProtocol : draftProtocol,
          ...(quantityDraft(source) && { quantity: source.quantity }),
          replacedIds: [...replacedIds(source), source.id],
        })
        draft = pending.value
      } else if (draftNeedsRecovery.value) {
        return false
      } else if (draft) {
        const latest = readDrafts().find(({ saved }) => saved.id === draft.id)?.saved
        if (!latest || latest.postponed) {
          setPending(null)
          throw new Error('Чернетку вже змінено в іншій вкладці. Оновіть список.')
        }
        draft = latest
      } else {
        const text = title.value.trim()
        if (!text) throw new Error('Введіть назву завдання.')
        if (day && !isCalendarDay(day)) throw new Error('Оберіть коректну дату.')
        if (config && !quantityAvailable.value) throw new Error('Кількісний облік ще недоступний.')
        draft = {
          id: crypto.randomUUID(), title: text, day: day || null,
          protocol: config ? quantityDraftProtocol : draftProtocol,
          ...(config && { quantity: config }),
        }
        persistDraft(draft)
      }
      let result
      try {
        if (quantityDraft(draft)) {
          if (!quantityAvailable.value) {
            error.value = 'Кількісний облік ще недоступний. Чернетку збережено.'
            return false
          }
          result = await repo.quantityCommand({
            action: 'create', taskId: draft.id, id: draft.id,
            payload: { ...draft.quantity, title: draft.title, day: draft.day },
          })
        } else {
          result = modernDraft(draft) ? await repo.create(draft)
            : await repo.resumeCreate(draft, items.value.find(item => item.id === draft.id))
        }
      } catch {
        if (version !== generation) return false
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

  const create = (day = '', config = null) => submitDraft(day, false, config)
  const recoverDraft = () => submitDraft('', true)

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
  const quantityAttemptPrefix = () => `${storageKey.replace('planner:pending:', 'planner:quantity-attempt:')}:`

  function readQuantityAttempts() {
    const prefix = quantityAttemptPrefix()
    const found = []
    for (let i = 0; i < (storage.length ?? 0); i += 1) {
      const key = storage.key(i)
      if (!key?.startsWith(prefix)) continue
      try {
        const cmd = JSON.parse(storage.getItem(key))
        if (cmd && key === prefix + cmd.id && typeof cmd.taskId === 'string' && typeof cmd.action === 'string') found.push(cmd)
      } catch {
        // Do not let a malformed slot prevent using the other drafts.
      }
    }
    quantityAttempts.value = found
    return found
  }

  async function sendQuantity(repo, version, cmd) {
    let result
    try {
      result = await repo.quantityCommand(cmd)
    } catch {
      if (version !== generation) return false
      const loaded = await sync(repo, version)
      if (version === generation) error.value = 'Запит не підтверджено. Повторіть збережену дію, а не створюйте нову.'
        + (loaded ? '' : ` ${refreshError}`)
      return false
    }
    if (version !== generation) return false
    // An auth/account mismatch can also produce unavailable. Only discard this
    // attempt once an owner-scoped reload proves whether the target exists.
    const loaded = await sync(repo, version)
    if (version !== generation) return false
    if (result === 'unavailable' && (!loaded || items.value.some(row => row.id === cmd.taskId))) {
      error.value = 'Дія недоступна. Збережену спробу можна повторити після оновлення.'
      return false
    }
    storage.removeItem(quantityAttemptPrefix() + cmd.id)
    readQuantityAttempts()
    if (applied(result) || (result === 'unavailable' && loaded && cmd.action === 'delete')) {
      quantityAcknowledged.value = cmd
      if (!loaded) error.value = `Зміну збережено. ${refreshError}`
      return true
    }
    if (result?.startsWith('choose_day:')) {
      logicalDay.value = result.slice('choose_day:'.length)
      error.value = 'Оберіть день не пізніше поточного логічного дня.'
    } else error.value = {
      invalid: 'Перевірте значення та дату.',
      incompatible_snapshot: snapshotError,
      metric_has_history: 'Метрику не можна змінити, поки є виконання або інші залежні історичні дані.',
      execution_consumed: 'Цей запис уже видалено. Щоб додати інший, підтвердьте новий запис.',
      confirm_unit_rename: 'Підтвердьте перейменування одиниці без конвертації.',
    }[result] ?? (loaded ? 'Дані змінилися. Звірте актуальний стан перед повтором.' : refreshError)
    return false
  }

  function changeQuantity(action, item, payload = {}) {
    return run((repo, version) => {
      if (!quantityAvailable.value) throw new Error('Кількісний облік ще недоступний.')
      if (readQuantityAttempts().some(cmd => cmd.taskId === item.id)) {
        throw new Error('Спершу підтвердьте результат попередньої збереженої дії для цього завдання.')
      }
      const cmd = { id: crypto.randomUUID(), taskId: item.id, action, version: item.planner_version, payload }
      storage.setItem(quantityAttemptPrefix() + cmd.id, JSON.stringify(cmd))
      readQuantityAttempts()
      return sendQuantity(repo, version, cmd)
    }, 'Не вдалося зберегти кількісні дані.')
  }

  function retryQuantityAttempt(id) {
    return run((repo, version) => {
      if (!quantityAvailable.value) return false
      const cmd = readQuantityAttempts().find(row => row.id === id)
      return cmd ? sendQuantity(repo, version, cmd) : false
    }, 'Не вдалося підтвердити дію.')
  }

  function discardQuantityAttempt(id) {
    if (busy.value || !repository) return false
    try {
      storage.removeItem(quantityAttemptPrefix() + id)
      readQuantityAttempts()
      return true
    } catch {
      error.value = 'Не вдалося прибрати локальну спробу.'
      return false
    }
  }

  async function readQuantityHistory(item, offset = 0, id = null) {
    const version = generation
    if (!repository || !quantityAvailable.value) return null
    const result = await repository.quantityHistory(item, offset, id)
    return version === generation ? result : null
  }

  const configureMetric = (item, payload) => changeQuantity('configure', item, payload)
  const correctQuantityGoal = (item, payload) => changeQuantity('correct_goal', item, payload)
  function saveQuantityExecution(item, raw, day, id = null) {
    if (!isCalendarDay(day)) { error.value = 'Оберіть фактичний день.'; return false }
    let amount
    try { amount = quantityDecimal(raw) } catch (cause) { error.value = cause.message; return false }
    return changeQuantity(id ? 'edit_execution' : 'add_execution', item, { execution_id: id ?? crypto.randomUUID(), amount, day })
  }
  const deleteQuantityExecution = (item, id) => changeQuantity('delete_execution', item, { execution_id: id })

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
    logicalDay, quantityAvailable, quantityHistoryMode, quantityAttempts, quantityAcknowledged,
    retryQuantityAttempt, discardQuantityAttempt,
    readQuantityHistory, configureMetric, correctQuantityGoal, saveQuantityExecution, deleteQuantityExecution,
  }
}
