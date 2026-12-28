<script setup>
import { onScopeDispose, ref, watch } from 'vue'
import AuthAlert from '../components/auth/AuthAlert.vue'
import { plannerTransport } from '../lib/supabase.js'
import { isPlannerNotSent } from '../lib/planner-transport.js'
import { plannerQuantityEnabled } from '../lib/planner-features.js'
import { createPlannerRepository } from '../lib/planner.js'
import { useAuthStore } from '../stores/auth.js'

const auth = useAuthStore()
const mode = ref('simple')
const selected = ref('simple')
const ready = ref(false)
const busy = ref(false)
const error = ref('')
const saved = ref(false)
const available = ref(false)
let revision
let repository
let generation = 0
onScopeDispose(() => { generation += 1 })

watch([() => auth.user?.id, () => auth.sessionGeneration], async ([account, sessionGeneration]) => {
  const version = ++generation
  repository = null
  available.value = false
  ready.value = false
  busy.value = false
  saved.value = false
  error.value = ''
  mode.value = selected.value = 'simple'
  if (!account || !plannerQuantityEnabled) return
  repository = createPlannerRepository(plannerTransport(account, () => version === generation &&
    auth.user?.id === account && auth.sessionGeneration === sessionGeneration, sessionGeneration),
    account, { quantity: true })
  await reload(repository, version)
}, { immediate: true, flush: 'sync' })

async function reload(repo, version, probe = false) {
  ready.value = false
  try {
    const data = await repo.load({ probe })
    if (version !== generation) return false
    if (!data) throw new Error()
    available.value = repo.quantityAvailable()
    if (!available.value) return false
    revision = data.settings.quantity_history_version
    if (typeof revision !== 'string') throw new Error()
    mode.value = selected.value = data.settings.quantity_history_mode
    ready.value = true
    return true
  } catch (cause) {
    if (version === generation) {
      available.value = repo.quantityAvailable()
      error.value = isPlannerNotSent(cause) ? cause.message : 'Не вдалося завантажити налаштування Planner.'
    }
    return false
  }
}

async function retryLoad() {
  if (!repository || busy.value) return
  const version = generation
  const desired = selected.value === mode.value ? null : selected.value
  busy.value = true
  saved.value = false
  error.value = ''
  try {
    if (await reload(repository, version, true) && version === generation && desired !== null) selected.value = desired
  }
  finally { if (version === generation) busy.value = false }
}

async function save() {
  if (!ready.value || busy.value || mode.value === selected.value) return
  const version = generation
  const desired = selected.value
  const repo = repository
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    const result = await repo.quantityMode(desired, revision).catch(cause => {
      if (isPlannerNotSent(cause)) throw cause
      return null
    })
    if (version !== generation) return
    const loaded = await reload(repo, version)
    if (version !== generation) return
    if (loaded && mode.value === desired && result !== 'conflict') saved.value = true
    else if (loaded) error.value = 'Стан налаштувань змінився або запис не підтверджено. Перевірте актуальний режим перед новим вибором.'
    else if (result === 'applied') error.value = 'Налаштування збережено. Оновіть сторінку налаштувань перед наступною зміною.'
  } catch (cause) {
    if (version === generation) {
      ready.value = false
      error.value = cause.message
    }
  } finally {
    if (version === generation) busy.value = false
  }
}
</script>

<template>
  <section class="space-y-4">
    <h1 class="text-3xl font-bold">Налаштування</h1>
    <AuthAlert :message="error" />
    <form v-if="available" class="max-w-md space-y-3 rounded-xl border p-4" @submit.prevent="save">
      <h2 class="text-xl font-semibold">Planner</h2>
      <label class="block">
        <span class="block font-medium">Історія кількісних виконань</span>
        <select v-model="selected" :disabled="busy || !ready" class="w-full rounded border p-2">
          <option value="simple">Простий режим · згорнута</option>
          <option value="detailed">Деталізований режим · розгорнута</option>
        </select>
      </label>
      <p class="text-sm text-slate-600">Визначає початковий вигляд історії. Завдання й записи не змінюються.</p>
      <button type="submit" :disabled="busy || !ready || mode === selected"
        class="rounded bg-blue-700 px-4 py-2 text-white disabled:opacity-50">Зберегти</button>
      <p v-if="saved" role="status" class="text-sm">Налаштування збережено.</p>
    </form>
    <p v-else-if="!error" class="text-sm text-slate-600">Кількісний облік ще недоступний.</p>
    <button v-if="plannerQuantityEnabled && !ready" type="button" :disabled="busy"
      class="text-blue-700 underline" @click="retryLoad">Оновити налаштування</button>
  </section>
</template>
