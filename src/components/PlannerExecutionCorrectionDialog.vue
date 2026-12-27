<script setup>
import { computed, onMounted, ref, toRaw } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import PlannerJournalNotice from './PlannerJournalNotice.vue'
import { formatCalendarDay, isCalendarDay } from '../lib/planner.js'
import { displayQuantity, quantityDecimal } from '../lib/planner-quantity.js'

const props = defineProps({
  item: { type: Object, required: true },
  entry: { type: Object, required: true },
  today: { type: String, required: true },
  save: { type: Function, required: true },
  disabled: Boolean,
  journalAccess: Object,
  busy: Boolean,
  error: String,
})
const emit = defineEmits(['close'])
const base = { ...toRaw(props.item) }
const executionId = props.entry.id
const dialog = ref(null)
const kind = ref('amount')
const amount = ref(displayQuantity(props.entry.result_amount))
const day = ref(props.entry.logical_day)
const reason = ref('')
const error = ref('')
const admitted = ref(false)
const journalStale = ref(false)
const stale = computed(() => journalStale.value || base.planner_version !== props.item.planner_version)

onMounted(() => dialog.value.showModal())
async function submit() {
  if (props.busy || props.disabled || props.journalAccess?.blocked || admitted.value || stale.value) return
  error.value = ''
  try {
    const text = reason.value.trim()
    if (!text) throw new Error('Поясніть причину корекції.')
    const payload = { execution_id: executionId, change_kind: kind.value, reason: text }
    if (kind.value === 'amount') payload.amount = quantityDecimal(amount.value)
    if (kind.value === 'date') {
      if (!isCalendarDay(day.value) || day.value > props.today) throw new Error('Оберіть фактичну дату не пізніше сьогодні.')
      payload.day = day.value
    }
    if (await props.save(base, payload, () => { admitted.value = true }, () => { journalStale.value = true })) emit('close')
  } catch (cause) { error.value = cause.message }
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="execution-correction-heading"
    class="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-md rounded-xl bg-white p-5 backdrop:bg-slate-900/50"
    @cancel.prevent="!busy && emit('close')">
    <h2 id="execution-correction-heading" class="text-xl font-semibold">Історична корекція</h2>
    <p>{{ displayQuantity(entry.result_amount) }} {{ entry.quantity_unit_label }} · {{ formatCalendarDay(entry.logical_day, true) }}</p>
    <p class="text-sm">Первісний запис залишиться в історії разом із поясненням.</p>
    <PlannerJournalNotice :access="journalAccess" />
    <AuthAlert :message="error || (admitted ? (props.error || 'Дію записано в журнал. Звірте її результат у списку Planner.')
      : stale ? 'Запис змінився. Оновіть список і відкрийте корекцію заново.' : props.error)" />
    <form class="mt-4 space-y-3" @submit.prevent="submit">
      <fieldset :disabled="disabled || busy || admitted || stale" class="space-y-3">
        <label class="block">Тип корекції
          <select v-model="kind" class="block w-full rounded border p-2">
            <option value="amount">Виправити результат</option>
            <option value="date">Виправити фактичну дату</option>
            <option value="void">Анулювати виконання</option>
          </select>
        </label>
        <label v-if="kind === 'amount'" class="block">Новий результат
          <select v-if="item.metric === 'binary'" v-model="amount" class="block w-full rounded border p-2">
            <option value="0">Не виконано</option><option value="1">Виконано</option>
          </select>
          <input v-else v-model="amount" inputmode="decimal" required class="block w-full rounded border p-2" />
        </label>
        <label v-if="kind === 'date'" class="block">Нова фактична дата
          <input v-model="day" type="date" required :max="today" class="block rounded border p-2" />
        </label>
        <label class="block">Пояснення
          <textarea v-model="reason" required maxlength="2000" class="block w-full rounded border p-2" />
        </label>
      </fieldset>
      <div class="flex gap-3">
        <button type="button" :disabled="busy" class="rounded border px-4 py-2" @click="emit('close')">Закрити</button>
        <button type="submit" :disabled="disabled || busy || journalAccess?.blocked || admitted || stale" class="rounded bg-blue-700 px-4 py-2 text-white">Зберегти корекцію</button>
      </div>
    </form>
  </dialog>
</template>
