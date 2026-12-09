<script setup>
import { displayQuantity } from '../lib/planner-quantity.js'
import { formatCalendarDay } from '../lib/planner.js'

defineProps({
  rows: { type: Array, required: true },
  loading: Boolean,
  more: Boolean,
  readOnly: Boolean,
  disabled: Boolean,
  error: { type: String, default: '' },
})
defineEmits(['edit', 'remove', 'more', 'retry'])
</script>

<template>
  <div class="space-y-2 border-l-2 border-slate-200 pl-3">
    <p v-if="error" role="alert" class="text-sm text-red-800">{{ error }}</p>
    <button v-if="error" type="button" :disabled="loading" class="text-sm text-blue-700 underline" @click="$emit('retry')">
      Оновити історію
    </button>
    <p v-if="!loading && !rows.length && !error" class="text-sm text-slate-600">Ще немає записів.</p>
    <ul v-if="rows.length" class="space-y-2">
      <li v-for="row in rows" :key="row.id" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span class="font-medium">{{ displayQuantity(row.result_amount) }} {{ row.quantity_unit_label }}</span>
        <time :datetime="row.logical_day">{{ formatCalendarDay(row.logical_day, true) }}</time>
        <template v-if="!readOnly">
          <button type="button" :disabled="disabled" class="text-blue-700 underline" @click="$emit('edit', row)">Редагувати</button>
          <button type="button" :disabled="disabled" class="text-red-700 underline" @click="$emit('remove', row)">Видалити</button>
        </template>
      </li>
    </ul>
    <p v-if="loading" role="status" class="text-sm">Завантажуємо історію…</p>
    <button v-else-if="more && !error" type="button" class="text-sm text-blue-700 underline" @click="$emit('more')">
      Показати ще
    </button>
  </div>
</template>
