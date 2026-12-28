<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'

import AuthAlert from '../../components/auth/AuthAlert.vue'
import AuthAccountSwitch from '../../components/auth/AuthAccountSwitch.vue'
import AuthCard from '../../components/auth/AuthCard.vue'
import PasswordField from '../../components/auth/PasswordField.vue'
import AppSpinner from '../../components/ui/AppSpinner.vue'
import { takeAuthAttempt, getSafeRedirectPath } from '../../lib/auth-redirect'
import { getAuthErrorMessage } from '../../lib/auth-errors'
import { validatePassword, validatePasswordConfirmation } from '../../lib/validation'
import { useAuthStore } from '../../stores/auth'
import { useActiveView } from '../../composables/useActiveView'
import { useAuthCallback } from '../../composables/useAuthCallback'

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const isActive = useActiveView()
const status = ref('loading')
const message = ref('')
const password = ref('')
const confirmation = ref('')
onBeforeUnmount(() => {
  password.value = ''
  confirmation.value = ''
})
const fieldErrors = ref({ password: '', confirmation: '' })
const formError = ref('')
const redirectTarget = computed(() => getSafeRedirectPath(route.query.redirect))
const recoveryQuery = computed(() => redirectTarget.value === '/' ? {} : { redirect: redirectTarget.value })
const isSubmitting = computed(() => auth.pendingAction === 'updatePassword')
const isInvalidNavigation = computed(() => route.query.invalidRecovery === '1')
// Bind the form to the account that was verified, not a subsequent cross-tab login.
const recoveryUserId = ref('')
const recoveryEmail = ref('')
const recoveryGeneration = ref()

watch([password, confirmation], () => {
  fieldErrors.value = { password: '', confirmation: '' }
  formError.value = ''
})

watch(() => [auth.user?.id, auth.sessionGeneration], ([id, generation]) => {
  if (status.value === 'form' && (id !== recoveryUserId.value || generation !== recoveryGeneration.value)) {
    fail(getAuthErrorMessage({ code: 'otp_expired' }))
  }
})

function fail(errorMessage) {
  if (!isActive()) return
  password.value = ''
  confirmation.value = ''
  message.value = errorMessage
  status.value = 'error'
}

watch(isInvalidNavigation, (invalid) => {
  if (invalid) {
    discard()
    fail(getAuthErrorMessage({ code: 'otp_expired' }))
  }
})

const { prepare, commit, cancel, discard, switchAccounts, committing } = useAuthCallback(auth, {
  isActive,
  accepted: (userId, generation) => openRecovery(userId, generation, true),
  failed: fail,
  cancelled: () => router.replace(auth.isAuthenticated ? '/' : { name: 'forgot-password' }),
})

async function openRecovery(userId, generation, persistProof) {
  const verified = () => !isInvalidNavigation.value &&
    Boolean(userId && generation && auth.user?.id === userId && auth.sessionGeneration === generation)
  if (!verified()) return fail(getAuthErrorMessage({ code: 'otp_expired' }))
  if (persistProof) {
    const query = { ...route.query }
    delete query.recoveryAttempt
    await router.replace({
      name: 'reset-password', query, ...(route.hash ? { hash: route.hash } : {}),
      state: { plannerRecovery: { userId, generation } },
    })
    if (!isActive()) return
    if (!verified()) return fail(getAuthErrorMessage({ code: 'account_changed' }))
  }
  recoveryUserId.value = userId
  recoveryGeneration.value = generation
  recoveryEmail.value = auth.user.email || ''
  status.value = 'form'
}

async function processRecovery() {
  const attempt = takeAuthAttempt()
  try {
    await auth.initialize()
    if (!isActive()) return
    if (isInvalidNavigation.value) return fail(getAuthErrorMessage({ code: 'otp_expired' }))
    if (attempt.explicitAttempt) return await prepare(attempt, true)
    const proof = globalThis.history?.state?.plannerRecovery
    if (route.query.recoveryAttempt !== undefined || !proof) return fail(getAuthErrorMessage({ code: 'otp_expired' }))
    await openRecovery(proof.userId, proof.generation, false)
  } catch (error) {
    fail(getAuthErrorMessage(error))
  }
}

