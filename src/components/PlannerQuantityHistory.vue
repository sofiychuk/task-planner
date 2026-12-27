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
defineEmits(['edit', 'remove', 'correct', 'more', 'retry'])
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
        <span class="font-medium" :class="{ 'line-through': row.voided }">{{ displayQuantity(row.result_amount) }} {{ row.quantity_unit_label }}</span>
        <time :datetime="row.logical_day">{{ formatCalendarDay(row.logical_day, true) }}</time>
        <span v-if="row.corrected" class="text-amber-800">Скориговано{{ row.voided ? ' · анульовано' : '' }}</span>
        <button v-if="row.historical && !row.voided" type="button" :disabled="disabled" class="text-blue-700 underline"
          @click="$emit('correct', row)">Виправити історичний запис</button>
        <template v-else-if="!readOnly && !row.historical">
          <button type="button" :disabled="disabled" class="text-blue-700 underline" @click="$emit('edit', row)">Редагувати</button>
          <button type="button" :disabled="disabled" class="text-red-700 underline" @click="$emit('remove', row)">Видалити</button>
        </template>
        <details v-if="row.corrections?.length" class="basis-full">
          <summary>Історія корекцій</summary>
          <ol class="ml-5 list-decimal">
            <li v-for="change in row.corrections" :key="change.sequence">
              <template v-if="change.change_kind === 'amount'">
                {{ displayQuantity(change.old_amount) }} → {{ displayQuantity(change.new_amount) }}
              </template>
              <template v-else-if="change.change_kind === 'date'">
                {{ formatCalendarDay(change.old_day, true) }} → {{ formatCalendarDay(change.new_day, true) }}
              </template>
              <template v-else>Анульовано</template>
              · <time :datetime="change.changed_at">{{ new Date(change.changed_at).toLocaleString('uk-UA') }}</time> · {{ change.reason }}
            </li>
          </ol>
        </details>
      </li>
    </ul>
    <p v-if="loading" role="status" class="text-sm">Завантажуємо історію…</p>
    <button v-else-if="more && !error" type="button" class="text-sm text-blue-700 underline" @click="$emit('more')">
      Показати ще
    </button>
  </div>
</template>
