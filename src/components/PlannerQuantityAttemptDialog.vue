<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import PlannerJournalNotice from './PlannerJournalNotice.vue'
import PlannerQuantityFields from './PlannerQuantityFields.vue'
import PlannerQuantityReviewChoices from './PlannerQuantityReviewChoices.vue'
import { describeQuantityValue, displayQuantity, quantityBounds, quantityConfig, quantityDecimal, quantityGoalFields, quantityMerge, quantityResolvedAction } from '../lib/planner-quantity.js'
import { formatCalendarDay, isCalendarDay, plannerWriteMessage } from '../lib/planner.js'
import { correctionReasonRules, plannerText, plannerTextError, taskTitleRules, unitLabelRules } from '../lib/planner-text.js'
import { plannerTextView, submitPlannerTextOnEnter } from '../lib/planner-text-input.js'
import { staleActionBlock } from '../lib/planner-quantity-journal.js'

const props = defineProps({
  command: { type: Object, required: true },
  item: { type: Object, default: null },
  disabled: Boolean,
  journalAccess: Object,
  outdated: Boolean,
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
const stale = props.command.status === 'stale'
const editableExecution = rejected && execution && action !== 'delete_execution'
const editableDate = rejected && ['assign', 'repair'].includes(action)
const editableConfig = rejected && (action === 'configure' ? payload.metric === 'count' : action === 'correct_goal' && !payload.reset)
const amount = ref(displayQuantity(payload.amount))
const day = ref(payload.day ?? '')
const useToday = ref(payload.day_intent === 'today')
const title = ref(payload.title ?? '')
const reason = ref(payload.reason ?? '')
const titleView = plannerTextView(() => title.value, value => { title.value = value })
const reasonView = plannerTextView(() => reason.value, value => { reason.value = value })
const historical = action === 'correct_execution'
const changesExecution = ['edit_execution', 'delete_execution'].includes(action)
const requiresEntry = changesExecution || historical
const fields = ref({
  ...quantityGoalFields(payload), unit: payload.unit_label ?? '', step: displayQuantity(payload.step ?? '1'),
})
const planFields = ref(quantityGoalFields(payload.plan_goal))
const titleError = computed(() => action === 'rename' ? plannerTextError(title.value, taskTitleRules) : '')
const reasonError = computed(() => historical ? plannerTextError(reason.value, correctionReasonRules) : '')
const unitError = computed(() => editableConfig && action === 'configure' ? plannerTextError(fields.value.unit, unitLabelRules) : '')
const verb = {
  configure: 'Налаштувати вимірювання', correct_goal: 'Виправити ціль',
  repair: 'Відновити план', rename: 'Перейменувати завдання', assign: 'Змінити планову дату',
  archive: 'Архівувати', restore: 'Відновити з архіву', delete: 'Видалити завдання назавжди',
  add_execution: 'Додати виконання', edit_execution: 'Виправити виконання', delete_execution: 'Видалити виконання',
  complete_manual: 'Завершити завдання', reopen: 'Повторно відкрити завдання',
  correct_execution: 'Виправити історичний запис',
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
      return { payload: { title: plannerText(title.value, taskTitleRules) } }
    }
    if (editableConfig) {
      const bounds = value => quantityBounds(value.mode, value.minimum, value.maximum)
      if (action === 'correct_goal') return { payload: bounds(fields.value) }
      const next = { ...payload, ...quantityConfig(fields.value) }
      if (!next.unit_change && next.unit_label !== base?.quantity_unit_label) next.unit_change = 'rename'
      if (payload.plan_goal) next.plan_goal = bounds(planFields.value)
      return { payload: next }
    }
    if (historical) {
      const next = { ...payload, reason: plannerText(reason.value, correctionReasonRules) }
      if (payload.change_kind === 'amount') next.amount = quantityDecimal(amount.value)
      if (payload.change_kind === 'date') {
        if (!isCalendarDay(day.value) || day.value > props.today) throw new Error('Оберіть фактичну дату не пізніше сьогодні.')
        next.day = day.value
      }
      return { payload: next }
    }
    return { payload }
  } catch (cause) { return { error: cause.message } }
})
const merge = computed(() => config && base && target && revised.value.payload
  ? quantityMerge(action, base, target, revised.value.payload) : null)
