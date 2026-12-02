<script setup>
import { ref } from 'vue'
import FormField from './auth/FormField.vue'

const props = defineProps({
  occurrenceId: { type: String, required: true },
  plannedDay: { type: String, default: null },
  disabled: { type: Boolean, default: false },
  saveDate: { type: Function, required: true },
})

const editing = ref(false)
const day = ref('')

function begin() {
  day.value = props.plannedDay ?? ''
  editing.value = true
}

async function save() {
  if (props.disabled) return
  if (await props.saveDate(day.value)) editing.value = false
}
</script>

<template>
  <div class="mt-2">
    <button
      v-if="!editing" type="button" class="text-blue-700 underline disabled:opacity-50"
      :disabled="disabled" @click="begin"
    >
      {{ plannedDay ? 'Перенести' : 'Призначити дату' }}
    </button>
    <form v-else class="space-y-2" @submit.prevent="save">
      <FormField
        :id="`occurrence-day-${occurrenceId}`" v-model="day" type="date"
        :label="plannedDay ? 'Нова дата завдання' : 'Дата завдання'" required :disabled="disabled"
      />
      <div class="flex gap-3">
        <button type="submit" class="text-blue-700 underline disabled:opacity-50" :disabled="disabled || !day">
          Зберегти дату
        </button>
        <button type="button" class="text-slate-600 underline disabled:opacity-50" :disabled="disabled" @click="editing = false">
          Скасувати
        </button>
      </div>
    </form>
  </div>
</template>
