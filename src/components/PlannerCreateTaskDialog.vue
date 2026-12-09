<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import AppSpinner from './ui/AppSpinner.vue'
import PlannerCalendarButton from './PlannerCalendarButton.vue'
import PlannerQuantityFields from './PlannerQuantityFields.vue'
import { formatCalendarDay } from '../lib/planner.js'
import { displayQuantity, quantityConfig, quantityGoalFields } from '../lib/planner-quantity.js'

const title = defineModel('title', { type: String, required: true })
const props = defineProps({
  ready: Boolean,
  busy: Boolean,
  disabled: Boolean,
  pending: { type: Object, default: null },
  postponedDrafts: { type: Array, default: () => [] },
  draftNeedsRecovery: Boolean,
  quantityAvailable: Boolean,
  error: { type: String, default: '' },
  createTask: { type: Function, required: true },
  recoverDraft: { type: Function, required: true },
  postponeDraft: { type: Function, required: true },
  resumeDraft: { type: Function, required: true },
  discardDraft: { type: Function, required: true },
})

const weekdays = [
  ['Пн', 'Понеділок'], ['Вт', 'Вівторок'], ['Ср', 'Середа'], ['Чт', 'Четвер'],
  ['Пт', 'П’ятниця'], ['Сб', 'Субота'], ['Нд', 'Неділя'],
]
const executionTypes = [
  ['binary', 'Так / Ні'], ['quantity', 'Кількість'], ['duration', 'Час'],
]
const dialog = ref(null)
const advanced = ref(null)
const submitButton = ref(null)
const day = ref('')
const days = ref([])
const executionType = ref('binary')
const minimum = ref('')
const maximum = ref('')
const attempted = ref(false)
const quantityFields = ref({ unit: '', step: '1', mode: 'none', minimum: '', maximum: '' })
const quantityError = ref('')
const shownDay = computed({
  get: () => props.pending ? (props.pending.day ?? '') : day.value,
  set: value => { day.value = value },
})
const previewOnly = computed(() => days.value.length > 0 || executionType.value === 'duration'
  || (executionType.value === 'quantity' && !props.quantityAvailable))
const blocked = computed(() => props.busy || props.disabled || !props.ready || previewOnly.value)

watch(executionType, () => {
  minimum.value = ''
  maximum.value = ''
})

function resetAdvanced() {
  days.value = []
  executionType.value = 'binary'
  minimum.value = ''
  maximum.value = ''
  quantityFields.value = { unit: '', step: '1', mode: 'none', minimum: '', maximum: '' }
  quantityError.value = ''
}

async function returnToOnce() {
  resetAdvanced()
  await nextTick()
  submitButton.value?.focus()
}

async function open(initialDraft = null) {
  if (!props.ready || props.busy || props.disabled || dialog.value.open || (initialDraft && props.pending)) return
  title.value = props.pending?.title ?? initialDraft?.title ?? ''
  day.value = initialDraft?.day ?? ''
  attempted.value = false
  resetAdvanced()
  const savedQuantity = props.pending?.quantity ?? initialDraft?.quantity
  if (savedQuantity) {
    executionType.value = 'quantity'
    quantityFields.value = {
      ...quantityGoalFields(savedQuantity), unit: savedQuantity.unit_label, step: displayQuantity(savedQuantity.step),
    }
  }
  advanced.value.open = Boolean(savedQuantity)
  await nextTick()
  if (!props.ready || props.busy || props.disabled || !dialog.value || dialog.value.open) return
  dialog.value.showModal()
}

function close() {
  if (!props.busy) dialog.value.close()
}

function managePending(action) {
  const draft = props.pending
  if (!draft || props.busy) return
  const changed = action === 'postpone' ? props.postponeDraft() : props.discardDraft(draft.id)
  if (changed) close()
}

async function submit() {
  if (blocked.value) return
  attempted.value = true
  quantityError.value = ''
  let quantity
  if (executionType.value === 'quantity' && !props.pending) {
    try { quantity = quantityConfig(quantityFields.value) } catch (cause) { quantityError.value = cause.message; return }
  }
  const saved = props.draftNeedsRecovery ? await props.recoverDraft()
    : quantity ? await props.createTask(shownDay.value, quantity) : await props.createTask(shownDay.value)
  if (saved) {
    await nextTick()
    dialog.value?.close()
  }
}

watch(() => props.ready, ready => {
  if (!ready) dialog.value?.close()
})

defineExpose({ open })
</script>

