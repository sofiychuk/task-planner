import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'

const tables = ['tasks', 'task_occurrences', 'task_executions']
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const calendarDay = /^\d{4}-\d{2}-\d{2}$/
const authOptions = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }

class CheckError extends Error {}
export function check(condition, message) {
  if (!condition) throw new CheckError(message)
}

function claims(token) {
  if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export function readConfig(args, env) {
  const ref = args[1]
  check(args.length === 2 && args[0] === '--project-ref' && /^[a-z0-9]{20}$/.test(ref),
    'Вкажіть --project-ref з 20-символьним ref хмарного dev-проєкту.')
  const url = `https://${ref}.supabase.co`
  check(env.PLANNER_CLOUD_URL === url || env.PLANNER_CLOUD_URL === `${url}/`,
    'PLANNER_CLOUD_URL має точно відповідати стандартному HTTPS URL вказаного проєкту.')
  const key = env.PLANNER_CLOUD_PUBLISHABLE_KEY
  check(key && (/^sb_publishable_[\w-]+$/.test(key) || claims(key)?.role === 'anon'),
    'PLANNER_CLOUD_PUBLISHABLE_KEY має бути ключем publishable або legacy anon.')
  const emails = [env.PLANNER_TEST_EMAIL_A, env.PLANNER_TEST_EMAIL_B].map(value => value?.trim())
  check(emails.every(email => email && /^[^\s@]+@[^\s@]+$/.test(email)) &&
    emails[0].toLowerCase() !== emails[1].toLowerCase(), 'Потрібні email двох різних тестових акаунтів.')
  return { ref, url, key, emails }
}

export function projectFetch(origin, fetchImpl = globalThis.fetch) {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    check(url.origin === origin && !url.username && !url.password &&
      (url.pathname.startsWith('/rest/v1/') || url.pathname === '/auth/v1/token'),
    'Заблоковано запит поза дозволеним API підтвердженого проєкту.')
    const timeout = AbortSignal.timeout(12_000)
    const original = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    return fetchImpl(input, {
      ...init, redirect: 'error', signal: original ? AbortSignal.any([original, timeout]) : timeout,
    })
  }
}

function diagnostic(result) {
  const status = Number.isInteger(result?.status) && result.status >= 0 && result.status <= 599
    ? ` HTTP ${result.status}` : ''
  const code = result?.error?.code
  return status + (typeof code === 'string' && /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(code) ? ` код ${code}` : '')
}

export function ok(result, label) {
  check(!result.error && result.status >= 200 && result.status < 300,
    `${label}: очікувався успішний запит.${diagnostic(result)}`)
  return result.data
}

export function denied(result, label, statuses) {
  check(result.error?.code === '42501' && statuses.includes(result.status),
    `${label}: не підтверджено відмову 42501; можливий несанкціонований доступ.${diagnostic(result)}`)
}

function prompt(question, hidden = false, signal) {
  const silent = hidden ? new Writable({ write(_chunk, _encoding, done) { done() } }) : null
  const rl = createInterface({
    input: process.stdin, output: silent ?? process.stdout, terminal: true, historySize: 0,
  })
  if (hidden) process.stdout.write(question)
  let cancel
  return new Promise((resolve, reject) => {
    cancel = () => reject(new CheckError('Інтерактивний ввід скасовано.'))
    rl.once('SIGINT', cancel)
    rl.once('close', cancel)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    else rl.question(hidden ? '' : question, resolve)
  }).finally(() => {
    signal?.removeEventListener('abort', cancel)
    rl.close()
    if (hidden) process.stdout.write('\n')
  })
}

const mutate = (client, account, action, id, fields) => client.rpc('planner_mutate', {
  p_account: account, p_action: action, p_task_id: id, ...fields,
})
const load = (client, account) => client.rpc('planner_load', { p_account: account })
const dayAt = (client, instant, zone, boundary) => client.rpc('planner_logical_day', {
  p_instant: instant, p_zone: zone, p_boundary: boundary,
})
const byTask = (query, table, id) => query.eq(table === 'tasks' ? 'id' : 'task_id', id)
const directRead = (client, table, id) => byTask(client.from(table).select('*'), table, id).order('id')

