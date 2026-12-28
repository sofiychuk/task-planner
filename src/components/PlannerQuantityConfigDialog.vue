<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import PlannerJournalNotice from './PlannerJournalNotice.vue'
import PlannerQuantityFields from './PlannerQuantityFields.vue'
import PlannerQuantityReviewChoices from './PlannerQuantityReviewChoices.vue'
import { displayQuantity, effectiveQuantityGoal, quantityBounds, quantityConfig, quantityGoalFields, quantityMerge, quantityResolvedAction } from '../lib/planner-quantity.js'
import { plannerTextError, unitLabelRules } from '../lib/planner-text.js'

const props = defineProps({
  item: { type: Object, required: true },
  goalOnly: Boolean,
  disabled: Boolean,
  journalAccess: Object,
  busy: Boolean,
  pending: Boolean,
  error: { type: String, default: '' },
  save: { type: Function, required: true },
})
const emit = defineEmits(['close'])
const dialog = ref(null)
const base = ref(props.item)
const metric = ref(props.item.metric)
const fields = ref({
  ...quantityGoalFields(props.goalOnly ? effectiveQuantityGoal(props.item.occurrence) : props.item.metric === 'count' ? props.item : null),
  unit: props.item.quantity_unit_label ?? '', step: displayQuantity(props.item.quantity_step ?? '1'),
})
const applyGoal = ref(false)
const unitChange = ref(!props.goalOnly && props.item.metric === 'count' && !props.item.quantity_unit_id ? 'replace' : '')
const localError = ref('')
const comparison = ref(null)
const choices = ref({})
const versionChanged = computed(() => (comparison.value?.target ?? base.value).planner_version !== props.item.planner_version)
const rows = computed(() => props.item.metric === 'count'
  ? (props.item.history_count ?? props.item.execution_count) !== '0' : props.item.has_executions)
const metricLocked = computed(() => rows.value || props.item.has_dependencies)
const unitControls = computed(() => !props.goalOnly && base.value.metric === 'count' && metric.value === 'count')
const needsUnitChoice = computed(() => unitControls.value && !unitChange.value && fields.value.unit.trim() !== base.value.quantity_unit_label)
const checkUnit = ref(false)
const unitError = computed(() => !props.goalOnly && metric.value === 'count'
  ? plannerTextError(fields.value.unit, unitLabelRules) : '')
const admitted = ref(false)
const markAdmitted = () => { admitted.value = true }
const blocked = computed(() => props.disabled || props.busy || props.pending || admitted.value)
const frozen = computed(() => blocked.value || Boolean(comparison.value))
const incomplete = computed(() => comparison.value?.merge.blocked
  || comparison.value?.merge.conflicts.some(conflict => !choices.value[conflict.key]))

onMounted(() => dialog.value.showModal())
let beforeReplacement
function startReplacement() {
  beforeReplacement = { fields: { ...fields.value }, applyGoal: applyGoal.value }
  Object.assign(fields.value, { step: '1', mode: '', minimum: '', maximum: '' })
  applyGoal.value = false
}
if (unitChange.value === 'replace') startReplacement()
watch(unitChange, (change, previous) => {
  if (change === 'replace') startReplacement()
  else if (previous === 'replace' && beforeReplacement) {
    fields.value = beforeReplacement.fields
    applyGoal.value = beforeReplacement.applyGoal
    beforeReplacement = null
  }
}, { flush: 'sync' })

function draftPayload() {
  const { mode, minimum, maximum } = fields.value
  if (props.goalOnly) return quantityBounds(mode, minimum, maximum)
  if (metric.value === 'binary') return { metric: 'binary' }
  if (needsUnitChoice.value) throw new Error('Оберіть перейменування або заміну одиниці.')
  if (unitChange.value === 'replace' && metricLocked.value) throw new Error('Спершу усуньте залежні дані.')
  return {
    ...quantityConfig(fields.value),
    ...(unitControls.value && unitChange.value && { unit_change: unitChange.value }),
    ...(base.value.metric === 'count' && Boolean(base.value.occurrence) && applyGoal.value && { apply_goal: true }),
  }
}

function review() {
  if (blocked.value) return
  checkUnit.value = true
  localError.value = ''
  if (unitError.value) return
  try {
    const target = props.item
    const merge = quantityMerge(props.goalOnly ? 'correct_goal' : 'configure', base.value, target, draftPayload())
    comparison.value = { target, merge }
    choices.value = {}
    if (merge.blocked) localError.value = merge.blocked
  } catch (cause) { localError.value = cause.message }
}

async function submit() {
  if (blocked.value || props.journalAccess?.blocked || versionChanged.value || incomplete.value) return
  checkUnit.value = true
  localError.value = ''
  if (unitError.value) return
  let payload
  try {
    if (comparison.value) payload = comparison.value.merge.resolve(choices.value)
    else {
      payload = draftPayload()
      if (payload.apply_goal) payload = quantityMerge('configure', base.value, base.value, payload).resolve({})
    }
  } catch (cause) { localError.value = cause.message; return }
  const action = payload && quantityResolvedAction(props.goalOnly ? 'correct_goal' : 'configure', payload)
  if (!payload || await props.save(comparison.value?.target ?? base.value, payload, action, markAdmitted)) emit('close')
}

