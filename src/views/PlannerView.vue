<script setup>
import AuthAlert from '../components/auth/AuthAlert.vue'
import AppSpinner from '../components/ui/AppSpinner.vue'
import PlannerCalendarButton from '../components/PlannerCalendarButton.vue'
import PlannerCreateTaskDialog from '../components/PlannerCreateTaskDialog.vue'
import PlannerTaskDate from '../components/PlannerTaskDate.vue'
import { usePlanner } from '../composables/usePlanner.js'
import { formatCalendarDay, stepCalendarDay } from '../lib/planner.js'
import { getSupabase } from '../lib/supabase'
import { useAuthStore } from '../stores/auth'

const {
  title, selectedDay, undated, selected, error, busy, ready, pending,
  reload, create, repair, assign, complete,
} = usePlanner({ auth: useAuthStore(), client: getSupabase() })

function handleCompletion(event, item) {
  // Native checkboxes toggle before the request. Keep the visible state tied
  // to the persisted execution, including when the request fails.
  event.target.checked = Boolean(item.execution)
  return complete(item)
}

function moveDay(offset) {
  selectedDay.value = stepCalendarDay(selectedDay.value, offset)
}
</script>

<template>
  <section class="space-y-6">
    <h1 class="text-3xl font-bold">Мої завдання</h1>
    <p class="text-slate-500">Створюйте разові завдання з датою або без неї й позначайте виконання.</p>

    <AuthAlert :message="error" />
    <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="reload">
      Оновити список
    </button>
    <p v-if="busy" role="status" class="flex items-center gap-2"><AppSpinner /> Зберігаємо або завантажуємо…</p>

    <PlannerCreateTaskDialog
      v-model:title="title" :ready="ready" :busy="busy" :pending="pending" :error="error" :create-task="create"
    />

    <div v-if="ready" class="grid gap-6 lg:grid-cols-2">
      <section class="space-y-3 rounded-xl border border-slate-200 bg-white p-4" aria-labelledby="undated-heading">
        <h2 id="undated-heading" class="text-xl font-semibold">Без дати</h2>
        <p v-if="!undated.length" class="text-slate-500">Немає завдань без дати.</p>
        <ul class="space-y-3">
          <li v-for="item in undated" :key="item.id" class="space-y-2 rounded-lg bg-slate-50 p-3">
            <p class="font-medium">{{ item.title }}</p>
            <button v-if="!item.occurrence" type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="repair(item)">
              Відновити створення без дубліката
            </button>
            <PlannerTaskDate
              v-else :occurrence-id="item.occurrence.id" :planned-day="item.occurrence.planned_day"
              :disabled="busy" :save-date="day => assign(item, day)"
            />
          </li>
        </ul>
      </section>

      <section class="space-y-3 rounded-xl border border-slate-200 bg-white p-4" aria-labelledby="selected-heading">
        <h2 id="selected-heading" class="text-xl font-semibold">Обраний день</h2>
        <div role="group" aria-label="День для перегляду" class="flex w-fit max-w-full items-center gap-1 rounded-lg border border-slate-200">
          <button
            type="button" aria-label="Попередній день"
            class="h-11 w-11 shrink-0 rounded-lg text-2xl text-blue-700 hover:bg-blue-50"
            @click="moveDay(-1)"
          >‹</button>
          <PlannerCalendarButton v-model="selectedDay" label="День для перегляду">
            <time :datetime="selectedDay">{{ formatCalendarDay(selectedDay) }}</time>
          </PlannerCalendarButton>
          <button
            type="button" aria-label="Наступний день"
            class="h-11 w-11 shrink-0 rounded-lg text-2xl text-blue-700 hover:bg-blue-50"
            @click="moveDay(1)"
          >›</button>
        </div>
        <p v-if="!selected.length" class="text-slate-500">На цей день немає завдань.</p>
        <ul class="space-y-3">
          <li v-for="item in selected" :key="item.id" class="rounded-lg bg-slate-50 p-3">
            <label class="flex items-center gap-3">
              <input
                type="checkbox" class="h-5 w-5" :checked="Boolean(item.execution)"
                :disabled="busy || Boolean(item.execution)" @change="handleCompletion($event, item)"
              />
              <span :class="{ 'line-through text-slate-500': item.execution }">{{ item.title }}</span>
            </label>
            <PlannerTaskDate
              :occurrence-id="item.occurrence.id" :planned-day="item.occurrence.planned_day"
              :disabled="busy" :save-date="day => assign(item, day)"
            />
            <p v-if="item.execution" class="mt-2 text-sm text-emerald-700">
              Виконано · логічний день {{ item.execution.logical_day }}
              <time :datetime="item.execution.performed_at">{{ item.execution.performed_at }}</time>
            </p>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>
