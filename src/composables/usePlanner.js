import { computed, onScopeDispose, ref, watch } from 'vue'
import { createPlannerRepository, isCalendarDay, logicalDay } from '../lib/planner.js'

export function usePlanner({ auth, client, storage = globalThis.localStorage, now = () => new Date() }) {
  const title = ref('')
  const selectedDay = ref('')
  const items = ref([])
  const error = ref('')
  const busy = ref(false)
  const ready = ref(false)
  const pending = ref(null)
  let generation = 0
  let repository
  let storageKey
  onScopeDispose(() => { generation += 1; repository = null })

  const undated = computed(() => items.value.filter(item => !item.occurrence?.planned_day))
  const selected = computed(() => items.value.filter(item => item.occurrence?.planned_day === selectedDay.value))

  function savePending(value) {
    // Persist before any write. If storage is unavailable, do not risk a
    // non-idempotent creation across a reload.
    if (value) storage.setItem(storageKey, JSON.stringify(value))
    else storage.removeItem(storageKey)
    pending.value = value
  }

  async function refresh(repo, version) {
    const result = await repo.load()
    if (version !== generation) return
    items.value = result.items
    if (!selectedDay.value) selectedDay.value = logicalDay(now(), result.settings)
    ready.value = true
    // A reload after a lost response can discover the successful write.
    if (pending.value && result.items.some(item => item.id === pending.value.id && item.occurrence)) {
      savePending(null)
      title.value = ''
    }
  }

  async function run(action, fallback) {
    if (busy.value || !repository) return false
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

  async function reload() {
    return run((repo, version) => refresh(repo, version), 'Не вдалося завантажити завдання. Повторіть спробу.')
  }

  async function create(day = '') {
    if (!ready.value) return false
    return run(async (repo, version) => {
      if (!pending.value) {
        const text = title.value.trim()
        if (!text) throw new Error('Введіть назву завдання.')
        if (day && !isCalendarDay(day)) throw new Error('Оберіть коректну дату.')
        savePending({ id: crypto.randomUUID(), title: text, day: day || null })
      }
      await repo.create(pending.value)
      if (version !== generation) return false
      // Keep the same draft even if the write succeeded but the refresh fails.
      await refresh(repo, version)
      if (version !== generation) return false
      if (pending.value) savePending(null)
      title.value = ''
      return true
    }, 'Не вдалося створити завдання. Повторіть спробу.')
  }

  async function repair(item) {
    return run(async (repo, version) => {
      await repo.ensureOccurrence(item.id, pending.value?.id === item.id ? pending.value.day : null)
      await refresh(repo, version)
    }, 'Не вдалося відновити появу завдання.')
  }

  async function assign(item, day) {
    return run(async (repo, version) => {
      await repo.assign(item.occurrence.id, day)
      await refresh(repo, version)
      return version === generation
    }, 'Не вдалося призначити день. Повторіть спробу.')
  }

  async function complete(item) {
    if (item.execution) return
    return run(async (repo, version) => {
      await repo.complete(item, now())
      await refresh(repo, version)
    }, 'Не вдалося зберегти виконання. Повторіть спробу.')
  }

  watch(() => auth.user?.id, async userId => {
    const version = ++generation
    repository = null
    items.value = []
    selectedDay.value = ''
    title.value = ''
    pending.value = null
    busy.value = false
    ready.value = false
    error.value = ''
    if (!userId) return
    repository = createPlannerRepository(client, userId)
    storageKey = `planner:pending:${userId}`
    try {
      const saved = JSON.parse(storage.getItem(storageKey) ?? 'null')
      if (saved && typeof saved.id === 'string' && typeof saved.title === 'string') {
        pending.value = saved
        title.value = saved.title
      }
    } catch {
      error.value = 'Локальне сховище недоступне або пошкоджене. Створення може бути недоступним.'
    }
    if (version === generation) await reload()
  }, { immediate: true })

  return { title, selectedDay, items, undated, selected, error, busy, ready, pending, reload, create, repair, assign, complete }
}
