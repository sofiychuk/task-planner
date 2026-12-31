<script setup>
import { computed, provide, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import AuthAlert from './components/auth/AuthAlert.vue'
import AppHeader from './components/layout/AppHeader.vue'
import AppSpinner from './components/ui/AppSpinner.vue'
import { getSafeRedirectPath } from './lib/auth-redirect'
import { plannerTransport } from './lib/supabase'
import { plannerTimeZoneKey, usePlannerTimeZone } from './composables/usePlannerTimeZone'
import { useAuthStore } from './stores/auth'

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const zones = usePlannerTimeZone({ auth, route, createTransport: plannerTransport })
provide(plannerTimeZoneKey, zones)
const { offer: zoneOffer, notice: zoneNotice, error: zoneError, busy: zoneBusy, manualBusy: zoneEndBusy, state: zoneState } = zones

const logoutError = ref('')

// Until the first navigation commits, the route has no layout metadata.
const isAppReady = computed(() => auth.isReady && route.matched.length > 0)
const isAuthLayout = computed(() => route.meta.layout === 'auth')
const showHeader = computed(() => auth.isAuthenticated && !isAuthLayout.value)
const isLoggingOut = computed(() => auth.pendingAction === 'signOut')

const mainClasses = computed(() =>
  isAuthLayout.value
    ? 'mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-4 py-10 sm:py-16'
    : 'mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:py-8',
)

async function handleLogout() {
  if (isLoggingOut.value) return

  logoutError.value = ''
  const userAtStart = auth.user?.id
  const generationAtStart = auth.sessionGeneration
  const result = await auth.signOut()

  if (!result.ok && auth.user?.id === userAtStart && auth.sessionGeneration === generationAtStart) {
    logoutError.value = result.message
  }
  // The auth watcher navigates on local sign-out, not on late revocation completion.
}

// Covers session expiry, sign-out or sign-in in another tab while the page is open.
watch(
  () => auth.isAuthenticated,
  (authenticated) => {
    if (!auth.isReady) return

    if (authenticated && route.meta.guestOnly) {
      router.replace(getSafeRedirectPath(route.query.redirect))
      return
    }

    if (!authenticated && route.meta.requiresAuth) {
      router.replace({ name: 'login', query: { redirect: getSafeRedirectPath(route.fullPath) } })
    }
  },
)
</script>

<template>
  <div class="min-h-screen bg-slate-50 text-slate-900">
    <div v-if="!isAppReady" class="grid min-h-screen place-items-center px-4">
      <div class="flex items-center gap-3 text-sm text-slate-600" role="status" aria-live="polite">
        <AppSpinner class="size-5 text-blue-600" label="Завантажуємо планер" />
        Завантажуємо планер…
      </div>
    </div>

    <template v-else>
      <AppHeader
        v-if="showHeader"
        :email="auth.user?.email || ''"
        :is-logging-out="isLoggingOut"
        @logout="handleLogout"
      />

      <div v-if="logoutError" class="mx-auto max-w-6xl px-4 pt-4 sm:px-6">
        <AuthAlert :message="logoutError" />
      </div>

      <div v-if="auth.storageError" class="mx-auto max-w-6xl px-4">
        <AuthAlert :message="auth.storageError" />
        <button type="button" class="mt-2 text-sm font-medium text-blue-600" @click="auth.retryStorage()">
          Перевірити сховище авторизації
        </button>
      </div>

      <main :class="mainClasses">
        <aside v-if="showHeader && (zoneOffer || zoneNotice || zoneError)"
          aria-label="Часовий пояс Planner" class="mb-4 space-y-2 rounded border border-blue-200 bg-blue-50 p-3 text-sm">
          <p v-if="zoneNotice" role="status">{{ zoneNotice }}</p>
          <p v-if="zoneError" role="status">{{ zoneError }}</p>
          <template v-if="zoneOffer">
            <p>Виявлено пояс пристрою <strong>{{ zoneOffer.raw }}</strong>. Planner використовує <strong>{{ zoneState.active }}</strong>.</p>
            <div class="flex flex-wrap gap-2">
              <button v-if="!zoneOffer.atPrimary" type="button" class="rounded border px-3 py-1" :disabled="zoneBusy"
                @click="zones.accept('temporary')">Використовувати тимчасово</button>
              <button v-if="!zoneOffer.atPrimary" type="button" class="rounded border px-3 py-1" :disabled="zoneBusy"
                @click="zones.accept('primary')">Зробити основним</button>
              <button v-else type="button" class="rounded border px-3 py-1" :disabled="zoneEndBusy"
                @click="zones.accept('end')">Завершити тимчасовий режим</button>
              <button type="button" class="rounded border px-3 py-1" :disabled="zoneBusy"
                @click="zones.keep">Залишити поточний</button>
            </div>
          </template>
        </aside>
        <RouterView />
      </main>
    </template>
  </div>
</template>
