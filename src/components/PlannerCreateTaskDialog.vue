<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import AuthAlert from './auth/AuthAlert.vue'
import AppSpinner from './ui/AppSpinner.vue'
import PlannerCalendarButton from './PlannerCalendarButton.vue'
import PlannerQuantityFields from './PlannerQuantityFields.vue'
import PlannerJournalNotice from './PlannerJournalNotice.vue'
import { createDraftFingerprint, formatCalendarDay } from '../lib/planner.js'
import { displayQuantity, quantityConfig, quantityGoalFields } from '../lib/planner-quantity.js'
import { plannerTextError, taskTitleRules, unitLabelRules } from '../lib/planner-text.js'
import { plannerTextView, submitPlannerTextOnEnter } from '../lib/planner-text-input.js'

const props = defineProps({
  accountId: String,
  ready: Boolean,
  busy: Boolean,
  disabled: Boolean,
  journalAccess: Object,
  pending: { type: Object, default: null },
  postponedDrafts: { type: Array, default: () => [] },
  draftChecks: { type: Array, default: () => [] },
  draftConflicts: { type: Array, default: () => [] },
  journalEntries: { type: Array, default: () => [] },
  reconciliationCandidate: Object,
  verifyDraft: Function,
  checkDraft: Function,
  confirmDraft: Function,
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
const checkTitle = ref(false)
const title = ref('')
const titleView = plannerTextView(() => title.value, value => { title.value = value })
const binding = ref(null)
const interrupted = ref(false)
const ownAdmission = ref(null)
const quantityFields = ref({ unit: '', step: '1', mode: 'none', minimum: '', maximum: '' })
const quantityError = ref('')
const draftMode = draft => !draft ? 'new' : props.draftNeedsRecovery ? 'recover' : draft.rejected ? 'correct' : 'retry'
const matchesDraft = (bound, draft) => bound?.id === (draft?.id ?? null)
  && (!draft || (bound?.quantity === (draft.protocol === 2) && bound?.fingerprint === createDraftFingerprint(draft)))
const draftMoved = computed(() => Boolean(binding.value && (binding.value.accountId !== props.accountId
  || !matchesDraft(binding.value, props.pending) || binding.value.mode !== draftMode(props.pending)
  || binding.value.draftRevision !== props.pending?.draftRevision)))
const recovery = computed(() => binding.value?.mode === 'recover')
const correction = computed(() => binding.value?.mode === 'correct')
const savedForm = computed(() => Boolean(binding.value?.id))
const lockedDraft = computed(() => savedForm.value && !correction.value)
const titleError = computed(() => checkTitle.value && binding.value?.mode !== 'retry'
  ? plannerTextError(title.value, taskTitleRules) : '')
const needsChoice = computed(() => draftMoved.value || interrupted.value || Boolean(ownAdmission.value))
const canOpenOwnAdmission = computed(() => Boolean(ownAdmission.value)
  && ownAdmission.value.accountId === props.accountId && matchesDraft(ownAdmission.value, props.pending))
const canContinue = computed(() => !ownAdmission.value && binding.value?.accountId === props.accountId
  && matchesDraft(binding.value, props.pending) && binding.value?.mode === draftMode(props.pending)
  && !props.pending?.disputed)
const previewOnly = computed(() => days.value.length > 0 || executionType.value === 'duration'
  || (executionType.value === 'quantity' && !props.quantityAvailable))
const blocked = computed(() => props.busy || props.disabled || props.journalAccess?.blocked
  || !props.ready || previewOnly.value || props.pending?.disputed)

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

function bindDraft(draft, initialDraft = null) {
  title.value = draft?.title ?? initialDraft?.title ?? ''
  day.value = draft?.day ?? initialDraft?.day ?? ''
  attempted.value = false
  checkTitle.value = Boolean(initialDraft) || draftMode(draft) === 'recover'
  interrupted.value = false
  ownAdmission.value = null
  binding.value = {
    accountId: props.accountId, id: draft?.id ?? null,
    quantity: draft?.protocol === 2, mode: draftMode(draft), fingerprint: createDraftFingerprint(draft),
    draftRevision: draft?.draftRevision,
  }
  resetAdvanced()
  const savedQuantity = draft?.quantity ?? initialDraft?.quantity
  if (savedQuantity) {
    executionType.value = 'quantity'
    quantityFields.value = {
      ...quantityGoalFields(savedQuantity), unit: savedQuantity.unit_label, step: displayQuantity(savedQuantity.step),
    }
  }
  advanced.value.open = Boolean(savedQuantity)
}

async function open(initialDraft = null) {
  if (!props.ready || props.busy || props.disabled || props.journalAccess?.opening || dialog.value.open || (initialDraft && props.pending)) return
  bindDraft(props.pending, initialDraft)
  await nextTick()
  if (!binding.value || !props.ready || props.busy || props.disabled || props.journalAccess?.opening || !dialog.value || dialog.value.open) return
  dialog.value.showModal()
}

function close() {
  if (!props.busy) dialog.value.close()
}

function managePending(action) {
  const draft = props.pending
  if (!draft || props.busy || props.journalAccess?.blocked || (dialog.value.open && needsChoice.value)) return
  const bound = binding.value
  const accountId = props.accountId
  const changed = action === 'postpone' ? props.postponeDraft(draft.id, accountId, draft.journalVersion)
    : props.discardDraft(draft.id, accountId, draft.journalVersion)
  const finish = ok => { if (ok && binding.value === bound && props.accountId === accountId) close() }
  return typeof changed?.then === 'function' ? changed.then(finish) : finish(changed)
}

function continueWithInput() {
  if (!canContinue.value) return
  binding.value = { ...binding.value, draftRevision: props.pending?.draftRevision }
  interrupted.value = false
}

async function submit() {
  const bound = binding.value
  if (!bound || blocked.value || needsChoice.value) return
  attempted.value = true
  checkTitle.value = true
  quantityError.value = ''
  if (titleError.value || (executionType.value === 'quantity' && (!lockedDraft.value || recovery.value)
    && plannerTextError(quantityFields.value.unit, unitLabelRules))) return
  let quantity
  if (executionType.value === 'quantity' && !lockedDraft.value) {
    try { quantity = quantityConfig(quantityFields.value) } catch (cause) { quantityError.value = cause.message; return }
  }
  const mode = bound.mode
  let admitted = null
  const expected = {
    accountId: bound.accountId, id: bound.id, quantity: executionType.value === 'quantity',
      title: title.value, day: day.value, mode, fingerprint: bound.fingerprint, draftRevision: bound.draftRevision,
    onJournalConflict() {
      if (binding.value === bound) interrupted.value = true
    },
    admitted(id, fingerprint = null) {
      if (binding.value !== bound) return
      admitted = { accountId: bound.accountId, id, quantity: expected.quantity, fingerprint }
    },
  }
  const saved = mode === 'recover' ? await props.recoverDraft(expected)
    : await props.createTask(day.value, quantity, expected)
  await nextTick()
  if (binding.value !== bound) return
  if (saved) dialog.value?.close()
  else if (admitted && (draftMoved.value || bound.id !== admitted.id)) ownAdmission.value = admitted
}

watch([draftMoved, () => props.busy], ([moved, busy]) => {
  if (moved && !busy && dialog.value?.open) interrupted.value = true
})

watch(() => props.ready, ready => {
  if (!ready) dialog.value?.close()
})
watch(() => props.accountId, () => {
  binding.value = null
  ownAdmission.value = null
  interrupted.value = false
  title.value = ''
  day.value = ''
  resetAdvanced()
  dialog.value?.close()
}, { flush: 'sync' })

defineExpose({ open })

function conflictText(copy) {
  const row = copy.row
  const command = row?.command
  return JSON.stringify({
    schema: 2, uuid: row?.id ?? copy.id, originalUuid: copy.origin ?? row?.originalId ?? command?.id,
    group: row?.group, originalGroup: row?.originalGroup, kind: row?.kind, state: row?.state,
    command, draft: row?.draft, base: row?.base, reason: copy.reason ?? row?.reason,
    intentAvailability: copy.intentAvailability,
    intentNotice: copy.intentAvailability === 'unavailable_legacy'
      ? 'Попередня версія журналу не зберегла початкову команду; її аргументи недоступні.' : undefined,
    marker: copy.marker, reasons: copy.reasons, members: copy.members,
    ancestors: copy.ancestors ?? row?.ancestors, predecessor: row?.predecessor,
    successor: row?.successor, legacySuccessors: row?.legacySuccessors, consumed: copy.proof || undefined,
    observed: row?.observed, acknowledgement: row?.ackEvidence, observedResponses: copy.evidence,
    unassigned: copy.unassigned, acceptedSnapshot: row?.reconciledExplicitly,
    sources: row?.legacySources?.map(source => ({ key: source.key, raw: source.raw, ancestors: source.ancestors, proof: source.proof })),
    sourceKey: copy.key, source: copy.raw,
  }, null, 2)
}

const recordSections = computed(() => [
  { key: 'conflicts', label: 'Суперечливі збережені чернетки', records: props.draftConflicts },
  { key: 'unresolved', label: 'Збережені наміри та докази', records: props.journalEntries },
].filter(section => section.records.length))

async function copyConflict(event) {
  const field = event.currentTarget.previousElementSibling
  if (!field) return
  try { await navigator.clipboard.writeText(field.value) } catch {
    field.focus()
    field.select()
  }
}
</script>

<template>
  <div class="space-y-2" aria-label="Журнал команд Planner" :aria-busy="journalAccess?.checking">
    <button
      type="button" aria-haspopup="dialog" :disabled="busy || disabled || !ready || journalAccess?.opening"
      class="rounded-lg bg-blue-600 px-4 py-3 font-medium text-white disabled:opacity-50"
      @click="open()"
    >{{ draftNeedsRecovery || pending?.rejected ? 'Відкрити збережену чернетку' : pending ? 'Повторити створення' : '+ Створити завдання' }}</button>
    <p v-if="draftNeedsRecovery" class="text-sm text-amber-800">
      Чернетку «{{ pending.title }}» збережено. Її можна явно зберегти як нове завдання.
    </p>
    <p v-else-if="pending?.rejected === 'week_closed'" class="text-sm text-amber-800">
      Тиждень для чернетки «{{ pending.title }}» закрито. Оберіть іншу дату або залиште завдання без дати.
    </p>
    <p v-else-if="pending?.rejected" class="text-sm text-amber-800">
      Створення «{{ pending.title }}» відхилено. Чернетку можна виправити.
    </p>
    <p v-else-if="pending?.disputed" class="text-sm text-amber-800">
      Серверні відповіді суперечать одна одній. Чернетку збережено для звірки.
    </p>
    <p v-else-if="pending" class="text-sm text-amber-800">
      Створення «{{ pending.title }}» ще не підтверджено. Повторна спроба використає те саме завдання.
    </p>
    <div v-if="pending" class="flex flex-wrap gap-3">
      <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy || journalAccess?.blocked" @click="managePending('postpone')">Відкласти чернетку</button>
      <button v-if="pending.protocol === 1 && !pending.rejected && !draftNeedsRecovery" type="button"
        class="text-blue-700 underline" :disabled="busy || disabled || !ready || journalAccess?.blocked"
        @click="checkDraft?.(pending.id, accountId, pending.journalVersion)">Звірити зі списком</button>
      <button v-if="pending.rejected || draftNeedsRecovery" type="button" class="text-red-700 underline disabled:opacity-50" :disabled="busy || journalAccess?.blocked" @click="managePending('discard')">Видалити лише чернетку</button>
    </div>
    <section v-if="postponedDrafts.length" aria-label="Відкладені чернетки" class="space-y-1 text-sm">
      <h2 class="font-medium">Відкладені чернетки</h2>
      <ul class="space-y-1">
        <li v-for="draft in postponedDrafts" :key="draft.id" class="flex flex-wrap gap-x-3">
          <span>{{ draft.title }}</span>
          <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy || journalAccess?.blocked || Boolean(pending)" @click="resumeDraft(draft.id, accountId, draft.journalVersion)">Повернути до створення</button>
          <button v-if="draft.rejected || draft.recoverable" type="button" class="text-red-700 underline disabled:opacity-50" :disabled="busy || journalAccess?.blocked" @click="discardDraft(draft.id, accountId, draft.journalVersion)">Видалити лише чернетку</button>
        </li>
      </ul>
    </section>

    <section v-if="draftChecks.length" aria-label="Чернетки для звірки" class="space-y-2 text-sm">
      <h2 class="font-medium">Чернетки для звірки</h2>
      <ul class="space-y-2">
        <li v-for="draft in draftChecks" :key="draft.id" class="rounded border p-2">
          <p>«{{ draft.title }}» · {{ draft.day ?? 'Без дати' }} · {{ draft.id }}</p>
          <p v-if="draft.observed">
            У списку: «{{ draft.observed.title }}» · {{ draft.observed.day ?? 'Без дати' }}.
            Дані могли змінитися після створення; вони не підтверджують збережений намір.
          </p>
          <p v-else-if="draft.state === 'disputed'">Серверні відповіді суперечать одна одній. Повтор заблоковано.</p>
          <p v-else-if="draft.reason === 'draft_missing'">Завдання для завершення чернетки не знайдено. Це не дозвіл створити новий UUID.</p>
          <p v-else>Не всі відповіді вдалося звірити. Точний повтор може виконати збережену команду.</p>
          <button v-if="draft.state !== 'disputed'" type="button" class="mr-3 text-blue-700 underline disabled:opacity-50"
            :disabled="busy || disabled || !ready || journalAccess?.blocked" @click="checkDraft?.(draft.id, accountId, draft.journalVersion)"
          >Звірити зі списком</button>
          <button v-if="['acknowledged', 'observed'].includes(draft.state)" type="button" class="text-blue-700 underline disabled:opacity-50"
            :disabled="busy || disabled || !ready || journalAccess?.blocked" @click="verifyDraft?.(draft.id, accountId, draft.draftRevision)"
          >Звірити точним повтором</button>
        </li>
      </ul>
    </section>

    <section v-if="reconciliationCandidate" aria-label="Підтвердження звірки" class="rounded border p-2 text-sm">
      <p>У списку знайдено «{{ reconciliationCandidate.title }}» · {{ reconciliationCandidate.day ?? 'Без дати' }}.
        Результат кожного окремого запиту не встановлено. Чернетка й докази залишаться в журналі.</p>
      <button type="button" class="text-blue-700 underline" :disabled="busy || journalAccess?.blocked"
        @click="confirmDraft?.(reconciliationCandidate.id, accountId)">Прийняти збіг і закрити чернетку</button>
    </section>

    <details v-for="section in recordSections" :key="section.key" class="space-y-2 rounded border border-amber-300 p-2 text-sm">
      <summary>{{ section.label }}</summary>
      <p>Варіанти можна переглянути й скопіювати. Їх не буде надіслано або видалено автоматично.</p>
      <div v-for="(copy, index) in section.records" :key="index" class="space-y-1">
        <textarea :aria-label="`Збережений варіант ${index + 1}`" :value="conflictText(copy)"
          class="w-full rounded border p-2 font-mono" rows="5" readonly />
        <button type="button" class="text-blue-700 underline" @click="copyConflict">Скопіювати варіант {{ index + 1 }}</button>
      </div>
    </details>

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
        <PlannerJournalNotice :access="journalAccess" />
        <AuthAlert v-if="error && (attempted || savedForm)" :message="error" />
        <AuthAlert :message="quantityError" />
        <AuthAlert v-if="needsChoice && !ownAdmission" message="В іншій вкладці змінилася активна чернетка. Ваше введення залишено у формі й не буде надіслано замість неї." />
        <div v-if="needsChoice" class="space-y-2">
          <button v-if="canOpenOwnAdmission" type="button" class="text-blue-700 underline" :disabled="busy"
            @click="bindDraft(pending)">Відкрити чернетку цієї спроби</button>
          <button v-else-if="canContinue" type="button" class="text-blue-700 underline" :disabled="busy"
            @click="continueWithInput">Продовжити з цим введенням</button>
          <p v-else class="text-sm text-amber-800">Дочекайтеся повернення чернетки або закрийте форму, щоб вибрати іншу дію.</p>
        </div>
        <p v-if="recovery" class="text-sm text-amber-800">
          Якщо зберегти чернетку як нове завдання, старий запис та його історію не буде відновлено.
        </p>
        <div>
          <label for="task-title" class="mb-3 block text-sm font-medium text-slate-600">Назва завдання</label>
          <textarea
            id="task-title" v-model="titleView" rows="2" autocomplete="off" placeholder="Що потрібно зробити?"
            aria-required="true" :aria-invalid="Boolean(titleError)" :aria-describedby="titleError ? 'task-title-error' : undefined"
            :readonly="busy || lockedDraft" autofocus
            class="block min-h-[60px] w-full resize-none rounded-[10px] border border-slate-200 px-4 py-2 leading-5 placeholder:text-slate-500"
            @keydown.enter.exact="submitPlannerTextOnEnter"
          />
          <p v-if="titleError" id="task-title-error" role="alert" class="mt-1 text-sm text-red-700">{{ titleError }}</p>
        </div>
        <div>
          <p class="mb-3 text-sm font-medium text-slate-600">Дата</p>
          <PlannerCalendarButton
            v-model="day" label="Дата нового завдання" wide clearable :disabled="busy || lockedDraft"
          >
            <svg class="h-5 w-5 shrink-0 text-slate-900" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <rect x="4" y="5" width="16" height="16" rx="2" />
              <path d="M4 10h16M8 3v4m8-4v4" stroke-linecap="round" />
            </svg>
            <time v-if="day" :datetime="day">{{ formatCalendarDay(day, true) }}</time>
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
            <fieldset :disabled="busy || savedForm">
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
            <fieldset :disabled="busy || savedForm">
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
            <PlannerQuantityFields v-if="executionType === 'quantity' && (quantityAvailable || savedForm)"
              v-model="quantityFields" :disabled="busy || lockedDraft" :check-unit="attempted && (!lockedDraft || recovery)" />
            <fieldset v-else-if="executionType !== 'binary'" class="grid grid-cols-2 gap-3 sm:gap-4" :disabled="busy || savedForm">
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
            type="button" class="min-h-11 text-sm text-blue-700 underline" :disabled="busy || savedForm"
            @click="returnToOnce"
          >Повернутися до разового «Так / Ні»</button>
        </div>
        <p v-if="busy" role="status" class="flex items-center gap-2"><AppSpinner /> Зберігаємо…</p>
        <button
          ref="submitButton" type="submit"
          class="min-h-[58px] w-full rounded-[10px] bg-slate-600 px-4 py-3 font-semibold text-white enabled:hover:bg-slate-700 disabled:opacity-50"
            :disabled="blocked || needsChoice || Boolean(titleError)"
        >{{ recovery ? 'Зберегти як нове завдання' : correction ? 'Зберегти виправлену чернетку' : savedForm ? 'Повторити створення' : 'Створити завдання' }}</button>
        <div v-if="savedForm && !needsChoice" class="flex flex-wrap gap-3">
          <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="managePending('postpone')">Відкласти чернетку</button>
          <button v-if="pending?.rejected || draftNeedsRecovery" type="button"
            class="text-red-700 underline disabled:opacity-50" :disabled="busy" @click="managePending('discard')">Видалити лише чернетку</button>
        </div>
      </form>
    </dialog>
  </div>
</template>
