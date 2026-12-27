<script setup>
import { ref, watch } from 'vue'
import PlannerExecutionCorrectionDialog from './PlannerExecutionCorrectionDialog.vue'
import PlannerQuantityHistory from './PlannerQuantityHistory.vue'

const props = defineProps({
  item: { type: Object, required: true },
  controls: { type: Object, required: true },
  disabled: Boolean,
})
const open = ref(false)
const rows = ref([])
const loading = ref(false)
const more = ref(false)
const error = ref('')
const correction = ref(null)
let generation = 0
async function page(append = false) {
  const id = ++generation
  loading.value = true
  error.value = ''
  if (!append) { rows.value = []; more.value = false }
  try {
    const result = await props.controls.history(props.item, append ? rows.value.length : 0)
    if (id !== generation) return
    if (result?.status !== 'ok') throw new Error('Не вдалося завантажити актуальну історію.')
    more.value = result.rows.length > 50
    rows.value.push(...result.rows.slice(0, 50))
  } catch (cause) { if (id === generation) error.value = cause.message }
  finally { if (id === generation) loading.value = false }
}
watch([open, () => props.item.planner_version, () => props.controls.oldestOpenWeek, () => props.item.lifecycle?.week_closed], ([expanded]) => {
  if (expanded) page()
  else { generation++; loading.value = false }
})
watch(() => props.controls.acknowledged, command => {
  if (command?.taskId === props.item.id && command.action === 'correct_execution') correction.value = null
})
</script>

<template>
  <div>
    <button type="button" :aria-expanded="open" class="text-blue-700 underline" @click="open = !open">Історія виконань</button>
    <PlannerQuantityHistory v-if="open" :rows="rows" :loading="loading" :more="more" :error="error" read-only
      :disabled="disabled || controls.pending.some(cmd => cmd.taskId === item.id)" @correct="row => { correction = row }"
      @more="page(true)" @retry="page()" />
    <PlannerExecutionCorrectionDialog v-if="correction" :item="item" :entry="correction" :today="controls.today"
      :journal-access="controls.journalAccess"
      :disabled="disabled" :busy="controls.busy" :error="controls.error" :save="controls.correct" @close="correction = null" />
  </div>
</template>