async function resetGoal() {
  if (frozen.value || props.journalAccess?.blocked || versionChanged.value || !props.item.occurrence?.goal_override) return
  if (!globalThis.confirm('Повернути початкову ціль цього плану? Записи виконань не зміняться.')) return
  localError.value = ''
  if (await props.save(base.value, { reset: true }, 'correct_goal', markAdmitted)) emit('close')
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="quantity-config-heading"
    class="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-xl backdrop:bg-slate-900/50"
    @cancel.prevent="!busy && emit('close')">
    <h2 id="quantity-config-heading" class="text-xl font-semibold">{{ goalOnly ? 'Виправити ціль цього плану' : 'Налаштувати вимірювання' }}</h2>
    <p class="mt-1">{{ item.title }}</p>
    <AuthAlert :message="localError || error" />
    <PlannerJournalNotice :access="journalAccess" />
    <p v-if="pending" class="mt-2 text-sm">Спершу повторіть непідтверджену дію в списку Planner. Діалог можна закрити.</p>
    <p v-else-if="admitted" class="mt-2 text-sm">Дію вже зареєстровано. Звірте її результат у списку Planner.</p>
    <p v-if="goalOnly" class="mt-2 text-sm text-slate-600">
      Зміниться ціль лише цього плану, зокрема для його минулих виконань. Початкову ціль і записи буде збережено.
    </p>
    <div v-if="versionChanged" class="mt-2 space-y-1 text-sm">
      <p>Поточні дані змінилися. Звірте їх перед збереженням.</p>
      <button type="button" :disabled="blocked" class="text-blue-700 underline" @click="review">Звірити перед повтором</button>
    </div>
    <form class="mt-4 space-y-4" @submit.prevent="submit">
      <div v-if="comparison && !versionChanged" class="space-y-2 text-sm">
        <p>Незалежні зміни буде збережено. Для спільно змінених полів оберіть значення.</p>
        <PlannerQuantityReviewChoices v-model="choices" :conflicts="comparison.merge.conflicts" :disabled="blocked || !!comparison.merge.blocked" />
        <button type="button" :disabled="blocked" class="text-blue-700 underline" @click="comparison = null">Повернутися до редагування</button>
      </div>
      <label v-if="!goalOnly" class="block">
        <span class="block text-sm font-medium">Метрика</span>
        <select v-model="metric" :disabled="frozen || metricLocked" class="w-full rounded border p-2">
          <option value="binary">Так / Ні</option>
          <option value="count">Кількість</option>
        </select>
        <span v-if="metricLocked" class="block text-sm text-slate-600">Метрику захищають записи виконань або залежні історичні дані.</span>
      </label>
      <label v-if="unitControls && base.quantity_unit_id" class="block">
        <span class="block text-sm font-medium">Дія з одиницею</span>
        <select v-model="unitChange" :disabled="frozen" class="w-full rounded border p-2">
          <option value="">Не змінювати одиницю</option>
          <option value="rename">Перейменувати ту саму одиницю</option>
          <option value="replace" :disabled="metricLocked">Замінити одиницю</option>
        </select>
      </label>
      <p v-if="unitControls && unitChange === 'replace'" class="text-sm text-amber-800">
        Для нової одиниці крок скинуто до 1; його можна змінити. Оберіть нову ціль або «Без цілі».
        Початкову ціль цього плану буде замінено без конвертації.
      </p>
      <p v-else-if="unitControls && unitChange === 'rename'" class="text-sm text-amber-800">
        Старі записи збережуть свої назви; числа не конвертуються.
      </p>
      <PlannerQuantityFields v-if="goalOnly || metric === 'count'" v-model="fields" :goal-only="goalOnly" :disabled="frozen" :check-unit="checkUnit" />
      <template v-if="unitControls && unitChange !== 'replace' && item.occurrence">
        <p class="text-sm text-slate-600">Зміна налаштувань не переписує ціль цього плану автоматично.</p>
        <label class="flex gap-2">
          <input v-model="applyGoal" type="checkbox" :disabled="frozen" />
          Явно застосувати нову ціль також до цього плану
        </label>
      </template>
      <div class="flex flex-wrap gap-3">
        <button type="button" :disabled="busy" class="rounded border px-4 py-2" @click="emit('close')">Скасувати</button>
        <button v-if="goalOnly && item.occurrence?.goal_override" type="button" :disabled="frozen || journalAccess?.blocked || versionChanged"
          class="text-blue-700 underline disabled:opacity-50" @click="resetGoal">Повернути початкову ціль</button>
        <button type="submit" :disabled="blocked || journalAccess?.blocked || versionChanged || needsUnitChoice || incomplete"
          class="rounded bg-blue-700 px-4 py-2 text-white disabled:opacity-50">Зберегти</button>
      </div>
    </form>
  </dialog>
</template>
