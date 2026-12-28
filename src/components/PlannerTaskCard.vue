<script setup>
import { computed, ref } from 'vue'
import { formatCalendarDay, isCalendarDay, planLocked } from '../lib/planner.js'
import { plannerTextError, taskTitleRules } from '../lib/planner-text.js'
import { plannerTextView, submitPlannerTextOnEnter } from '../lib/planner-text-input.js'
import PlannerTaskDate from './PlannerTaskDate.vue'
import PlannerQuantityPanel from './PlannerQuantityPanel.vue'
import PlannerBooleanHistory from './PlannerBooleanHistory.vue'

const props = defineProps({
  item: { type: Object, required: true },
  disabled: Boolean,
  duplicationBlocked: Boolean,
  quantity: { type: Object, default: null },
  history: { type: Object, default: null },
  rename: { type: Function, required: true },
  assign: { type: Function, required: true },
})
const emit = defineEmits(['toggle', 'repair', 'archive', 'restore', 'duplicate', 'delete', 'configure', 'correct-goal'])
const editing = ref(null)
const title = ref('')
const titleView = plannerTextView(() => title.value, value => { title.value = value })
const checkTitle = ref(false)
const titleError = computed(() => checkTitle.value ? plannerTextError(title.value, taskTitleRules) : '')
const locked = computed(() => planLocked(props.item))
const completed = computed(() => locked.value || Boolean(props.item.execution))
const mayDelete = computed(() => !locked.value && !props.item.protected_history)

function startRename() {
  editing.value = props.item
  title.value = props.item.title
  checkTitle.value = false
}

async function saveTitle() {
  if (props.disabled || locked.value) return
  checkTitle.value = true
  if (!titleError.value && await props.rename(editing.value, title.value)) editing.value = null
}

function toggle(event) {
  // Keep the checkbox tied to persisted state, even when a day choice is needed.
  event.target.checked = Boolean(props.item.execution)
  emit('toggle', props.item)
}
</script>

<template>
  <li class="space-y-2 rounded-lg bg-slate-50 p-3">
    <div v-if="item.archived_at" class="space-y-2">
      <p class="font-medium" :class="{ 'line-through text-slate-500': completed }">{{ item.title }}</p>
      <time v-if="item.occurrence?.planned_day" :datetime="item.occurrence.planned_day">
        {{ formatCalendarDay(item.occurrence.planned_day, true) }}
      </time>
      <PlannerQuantityPanel v-if="item.metric === 'count' && quantity" :item="item" :controls="quantity" read-only />
      <div class="flex flex-wrap gap-x-4 gap-y-2">
        <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('restore', item)">Відновити</button>
        <button v-if="mayDelete" type="button" class="text-red-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('delete', item)">Видалити назавжди</button>
      </div>
    </div>
    <template v-else>
      <label v-if="item.metric !== 'count' && (item.occurrence || item.execution)" class="flex items-center gap-3">
        <input type="checkbox" class="h-5 w-5" :checked="Boolean(item.execution)"
          :disabled="disabled || item.lifecycle?.week_closed || (!item.execution && item.snapshot_compatible === false)" @change="toggle" />
        <span :class="{ 'line-through text-slate-500': completed }">{{ item.title }}</span>
      </label>
      <p v-else class="font-medium" :class="{ 'line-through text-slate-500': completed }">{{ item.title }}</p>
      <PlannerQuantityPanel v-if="item.metric === 'count' && quantity" :item="item" :controls="quantity" :disabled="disabled" :read-only="locked" />

      <p v-if="item.metric !== 'count' && item.snapshot_compatible === false" class="text-sm text-amber-800">
        Збережені параметри планування несумісні. Зміну дати й нове виконання заблоковано.
      </p>
      <p v-if="item.occurrence?.planned_day && !isCalendarDay(item.occurrence.planned_day)" class="text-sm text-amber-800">
        Непідтримувана запланована дата: {{ item.occurrence.planned_day }}.
      </p>
      <p v-if="item.execution && !item.result_corrected" class="text-sm text-emerald-700">
        Виконано · фактичний день
        <time :datetime="item.execution.logical_day">{{ formatCalendarDay(item.execution.logical_day, true) }}</time>
      </p>
      <button v-if="!locked && !item.occurrence && item.snapshot_compatible !== false" type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('repair', item)">
        Відновити створення без дубліката
      </button>
      <PlannerTaskDate
        v-else-if="item.occurrence && !item.execution && (item.metric !== 'count' || (item.history_count ?? item.execution_count) === '0')"
        :key="item.planner_version" :occurrence-id="item.occurrence.id" :planned-day="item.occurrence.planned_day"
        :disabled="disabled || item.snapshot_compatible === false" :read-only="locked" :save-date="day => assign(item, day)"
      />

      <form v-if="editing" class="space-y-2" @submit.prevent="saveTitle">
        <label :for="`rename-${item.id}`" class="block text-sm">Назва завдання</label>
        <textarea :id="`rename-${item.id}`" v-model="titleView" rows="1" aria-required="true" :aria-invalid="Boolean(titleError)"
          :aria-describedby="titleError ? `rename-error-${item.id}` : undefined"
          :disabled="disabled || locked" class="block w-full resize-none rounded border border-slate-300 px-3 py-2"
          @keydown.enter.exact="submitPlannerTextOnEnter" />
        <p v-if="titleError" :id="`rename-error-${item.id}`" role="alert" class="text-sm text-red-700">{{ titleError }}</p>
        <div class="flex gap-4">
          <button type="submit" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled || locked">Зберегти назву</button>
          <button type="button" class="text-slate-600 underline" :disabled="disabled" @click="editing = null">Скасувати</button>
        </div>
      </form>
      <div class="flex flex-wrap gap-x-4 gap-y-2">
        <button v-if="!editing && !locked" type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="startRename">Редагувати назву</button>
        <button v-if="!locked && quantity && (item.metric !== 'count' ? !item.has_executions && !item.has_dependencies && item.snapshot_compatible !== false
          : item.snapshot_compatible || ((item.history_count ?? item.execution_count) === '0' && !item.quantity_unit_id && (!item.occurrence || item.occurrence.metric === 'count')))"
          type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('configure', item)">
          Налаштувати вимірювання
        </button>
        <button v-if="!locked && quantity && item.metric === 'count' && item.occurrence && item.snapshot_compatible"
          type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('correct-goal', item)">
          Виправити ціль плану
        </button>
        <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled || duplicationBlocked || (item.metric === 'count' && !item.quantity_unit_id)" @click="emit('duplicate', item)">Дублювати</button>
        <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('archive', item)">Архівувати</button>
        <button v-if="mayDelete" type="button" class="text-red-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('delete', item)">Видалити назавжди</button>
      </div>
    </template>
    <p v-if="item.lifecycle?.week_closed" class="text-sm text-slate-600">Плановий тиждень закрито</p>
    <p v-if="item.metric === 'binary' && item.lifecycle && item.execution_count !== '0'
      && (item.result_corrected || !item.execution || item.archived_at)" class="text-sm">
      {{ item.effective_result ? 'Виконано за історією' : 'Не виконано' }}{{ item.result_corrected ? ' · Скориговано' : '' }}
    </p>
    <PlannerBooleanHistory v-if="history && item.metric === 'binary' && item.lifecycle && item.execution_count !== '0'"
      :item="item" :controls="history" :disabled="disabled" />
  </li>
</template>
