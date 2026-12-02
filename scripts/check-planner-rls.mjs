import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseEnv } from 'node:util'
import { createClient } from '@supabase/supabase-js'

const emailA = 'lighthollow.is+testv1@gmail.com'
const emailB = 'lighthollow.is@gmail.com'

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
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  check(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:'),
    'Для віддаленого входу до Supabase потрібен HTTPS.')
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
  const config = readConfig()
  const a = await signIn(config, emailA, 'А')
  const b = await signIn(config, emailB, 'Б')
  check(a.owner !== b.owner, 'Потрібні два різні тестові акаунти.')

  const cleanup = []
  const track = (account, table) => {
    const record = { account, table, id: randomUUID(), inserted: false }
    cleanup.push(record)
    return record
  }

  let interrupted = false
  const interrupt = () => { interrupted = true }
  const checkInterrupted = () => check(!interrupted, 'Перевірку перервано.')
  process.on('SIGINT', interrupt)

  async function insert(record, fields) {
    checkInterrupted()
    const { error } = await record.account.api.from(record.table).insert({
      id: record.id, user_id: record.account.owner, ...fields,
    })
    record.inserted = !error
    checkInterrupted()
    return error
  }

  try {
    const taskA = track(a, 'tasks')
    const taskErrorA = await insert(taskA, { title: `RLS smoke test A ${taskA.id}`, kind: 'once' })
    check(!taskErrorA, `А: не вдалося створити завдання${codeSuffix(taskErrorA)}.`)

    const occurrence = track(a, 'task_occurrences')
    const occurrenceError = await insert(occurrence, { task_id: taskA.id })
    check(!occurrenceError, `А: не вдалося створити запис без дат${codeSuffix(occurrenceError)}.`)

    const ownTask = await a.api.from('tasks').select('id, user_id, kind').eq('id', taskA.id).single()
    check(!ownTask.error && ownTask.data?.id === taskA.id && ownTask.data.user_id === a.owner &&
      ownTask.data.kind === 'once', `А: не вдалося прочитати власне завдання${codeSuffix(ownTask.error)}.`)
    const ownOccurrence = await a.api.from('task_occurrences')
      .select('id, user_id, task_id, original_day, planned_day, planned_time').eq('id', occurrence.id).single()
    const row = ownOccurrence.data
    check(!ownOccurrence.error && row?.id === occurrence.id && row.user_id === a.owner &&
      row.task_id === taskA.id && row.original_day === null && row.planned_day === null &&
      row.planned_time === null, `А: не вдалося підтвердити запис без дат${codeSuffix(ownOccurrence.error)}.`)
    console.log('PASS: А створив і прочитав разове завдання та пов’язаний запис без дат.')

    checkInterrupted()
    const hidden = await b.api.from('tasks').select('id').eq('id', taskA.id)
    check(!hidden.error && hidden.data?.length === 0,
      `Б: очікувався порожній результат без помилки API${codeSuffix(hidden.error)}.`)
    console.log('PASS: Б не бачить завдання А за відомим ID.')

    const taskB = track(b, 'tasks')
    const taskErrorB = await insert(taskB, { title: `RLS smoke test B ${taskB.id}`, kind: 'once' })
    check(!taskErrorB, `Б: не вдалося створити власне завдання${codeSuffix(taskErrorB)}.`)
    const result = { task_kind: 'once', result_amount: 1, logical_day: new Date().toISOString().slice(0, 10) }
    const ownExecution = track(b, 'task_executions')
    const ownError = await insert(ownExecution, { ...result, task_id: taskB.id })
    check(!ownError, `Б: не вдалося записати виконання для власного завдання${codeSuffix(ownError)}.`)
    console.log('PASS: Б створив власне завдання й записав виконання.')

    const foreignExecution = track(b, 'task_executions')
    const foreignError = await insert(foreignExecution, { ...result, task_id: taskA.id })
    check(foreignError?.code === '23503',
      `Б: для чужого завдання очікувався код 23503${codeSuffix(foreignError)}.`)
    console.log('PASS: база відхилила виконання для чужого завдання з кодом 23503.')
  } finally {
    const failures = []
    try {
      for (const { account, table, id, inserted } of cleanup.reverse()) {
        try {
          const { data, error } = await account.api.from(table).delete()
            .eq('id', id).eq('user_id', account.owner).select('id')
          if (error || (inserted && (data?.length !== 1 || data[0].id !== id))) {
            failures.push(`${table}/${id}`)
          }
        } catch {
          failures.push(`${table}/${id}`)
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
