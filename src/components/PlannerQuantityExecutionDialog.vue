<script setup>
import { computed, onMounted, ref } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import PlannerJournalNotice from './PlannerJournalNotice.vue'
import { completionChoices, formatCalendarDay, isCalendarDay } from '../lib/planner.js'
import { displayQuantity, quantityDecimal, shiftQuantity } from '../lib/planner-quantity.js'

const props = defineProps({
  item: { type: Object, required: true },
  entry: { type: Object, default: null },
  removing: Boolean,
  today: { type: String, required: true },
  busy: Boolean,
  disabled: Boolean,
  journalAccess: Object,
  pending: Boolean,
  error: { type: String, default: '' },
  readEntry: { type: Function, required: true },
  save: { type: Function, required: true },
  remove: { type: Function, required: true },
})
const emit = defineEmits(['close'])
const dialog = ref(null)
const base = ref(props.item)
const localError = ref('')
const current = ref(null)
const amount = ref(displayQuantity(props.entry?.result_amount))
const otherDay = ref(props.entry?.logical_day ?? '')
const option = ref(props.entry ? 'other' : 'today')
const planned = computed(() => completionChoices(base.value.occurrence?.planned_day, props.today).plannedOption)
const day = computed(() => option.value === 'today' ? props.today : option.value === 'planned' ? planned.value : otherDay.value)
const stale = computed(() => base.value.planner_version !== props.item.planner_version)
const validDay = computed(() => isCalendarDay(day.value) && day.value <= props.today)
const reviewing = ref(false)
const admitted = ref(false)
const markAdmitted = () => { admitted.value = true }
const blocked = computed(() => props.busy || props.disabled || props.pending || reviewing.value || admitted.value)

onMounted(() => dialog.value.showModal())
function step(direction) {
  localError.value = ''
  try { amount.value = displayQuantity(shiftQuantity(amount.value, props.item.quantity_step, direction)) }
  catch (cause) { localError.value = cause.message }
}

async function review() {
  if (blocked.value || !stale.value) return
  localError.value = ''
  const target = props.item
  reviewing.value = true
  try {
    if (target.metric !== base.value.metric || target.quantity_unit_id !== base.value.quantity_unit_id
        || target.occurrence?.id !== base.value.occurrence?.id) {
      throw new Error('Одиниця або план змінилися. Збережене значення не можна перенести автоматично.')
    }
    if (props.entry) {
      const latest = await props.readEntry(target, 0, props.entry.id)
      if (latest?.status !== 'ok' || !latest.rows.length) throw new Error('Запис видалено або він вже недоступний.')
      current.value = latest.rows[0]
    }
    base.value = target
  } catch (cause) { localError.value = cause.message }
  finally { reviewing.value = false }
}

async function submit() {
  if (blocked.value || props.journalAccess?.blocked || stale.value) return
  localError.value = ''
  if (props.removing) {
    if (await props.remove(base.value, props.entry.id, markAdmitted)) emit('close')
    return
  }
  if (!validDay.value) { localError.value = 'Оберіть день не пізніше поточного логічного дня.'; return }
  let value
  try { value = quantityDecimal(amount.value) } catch (cause) { localError.value = cause.message; return }
  if (await props.save(base.value, value, day.value, props.entry?.id, option.value === 'today', markAdmitted)) emit('close')
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="quantity-execution-heading"
    class="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-md rounded-xl bg-white p-5 shadow-xl backdrop:bg-slate-900/50"
    @cancel.prevent="!busy && emit('close')">
    <h2 id="quantity-execution-heading" class="text-xl font-semibold">
      {{ removing ? 'Видалити запис виконання?' : entry ? 'Редагувати виконання' : 'Додати виконання' }}
    </h2>
    <p class="mt-1">{{ item.title }}</p>
    <AuthAlert :message="localError || error" />
    <PlannerJournalNotice :access="journalAccess" />
    <p v-if="pending" role="status" class="mt-2 text-sm">Спершу повторіть непідтверджену дію в списку Planner. Діалог можна закрити.</p>
    <p v-else-if="admitted" class="mt-2 text-sm">Дію вже зареєстровано. Звірте її результат у списку Planner.</p>
    <p v-if="current" class="mt-2 text-sm">
      Поточний запис: {{ displayQuantity(current.result_amount) }} · {{ formatCalendarDay(current.logical_day, true) }}.
      Ваше введення не змінено.
    </p>
    <button v-if="stale" type="button" :disabled="blocked" class="my-2 text-blue-700 underline" @click="review">
      Звірити актуальні дані перед повтором
    </button>
    <form class="mt-4 space-y-3" @submit.prevent="submit">
      <p v-if="removing">Запис буде вилучено з підсумку. Цю дію не можна скасувати.</p>
      <fieldset v-else :disabled="blocked" class="space-y-3">
        <label for="quantity-amount" class="block font-medium">Результат · {{ item.quantity_unit_label }}</label>
        <div class="flex items-center gap-2">
          <button type="button" aria-label="Зменшити результат" class="h-11 w-11 rounded border" @click="step(-1)">−</button>
          <input id="quantity-amount" v-model="amount" type="text" inputmode="decimal" required
            class="h-11 min-w-0 flex-1 rounded border px-3" />
          <button type="button" aria-label="Збільшити результат" class="h-11 w-11 rounded border" @click="step(1)">+</button>
        </div>
        <label class="block">
          <span class="block font-medium">Фактичний день</span>
          <select v-model="option" class="w-full rounded border p-2">
            <option value="today">Сьогодні · {{ formatCalendarDay(today, true) }}</option>
            <option v-if="planned" value="planned">Запланований день · {{ formatCalendarDay(planned, true) }}</option>
            <option value="other">Інший день</option>
          </select>
        </label>
        <label v-if="option === 'other'" class="block">
          <span class="block text-sm">Оберіть фактичну дату</span>
          <input v-model="otherDay" type="date" :max="today" required class="rounded border p-2" />
        </label>
      </fieldset>
      <div class="flex flex-wrap gap-3">
        <button type="button" :disabled="busy" class="rounded border px-4 py-2" @click="emit('close')">Скасувати</button>
        <button type="submit" :disabled="blocked || journalAccess?.blocked || stale || (!removing && !validDay)"
          class="rounded px-4 py-2 text-white disabled:opacity-50" :class="removing ? 'bg-red-700' : 'bg-blue-700'">
          {{ removing ? 'Видалити запис' : 'Підтвердити виконання' }}
        </button>
      </div>
    </form>
  </dialog>
</template>
