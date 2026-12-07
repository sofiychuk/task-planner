import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseEnv } from 'node:util'
import { createClient } from '@supabase/supabase-js'

const emailA = process.env.PLANNER_TEST_EMAIL_A
const emailB = process.env.PLANNER_TEST_EMAIL_B

class CheckError extends Error {}

function check(condition, message) {
  if (!condition) throw new CheckError(message)
}

function codeSuffix(error) {
  const code = error?.code
  return typeof code === 'string' && /^(?:[A-Z0-9]{5}|PGRST\d{3})$/.test(code)
    ? ` (код ${code})`
    : ''
}

function isPublicKey(key) {
  if (!key) return false
  if (key.startsWith('sb_publishable_')) return true
  try {
    const parts = key.split('.')
    return parts.length === 3 &&
      JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role === 'anon'
  } catch {
    return false
  }
}

function readConfig() {
  let config
  try {
    config = parseEnv(readFileSync(new URL('../.env.local', import.meta.url), 'utf8'))
  } catch {
    throw new CheckError('Не вдалося прочитати .env.local.')
  }

  const { VITE_SUPABASE_URL: url, VITE_SUPABASE_PUBLISHABLE_KEY: key } = config
  check(url && isPublicKey(key), 'У .env.local потрібні URL Supabase і публічний ключ (publishable або anon).')
  let endpoint
  try {
    endpoint = new URL(url)
  } catch {
    throw new CheckError('Некоректний VITE_SUPABASE_URL у .env.local.')
  }
  const local = ['127.0.0.1', '[::1]'].includes(endpoint.hostname)
  check(local && ['http:', 'https:'].includes(endpoint.protocol),
    'Цей сценарій дозволено запускати лише на ізольованій локальній Supabase (127.0.0.1 або [::1]).')
  return { url, key }
}

async function readPassword(email) {
  const silent = new Writable({
    write(_chunk, _encoding, callback) { callback() },
  })
  const rl = createInterface({
    input: process.stdin, output: silent, terminal: true, historySize: 0,
  })
  process.stdout.write(`Пароль для ${email} (ввід приховано): `)
  try {
    const password = await new Promise((resolve, reject) => {
      const cancel = () => reject(new CheckError('Вхід скасовано.'))
      rl.once('SIGINT', cancel)
      rl.once('close', cancel)
      rl.question('', resolve)
    })
    check(password.length > 0, 'Пароль не може бути порожнім.')
    return password
  } finally {
    rl.close()
    process.stdout.write('\n')
  }
}

async function signIn({ url, key }, email, label) {
  const api = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch(input, init) {
        const timeout = AbortSignal.timeout(20_000)
        const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
        return fetch(input, { ...init, signal })
      },
    },
  })
  const { data, error } = await api.auth.signInWithPassword({
    email, password: await readPassword(email),
  })
  check(!error && data?.session && data?.user?.id, `${label}: не вдалося увійти${codeSuffix(error)}.`)
  return { api, owner: data.user.id }
}