async function authenticate(config, fetch, account, signal) {
  // The Auth client is ephemeral. The data client gets only the access JWT,
  // never a refresh token or a shared session store.
  const auth = createClient(config.url, config.key, { auth: authOptions, global: { fetch } }).auth
  const { data, error } = await auth.signInWithPassword({
    email: account.email, password: await prompt(`Пароль ${account.label} (приховано): `, true, signal),
  })
  const owner = data?.user?.id
  const token = data?.session?.access_token
  const jwt = claims(token)
  check(!error && uuid.test(owner) && jwt?.role === 'authenticated' && jwt.sub === owner,
    `${account.label}: не вдалося отримати звичайну користувацьку сесію.${diagnostic({ status: error?.status })}`)
  check(!account.owner || account.owner === owner, `${account.label}: повторний вхід повернув іншого власника.`)
  account.owner = owner
  account.api = createClient(config.url, config.key, { global: { fetch }, accessToken: async () => token })
}

export function createRun(accounts, anon, { signal, report, renew }) {
  const runId = randomUUID()
  const records = []
  const pass = label => report(`PASS: ${label}`)
  const track = (owner, label) => {
    const id = randomUUID()
    const title = `Planner cloud RLS ${runId} ${label} ${id}`
    const record = { id, owner, title, uncertain: false }
    records.push(record)
    report(`FIXTURE: ${label} UUID=${id}`)
    return record
  }

  async function request(query, { record, cleanup = false } = {}) {
    if (!cleanup) check(!signal.aborted, 'Перевірку перервано.')
    if (record) record.touched = true
    try {
      // Do not retry mutations with an ambiguous outcome. Reconcile them in cleanup.
      const result = await query.retry(false)
      if (record && (!result.status || [408, 429].includes(result.status) || result.status >= 500)) {
        record.uncertain = true
      }
      if (!cleanup) check(!signal.aborted, 'Перевірку перервано.')
      return result
    } catch (error) {
      if (record) record.uncertain = true
      throw error
    }
  }

  async function rows(account, table, record, cleanup = false) {
    const label = `${account.label}: SELECT ${table}`
    const result = await request(directRead(account.api, table, record.id), { cleanup })
    if (cleanup && result.status === 401) throw new SessionExpired(account)
    const data = ok(result, label)
    check(Array.isArray(data), `${label}: неочікуваний формат відповіді.`)
    return data
  }

  async function snapshot(account, record, cleanup = false) {
    const state = {}
    for (const table of tables) state[table] = await rows(account, table, record, cleanup)
    return state
  }

  function absent(state) {
    return tables.every(table => state[table].length === 0)
  }

  async function ensureUnused(record) {
    for (const viewer of accounts) {
      check(absent(await snapshot(viewer, record)), 'UUID фікстури вже зайнятий; запис скасовано.')
    }
  }

  async function item(account, record, cleanup = false) {
    const result = await request(load(account.api, account.owner), { cleanup })
    if (cleanup && result.status === 401) throw new SessionExpired(account)
    const data = ok(result, `${account.label}: planner_load`)
    check(Array.isArray(data?.items) && calendarDay.test(data.logical_day), 'planner_load: неочікуваний формат.')
    // Never retain or log the other rows returned by the load RPC.
    return { task: data.items.find(row => row.id === record.id), day: data.logical_day }
  }

  function owned(state, record) {
    const [task] = state.tasks
    check(state.tasks.length === 1 && task.id === record.id && task.user_id === record.owner.owner &&
      task.title.startsWith(record.title) && task.kind === 'once' && task.metric === 'binary' &&
      state.task_occurrences.length === 1 && state.task_executions.length <= 1 &&
      [...state.task_occurrences, ...state.task_executions].every(row =>
        row.task_id === record.id && row.user_id === record.owner.owner),
    `${record.owner.label}: відсутня або некоректна власна фікстура.`)
    const occurrence = state.task_occurrences[0]
    check(state.task_executions.every(row => row.occurrence_id === occurrence.id),
      `${record.owner.label}: execution не прив’язаний до occurrence.`)
    return state
  }

  async function version(record) {
    const { task } = await item(record.owner, record)
    check(task?.user_id === record.owner.owner && task.title.startsWith(record.title) &&
      typeof task.planner_version === 'string' && /^\d+$/.test(task.planner_version),
    `${record.owner.label}: не підтверджено власника, маркер або версію фікстури.`)
    return task.planner_version
  }

  async function expectRpc(client, account, action, record, fields, expected, label) {
    const result = await request(mutate(client, account, action, record.id, fields), { record })
    check(ok(result, label) === expected, `${label}: очікувався результат ${expected}, сценарій зупинено.`)
  }

  async function ownWrite(record, action, fields = {}) {
    const before = action === 'create' ? null : await version(record)
    await expectRpc(record.owner.api, record.owner.owner, action, record, {
      ...(before === null ? {} : { p_version: before }), ...fields,
    }, 'applied', `${record.owner.label}: власний ${action}`)
    if (action !== 'delete') {
      const expected = before === null ? '0' : (BigInt(before) + 1n).toString()
      check(await version(record) === expected, `${record.owner.label}: неочікувана версія після ${action}.`)
    }
  }

  async function unchanged(record, before) {
    check(isDeepStrictEqual(await snapshot(record.owner, record), before),
      `${record.owner.label}: дані фікстури змінилися після негативної перевірки.`)
  }

  async function directDenials(record, state, day) {
    const { api, owner, label } = record.owner
    const insertTask = track(record.owner, `${label}-direct-insert`)
    await ensureUnused(insertTask)
    const occurrence = state.task_occurrences[0]
    const execution = state.task_executions[0]
    const inserts = {
      tasks: { id: insertTask.id, user_id: owner, title: insertTask.title },
      task_occurrences: { id: randomUUID(), user_id: owner, task_id: record.id, planned_day: day },
      task_executions: {
        id: randomUUID(), user_id: owner, task_id: record.id, occurrence_id: occurrence.id,
        metric: 'binary', result_amount: 0, logical_day: day,
      },
    }
    const changes = {
      tasks: { title: `${record.title} direct update` },
      task_occurrences: { planned_day: day },
      task_executions: { result_amount: 0 },
    }
    const ids = { tasks: record.id, task_occurrences: occurrence.id, task_executions: execution.id }
    for (const table of tables) {
      const insertTarget = table === 'tasks' ? insertTask : record
      denied(await request(api.from(table).insert(inserts[table]), { record: insertTarget }),
        `${label}: прямий INSERT ${table}`, [403])
      for (const [verb, query] of [['UPDATE', api.from(table).update(changes[table])],
        ['DELETE', api.from(table).delete()]]) {
        const scoped = byTask(query.eq('id', ids[table]).eq('user_id', owner), table, record.id)
        denied(await request(scoped, { record }), `${label}: прямий ${verb} ${table}`, [403])
      }
    }
    denied(await request(api.from('planner_creation_receipts').select('task_id').eq('task_id', record.id)),
      `${label}: SELECT creation receipt`, [403])
    for (const account of accounts) {
      check(absent(await snapshot(account, insertTask)), `${label}: з’явилася пряма INSERT-фікстура.`)
    }
    await unchanged(record, state)
    pass(`${label}: прямий INSERT/UPDATE/DELETE захищених таблиць і читання receipt заборонено`)
  }

  async function exercise(record, peer) {
    const account = record.owner
    const pair = `${peer.label} → ${account.label}`
    const { task, day } = await item(account, record)
    let state = owned(await snapshot(account, record), record)
    check(task?.id === record.id && task.user_id === account.owner && task.title === record.title &&
      task.occurrence?.id === state.task_occurrences[0].id &&
      task.snapshot_compatible === true && state.task_occurrences[0].planned_day === null,
    `${account.label}: не підтверджено створення й читання через Planner RPC.`)

    async function foreign(action, fields, expected = 'unavailable') {
      const p_version = await version(record)
      await expectRpc(peer.api, peer.owner, action, record, { p_version, ...fields }, expected, `${pair}: ${action}`)
    }
    const title = `${record.title} renamed`
    await foreign('rename', { p_title: title })
    await foreign('assign', { p_day: day })
    await foreign('complete', { p_execution_id: randomUUID() })
    await foreign('archive')
    await foreign('delete')
    await foreign('repair', { p_day: day })
    await foreign('resume_create', {}, 'draft_missing')
    await foreign('create', { p_title: `${record.title} foreign replay` }, 'creation_consumed')
    await unchanged(record, state)
    pass(`${pair}: активна фікстура недоступна через RPC; дані незмінні`)

    await ownWrite(record, 'rename', { p_title: title })
    state = owned(await snapshot(account, record), record)
    check(state.tasks[0].title === title, `${account.label}: назву не змінено.`)
    await ownWrite(record, 'assign', { p_day: day })
    state = owned(await snapshot(account, record), record)
    check(state.task_occurrences[0].planned_day === day && state.task_occurrences[0].original_day === day,
      `${account.label}: дату не призначено.`)
    // Clear planning before completing: the run can cross a logical-day boundary.
    await ownWrite(record, 'assign', { p_day: null })
    state = owned(await snapshot(account, record), record)
    check(state.task_occurrences[0].planned_day === null && state.task_occurrences[0].original_day === day,
      `${account.label}: дату не скинуто або втрачено першу дату.`)
    const execution = randomUUID()
    await ownWrite(record, 'complete', { p_execution_id: execution })
    state = owned(await snapshot(account, record), record)
    check(state.task_executions[0]?.id === execution && state.task_executions[0].result_amount === 1 &&
      calendarDay.test(state.task_executions[0].logical_day), `${account.label}: execution не підтверджено.`)

    for (const table of tables) {
      check((await rows(peer, table, record)).length === 0, `${pair}: розкрито чужі рядки ${table}.`)
      const other = await request(peer.api.from(table).select('id').eq('id', state[table][0].id))
      const data = ok(other, `${pair}: SELECT ${table} за ID рядка`)
      check(Array.isArray(data) && data.length === 0, `${pair}: розкрито чужий ${table} за ID рядка.`)
    }
    check(!(await item(peer, record)).task, `${pair}: planner_load розкрив чужу фікстуру.`)
    await foreign('undo', { p_execution_id: execution })
    await unchanged(record, state)
    pass(`${pair}: прямі SELECT і planner_load не показують чужі рядки, undo відхилено`)

    const wrongLoad = await request(load(peer.api, account.owner))
    check(ok(wrongLoad, `${pair}: підміна p_account для load`) === null, `${pair}: підміна p_account розкрила дані.`)
    await expectRpc(peer.api, account.owner, 'rename', record, {
      p_version: await version(record), p_title: `${record.title} spoof rename`,
    }, 'unavailable', `${pair}: підміна p_account для rename`)
    const spoof = track(account, `${account.label}-spoof-create`)
    await ensureUnused(spoof)
    await expectRpc(peer.api, account.owner, 'create', spoof, { p_title: spoof.title },
      'unavailable', `${pair}: підміна p_account для create`)
    for (const viewer of accounts) {
      check(absent(await snapshot(viewer, spoof)), `${pair}: підміна p_account створила рядок.`)
    }
    await unchanged(record, state)
    pass(`${pair}: підміна p_account відхилена без змін`)

    await directDenials(record, state, day)
    await ownWrite(record, 'archive')
    const archived = owned(await snapshot(account, record), record)
    check(archived.tasks[0].archived_at && isDeepStrictEqual(archived.task_executions, state.task_executions),
      `${account.label}: архів або збереження execution не підтверджено.`)
    await foreign('restore')
    await foreign('delete')
    await unchanged(record, archived)
    pass(`${pair}: чужі restore і delete в архіві відхилено без змін`)
    await ownWrite(record, 'restore')
    const restored = owned(await snapshot(account, record), record)
    check(restored.tasks[0].archived_at === null && isDeepStrictEqual(restored.task_executions, state.task_executions),
      `${account.label}: відновлення або збереження execution не підтверджено.`)
    await ownWrite(record, 'undo', { p_execution_id: execution })
    check(owned(await snapshot(account, record), record).task_executions.length === 0,
      `${account.label}: execution залишився після undo.`)
    const finalExecution = randomUUID()
    await ownWrite(record, 'complete', { p_execution_id: finalExecution })
    check(owned(await snapshot(account, record), record).task_executions[0]?.id === finalExecution,
      `${account.label}: немає execution для перевірки каскаду.`)
    await ownWrite(record, 'delete')
    await expectRpc(account.api, account.owner, 'create', record, { p_title: record.title },
      'creation_consumed', `${account.label}: повтор створення після видалення`)
    check(absent(await snapshot(account, record)) && !(await item(account, record)).task,
      `${account.label}: після delete або повтору create залишилися рядки.`)
    pass(`${account.label}: власні дії, каскадне видалення та незворотність використання UUID`)
  }

  async function anonymous(record) {
    const account = record.owner
    const state = owned(await snapshot(account, record), record)
    const p_version = await version(record)
    const dayArgs = ['2030-01-02T12:00:00Z', 'UTC', '00:00']
    check(ok(await request(dayAt(account.api, ...dayArgs)), 'Власний planner_logical_day') === '2030-01-02',
      'Не підтверджено доступність planner_logical_day для authenticated.')
    denied(await request(load(anon, account.owner)), 'Anon: planner_load', [401, 403])
    denied(await request(dayAt(anon, ...dayArgs)), 'Anon: planner_logical_day', [401, 403])
    denied(await request(mutate(anon, account.owner, 'rename', record.id, {
      p_version, p_title: `${record.title} anon rename`,
    }), { record }), 'Anon: planner_mutate', [401, 403])
    await unchanged(record, state)
    pass('Anon: усі три RPC недоступні на рівні прав, фікстура незмінна')
  }

  async function verify() {
    report(`RUN: ${runId}`)
    const fixtures = accounts.map(account => track(account, account.label))
    for (const record of fixtures) {
      await ensureUnused(record)
      await ownWrite(record, 'create', { p_title: record.title })
    }
    await anonymous(fixtures[0])
    for (const [i, record] of fixtures.entries()) await exercise(record, accounts[1 - i])
  }

  const renewed = new Set()
  async function withRenewal(operation) {
    for (;;) {
      try {
        return await operation()
      } catch (error) {
        if (!(error instanceof SessionExpired) || renewed.has(error.account) || !renew) throw error
        renewed.add(error.account)
        await renew(error.account)
      }
    }
  }

  async function cleanupRecord(record) {
    if (!record.touched) return
    const reconcile = async () => {
      for (const account of [record.owner, ...accounts.filter(a => a !== record.owner)]) {
        await withRenewal(async () => {
          const [task, ...rest] = await rows(account, 'tasks', record, true)
          if (!task || task.user_id !== account.owner) return
          // A leaked foreign row does not authorize deletion through this client.
          check(rest.length === 0 && task.id === record.id && task.title.startsWith(record.title) &&
            task.kind === 'once' && task.metric === 'binary', 'Cleanup: маркер фікстури не підтверджено.')
          const current = (await item(account, record, true)).task
          check(current?.id === record.id && current.user_id === account.owner && current.title === task.title &&
            typeof current.planner_version === 'string' && /^\d+$/.test(current.planner_version),
          'Cleanup: власника, маркер або актуальну версію не підтверджено.')
          const result = await request(mutate(account.api, account.owner, 'delete', record.id, {
            p_version: current.planner_version,
          }), { record, cleanup: true })
          if (result.status === 401) throw new SessionExpired(account)
          // The final reads, not the delete response alone, confirm cleanup.
        })
      }
      for (const account of accounts) {
        if (!await withRenewal(async () => absent(await snapshot(account, record, true)))) return false
      }
      return true
    }
    // Even an empty read can race a timed-out write still executing at the server.
    // Recheck uncertain UUIDs over a bounded interval; a client cannot prove quiescence.
    for (const wait of [0, 500, 1500, 3000]) {
      if (wait) await delay(wait)
      const empty = await reconcile()
      if (empty && (!record.uncertain || wait === 3000)) {
        if (record.uncertain) report(`CLEANUP WARN: UUID=${record.id} відсутній після повторних читань; був непідтверджений запис.`)
        return
      }
    }
    throw new CheckError('Cleanup: залишкові рядки.')
  }

  async function cleanup() {
    const remaining = []
    for (const record of [...records].reverse()) {
      try {
        await cleanupRecord(record)
      } catch {
        remaining.push(record.id)
      }
    }
    if (remaining.length > 0) {
      report(`CLEANUP FAIL: не підтверджено відсутність рядків за UUID ${remaining.join(', ')}`)
      return false
    }
    report('CLEANUP PASS: тестових завдань, occurrences та executions не знайдено; receipts не видаляються.')
    return true
  }

  return { verify, cleanup }
}

