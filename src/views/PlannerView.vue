<script setup>
import { computed, inject, ref, watch } from 'vue'
import AuthAlert from '../components/auth/AuthAlert.vue'
import AppSpinner from '../components/ui/AppSpinner.vue'
import PlannerCalendarButton from '../components/PlannerCalendarButton.vue'
import PlannerCompletionDialog from '../components/PlannerCompletionDialog.vue'
import PlannerCreateTaskDialog from '../components/PlannerCreateTaskDialog.vue'
import PlannerTaskCard from '../components/PlannerTaskCard.vue'
import PlannerQuantityConfigDialog from '../components/PlannerQuantityConfigDialog.vue'
import PlannerQuantityAttemptDialog from '../components/PlannerQuantityAttemptDialog.vue'
import PlannerJournalNotice from '../components/PlannerJournalNotice.vue'
import { usePlanner } from '../composables/usePlanner.js'
import { duplicateTaskDraft, formatCalendarDay, planLocked, stepCalendarDay } from '../lib/planner.js'
import { plannerTransport } from '../lib/supabase'
import { useAuthStore } from '../stores/auth'
import { plannerTimeZoneKey } from '../composables/usePlannerTimeZone.js'

const auth = useAuthStore()
const zones = inject(plannerTimeZoneKey)
const {
  selectedDay, items, undated, selected, archived, error, busy, ready, needsReload, pending, completion,
  postponedDrafts, postponeDraft, resumeDraft, discardDraft, draftChecks, draftConflicts, verifyDraft,
  journalEntries, reconciliationCandidate, checkDraft, confirmDraft,
  draftNeedsRecovery, reload, create, recoverDraft, repair, assign, rename, archive, restore, remove,
  complete, undo, cancelCompletion,
  logicalDay, oldestOpenWeek, quantityAvailable, quantityHistoryMode, quantityAttempts, quantityAcknowledged, quantityNotice,
  retryQuantityAttempt, discardQuantityAttempt, staleAttemptHistory, archiveStaleAttempt,
  readQuantityHistory, configureMetric, correctQuantityGoal, saveQuantityExecution, deleteQuantityExecution, changeQuantity,
  completeQuantity, reopenQuantity, correctExecution, canSendAttempt,
  journalStatus, journalChecking, journalMessage, checkJournal,
} = usePlanner({ auth, createTransport: plannerTransport })

let loadedCalendarEpoch = zones.calendarEpoch.value
watch([zones.calendarEpoch, busy], ([epoch, loading]) => {
  if (loading || loadedCalendarEpoch === epoch) return
  loadedCalendarEpoch = epoch
  void reload()
})

const createDialog = ref(null)
const deleteDialog = ref(null)
const deleteTarget = ref(null)
const showArchive = ref(false)
const blocked = computed(() => busy.value || !ready.value || needsReload.value)
const journalAccess = computed(() => ({
  blocked: journalStatus.value !== 'ready', opening: journalStatus.value === 'opening', message: journalMessage.value,
  checking: journalChecking.value, check: checkJournal,
}))
const history = computed(() => oldestOpenWeek.value ? {
  today: logicalDay.value, oldestOpenWeek: oldestOpenWeek.value, busy: busy.value, error: error.value,
  pending: quantityAttempts.value, acknowledged: quantityAcknowledged.value,
  history: readQuantityHistory, correct: correctExecution, journalAccess: journalAccess.value,
} : null)
const quantity = computed(() => quantityAvailable.value ? {
  today: logicalDay.value, oldestOpenWeek: oldestOpenWeek.value, busy: busy.value, error: error.value,
  pending: quantityAttempts.value, acknowledged: quantityAcknowledged.value, history: readQuantityHistory,
  historyMode: quantityHistoryMode.value, save: saveQuantityExecution, remove: deleteQuantityExecution,
  complete: completeQuantity, reopen: reopenQuantity, correct: correctExecution, journalAccess: journalAccess.value,
} : null)
const config = ref(null)
const configItem = computed(() => items.value.find(item => item.id === config.value?.id && !item.archived_at))
const review = ref(null)
const reviewedItem = computed(() => items.value.find(item => item.id === review.value?.taskId))
const reviewOutdated = computed(() => review.value?.status === 'stale' && !quantityAttempts.value.some(cmd =>
  cmd.id === review.value.id && cmd.journalVersion === review.value.journalVersion
  && cmd.accountId === review.value.accountId && !cmd.reviewRequired))

