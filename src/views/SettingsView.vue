<script setup>
import { onScopeDispose, ref, watch } from 'vue'
import AuthAlert from '../components/auth/AuthAlert.vue'
import { getSupabase } from '../lib/supabase.js'
import { plannerQuantityEnabled } from '../lib/planner-features.js'
import { useAuthStore } from '../stores/auth.js'

const auth = useAuthStore()
const mode = ref('simple')
const selected = ref('simple')
const ready = ref(false)
const busy = ref(false)
const error = ref('')
const saved = ref(false)
let generation = 0
onScopeDispose(() => { generation += 1 })

watch(() => auth.user?.id, async account => {
  const version = ++generation
  ready.value = false
  busy.value = false
  saved.value = false
  error.value = ''
  mode.value = selected.value = 'simple'
  if (!account || !plannerQuantityEnabled) return
  try {
    const { data, error: cause } = await getSupabase().from('user_settings').select('quantity_history_mode')
      .eq('user_id', account).maybeSingle()
    if (version !== generation) return
    if (cause) throw cause
    mode.value = selected.value = data?.quantity_history_mode === 'detailed' ? 'detailed' : 'simple'
    ready.value = true
  } catch {
    if (version === generation) error.value = 'Не вдалося завантажити налаштування Planner.'
  }
}, { immediate: true, flush: 'sync' })

async function save() {
  if (!ready.value || busy.value || mode.value === selected.value) return
  const version = generation
  const desired = selected.value
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    const { data, error: cause } = await getSupabase().rpc('planner_set_quantity_history_mode', {
      p_account: auth.user.id, p_mode: desired,
    })
    if (version !== generation) return
    if (cause || data !== 'applied') throw new Error()
    mode.value = desired
    saved.value = true
  } catch {
    if (version === generation) error.value = 'Не вдалося підтвердити налаштування. Повторіть збереження.'
  } finally {
    if (version === generation) busy.value = false
  }
}
</script>

<template>
  <section class="space-y-4">
    <h1 class="text-3xl font-bold">Налаштування</h1>
    <AuthAlert :message="error" />
    <form v-if="plannerQuantityEnabled" class="max-w-md space-y-3 rounded-xl border p-4" @submit.prevent="save">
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
    <p v-else class="text-sm text-slate-600">Кількісний облік ще недоступний.</p>
  </section>
</template>
