<script setup>
import { nextTick, ref } from 'vue'
import { isCalendarDay } from '../lib/planner.js'

const day = defineModel({ type: String, required: true })
const props = defineProps({
  label: { type: String, required: true },
  disabled: Boolean,
  clearable: Boolean,
  wide: Boolean,
})

const input = ref(null)
const trigger = ref(null)
const fallback = ref(false)

async function open() {
  if (typeof input.value.showPicker === 'function') {
    try {
      input.value.showPicker()
      return
    } catch {
      // If the browser cannot open the picker by script, expose its date field.
    }
  }
  fallback.value = true
  await nextTick()
  input.value.focus()
}

function select(event) {
  const value = event.target.value
  if (isCalendarDay(value) || (props.clearable && !value)) day.value = value
  else event.target.value = day.value
}

function clear() {
  day.value = ''
  trigger.value.focus()
}
</script>

<template>
  <div
    class="relative flex min-w-0 flex-wrap items-center gap-1"
    :class="{ 'rounded-[10px] border border-slate-200': wide }"
  >
    <button
      ref="trigger" type="button"
      class="min-w-0 rounded-lg disabled:opacity-60"
      :class="wide
        ? ['flex min-h-[58px] flex-1 items-center gap-2.5 px-4 text-left hover:bg-slate-50', day ? 'text-slate-900' : 'text-slate-500']
        : 'min-h-11 px-2 text-sm font-medium text-blue-700 underline hover:bg-blue-50'"
      :disabled="disabled" @click="open"
    ><slot /></button>
    <button
      v-if="clearable && day && !disabled" type="button" aria-label="Очистити дату"
      class="h-11 w-11 shrink-0 rounded-lg text-xl text-slate-600 hover:bg-slate-100"
      :class="{ 'mr-1': wide }" title="Очистити дату"
      @click="clear"
    >×</button>
    <input
      ref="input" type="date" :value="day" :aria-label="label"
      :disabled="disabled" :aria-hidden="fallback ? undefined : true" :tabindex="fallback ? undefined : -1"
      :class="fallback ? 'w-full min-w-0 rounded-lg border border-slate-300 px-2 py-2 text-base' : 'pointer-events-none absolute bottom-0 left-0 h-px w-px opacity-0'"
      @change="select"
    />
  </div>
</template>