async function reviewAttempt(id) {
  if (blocked.value || journalAccess.value.blocked || !await reload() || journalAccess.value.blocked) return
  review.value = quantityAttempts.value.find(cmd => cmd.id === id && canSendAttempt(cmd)
    && (['review', 'rejected'].includes(cmd.status) || (cmd.status === 'stale' && !cmd.reviewRequired))) ?? null
}

async function confirmAttempt(id, action, item, payload) {
  if (journalAccess.value.blocked || reviewOutdated.value || review.value?.id !== id) return false
  let admitted = false
  const saved = await changeQuantity(action, item, payload, id, () => { admitted = true }, undefined,
    review.value.status === 'stale' ? review.value : undefined)
  if (!saved && admitted && review.value?.id === id) review.value = null
  return saved
}

function saveConfiguration(item, payload, action, admitted) {
  return action === 'correct_goal' ? correctQuantityGoal(item, payload, admitted) : configureMetric(item, payload, admitted)
}

function configure(item, goalOnly = false) {
  if (!blocked.value && quantityAvailable.value) config.value = { id: item.id, goalOnly }
}

function discardAttempt(id) {
  if (globalThis.confirm('Прибрати локальну спробу? Вона могла вже зберегтися. Спершу звірте дані завдання.')) discardQuantityAttempt(id)
}

watch(quantityAcknowledged, command => {
  if (command && command.taskId === config.value?.id && ['configure', 'correct_goal'].includes(command.action)) config.value = null
})

function handleCompletion(item) {
  return item.execution ? undo(item) : complete(item)
}

function duplicate(item) {
  if (!blocked.value && !pending.value && !item.archived_at) return createDialog.value?.open(duplicateTaskDraft(item))
}

function askDelete(item) {
  if (blocked.value) return
  deleteTarget.value = item
  deleteDialog.value.showModal()
}

function cancelDelete() {
  if (busy.value) return
  deleteDialog.value?.close()
  deleteTarget.value = null
}

async function confirmDelete() {
  const target = deleteTarget.value
  if (blocked.value || !target || (target.metric === 'count' && journalAccess.value.blocked)) return
  if (await remove(target) || items.value.find(item => item.id === target.id)?.planner_version !== target.planner_version) {
    cancelDelete()
  }
}

watch(ready, value => {
  if (!value) {
    deleteDialog.value?.close()
    deleteTarget.value = null
    showArchive.value = false
    config.value = null
    review.value = null
  }
}, { flush: 'sync' })

function moveDay(offset) {
  selectedDay.value = stepCalendarDay(selectedDay.value, offset)
}
</script>

