<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import PlannerQuantityFields from './PlannerQuantityFields.vue'
import { displayQuantity, effectiveQuantityGoal, quantityBounds, quantityConfig, quantityGoalFields } from '../lib/planner-quantity.js'

const props = defineProps({
  item: { type: Object, required: true },
  goalOnly: Boolean,
  disabled: Boolean,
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
const acknowledged = ref(false)
const localError = ref('')
const versionChanged = computed(() => base.value.planner_version !== props.item.planner_version)
const rows = computed(() => props.item.metric === 'count' ? props.item.execution_count !== '0' : props.item.has_executions)
const metricLocked = computed(() => rows.value || props.item.has_dependencies)
const renameUnit = computed(() => !props.goalOnly && props.item.metric === 'count' && rows.value
  && fields.value.unit.trim() !== props.item.quantity_unit_label)
const blocked = computed(() => props.disabled || props.busy || props.pending)

onMounted(() => dialog.value.showModal())
watch(() => fields.value.unit, () => { acknowledged.value = false })

function review() {
  base.value = props.item
  acknowledged.value = false
  localError.value = 'Актуальний стан звірено. Перевірте введені зміни перед підтвердженням.'
}

async function submit() {
  if (blocked.value || versionChanged.value || (renameUnit.value && !acknowledged.value)) return
  localError.value = ''
  let payload
  try {
    const { mode, minimum, maximum } = fields.value
    payload = props.goalOnly ? quantityBounds(mode, minimum, maximum)
      : metric.value === 'binary' ? { metric: 'binary' }
        : {
            ...quantityConfig(fields.value),
            apply_goal: props.item.metric === 'count' && Boolean(props.item.occurrence) && applyGoal.value,
            acknowledge_unit_rename: acknowledged.value,
          }
  } catch (cause) { localError.value = cause.message; return }
  if (await props.save(base.value, payload)) emit('close')
}

async function resetGoal() {
  if (blocked.value || versionChanged.value || !props.item.occurrence?.goal_override) return
  if (!globalThis.confirm('Повернути початкову ціль цього плану? Записи виконань не зміняться.')) return
  localError.value = ''
  if (await props.save(base.value, { reset: true })) emit('close')
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="quantity-config-heading"
    class="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-xl backdrop:bg-slate-900/50"
    @cancel.prevent="!busy && emit('close')">
    <h2 id="quantity-config-heading" class="text-xl font-semibold">{{ goalOnly ? 'Виправити ціль цього плану' : 'Налаштувати вимірювання' }}</h2>
    <p class="mt-1">{{ item.title }}</p>
    <AuthAlert :message="localError || error" />
    <p v-if="pending" class="mt-2 text-sm">Спершу повторіть непідтверджену дію в списку Planner. Діалог можна закрити.</p>
    <p v-if="goalOnly" class="mt-2 text-sm text-slate-600">
      Зміниться ціль лише цього плану, зокрема для його минулих виконань. Початкову ціль і записи буде збережено.
    </p>
    <div v-if="versionChanged" class="mt-2 space-y-1 text-sm">
      <p>Поточні дані змінилися. Метрика: {{ item.metric === 'binary' ? 'Так / Ні' : 'Кількість' }}.
        <template v-if="item.metric === 'count'">
          Одиниця: {{ item.quantity_unit_label || 'не задано' }},
          мінімум {{ displayQuantity((goalOnly ? effectiveQuantityGoal(item.occurrence) : item).target_min) || '—' }},
          максимум {{ displayQuantity((goalOnly ? effectiveQuantityGoal(item.occurrence) : item).target_max) || '—' }}.
        </template>
      </p>
      <button type="button" :disabled="blocked" class="text-blue-700 underline" @click="review">Звірити перед повтором</button>
    </div>
    <form class="mt-4 space-y-4" @submit.prevent="submit">
      <label v-if="!goalOnly" class="block">
        <span class="block text-sm font-medium">Метрика</span>
        <select v-model="metric" :disabled="blocked || metricLocked" class="w-full rounded border p-2">
          <option value="binary">Так / Ні</option>
          <option value="count">Кількість</option>
        </select>
        <span v-if="metricLocked" class="block text-sm text-slate-600">Метрику захищають записи виконань або залежні історичні дані.</span>
      </label>
      <PlannerQuantityFields v-if="goalOnly || metric === 'count'" v-model="fields" :goal-only="goalOnly" :disabled="blocked" />
      <template v-if="!goalOnly && item.metric === 'count' && metric === 'count' && item.occurrence">
        <p class="text-sm text-slate-600">Зміна налаштувань не переписує ціль цього плану автоматично.</p>
        <label class="flex gap-2">
          <input v-model="applyGoal" type="checkbox" :disabled="blocked" />
          Явно застосувати нову ціль також до цього плану
        </label>
      </template>
      <label v-if="renameUnit" class="flex gap-2 text-amber-800">
        <input v-model="acknowledged" type="checkbox" :disabled="blocked" />
        Це лише перейменування. Старі записи збережуть первинну назву, числа не конвертуватимуться.
      </label>
      <div class="flex flex-wrap gap-3">
        <button type="button" :disabled="busy" class="rounded border px-4 py-2" @click="emit('close')">Скасувати</button>
        <button v-if="goalOnly && item.occurrence?.goal_override" type="button" :disabled="blocked || versionChanged"
          class="text-blue-700 underline disabled:opacity-50" @click="resetGoal">Повернути початкову ціль</button>
        <button type="submit" :disabled="blocked || versionChanged || (renameUnit && !acknowledged)"
          class="rounded bg-blue-700 px-4 py-2 text-white disabled:opacity-50">Зберегти</button>
      </div>
    </form>
  </dialog>
</template>
