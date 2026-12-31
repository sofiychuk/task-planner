import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compile, createSSRApp, h } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { formatCalendarDay } from '../src/lib/planner.js'
import { plannerTimeZoneKey, usePlannerTimeZone } from '../src/composables/usePlannerTimeZone.js'
import { authMock, deferred, flush, location, mountView, routerWith, storeWith } from './auth-test-utils.mjs'

const authComponents = {
  AuthAlert: props => h('p', props.message),
  AppSpinner: () => h('span'),
}

async function renderFor(path) {
  const source = await readFile(new URL(`../src/${path}.vue`, import.meta.url), 'utf8')
  return compile(parse(source).descriptor.template.content)
}

async function mountShell(t, auth, router) {
  const route = {
    get matched() { return router.currentRoute.value.matched },
    get meta() { return router.currentRoute.value.meta },
    get query() { return router.currentRoute.value.query },
    get fullPath() { return router.currentRoute.value.fullPath },
    get name() { return router.currentRoute.value.name },
  }
  const shell = await mountView('App', auth, [
    'isAppReady', 'showHeader', 'isLoggingOut', 'logoutError', 'mainClasses', 'handleLogout',
    'zones', 'zoneOffer', 'zoneNotice', 'zoneError', 'zoneBusy', 'zoneEndBusy', 'zoneState',
  ], { useRoute: () => route, useRouter: () => router, plannerTimeZoneKey, usePlannerTimeZone,
    plannerTransport: () => ({ rpc: async () => ({ data: null }) }) })
  t.after(shell.unmount)
  const render = await renderFor('App')
  return () => renderToString(createSSRApp({
    render,
    setup: () => ({ ...shell.state, auth }),
    components: {
      ...authComponents,
      AppHeader: { render: () => h('header', 'Authenticated header') },
    },
  }).use(router))
}

test('initial recovery navigation hides the shell even after the persisted session is ready', { timeout: 5000 }, async (t) => {
  const path = '/auth/reset-password?recoveryAttempt=1'
  location(path)
  const auth = await storeWith(authMock())
  const chunk = deferred()
  const chunkRequested = deferred()
  let reset
  const router = await routerWith(auth, {
    ResetPasswordView: () => {
      chunkRequested.resolve()
      return chunk.promise
    },
  })
  const renderShell = await mountShell(t, auth, router)
  const resetPage = {
    render: await renderFor('views/auth/ResetPasswordView'),
    setup: () => reset.state,
    components: {
      ...authComponents,
      AuthCard: (props, { slots }) => h('section', [h('h1', props.title), slots.default?.()]),
      AuthAccountSwitch: () => null,
      PasswordField: () => h('input', { type: 'password' }),
    },
  }
  const initialization = auth.initialize()
  const navigation = router.push(path)
  try {
    await initialization
    await Promise.race([
      chunkRequested.promise,
      navigation.then(() => assert.fail('Navigation completed before loading the reset view')),
    ])
    assert.equal(auth.isReady, true)
    assert.equal(auth.user.id, 'A')
    assert.equal(router.currentRoute.value.matched.length, 0)
    const pending = await renderShell()
    assert.match(pending, /Завантажуємо планер/)
    assert.doesNotMatch(pending, /<header|<main/)
  } finally {
    chunk.resolve(resetPage)
    await navigation
  }

  assert.equal(router.currentRoute.value.fullPath, path)
  reset = await mountView('ResetPasswordView', auth, ['status', 'message', 'recoveryQuery', 'switchAccounts'], {
    useRoute: () => router.currentRoute.value,
    useRouter: () => router,
  })
  t.after(reset.unmount)
  await flush()

  const settled = await renderShell()
  assert.match(settled, /Не вдалося відновити пароль/)
  assert.doesNotMatch(settled, /<form|<header|Завантажуємо планер/)
  assert.equal(auth.user.id, 'A')
})

test('Dashboard, Planner and Settings render distinct content after normal navigation and redirects', async (t) => {
  location('/missing-page')
  const auth = await storeWith(authMock())
  const views = {}
  for (const name of ['DashboardView', 'PlannerView', 'SettingsView']) {
    views[name] = { render: await renderFor(`views/${name}`) }
  }
  views.PlannerView.setup = () => ({
    auth, error: '', busy: false, ready: true, pending: null, selectedDay: '2026-12-02',
    undated: [], selected: [], archived: [], needsReload: false, blocked: false,
    draftNeedsRecovery: false, recoverDraft() {},
     postponedDrafts: [], postponeDraft() {}, resumeDraft() {}, discardDraft() {},
      draftChecks: [], draftConflicts: [], verifyDraft() {},
      journalEntries: [], reconciliationCandidate: null, checkDraft() {}, confirmDraft() {},
    completion: null, showArchive: false, deleteTarget: null,
    quantityAvailable: false, quantityAttempts: [], quantityNotice: '', staleAttemptHistory: [],
    configItem: null, quantity: null, configure() {}, review: null,
    oldestOpenWeek: '', history: null, journalAccess: { blocked: false, message: '' },
    formatCalendarDay, reload() {}, create() {}, moveDay() {}, cancelDelete() {}, confirmDelete() {},
  })
  views.PlannerView.components = {
    ...authComponents,
    PlannerCreateTaskDialog: () => h('button'),
    PlannerCalendarButton: (_, { slots }) => h('button', slots.default()),
    PlannerCompletionDialog: () => h('dialog'),
    PlannerQuantityConfigDialog: () => h('dialog'),
    PlannerQuantityAttemptDialog: () => h('dialog'),
    PlannerJournalNotice: () => null,
    PlannerTaskCard: () => h('li'),
  }
  views.SettingsView.setup = () => ({
    plannerQuantityEnabled: true, available: true, ready: true, busy: false, mode: 'simple', selected: 'simple', saved: false, error: '', save() {},
    zones: { check() {} }, zoneState: null, zoneBusy: false, zoneEndBusy: false,
  })
  views.SettingsView.components = authComponents
  const router = await routerWith(auth, views)
  const renderShell = await mountShell(t, auth, router)

  for (const [path, destination, heading, content] of [
    ['/missing-page', '/', 'Dashboard', 'Тут буде загальна статистика та прогрес.'],
    ['/planner', '/planner', 'Мої завдання', 'Обраний день'],
    ['/settings', '/settings', 'Налаштування', 'Історія кількісних виконань'],
    ['/login?redirect=%2Fplanner', '/planner', 'Мої завдання', 'Без дати'],
  ]) {
    await router.push(path)
    assert.equal(router.currentRoute.value.path, destination)
    const html = await renderShell()
    assert.match(html, /<header/)
    assert.doesNotMatch(html, /Завантажуємо планер/)
    assert.deepEqual([...html.matchAll(/<h1[^>]*>([^<]*)<\/h1>/g)].map(match => match[1]), [heading])
    assert.ok(html.includes(content), `Missing expected content for ${path}`)
  }
})
