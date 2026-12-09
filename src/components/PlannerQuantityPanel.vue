<script setup>
import { computed, onScopeDispose, ref, watch } from 'vue'
import PlannerQuantityExecutionDialog from './PlannerQuantityExecutionDialog.vue'
import PlannerQuantityHistory from './PlannerQuantityHistory.vue'
import { displayQuantity, effectiveQuantityGoal, quantityIdeal, quantityStatus } from '../lib/planner-quantity.js'

const props = defineProps({
  item: { type: Object, required: true },
  controls: { type: Object, required: true },
  disabled: Boolean,
  readOnly: Boolean,
})
const PAGE = 50
const open = ref(props.controls.historyMode === 'detailed')
const rows = ref([])
const more = ref(false)
const loading = ref(false)
const error = ref('')
const editor = ref(null)
let generation = 0
onScopeDispose(() => { generation += 1 })
const goal = computed(() => effectiveQuantityGoal(props.item.occurrence))
const ideal = computed(() => quantityIdeal(goal.value))
const status = computed(() => quantityStatus(goal.value, props.item.execution_count, props.item.result_total))
const colors = { gray: 'text-slate-600', red: 'text-red-800', orange: 'text-orange-800', green: 'text-emerald-800' }
const compatible = computed(() => Boolean(props.item.occurrence && props.item.snapshot_compatible))
const pending = computed(() => props.controls.pending.some(cmd => cmd.taskId === props.item.id))

function showEditor(entry = null, removing = false) {
  if (!props.disabled && !props.readOnly && !pending.value) editor.value = { entry, removing }
}

async function page(append = false) {
  const token = ++generation
  if (!append) { rows.value = []; more.value = false }
  error.value = ''
  loading.value = true
  try {
    const result = await props.controls.history(props.item, append ? rows.value.length : 0)
    if (token !== generation) return
    if (result?.status !== 'ok') throw new Error('Історія змінилася або недоступна. Оновіть список Planner.')
    more.value = result.rows.length > PAGE
    rows.value = [...rows.value, ...result.rows.slice(0, PAGE)]
  } catch (cause) { if (token === generation) error.value = cause.message }
  finally { if (token === generation) loading.value = false }
}

watch(() => props.controls.historyMode, mode => { open.value = mode === 'detailed' })
watch([open, () => props.item.planner_version, compatible], ([expanded]) => {
  if (expanded && compatible.value && props.item.execution_count !== '0') page()
  else { generation += 1; loading.value = false; rows.value = []; more.value = false; error.value = '' }
}, { immediate: true })
watch(() => props.controls.acknowledged, command => {
  if (command?.taskId === props.item.id && ['add_execution', 'edit_execution', 'delete_execution'].includes(command.action)) {
    editor.value = null
  }
})

async function openTotal() {
  if (!compatible.value || props.item.execution_count === '0') return
  if (props.readOnly || !props.item.single_execution_id) { open.value = true; return }
  if (props.disabled || pending.value) return
  const item = props.item
  try {
    const response = await props.controls.history(item, 0, item.single_execution_id)
    if (item.planner_version !== props.item.planner_version) return
    if (response?.status !== 'ok' || !response.rows.length) throw new Error('Запис змінився. Оновіть список Planner.')
    showEditor(response.rows[0])
  } catch (cause) { open.value = true; error.value = cause.message }
}
</script>

<template>
  <div class="space-y-2">
    <template v-if="compatible">
      <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <button v-if="item.execution_count !== '0'" type="button"
          :disabled="!readOnly && Boolean(item.single_execution_id) && (disabled || pending)"
          class="font-semibold text-blue-800 underline disabled:opacity-50" @click="openTotal">
          {{ displayQuantity(item.result_total) }} {{ item.quantity_unit_label }}
        </button>
        <span v-else class="font-semibold">Немає виконань</span>
        <span :class="colors[status.tone]" class="text-sm font-medium">{{ status.label }}</span>
      </div>
      <p v-if="goal.target_min != null || goal.target_max != null" class="text-sm text-slate-600">
        Ціль:
        <template v-if="goal.target_min != null && goal.target_max != null">
          {{ displayQuantity(goal.target_min) }}<template v-if="goal.target_min !== goal.target_max">–{{ displayQuantity(goal.target_max) }}</template>
        </template>
        <template v-else-if="goal.target_min != null">від {{ displayQuantity(goal.target_min) }}</template>
        <template v-else>до {{ displayQuantity(goal.target_max) }}</template>
        {{ item.quantity_unit_label }}<template v-if="ideal"> · орієнтир {{ displayQuantity(ideal) }}</template>
        <span v-if="item.occurrence.goal_override"> · виправлена</span>
      </p>
      <div class="flex flex-wrap gap-3">
        <button v-if="!readOnly" type="button" :disabled="disabled || pending"
          class="text-blue-700 underline disabled:opacity-50" @click="showEditor()">Додати виконання</button>
        <button type="button" :aria-expanded="open" class="text-blue-700 underline" @click="open = !open">
          Історія ({{ item.execution_count }})
        </button>
      </div>
      <PlannerQuantityHistory v-if="open" :rows="rows" :loading="loading" :more="more" :error="error"
        :read-only="readOnly" :disabled="disabled || pending"
        @edit="row => showEditor(row)" @remove="row => showEditor(row, true)" @more="page(true)" @retry="page()" />
      <PlannerQuantityExecutionDialog v-if="editor && !readOnly" :item="item" :entry="editor.entry" :removing="editor.removing"
        :today="controls.today" :disabled="disabled" :busy="controls.busy" :pending="pending" :error="controls.error"
        :read-entry="controls.history" :save="controls.save" :remove="controls.remove" @close="editor = null" />
    </template>
    <p v-else-if="item.snapshot_compatible === false" class="text-sm text-amber-800">
      Збережені дані Quantity не мають сумісної одиниці або прив’язки. Історію не змінено.
    </p>
  </div>
</template>
