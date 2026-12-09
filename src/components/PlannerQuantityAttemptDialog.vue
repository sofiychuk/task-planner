<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import PlannerQuantityFields from './PlannerQuantityFields.vue'
import PlannerQuantityReviewChoices from './PlannerQuantityReviewChoices.vue'
import { describeQuantityValue, displayQuantity, quantityBounds, quantityConfig, quantityDecimal, quantityGoalFields, quantityMerge, quantityResolvedAction } from '../lib/planner-quantity.js'
import { formatCalendarDay, isCalendarDay } from '../lib/planner.js'

const props = defineProps({
  command: { type: Object, required: true },
  item: { type: Object, default: null },
  disabled: Boolean,
  busy: Boolean,
  error: String,
  today: String,
  history: { type: Function, required: true },
  confirm: { type: Function, required: true },
  discard: { type: Function, required: true },
})
const emit = defineEmits(['close'])
const dialog = ref(null)
const choices = ref({})
const entry = ref(null)
const reading = ref(false)
const localError = ref('')
const target = props.item
const { action, payload, base } = props.command
const config = ['configure', 'correct_goal'].includes(action)
const execution = ['add_execution', 'edit_execution', 'delete_execution'].includes(action)
const rejected = props.command.status === 'rejected'
const editableExecution = rejected && execution && action !== 'delete_execution'
const editableDate = rejected && ['assign', 'repair'].includes(action)
const editableConfig = rejected && (action === 'configure' ? payload.metric === 'count' : action === 'correct_goal' && !payload.reset)
const amount = ref(displayQuantity(payload.amount))
const day = ref(payload.day ?? '')
const useToday = ref(payload.day_intent === 'today')
const title = ref(payload.title ?? '')
const fields = ref({
  ...quantityGoalFields(payload), unit: payload.unit_label ?? '', step: displayQuantity(payload.step ?? '1'),
})
const planFields = ref(quantityGoalFields(payload.plan_goal))
const verb = {
  configure: 'Налаштувати вимірювання', correct_goal: 'Виправити ціль',
  repair: 'Відновити план', rename: 'Перейменувати завдання', assign: 'Змінити планову дату',
  archive: 'Архівувати', restore: 'Відновити з архіву', delete: 'Видалити завдання назавжди',
  add_execution: 'Додати виконання', edit_execution: 'Виправити виконання', delete_execution: 'Видалити виконання',
}[action]
const revised = computed(() => {
  try {
    if (editableExecution) {
      const date = useToday.value ? props.today : day.value
      if (!isCalendarDay(date) || date > props.today) throw new Error('Оберіть день не пізніше поточного логічного дня.')
      return { payload: {
        execution_id: payload.execution_id, amount: quantityDecimal(amount.value), day: date,
        ...(useToday.value && { day_intent: 'today' }),
      } }
    }
    if (editableDate) {
      if (day.value && !isCalendarDay(day.value)) throw new Error('Оберіть коректну планову дату.')
      return { payload: { day: day.value || null } }
    }
    if (rejected && action === 'rename') {
      if (!title.value.trim()) throw new Error('Введіть назву завдання.')
      return { payload: { title: title.value.trim() } }
    }
    if (editableConfig) {
      const bounds = value => quantityBounds(value.mode, value.minimum, value.maximum)
      if (action === 'correct_goal') return { payload: bounds(fields.value) }
      const next = { ...payload, ...quantityConfig(fields.value) }
      if (!next.unit_change && next.unit_label !== base?.quantity_unit_label) next.unit_change = 'rename'
      if (payload.plan_goal) next.plan_goal = bounds(planFields.value)
      return { payload: next }
    }
    return { payload }
  } catch (cause) { return { error: cause.message } }
})
const merge = computed(() => config && base && target && revised.value.payload
  ? quantityMerge(action, base, target, revised.value.payload) : null)
watch(revised, () => { choices.value = {} }, { flush: 'sync' })
const stopReason = computed(() => {
  if (!base || !verb) return 'Початкові дані для безпечної звірки недоступні.'
  if (!target || !props.item) return 'Завдання більше не доступне. Збережене введення можна переглянути, але не застосувати.'
  if (target.archived_at && !['archive', 'restore', 'delete'].includes(action)) return 'Завдання в архіві. Застосувати цю дію зараз не можна.'
  if (target.planner_version !== props.item.planner_version) return 'Дані знову змінилися. Відкрийте звірку повторно.'
  if (merge.value?.blocked) return merge.value.blocked
  if (props.command.reason === 'execution_consumed') return 'Запис уже видалено. Не можна застосувати цю команду повторно.'
  if (execution && (base.metric !== target.metric || base.quantity_unit_id !== target.quantity_unit_id
    || base.occurrence?.id !== target.occurrence?.id)) return 'Метрика, одиниця або план змінилися. Введення можна використати лише в новій дії.'
  return localError.value
})
const blocked = computed(() => props.disabled || props.busy || reading.value || Boolean(stopReason.value || revised.value.error)
  || merge.value?.conflicts.some(field => !choices.value[field.key]))

