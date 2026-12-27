<script setup>
import { ref } from 'vue'
import FormField from './auth/FormField.vue'
import { isCalendarDay } from '../lib/planner.js'

const props = defineProps({
  occurrenceId: { type: String, required: true },
  plannedDay: { type: String, default: null },
  disabled: { type: Boolean, default: false },
  readOnly: Boolean,
  saveDate: { type: Function, required: true },
})

const editing = ref(false)
const day = ref('')

function begin() {
  day.value = isCalendarDay(props.plannedDay) ? props.plannedDay : ''
  editing.value = true
}

async function save() {
  if (props.disabled || props.readOnly) return
  if (await props.saveDate(day.value)) editing.value = false
}
</script>

<template>
  <div class="mt-2">
    <button
      v-if="!editing && !readOnly" type="button" class="text-blue-700 underline disabled:opacity-50"
      :disabled="disabled" @click="begin"
    >
      {{ plannedDay ? 'Перенести' : 'Призначити дату' }}
    </button>
    <form v-else-if="editing" class="space-y-2" @submit.prevent="save">
      <FormField
        :id="`occurrence-day-${occurrenceId}`" v-model="day" type="date"
        :label="plannedDay ? 'Нова дата завдання' : 'Дата завдання'" :disabled="disabled || readOnly"
      />
      <div class="flex gap-3">
        <button type="submit" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled || readOnly">
          Зберегти дату
        </button>
        <button v-if="day" type="button" class="text-slate-600 underline disabled:opacity-50" :disabled="disabled || readOnly" @click="day = ''">
          Очистити дату
        </button>
        <button type="button" class="text-slate-600 underline disabled:opacity-50" :disabled="disabled" @click="editing = false">
          Скасувати
        </button>
      </div>
    </form>
  </div>
</template>
