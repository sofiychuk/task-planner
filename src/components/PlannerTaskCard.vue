<script setup>
import { ref } from 'vue'
import { formatCalendarDay, isCalendarDay } from '../lib/planner.js'
import PlannerTaskDate from './PlannerTaskDate.vue'

const props = defineProps({
  item: { type: Object, required: true },
  disabled: Boolean,
  duplicationBlocked: Boolean,
  rename: { type: Function, required: true },
  assign: { type: Function, required: true },
})
const emit = defineEmits(['toggle', 'repair', 'archive', 'restore', 'duplicate', 'delete'])
const editing = ref(null)
const title = ref('')

function startRename() {
  editing.value = props.item
  title.value = props.item.title
}

async function saveTitle() {
  if (!props.disabled && title.value.trim() && await props.rename(editing.value, title.value)) editing.value = null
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
      <p class="font-medium">{{ item.title }}</p>
      <time v-if="item.occurrence?.planned_day" :datetime="item.occurrence.planned_day">
        {{ formatCalendarDay(item.occurrence.planned_day, true) }}
      </time>
      <div class="flex flex-wrap gap-x-4 gap-y-2">
        <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('restore', item)">Відновити</button>
        <button type="button" class="text-red-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('delete', item)">Видалити назавжди</button>
      </div>
    </div>
    <template v-else>
      <label v-if="item.occurrence || item.execution" class="flex items-center gap-3">
        <input type="checkbox" class="h-5 w-5" :checked="Boolean(item.execution)"
          :disabled="disabled || (!item.execution && item.snapshot_compatible === false)" @change="toggle" />
        <span :class="{ 'line-through text-slate-500': item.execution }">{{ item.title }}</span>
      </label>
      <p v-else class="font-medium">{{ item.title }}</p>

      <p v-if="item.snapshot_compatible === false" class="text-sm text-amber-800">
        Збережені параметри планування несумісні. Зміну дати й нове виконання заблоковано.
      </p>
      <p v-if="item.occurrence?.planned_day && !isCalendarDay(item.occurrence.planned_day)" class="text-sm text-amber-800">
        Непідтримувана запланована дата: {{ item.occurrence.planned_day }}.
      </p>
      <p v-if="item.execution" class="text-sm text-emerald-700">
        Виконано · фактичний день
        <time :datetime="item.execution.logical_day">{{ formatCalendarDay(item.execution.logical_day, true) }}</time>
      </p>
      <button v-if="!item.occurrence" type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('repair', item)">
        Відновити створення без дубліката
      </button>
      <PlannerTaskDate
        v-else-if="!item.execution" :key="item.planner_version" :occurrence-id="item.occurrence.id" :planned-day="item.occurrence.planned_day"
        :disabled="disabled || item.snapshot_compatible === false" :save-date="day => assign(item, day)"
      />

      <form v-if="editing" class="space-y-2" @submit.prevent="saveTitle">
        <label :for="`rename-${item.id}`" class="block text-sm">Назва завдання</label>
        <input :id="`rename-${item.id}`" v-model="title" required :disabled="disabled" class="w-full rounded border border-slate-300 px-3 py-2" />
        <div class="flex gap-4">
          <button type="submit" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled || !title.trim()">Зберегти назву</button>
          <button type="button" class="text-slate-600 underline" :disabled="disabled" @click="editing = null">Скасувати</button>
        </div>
      </form>
      <div class="flex flex-wrap gap-x-4 gap-y-2">
        <button v-if="!editing" type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="startRename">Редагувати назву</button>
        <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled || duplicationBlocked" @click="emit('duplicate', item)">Дублювати</button>
        <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('archive', item)">Архівувати</button>
        <button type="button" class="text-red-700 underline disabled:opacity-50" :disabled="disabled" @click="emit('delete', item)">Видалити назавжди</button>
      </div>
    </template>
  </li>
</template>