async function run() {
  check(process.stdin.isTTY && process.stdout.isTTY,
    'Запустіть сценарій в інтерактивному терміналі WebStorm без перенаправлення вводу або виводу.')
  check(emailA && emailB && emailA !== emailB,
    'Задайте PLANNER_TEST_EMAIL_A та PLANNER_TEST_EMAIL_B для двох локальних тестових акаунтів.')
  const config = readConfig()
  const a = await signIn(config, emailA, 'А')
  const b = await signIn(config, emailB, 'Б')
  check(a.owner !== b.owner, 'Потрібні два різні тестові акаунти.')

  const cleanup = []
  const track = account => {
    const record = { account, id: randomUUID() }
    cleanup.push(record)
    return record
  }

  let interrupted = false
  const interrupt = () => { interrupted = true }
  const checkInterrupted = () => check(!interrupted, 'Перевірку перервано.')
  process.on('SIGINT', interrupt)

  const load = account => account.api.rpc('planner_load', { p_account: account.owner })
  const mutate = (account, action, id, fields = {}) => account.api.rpc('planner_mutate', {
    p_account: account.owner, p_action: action, p_task_id: id, ...fields,
  })

  async function create(record, title) {
    checkInterrupted()
    const { data, error } = await mutate(record.account, 'create', record.id, { p_title: title })
    checkInterrupted()
    check(!error && data === 'applied', `Не вдалося створити тестове завдання${codeSuffix(error)}.`)
  }

  try {
    const taskA = track(a)
    await create(taskA, `RLS smoke test A ${taskA.id}`)
    const own = await load(a)
    const item = own.data?.items.find(row => row.id === taskA.id)
    check(!own.error && item?.user_id === a.owner && item.kind === 'once' &&
      item.occurrence?.task_id === taskA.id && item.occurrence.planned_day === null &&
      item.occurrence.original_day === null && item.snapshot_compatible === true &&
      /^\d{4}-\d{2}-\d{2}$/.test(own.data.logical_day),
    `А: не вдалося прочитати власне завдання без дати${codeSuffix(own.error)}.`)
    console.log('PASS: А створив і прочитав разове завдання та пов’язаний запис без дат.')

    checkInterrupted()
    const hidden = await b.api.from('tasks').select('id').eq('id', taskA.id)
    check(!hidden.error && hidden.data?.length === 0,
      `Б: очікувався порожній результат без помилки API${codeSuffix(hidden.error)}.`)
    console.log('PASS: Б не бачить завдання А за відомим ID.')

    const taskB = track(b)
    await create(taskB, `RLS smoke test B ${taskB.id}`)
    const result = { p_version: '0', p_execution_id: randomUUID() }
    const ownExecution = await mutate(b, 'complete', taskB.id, result)
    check(!ownExecution.error && ownExecution.data === 'applied',
      `Б: не вдалося записати виконання для власного завдання${codeSuffix(ownExecution.error)}.`)
    console.log('PASS: Б створив власне завдання й записав виконання.')

    const foreignExecution = await mutate(b, 'complete', taskA.id, { ...result, p_execution_id: randomUUID() })
    check(!foreignExecution.error && foreignExecution.data === 'unavailable',
      `Б: чужий ID має бути недоступний${codeSuffix(foreignExecution.error)}.`)
    console.log('PASS: RPC відхилив виконання для чужого завдання.')

    const wrongAccount = await b.api.rpc('planner_mutate', {
      p_account: a.owner, p_action: 'resume_create', p_task_id: taskA.id, p_version: '0',
    })
    check(!wrongAccount.error && wrongAccount.data === 'unavailable',
      `Б: RPC має відхилити розбіжність акаунта${codeSuffix(wrongAccount.error)}.`)
    const archive = await mutate(b, 'archive', taskB.id, { p_version: '1' })
    check(!archive.error && archive.data === 'applied', `Б: не вдалося архівувати завдання${codeSuffix(archive.error)}.`)
    const replay = await mutate(b, 'complete', taskB.id, result)
    check(!replay.error && replay.data === 'unchanged',
      `Б: повтор виконання в архіві має бути без змін${codeSuffix(replay.error)}.`)
    console.log('PASS: розбіжність акаунтів відхилена, повтор виконання розпізнано після архівації.')
  } finally {
    const failures = []
    try {
      for (const { account, id } of cleanup.reverse()) {
        try {
          const current = await load(account)
          if (current.error || !current.data) throw new CheckError('Не вдалося перечитати фікстуру.')
          const item = current.data.items.find(row => row.id === id)
          if (item) {
            const result = await mutate(account, 'delete', id, { p_version: item.planner_version })
            if (result.error || result.data !== 'applied') failures.push(id)
          }
        } catch {
          failures.push(id)
        }
      }
    } finally {
      process.off('SIGINT', interrupt)
    }
    check(failures.length === 0, `Не підтверджено очищення тестових записів: ${failures.join(', ')}.`)
    if (cleanup.length) console.log('PASS: очищення виконано лише за тестовими ID цього запуску.')
  }
  checkInterrupted()
}

run().catch((error) => {
  console.error(error instanceof CheckError ? error.message : 'Неочікувана помилка перевірки.')
  process.exitCode = 1
})
