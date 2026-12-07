import { computed, onScopeDispose, ref, watch } from 'vue'
import { completionChoices, createPlannerRepository, isCalendarDay, recoveryDraftId } from '../lib/planner.js'

const applied = result => result === 'applied' || result === 'unchanged'
const refreshError = 'Не вдалося оновити список. Оновіть його перед наступною дією.'
const snapshotError = 'Збережені параметри планування не відповідають завданню. Історію не змінено.'
const draftProtocol = 1

export function usePlanner({ auth, client, storage = globalThis.localStorage }) {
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

  function draftEntries() {
    const keys = Array.from({ length: storage.length ?? 0 }, (_, i) => storage.key(i))
      .filter(key => key?.startsWith(`${storageKey}:`))
    const drafts = []
    for (const key of [...keys.sort(), storageKey]) {
      const raw = storage.getItem(key)
      try {
        const saved = JSON.parse(raw ?? 'null')
        if (saved && typeof saved.id === 'string' && typeof saved.title === 'string') drafts.push({ key, saved })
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
      if (!replaced.has(id) && (!byId.has(id) || key === `${storageKey}:${id}`)) byId.set(id, entry)
    }
    const current = [...byId.values()]
    postponedDrafts.value = current.filter(({ saved }) => saved.postponed).map(({ saved }) => saved)
    return current
  }

  function replacedIds(draft) {
    return draft.protocol === draftProtocol && Array.isArray(draft.replacedIds)
      ? draft.replacedIds.filter(id => typeof id === 'string')
      : []
  }

  function setPending(draft) {
    pending.value = draft
    draftNeedsRecovery.value = false
    title.value = draft?.title ?? ''
  }

  function persistDraft(draft) {
    storage.setItem(`${storageKey}:${draft.id}`, JSON.stringify(draft))
    setPending(draft)
  }

  function deleteStoredDraft(draft) {
    const ancestors = new Set(replacedIds(draft))
    const entries = draftEntries()
    const canonicalKey = `${storageKey}:${draft.id}`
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
        else storage.setItem(`${storageKey}:${id}`, JSON.stringify(updated))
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
    if (!selectedDay.value) selectedDay.value = result.logical_day
    ready.value = true
    needsReload.value = false
    const draft = pending.value
    if (draft && result.items.some(item => item.id === draft.id && item.occurrence && item.snapshot_compatible)) {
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

  async function submitDraft(day, recover) {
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
          id, title: source.title, day: source.day ?? null, protocol: draftProtocol,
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
        draft = { id: crypto.randomUUID(), title: text, day: day || null, protocol: draftProtocol }
        persistDraft(draft)
      }
      let result
      try {
        result = draft.protocol === draftProtocol
          ? await repo.create(draft)
          : await repo.resumeCreate(draft, items.value.find(item => item.id === draft.id))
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
      if (result === 'draft_missing' || result === 'creation_consumed') {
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

  const create = (day = '') => submitDraft(day, false)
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
  const repair = item => mutation(
    repo => repo.repair(item, pending.value?.id === item.id ? pending.value.day : null),
    rows => Boolean(rows.find(row => row.id === item.id)?.occurrence),
  )
  const rename = (item, text) => {
    if (!text.trim()) { error.value = 'Введіть назву завдання.'; return false }
    return mutation(repo => repo.rename(item, text), rows => rows.find(row => row.id === item.id)?.title === text.trim())
  }
  const assign = (item, day) => {
    if (day && !isCalendarDay(day)) { error.value = 'Оберіть коректну дату.'; return false }
    return mutation(repo => repo.assign(item, day),
      rows => rows.find(row => row.id === item.id)?.occurrence?.planned_day === (day || null))
  }
  const archive = item => mutation(repo => repo.archive(item), rows => Boolean(rows.find(row => row.id === item.id)?.archived_at))
  const restore = item => mutation(repo => repo.restore(item), rows => rows.find(row => row.id === item.id)?.archived_at === null)
  const remove = item => mutation(repo => repo.remove(item), rows => !rows.some(row => row.id === item.id))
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
    repository = createPlannerRepository(client, userId)
    storageKey = `planner:pending:${userId}`
    if (version === generation) await reload()
  }, { immediate: true, flush: 'sync' })

  return {
    title, selectedDay, items, undated, selected, archived, error, busy, ready, needsReload, pending, completion,
    postponedDrafts, postponeDraft, resumeDraft, discardDraft,
    draftNeedsRecovery, reload, create, recoverDraft, repair, rename, assign, archive, restore, remove,
    complete, undo, cancelCompletion,
  }
}