<template>
  <div class="space-y-2">
    <button
      type="button" aria-haspopup="dialog" :disabled="busy || disabled || !ready"
      class="rounded-lg bg-blue-600 px-4 py-3 font-medium text-white disabled:opacity-50"
      @click="open()"
    >{{ draftNeedsRecovery ? 'Відкрити збережену чернетку' : pending ? 'Повторити створення' : '+ Створити завдання' }}</button>
    <p v-if="draftNeedsRecovery" class="text-sm text-amber-800">
      Чернетку «{{ pending.title }}» збережено. Її можна явно зберегти як нове завдання.
    </p>
    <p v-else-if="pending" class="text-sm text-amber-800">
      Створення «{{ pending.title }}» ще не підтверджено. Повторна спроба використає те саме завдання.
    </p>
    <div v-if="pending" class="flex flex-wrap gap-3">
      <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="managePending('postpone')">Відкласти чернетку</button>
      <button type="button" class="text-red-700 underline disabled:opacity-50" :disabled="busy" @click="managePending('discard')">Видалити лише чернетку</button>
    </div>
    <section v-if="postponedDrafts.length" aria-label="Відкладені чернетки" class="space-y-1 text-sm">
      <h2 class="font-medium">Відкладені чернетки</h2>
      <ul class="space-y-1">
        <li v-for="draft in postponedDrafts" :key="draft.id" class="flex flex-wrap gap-x-3">
          <span>{{ draft.title }}</span>
          <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy || Boolean(pending)" @click="resumeDraft(draft.id)">Повернути до створення</button>
          <button type="button" class="text-red-700 underline disabled:opacity-50" :disabled="busy" @click="discardDraft(draft.id)">Видалити лише чернетку</button>
        </li>
      </ul>
    </section>

    <dialog
      ref="dialog" aria-labelledby="create-task-heading"
      class="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-[920px] overflow-y-auto rounded-[20px] border border-slate-200 bg-white p-4 text-slate-900 shadow-xl backdrop:bg-slate-900/50 sm:p-5"
      @cancel.prevent="close"
    >
      <div class="flex items-center justify-between gap-3">
        <h2 id="create-task-heading" class="text-2xl font-semibold sm:text-3xl">Нове завдання</h2>
        <button
          type="button" aria-label="Закрити діалог"
          class="h-11 w-11 shrink-0 rounded-lg text-2xl leading-none text-slate-500 hover:bg-slate-100 disabled:opacity-50"
          :disabled="busy" @click="close"
        >×</button>
      </div>
      <form class="mt-3 space-y-4" @submit.prevent="submit">
        <AuthAlert v-if="error && (attempted || pending)" :message="error" />
        <AuthAlert :message="quantityError" />
        <p v-if="draftNeedsRecovery" class="text-sm text-amber-800">
          Буде створено нове завдання. Старий запис та його історію не буде відновлено.
        </p>
        <div>
          <label for="task-title" class="mb-3 block text-sm font-medium text-slate-600">Назва завдання</label>
          <input
            id="task-title" v-model="title" type="text" autocomplete="off" placeholder="Що потрібно зробити?"
            required :readonly="busy || Boolean(pending)" autofocus
            class="block min-h-[60px] w-full rounded-[10px] border border-slate-200 px-4 placeholder:text-slate-500"
          />
        </div>
        <div>
          <p class="mb-3 text-sm font-medium text-slate-600">Дата</p>
          <PlannerCalendarButton
            v-model="shownDay" label="Дата нового завдання" wide clearable :disabled="busy || Boolean(pending)"
          >
            <svg class="h-5 w-5 shrink-0 text-slate-900" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <rect x="4" y="5" width="16" height="16" rx="2" />
              <path d="M4 10h16M8 3v4m8-4v4" stroke-linecap="round" />
            </svg>
            <time v-if="shownDay" :datetime="shownDay">{{ formatCalendarDay(shownDay, true) }}</time>
            <span v-else>Обрати дату</span>
          </PlannerCalendarButton>
        </div>

        <details ref="advanced" class="group border-t border-slate-200 pt-4">
          <summary class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 font-semibold [&::-webkit-details-marker]:hidden">
            Розширені налаштування
            <svg class="h-5 w-5 shrink-0 -rotate-90 group-open:rotate-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="m6 9 6 6 6-6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </summary>
          <div class="space-y-4 pt-2">
            <fieldset :disabled="busy || Boolean(pending)">
              <legend class="mb-3 text-sm font-medium text-slate-600">Дні виконання</legend>
              <div class="grid grid-cols-7 gap-1 sm:gap-1.5">
                <label v-for="[short, weekday] in weekdays" :key="weekday">
                  <input v-model="days" type="checkbox" :value="weekday" :aria-label="weekday" class="peer sr-only" />
                  <span aria-hidden="true" class="flex min-h-11 cursor-pointer items-center justify-center rounded-[10px] bg-slate-100 text-sm text-slate-600 hover:bg-slate-200 peer-checked:bg-slate-500 peer-checked:font-medium peer-checked:text-white peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-slate-500 peer-disabled:cursor-not-allowed peer-disabled:opacity-50">
                    {{ short }}
                  </span>
                </label>
              </div>
            </fieldset>
            <fieldset :disabled="busy || Boolean(pending)">
              <legend class="mb-3 text-sm font-medium text-slate-600">Тип виконання</legend>
              <div class="grid grid-cols-3 gap-2 sm:gap-2.5">
                <label v-for="[value, label] in executionTypes" :key="value">
                  <input v-model="executionType" type="radio" name="task-execution-type" :value="value" class="peer sr-only" />
                  <span class="flex min-h-11 cursor-pointer items-center justify-center rounded-[10px] border border-slate-200 px-1 text-center text-sm hover:bg-slate-50 peer-checked:border-slate-300 peer-checked:bg-slate-100 peer-checked:font-semibold peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-slate-500 peer-disabled:cursor-not-allowed peer-disabled:opacity-50">
                    {{ label }}
                  </span>
                </label>
              </div>
            </fieldset>
            <PlannerQuantityFields v-if="executionType === 'quantity' && quantityAvailable"
              v-model="quantityFields" :disabled="busy || Boolean(pending)" />
            <fieldset v-else-if="executionType !== 'binary'" class="grid grid-cols-2 gap-3 sm:gap-4" :disabled="busy || Boolean(pending)">
              <div class="min-w-0">
                <label for="task-minimum" class="mb-1 block text-sm font-medium text-slate-600">Мінімум</label>
                <div class="relative">
                  <input
                    id="task-minimum" v-model="minimum" type="number" min="0" inputmode="numeric"
                    :aria-describedby="executionType === 'duration' ? 'task-minimum-unit' : undefined"
                    class="block min-h-[50px] w-full min-w-0 rounded-[10px] border border-slate-200 px-3"
                    :class="{ 'pr-12': executionType === 'duration' }"
                  />
                  <span v-if="executionType === 'duration'" id="task-minimum-unit"
                    class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-slate-600"
                  >хв</span>
                </div>
              </div>
              <div class="min-w-0">
                <label for="task-maximum" class="mb-1 block text-sm font-medium text-slate-600">Максимум</label>
                <div class="relative">
                  <input
                    id="task-maximum" v-model="maximum" type="number" min="0" inputmode="numeric"
                    :aria-describedby="executionType === 'duration' ? 'task-maximum-unit' : undefined"
                    class="block min-h-[50px] w-full min-w-0 rounded-[10px] border border-slate-200 px-3"
                    :class="{ 'pr-12': executionType === 'duration' }"
                  />
                  <span v-if="executionType === 'duration'" id="task-maximum-unit"
                    class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-slate-600"
                  >хв</span>
                </div>
              </div>
            </fieldset>
          </div>
        </details>

        <div v-if="previewOnly">
          <p role="status" class="text-sm text-amber-800">
            {{ quantityAvailable
              ? 'Повторювані завдання та тип «Час» поки не зберігаються. Створіть разове завдання.'
              : 'Дні виконання та типи «Кількість» і «Час» поки не зберігаються. Створити можна лише разове завдання «Так / Ні».' }}
          </p>
          <button
            type="button" class="min-h-11 text-sm text-blue-700 underline" :disabled="busy || Boolean(pending)"
            @click="returnToOnce"
          >Повернутися до разового «Так / Ні»</button>
        </div>
        <p v-if="busy" role="status" class="flex items-center gap-2"><AppSpinner /> Зберігаємо…</p>
        <button
          ref="submitButton" type="submit"
          class="min-h-[58px] w-full rounded-[10px] bg-slate-600 px-4 py-3 font-semibold text-white enabled:hover:bg-slate-700 disabled:opacity-50"
          :disabled="blocked"
        >{{ draftNeedsRecovery ? 'Зберегти як нове завдання' : pending ? 'Повторити створення' : 'Створити завдання' }}</button>
        <div v-if="pending" class="flex flex-wrap gap-3">
          <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="managePending('postpone')">Відкласти чернетку</button>
          <button type="button" class="text-red-700 underline disabled:opacity-50" :disabled="busy" @click="managePending('discard')">Видалити лише чернетку</button>
        </div>
      </form>
    </dialog>
  </div>
</template>