<template>
  <section class="space-y-6">
    <h1 class="text-3xl font-bold">Мої завдання</h1>
    <p class="text-slate-500">Створюйте разові завдання з датою або без неї й позначайте виконання.</p>

    <AuthAlert :message="error" />
    <PlannerJournalNotice :access="journalAccess" />
    <p v-if="quantityNotice" role="status" class="text-sm text-slate-700">{{ quantityNotice }}</p>
    <button type="button" class="text-blue-700 underline disabled:opacity-50" :disabled="busy" @click="reload">
      Оновити список
    </button>
    <p v-if="busy" role="status" class="flex items-center gap-2"><AppSpinner /> Зберігаємо або завантажуємо…</p>

    <PlannerCreateTaskDialog
      ref="createDialog" :account-id="auth.user?.id" :ready="ready" :busy="busy" :disabled="needsReload"
      :pending="pending" :postponed-drafts="postponedDrafts" :draft-needs-recovery="draftNeedsRecovery" :error="error"
      :quantity-available="quantityAvailable"
      :journal-access="journalAccess"
      :create-task="create" :recover-draft="recoverDraft"
      :postpone-draft="postponeDraft" :resume-draft="resumeDraft" :discard-draft="discardDraft"
      :draft-checks="draftChecks" :draft-conflicts="draftConflicts" :verify-draft="verifyDraft"
      :journal-entries="journalEntries" :reconciliation-candidate="reconciliationCandidate"
      :check-draft="checkDraft" :confirm-draft="confirmDraft"
    />

    <section v-if="quantityAttempts.length" aria-label="Непідтверджені кількісні дії" class="space-y-2 rounded border border-amber-300 p-3">
      <h2 class="font-semibold">Непідтверджені дії</h2>
      <p class="text-sm text-slate-600">Повтор перевірить ту саму дію. У разі конфлікту введення збережеться для звірки.</p>
      <div v-for="attempt in quantityAttempts" :key="attempt.id" class="flex flex-wrap items-center gap-3 text-sm">
        <span>{{ items.find(item => item.id === attempt.taskId)?.title ?? 'Завдання недоступне' }}</span>
        <template v-if="attempt.status === 'stale'">
          <p v-if="attempt.reviewRequired" role="status">Серверні докази суперечливі. Повторне застосування заблоковано.</p>
          <template v-else>
            <span>Початкову зміну не зафіксовано: версія застаріла.</span>
            <button type="button" :disabled="blocked || journalAccess.blocked || !canSendAttempt(attempt)" class="text-blue-700 underline"
              @click="reviewAttempt(attempt.id)">Переглянути та застосувати зміни</button>
            <button type="button" :disabled="busy || journalAccess.blocked" class="text-slate-700 underline"
              @click="archiveStaleAttempt(attempt)">Архівувати без застосування</button>
          </template>
        </template>
        <button v-else-if="['review', 'rejected'].includes(attempt.status)" type="button"
           :disabled="blocked || journalAccess.blocked || !canSendAttempt(attempt)" class="text-blue-700 underline"
          @click="reviewAttempt(attempt.id)">{{ attempt.status === 'rejected' ? 'Виправити збережену дію' : 'Звірити збережену дію' }}</button>
        <button v-else type="button" :disabled="blocked || journalAccess.blocked || !canSendAttempt(attempt)" class="text-blue-700 underline"
          @click="retryQuantityAttempt(attempt.id)">Повторити збережену дію</button>
        <button v-if="['review', 'rejected'].includes(attempt.status)" type="button" :disabled="busy || journalAccess.blocked"
          class="text-slate-700 underline" @click="discardAttempt(attempt.id)">Прибрати локальну спробу</button>
      </div>
    </section>
    <details v-if="staleAttemptHistory.length" class="rounded border p-3">
      <summary class="cursor-pointer font-semibold">Історія застарілих спроб</summary>
      <article v-for="{ row, evidence } in staleAttemptHistory" :key="row.id" class="mt-2">
        <details>
          <summary class="cursor-pointer">{{ row.base?.title || row.command?.taskId || row.id }} · {{
            row.state === 'discarded' ? 'Архівовано без застосування' : row.state === 'replaced' ? 'Замінено новою командою' : 'Звірено'
          }}</summary>
          <p v-if="row.reviewRequired" role="status">Серверні докази суперечливі. Перегляньте збережені відповіді.</p>
          <label class="block">Початкова команда, базовий знімок та докази
            <textarea class="block w-full rounded border p-2 font-mono text-xs" rows="8" readonly
              :value="JSON.stringify({ command: row.command, base: row.base, successor: row.successor, evidence }, null, 2)" />
          </label>
        </details>
      </article>
    </details>
    <PlannerQuantityAttemptDialog v-if="review" :key="review.id" :command="review" :item="reviewedItem"
      :busy="busy" :disabled="blocked || !canSendAttempt(review)" :outdated="reviewOutdated"
      :journal-access="journalAccess"
      :error="error" :today="logicalDay" :history="readQuantityHistory"
      :confirm="confirmAttempt" :discard="discardQuantityAttempt" @close="review = null" />

    <PlannerQuantityConfigDialog v-if="configItem" :item="configItem" :goal-only="config.goalOnly"
      :disabled="blocked || planLocked(configItem)" :busy="busy" :pending="quantityAttempts.some(cmd => cmd.taskId === configItem.id)"
      :journal-access="journalAccess"
      :error="error" :save="saveConfiguration" @close="config = null" />

    <PlannerCompletionDialog
      v-if="completion" :choice="completion" :busy="busy" :disabled="needsReload" :error="error"
      @confirm="day => complete(completion.item, day)" @cancel="cancelCompletion"
    />

    <dialog ref="deleteDialog" aria-labelledby="delete-task-heading" class="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-md rounded-xl bg-white p-5 backdrop:bg-slate-900/50" @cancel.prevent="cancelDelete">
      <h2 id="delete-task-heading" class="text-xl font-semibold">Видалити завдання назавжди?</h2>
      <p class="mt-3">«{{ deleteTarget?.title }}», його виконання та пов’язані нотатки буде видалено. Цю дію не можна скасувати.</p>
      <AuthAlert :message="error" />
      <PlannerJournalNotice v-if="deleteTarget?.metric === 'count'" :access="journalAccess" />
      <form class="mt-4 flex flex-wrap gap-3" @submit.prevent="confirmDelete">
        <button type="button" autofocus class="rounded border px-4 py-2" :disabled="busy" @click="cancelDelete">Скасувати</button>
        <button type="submit" class="rounded bg-red-700 px-4 py-2 text-white disabled:opacity-50"
          :disabled="blocked || (deleteTarget?.metric === 'count' && journalAccess.blocked)">Видалити назавжди</button>
      </form>
    </dialog>

    <div v-if="ready" class="grid gap-6 lg:grid-cols-2">
      <section class="space-y-3 rounded-xl border border-slate-200 bg-white p-4" aria-labelledby="undated-heading">
        <h2 id="undated-heading" class="text-xl font-semibold">Без дати</h2>
        <p v-if="!undated.length" class="text-slate-500">Немає завдань без дати.</p>
        <ul class="space-y-3">
          <PlannerTaskCard
            v-for="item in undated" :key="item.id" :item="item" :disabled="blocked" :duplication-blocked="Boolean(pending)"
            :rename="rename" :assign="assign" @toggle="handleCompletion" @repair="repair"
            @archive="archive" @duplicate="duplicate" @delete="askDelete"
            :quantity="quantity" :history="history" @configure="configure" @correct-goal="item => configure(item, true)"
          />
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
        <p v-if="oldestOpenWeek && selectedDay && selectedDay < oldestOpenWeek" class="text-sm text-slate-600">Плановий тиждень закрито</p>
        <p v-if="!selected.length" class="text-slate-500">На цей день немає завдань.</p>
        <ul class="space-y-3">
          <PlannerTaskCard
            v-for="item in selected" :key="item.id" :item="item" :disabled="blocked" :duplication-blocked="Boolean(pending)"
            :rename="rename" :assign="assign" @toggle="handleCompletion" @repair="repair"
            @archive="archive" @duplicate="duplicate" @delete="askDelete"
            :quantity="quantity" :history="history" @configure="configure" @correct-goal="item => configure(item, true)"
          />
        </ul>
      </section>
    </div>
    <section v-if="ready" class="rounded-xl border border-slate-200 bg-white p-4" aria-labelledby="archive-heading">
      <h2 id="archive-heading">
        <button type="button" :aria-expanded="showArchive" aria-controls="planner-archive" class="text-xl font-semibold underline" @click="showArchive = !showArchive">
          Архів ({{ archived.length }})
        </button>
      </h2>
      <div v-if="showArchive" id="planner-archive" class="mt-3">
        <p v-if="!archived.length" class="text-slate-500">Немає архівованих завдань.</p>
        <ul v-else class="space-y-3">
          <PlannerTaskCard
            v-for="item in archived" :key="item.id" :item="item" :disabled="blocked" :rename="rename" :assign="assign"
            :quantity="quantity" :history="history"
            @restore="restore" @delete="askDelete"
          />
        </ul>
      </div>
    </section>
  </section>
</template>
