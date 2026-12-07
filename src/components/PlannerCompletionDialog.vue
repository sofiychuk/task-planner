<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { formatCalendarDay, isCalendarDay } from '../lib/planner.js'
import AuthAlert from './auth/AuthAlert.vue'

const props = defineProps({
  choice: { type: Object, required: true },
  busy: Boolean,
  disabled: Boolean,
  error: { type: String, default: '' },
})
const emit = defineEmits(['confirm', 'cancel'])
const dialog = ref(null)
const option = ref('today')
const another = ref('')
const day = computed(() => option.value === 'planned' ? props.choice.plannedOption
  : option.value === 'other' ? another.value : props.choice.today)
const valid = computed(() => isCalendarDay(day.value) && day.value <= props.choice.today)

onMounted(() => dialog.value.showModal())
watch(() => props.choice, () => { option.value = 'today'; another.value = '' })

function cancel() {
  if (!props.busy) emit('cancel')
}

function submit() {
  if (!props.busy && !props.disabled && valid.value) emit('confirm', day.value)
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="completion-heading" class="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-md rounded-xl bg-white p-5 backdrop:bg-slate-900/50" @cancel.prevent="cancel">
    <h2 id="completion-heading" class="text-xl font-semibold">Коли виконано завдання?</h2>
    <p class="mt-1">{{ choice.item.title }}</p>
    <AuthAlert :message="error" />
    <form class="mt-4 space-y-4" @submit.prevent="submit">
      <fieldset class="space-y-3" :disabled="busy || disabled">
        <legend class="mb-3 font-medium">Фактичний день виконання</legend>
        <label v-if="choice.plannedOption" class="flex gap-2">
          <input v-model="option" type="radio" name="completion-day" value="planned" />
          Запланований день · {{ formatCalendarDay(choice.plannedOption, true) }}
        </label>
        <label class="flex gap-2">
          <input v-model="option" type="radio" name="completion-day" value="today" />
          Сьогодні · {{ formatCalendarDay(choice.today, true) }}
        </label>
        <label class="flex gap-2">
          <input v-model="option" type="radio" name="completion-day" value="other" />
          Інший день
        </label>
        <label v-if="option === 'other'" class="block">
          <span class="block text-sm">Дата виконання</span>
          <input v-model="another" type="date" required :max="choice.today" class="rounded border border-slate-300 p-2" />
        </label>
      </fieldset>
      <div class="flex flex-wrap gap-3">
        <button type="button" class="rounded border px-4 py-2" :disabled="busy" @click="cancel">Скасувати</button>
        <button type="submit" class="rounded bg-blue-700 px-4 py-2 text-white disabled:opacity-50" :disabled="busy || disabled || !valid">
          Підтвердити виконання
        </button>
      </div>
    </form>
  </dialog>
</template>