class SessionExpired extends Error {
  constructor(account) {
    super()
    this.account = account
  }
}

export async function runCloudCli(createRunner, notice) {
  const config = readConfig(process.argv.slice(2), process.env)
  check(process.stdin.isTTY && process.stdout.isTTY, 'Потрібен інтерактивний термінал без перенаправлення.')
  const interrupt = new AbortController()
  const stop = () => interrupt.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    console.log(`TARGET: ${config.url} (лише dev, лише виділені тестові акаунти)`)
    if (notice) console.log(notice)
    const answer = await prompt(`Для підтвердження введіть project ref ${config.ref}: `, false, interrupt.signal)
    check(answer === config.ref && !interrupt.signal.aborted, 'Проєкт не підтверджено. Запитів не виконано.')
    const fetch = projectFetch(config.url)
    const accounts = config.emails.map((email, i) => ({ email, label: i === 0 ? 'A' : 'B' }))
    for (const account of accounts) await authenticate(config, fetch, account, interrupt.signal)
    check(accounts[0].owner !== accounts[1].owner, 'Auth повернув одного власника для двох акаунтів.')
    console.log('PASS: дві незалежні сесії Supabase Auth')
    const anon = createClient(config.url, config.key, { accessToken: async () => null, global: { fetch } })
    const runner = createRunner(accounts, anon, {
      signal: interrupt.signal,
      report: line => console.log(line),
      renew: async account => {
        console.log(`CLEANUP: ${account.label} потрібен повторний вхід.`)
        await authenticate(config, fetch, account)
      },
    })
    let passed = false
    let cleaned = false
    try {
      await runner.verify()
      passed = true
    } catch (error) {
      printFailure(error)
    } finally {
      cleaned = await runner.cleanup()
    }
    const success = passed && cleaned && !interrupt.signal.aborted
    console.log(success ? 'RESULT: PASS' : 'RESULT: FAIL')
    if (!success) process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

export function printFailure(error) {
  console.error(`FAIL: ${error instanceof CheckError ? error.message : 'Неочікувана помилка перевірки.'}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCloudCli(createRun).catch(error => {
    printFailure(error)
    console.error('RESULT: FAIL')
    process.exitCode = 1
  })
}
