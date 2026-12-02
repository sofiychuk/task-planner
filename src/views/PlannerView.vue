<script setup>
import AuthAlert from '../components/auth/AuthAlert.vue'
import FormField from '../components/auth/FormField.vue'
import AppSpinner from '../components/ui/AppSpinner.vue'
import PlannerTaskDate from '../components/PlannerTaskDate.vue'
import { usePlanner } from '../composables/usePlanner.js'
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
</script>

<template>
  <section class="space-y-6">
    <h1 class="text-3xl font-bold">Мої завдання</h1>
    <p class="text-slate-500">Разові завдання: створіть без дати, оберіть день і позначте виконання.</p>

    <AuthAlert :message="error" />
    <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="reload">
      Оновити список
    </button>
    <p v-if="busy" role="status" class="flex items-center gap-2"><AppSpinner /> Зберігаємо або завантажуємо…</p>

    <form class="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-end" @submit.prevent="create">
      <FormField
        id="task-title" v-model="title" class="flex-1" label="Нове разове завдання"
        placeholder="Що потрібно зробити?" required :disabled="busy || !ready || Boolean(pending)"
      />
      <button class="rounded-lg bg-blue-600 px-4 py-3 font-medium text-white disabled:opacity-50" :disabled="busy || !ready">
        {{ pending ? 'Повторити створення' : 'Створити без дати' }}
      </button>
    </form>
    <p v-if="pending" class="text-sm text-amber-800">
      Створення «{{ pending.title }}» ще не підтверджено. Повторна спроба використає те саме завдання.
    </p>

    <FormField
      id="selected-day" v-model="selectedDay" type="date" label="День для перегляду"
      hint="Дата завдання змінюється лише в його картці."
      class="max-w-xs" :disabled="busy || !ready" required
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
        <p class="text-sm text-slate-500">{{ selectedDay }}</p>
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