watch(revised, () => { choices.value = {} }, { flush: 'sync' })
const stopReason = computed(() => {
  if (props.outdated) return 'Збережена спроба змінилася. Відкрийте звірку повторно.'
  if (!base || !verb) return 'Початкові дані для безпечної звірки недоступні.'
  if (!target || !props.item) return 'Завдання більше не доступне. Збережене введення можна переглянути, але не застосувати.'
  if (target.archived_at && !['archive', 'restore', 'delete', 'correct_execution'].includes(action)) return 'Завдання в архіві. Застосувати цю дію зараз не можна.'
  if (target.planner_version !== props.item.planner_version) return 'Дані знову змінилися. Відкрийте звірку повторно.'
  const staleBlock = stale && staleActionBlock(action, target)
  if (staleBlock) return staleBlock
  if (merge.value?.blocked) return merge.value.blocked
  if (props.command.reason === 'execution_consumed') return 'Запис уже видалено. Не можна застосувати цю команду повторно.'
  if (props.command.reason === 'week_closed') return plannerWriteMessage('week_closed')
  if (execution && (base.metric !== target.metric || base.quantity_unit_id !== target.quantity_unit_id
    || base.occurrence?.id !== target.occurrence?.id)) return 'Метрика, одиниця або план змінилися. Введення можна використати лише в новій дії.'
  if (changesExecution && entry.value) {
    if (entry.value.voided) return 'Виконання анульовано. Його не можна редагувати або видалити.'
    if (entry.value.historical) return 'Виконання захищено як історичне. Його не можна редагувати або видалити.'
  }
  if (historical && entry.value && (entry.value.voided || !entry.value.historical)) {
    return 'Цей запис більше не доступний для історичної корекції.'
  }
  return localError.value
})
const blocked = computed(() => props.disabled || props.busy || reading.value || (requiresEntry && !entry.value)
  || Boolean(stopReason.value || revised.value.error || titleError.value)
  || merge.value?.conflicts.some(field => !choices.value[field.key]))

onMounted(async () => {
  dialog.value.showModal()
  if (stopReason.value || !requiresEntry) return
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
  if (blocked.value || props.journalAccess?.blocked) return
  const next = merge.value ? merge.value.resolve(choices.value) : revised.value.payload
  if (stale && !next) {
    localError.value = 'Після звірки змін для застосування немає. Закрийте діалог і архівуйте спробу без застосування.'
    return
  }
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
    <PlannerJournalNotice :access="journalAccess" />
    <form class="mt-4 space-y-3 text-sm" @submit.prevent="submit">
      <template v-if="stale">
        <p>Початкову зміну не зафіксовано. Підтвердження надішле нову команду для актуальної версії.</p>
        <p v-if="target">Поточна версія: {{ target.planner_version }} · {{
          target.archived_at ? 'в архіві' : target.lifecycle?.state === 'completed_manual' ? 'завершено' : 'не в архіві'
        }}</p>
      </template>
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
      <p v-if="!rejected && titleError" role="alert" class="text-red-700">{{ titleError }}</p>
      <p v-if="execution && payload.amount != null">Запропоновано: {{ displayQuantity(payload.amount) }} {{ base?.quantity_unit_label }} ·
        {{ payload.day_intent === 'today' ? 'сьогодні за часом сервера' : formatCalendarDay(payload.day, true) }}</p>
      <p v-if="entry">Поточний запис: {{ displayQuantity(entry.result_amount) }} {{ entry.quantity_unit_label }} ·
        {{ formatCalendarDay(entry.logical_day, true) }}</p>
      <fieldset v-if="historical" :disabled="busy || disabled || !!stopReason" class="space-y-2">
        <p v-if="payload.change_kind === 'void'">Запропоновано анулювати факт.</p>
        <label v-if="payload.change_kind === 'amount'" class="block">Новий результат
          <input v-model="amount" required class="block rounded border p-2" />
        </label>
        <label v-if="payload.change_kind === 'date'" class="block">Фактична дата
          <input v-model="day" required type="date" class="block rounded border p-2" />
        </label>
        <label class="block">Пояснення
          <textarea v-model="reasonView" aria-required="true" :aria-invalid="Boolean(reasonError)"
            :aria-describedby="reasonError ? 'review-reason-error' : undefined" class="block rounded border p-2" />
          <span v-if="reasonError" id="review-reason-error" role="alert" class="block text-red-700">{{ reasonError }}</span>
        </label>
      </fieldset>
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
        <textarea v-model="titleView" rows="1" aria-required="true" :aria-invalid="Boolean(titleError)"
          :aria-describedby="titleError ? 'review-title-error' : undefined"
          :disabled="busy || disabled || !!stopReason" class="block w-full resize-none rounded border p-2"
          @keydown.enter.exact="submitPlannerTextOnEnter" />
        <span v-if="titleError" id="review-title-error" role="alert" class="block text-red-700">{{ titleError }}</span>
      </label>
      <PlannerQuantityFields v-if="editableConfig" v-model="fields" check-unit :goal-only="action === 'correct_goal'" :disabled="busy || disabled || !!stopReason" />
      <div v-if="editableConfig && payload.plan_goal">
        <p class="font-medium">Окрема ціль цього плану</p>
        <PlannerQuantityFields v-model="planFields" goal-only :disabled="busy || disabled || !!stopReason" />
      </div>
      <AuthAlert v-if="!titleError && !reasonError && !unitError" :message="revised.error" />
      <p v-if="action === 'delete' || action === 'delete_execution'">Цю дію не можна скасувати.</p>
      <PlannerQuantityReviewChoices v-if="merge" v-model="choices" :conflicts="merge.conflicts" :disabled="disabled || !!stopReason" />
      <div class="flex gap-3">
        <button type="button" :disabled="busy" class="rounded border px-4 py-2" @click="emit('close')">Закрити</button>
        <button type="submit" :disabled="blocked || journalAccess?.blocked" class="rounded bg-blue-700 px-4 py-2 text-white disabled:opacity-50">
          {{ stale ? 'Підтвердити нову дію' : rejected ? 'Підтвердити виправлення' : 'Підтвердити після звірки' }}
        </button>
      </div>
    </form>
  </dialog>
</template>
