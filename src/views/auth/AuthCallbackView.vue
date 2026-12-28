<script setup>
import { computed, onMounted, ref } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'

import AuthAlert from '../../components/auth/AuthAlert.vue'
import AuthAccountSwitch from '../../components/auth/AuthAccountSwitch.vue'
import AuthCard from '../../components/auth/AuthCard.vue'
import AppSpinner from '../../components/ui/AppSpinner.vue'
import { getSafeRedirectPath, takeAuthAttempt } from '../../lib/auth-redirect'
import { getAuthErrorMessage } from '../../lib/auth-errors'
import { useAuthStore } from '../../stores/auth'
import { useActiveView } from '../../composables/useActiveView'
import { useAuthCallback } from '../../composables/useAuthCallback'

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const isActive = useActiveView()

const status = ref('loading')
const message = ref('')

const confirmedUserId = ref('')
const confirmedEmail = ref('')
const confirmedGeneration = ref()
const isConfirmedAccount = computed(() =>
  auth.isAuthenticated && auth.user?.id === confirmedUserId.value && auth.sessionGeneration === confirmedGeneration.value,
)

const redirectTarget = computed(() => getSafeRedirectPath(route.query.redirect))

const requestedRedirect = computed(() => (redirectTarget.value === '/' ? '' : redirectTarget.value))

const loginLink = computed(() =>
  requestedRedirect.value
    ? { name: 'login', query: { redirect: requestedRedirect.value } }
    : { name: 'login' },
)

const registerLink = computed(() =>
  requestedRedirect.value
    ? { name: 'register', query: { redirect: requestedRedirect.value } }
    : { name: 'register' },
)

function goToTarget() {
  if (isActive() && isConfirmedAccount.value) router.replace(redirectTarget.value)
}

const { prepare, commit, cancel, discard, switchAccounts, committing } = useAuthCallback(auth, {
  isActive,
  accepted(confirmedId, generation) {
    if (auth.user?.id !== confirmedId || auth.sessionGeneration !== generation) {
      return fail(getAuthErrorMessage({ code: 'account_changed' }))
    }
    confirmedUserId.value = auth.user.id
    confirmedEmail.value = auth.user.email || ''
    confirmedGeneration.value = generation
    status.value = 'success'
  },
  failed: fail,
  cancelled: () => router.replace(auth.isAuthenticated ? '/' : loginLink.value),
})

function fail(text) {
  status.value = 'error'
  message.value = text
}

onMounted(() => prepare(takeAuthAttempt(), false))
onBeforeRouteLeave(discard)
</script>

<template>
  <AuthAccountSwitch v-if="switchAccounts" :current="switchAccounts.current"
    :incoming="switchAccounts.incoming" :busy="committing" @confirm="commit(true)" @cancel="cancel" />
  <AuthCard
    v-else-if="status === 'loading'"
    title="Підтвердження email"
    subtitle="Перевіряємо посилання. Це займає лише кілька секунд."
  >
    <div class="flex items-center gap-3 text-sm text-slate-600" role="status" aria-live="polite">
      <AppSpinner class="size-5 text-blue-600" label="Підтверджуємо email" />
      Підтверджуємо email…
    </div>
  </AuthCard>

  <AuthCard
    v-else-if="status === 'success'"
    title="Email підтверджено"
    subtitle="Перевірте акаунт перед продовженням."
  >
    <div class="space-y-5">
      <AuthAlert variant="success" message="Все готово. Ласкаво просимо!" />
      <p class="break-words text-sm text-slate-600">
        Ви увійшли як <strong>{{ confirmedEmail || confirmedUserId }}</strong>.
      </p>
      <AuthAlert
        v-if="!isConfirmedAccount"
        message="Акаунт змінився. Відкрийте потрібне посилання ще раз."
      />

      <button
        type="button"
        :disabled="!isConfirmedAccount"
        class="inline-flex h-11 w-full items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        @click="goToTarget"
      >
        Продовжити
      </button>
    </div>
  </AuthCard>

  <AuthCard
    v-else
    title="Не вдалося підтвердити email"
    subtitle="Посилання могло прострочитися або вже бути використаним."
  >
    <div class="space-y-5">
      <AuthAlert :message="message" />

      <RouterLink
        :to="loginLink"
        class="inline-flex h-11 w-full items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
      >
        Увійти
      </RouterLink>

      <RouterLink
        :to="registerLink"
        class="block text-center text-sm font-medium text-blue-600 hover:text-blue-700"
      >
        Зареєструватися повторно
      </RouterLink>
      <RouterLink :to="{ name: 'forgot-password' }" class="block text-center text-sm font-medium text-blue-600">
        Запросити нове посилання для відновлення пароля
      </RouterLink>
    </div>
  </AuthCard>
</template>