async function handleSubmit() {
  if (auth.isBusy || status.value !== 'form' || isInvalidNavigation.value) return
  if (!auth.isAuthenticated || auth.user.id !== recoveryUserId.value || auth.sessionGeneration !== recoveryGeneration.value) {
    fail(getAuthErrorMessage({ code: 'otp_expired' }))
    return
  }
  formError.value = ''
  fieldErrors.value = {
    password: validatePassword(password.value),
    confirmation: validatePasswordConfirmation(password.value, confirmation.value),
  }
  const firstInvalid = Object.keys(fieldErrors.value).find((key) => fieldErrors.value[key])
  if (firstInvalid) {
    document.getElementById(`reset-${firstInvalid}`)?.focus()
    return
  }
  const result = await auth.updatePassword({
    password: password.value, expectedUserId: recoveryUserId.value,
  })
  if (!isActive()) return
  if (isInvalidNavigation.value || status.value !== 'form') return
  if (auth.user?.id !== recoveryUserId.value) {
    fail(getAuthErrorMessage({ code: 'account_changed' }))
    return
  }
  if (!result.ok) {
    if (result.sessionMissing || !auth.isAuthenticated ||
        ['account_changed', 'session_not_found', 'session_expired', 'refresh_token_not_found',
          'reauthentication_needed', 'reauthentication_not_valid'].includes(result.code)) {
      fail(result.message)
    } else {
      formError.value = result.message
    }
    return
  }
  password.value = ''
  confirmation.value = ''
  status.value = 'success'
}

onMounted(processRecovery)
onBeforeRouteLeave(discard)
</script>

<template>
  <AuthAccountSwitch v-if="switchAccounts" :current="switchAccounts.current"
    :incoming="switchAccounts.incoming" :busy="committing" @confirm="commit(true)" @cancel="cancel" />
  <AuthCard v-else-if="status === 'loading'" title="Новий пароль" subtitle="Перевіряємо посилання.">
    <div class="flex items-center gap-3 text-sm text-slate-600" role="status" aria-live="polite">
      <AppSpinner class="size-5 text-blue-600" label="Перевіряємо посилання" />
      Перевіряємо посилання…
    </div>
  </AuthCard>
  <AuthCard
    v-else-if="status === 'form'"
    title="Новий пароль"
    :subtitle="recoveryEmail ? `Створіть новий пароль для ${recoveryEmail}.` : 'Створіть новий пароль для свого акаунта.'"
  >
    <form class="space-y-5" novalidate :aria-busy="isSubmitting" @submit.prevent="handleSubmit">
      <AuthAlert v-if="formError" :message="formError" />
      <PasswordField
        id="reset-password"
        v-model="password"
        label="Новий пароль"
        autocomplete="new-password"
        placeholder="Щонайменше 8 символів"
        hint="Мінімум 8 символів."
        :error="fieldErrors.password"
        :disabled="auth.isBusy"
        :maxlength="72"
        required
      />
      <PasswordField
        id="reset-confirmation"
        v-model="confirmation"
        label="Підтвердіть новий пароль"
        autocomplete="new-password"
        placeholder="Повторіть пароль"
        :error="fieldErrors.confirmation"
        :disabled="auth.isBusy"
        :maxlength="72"
        required
      />
      <button
        type="submit"
        class="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="auth.isBusy"
        :aria-busy="isSubmitting"
      >
        <AppSpinner v-if="isSubmitting" class="size-4" label="Зберігаємо пароль" />
        {{ isSubmitting ? 'Зберігаємо…' : 'Зберегти новий пароль' }}
      </button>
    </form>
  </AuthCard>
  <AuthCard v-else-if="status === 'success'" title="Пароль оновлено" subtitle="Новий пароль збережено.">
    <div class="space-y-5">
      <AuthAlert variant="success" message="Готово! Використовуйте новий пароль для наступного входу." />
      <RouterLink
        :to="redirectTarget"
        replace
        class="inline-flex h-11 w-full items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
      >
        Продовжити
      </RouterLink>
    </div>
  </AuthCard>
  <AuthCard v-else title="Не вдалося відновити пароль" subtitle="Запросіть новий лист і відкрийте посилання ще раз.">
    <div class="space-y-5">
      <AuthAlert :message="message" />
      <RouterLink
        :to="{ name: 'forgot-password', query: recoveryQuery }"
        class="inline-flex h-11 w-full items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
      >
        Запросити нове посилання
      </RouterLink>
      <RouterLink
        :to="{ name: 'login', query: recoveryQuery }"
        class="block text-center text-sm font-medium text-blue-600 hover:text-blue-700"
      >
        Повернутися до входу
      </RouterLink>
    </div>
  </AuthCard>
</template>