onMounted(async () => {
  dialog.value.showModal()
  if (stopReason.value || !['edit_execution', 'delete_execution'].includes(action)) return
  reading.value = true
  try {
    const result = await props.history(target, 0, payload.execution_id)
    entry.value = result?.status === 'ok' ? result.rows[0] : null
    if (!entry.value) localError.value = 'Запис видалено, змінено або вже недоступний. Відновлення за старим UUID заборонено.'
  } catch {
    localError.value = 'Не вдалося завантажити актуальний запис. Відкрийте звірку повторно.'
  } finally { reading.value = false }
})

async function submit() {
  if (blocked.value) return
  const next = merge.value ? merge.value.resolve(choices.value) : revised.value.payload
  if (next ? await props.confirm(props.command.id, quantityResolvedAction(action, next), target, next)
    : props.discard(props.command.id)) emit('close')
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="quantity-review-heading"
    class="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl bg-white p-5 backdrop:bg-slate-900/50"
    @cancel.prevent="!busy && emit('close')">
    <h2 id="quantity-review-heading" class="text-xl font-semibold">{{ rejected ? 'Виправити збережену дію' : 'Звірити збережену дію' }}</h2>
    <p class="mt-2">{{ verb }} · «{{ item?.title ?? base?.title ?? 'Завдання недоступне' }}»</p>
    <AuthAlert :message="stopReason || error" />
    <form class="mt-4 space-y-3 text-sm" @submit.prevent="submit">
      <p v-if="rejected" class="text-amber-800">
        {{ command.reason === 'invalid' ? 'Сервер відхилив збережене введення.' :
          `Сервер приймає фактичні дати не пізніше ${formatCalendarDay(command.reason.slice('choose_day:'.length), true)}.` }}
      </p>
      <p v-if="config">Запропоновано: {{ payload.reset ? 'повернути початкову ціль' : describeQuantityValue(payload) }}</p>
      <p v-if="payload.plan_goal || payload.apply_goal">
        Запропонована ціль цього плану: {{ describeQuantityValue(payload.plan_goal ?? { target_min: payload.target_min, target_max: payload.target_max }) }}
      </p>
      <p v-if="action === 'assign'">Планова дата: {{ formatCalendarDay(item?.occurrence?.planned_day, true) || 'без дати' }} →
        {{ formatCalendarDay(payload.day, true) || 'без дати' }}</p>
      <p v-if="action === 'rename'">Нова назва: {{ payload.title }}</p>
      <p v-if="execution && payload.amount != null">Запропоновано: {{ displayQuantity(payload.amount) }} {{ base?.quantity_unit_label }} ·
        {{ payload.day_intent === 'today' ? 'сьогодні за часом сервера' : formatCalendarDay(payload.day, true) }}</p>
      <p v-if="entry">Поточний запис: {{ displayQuantity(entry.result_amount) }} {{ entry.quantity_unit_label }} ·
        {{ formatCalendarDay(entry.logical_day, true) }}</p>
      <fieldset v-if="editableExecution" :disabled="busy || disabled || !!stopReason" class="space-y-2">
        <label class="block">Результат · {{ base?.quantity_unit_label }}
          <input v-model="amount" type="text" inputmode="decimal" required class="block w-full rounded border p-2" />
        </label>
        <label class="block"><input v-model="useToday" type="checkbox" /> Сьогодні за часом сервера</label>
        <label v-if="!useToday" class="block">Фактична дата
          <input v-model="day" type="date" required class="block rounded border p-2" />
        </label>
      </fieldset>
      <label v-if="editableDate" class="block">Планова дата
        <input v-model="day" type="date" :disabled="busy || disabled || !!stopReason" class="block rounded border p-2" />
      </label>
      <label v-if="rejected && action === 'rename'" class="block">Назва завдання
        <input v-model="title" type="text" required :disabled="busy || disabled || !!stopReason" class="block w-full rounded border p-2" />
      </label>
      <PlannerQuantityFields v-if="editableConfig" v-model="fields" :goal-only="action === 'correct_goal'" :disabled="busy || disabled || !!stopReason" />
      <div v-if="editableConfig && payload.plan_goal">
        <p class="font-medium">Окрема ціль цього плану</p>
        <PlannerQuantityFields v-model="planFields" goal-only :disabled="busy || disabled || !!stopReason" />
      </div>
      <AuthAlert v-if="rejected" :message="revised.error" />
      <p v-if="action === 'delete' || action === 'delete_execution'">Цю дію не можна скасувати.</p>
      <PlannerQuantityReviewChoices v-if="merge" v-model="choices" :conflicts="merge.conflicts" :disabled="disabled || !!stopReason" />
      <div class="flex gap-3">
        <button type="button" :disabled="busy" class="rounded border px-4 py-2" @click="emit('close')">Закрити</button>
        <button type="submit" :disabled="blocked" class="rounded bg-blue-700 px-4 py-2 text-white disabled:opacity-50">
          {{ rejected ? 'Підтвердити виправлення' : 'Підтвердити після звірки' }}
        </button>
      </div>
    </form>
  </dialog>
</template>
