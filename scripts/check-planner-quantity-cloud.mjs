import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { check, denied, ok, printFailure, runCloudCli } from './check-planner-cloud-rls.mjs'

const loadV2 = 'planner_load_v2'
const mutateV2 = 'planner_mutate_v2'
const historyRpc = 'planner_quantity_history'
const modeRpc = 'planner_set_quantity_history_mode'
const preferences = 'planner_quantity_preferences'
const overrides = 'planner_quantity_goal_overrides'
const taskTables = ['tasks', 'task_occurrences', 'task_executions', overrides]
const privateTables = ['planner_creation_receipts', 'planner_execution_receipts', 'planner_quantity_requests']
const revision = value => typeof value === 'string' && /^\d+$/.test(value)
const next = value => String(BigInt(value) + 1n)
const dayPattern = /^\d{4}-\d{2}-\d{2}$/
const config = { metric: 'count', unit_label: 'сторінки', step: '0.0001', target_min: '0.1', target_max: '0.2' }
const bounds = (target_min, target_max) => ({ target_min, target_max })
const taskKey = table => table === 'tasks' ? 'id' : 'task_id'
const stepDay = (date, amount) => {
  const utc = new Date(`${date}T00:00:00Z`)
  utc.setUTCDate(utc.getUTCDate() + amount)
  return utc.toISOString().slice(0, 10)
}
const same = (actual, expected, label) => check(isDeepStrictEqual(actual, expected), label)
const historyArgs = (p_account, p_task_id, p_version, p_offset = 0, p_execution_id = null) =>
  ({ p_account, p_task_id, p_version, p_offset, p_execution_id })
const modeArgs = (p_account, p_mode, p_version) => ({ p_account, p_mode, p_version })

class SessionExpired extends Error {
  constructor(account) {
    super()
    this.account = account
  }
}

export function createQuantityRun(accounts, anon, { signal, report, renew }) {
  const runId = randomUUID()
  const tracked = []
  const modeChanges = new Map()
  const renewed = new Set()
  const pass = label => report(`PASS: ${label}`)

  function track(owner, label) {
    const id = randomUUID()
    const title = `Planner Quantity cloud ${runId} ${label} ${id}`
    const record = { id, owner, title, titles: new Set([title]), touched: false, uncertain: false }
    tracked.push(record)
    report(`FIXTURE: ${label} UUID=${id}`)
    return record
  }

  async function send(query, { record, cleanupAccount, onUncertain } = {}) {
    if (!cleanupAccount) check(!signal.aborted, 'Перевірку перервано.')
    if (record) record.touched = true
    const uncertain = () => {
      if (record) record.uncertain = true
      onUncertain?.()
    }
    let result
    try {
      result = await query.retry(false)
    } catch (error) {
      uncertain()
      throw error
    }
    if (!result.status || [408, 429].includes(result.status) || result.status >= 500) uncertain()
    if (cleanupAccount && result.status === 401) throw new SessionExpired(cleanupAccount)
    return result
  }

  const rpc = (account, name, params, options) =>
    send(account.api.rpc(name, params), options)
  const read = async (account, name, params, cleanup = false) =>
    ok(await rpc(account, name, params, cleanup ? { cleanupAccount: account } : undefined), `${account.label}: ${name}`)
  const load = (account, cleanup = false, legacy = false) =>
    read(account, legacy ? 'planner_load' : loadV2, { p_account: account.owner }, cleanup)
  async function doc(account, cleanup = false, legacy = false) {
    const data = await load(account, cleanup, legacy)
    check(Array.isArray(data?.items) && dayPattern.test(data.logical_day), `${account.label}: неочікуваний формат load.`)
    return data
  }
  const find = async (account, record, cleanup = false, legacy = false) =>
    (await doc(account, cleanup, legacy)).items.find(item => item.id === record.id)
  function owned(row, account, record) {
    return row?.id === record.id && row.user_id === account.owner &&
      record.titles.has(row.title) && row.kind === 'once' && ['count', 'binary'].includes(row.metric)
  }
  async function item(record) {
    const row = await find(record.owner, record)
    check(owned(row, record.owner, record) && revision(row.planner_version),
      `${record.owner.label}: власника, маркер або версію Quantity-фікстури не підтверджено.`)
    return row
  }
  const command = (account, record, p_action, p_version, p_payload = {}, {
    p_account = account.owner, p_request_id = randomUUID(), cleanup = false,
  } = {}) => rpc(account, mutateV2, { p_account, p_task_id: record.id, p_action, p_version, p_payload, p_request_id },
    { record, cleanupAccount: cleanup ? account : undefined })
  async function expectCommand(account, record, action, version, payload, expected, options) {
    const label = `${account.label}: ${action}`
    same(ok(await command(account, record, action, version, payload, options), label), expected,
      `${label}: очікувався ${expected}.`)
  }
  const write = (record, action, version, payload, expected = 'applied', requestId) =>
    expectCommand(record.owner, record, action, version, payload, expected, { p_request_id: requestId })
  const history = (record, version, offset = 0, executionId = null, account = record.owner, pAccount = account.owner) =>
    read(account, historyRpc, historyArgs(pAccount, record.id, version, offset, executionId))
  async function historyRows(...args) {
    const response = await history(...args)
    check(response?.status === 'ok' && Array.isArray(response.rows), 'Quantity history: очікувався status=ok і rows.')
    return response.rows
  }
  async function execution(record, version, id) {
    const rows = await historyRows(record, version, 0, id)
    check(rows.length === 1 && rows[0].id === id && rows[0].task_id === record.id &&
      rows[0].user_id === record.owner.owner, 'Історія не підтвердила власний запис виконання.')
    return rows[0]
  }

  async function select(account, table, column, value, cleanup = false) {
    const query = account.api.from(table).select('*').eq(column, value)
    const rows = ok(await send(query, cleanup ? { cleanupAccount: account } : undefined), `${account.label}: SELECT ${table}`)
    check(Array.isArray(rows), `SELECT ${table}: неочікувана відповідь.`)
    return rows
  }
  async function snapshot(account, record, cleanup = false) {
    const state = []
    for (const table of taskTables) {
      const rows = await select(account, table, taskKey(table), record.id, cleanup)
      const key = row => row.id ?? row.occurrence_id
      state.push(rows.sort((a, b) => key(a).localeCompare(key(b))))
    }
    return state
  }
  const empty = state => state.every(rows => rows.length === 0)
  async function noDirectRows(account, record, label) {
    for (const table of taskTables) {
      check((await select(account, table, taskKey(table), record.id)).length === 0, `${label} (${table}).`)
    }
  }
  async function mustBeAbsent(record, viewers = accounts) {
    for (const account of viewers) {
      const label = `${account.label}: зареєстрований UUID не порожній`
      await noDirectRows(account, record, label)
      check(!(await find(account, record)), `${label} (load).`)
    }
  }
  async function settings(account, cleanup = false) {
    const data = (await doc(account, cleanup)).settings
    check(['simple', 'detailed'].includes(data?.quantity_history_mode) && revision(data.quantity_history_version),
      `${account.label}: некоректний формат Quantity preferences.`)
    return data
  }

  async function probe() {
    for (const account of accounts) {
      await settings(account)
      const p_account = account.owner
      same(await read(account, mutateV2, {
        p_account, p_task_id: null, p_request_id: null, p_action: null, p_version: null, p_payload: {},
      }), 'unavailable', 'planner_mutate_v2: неочікувана відповідь на безпечну пробу.')
      same(await read(account, historyRpc, historyArgs(p_account, null, null)), null,
        'planner_quantity_history: неочікувана відповідь на безпечну пробу.')
      same(await read(account, modeRpc, modeArgs(p_account, null, null)), 'invalid',
        'planner_set_quantity_history_mode: неочікувана відповідь на безпечну пробу.')
    }
    const p_account = accounts[0].owner
    for (const [name, payload] of [
      [loadV2, { p_account }],
      [mutateV2, { p_account, p_task_id: null, p_request_id: null, p_action: null, p_version: null, p_payload: {} }],
      [historyRpc, historyArgs(p_account, null, null)],
      [modeRpc, modeArgs(p_account, 'simple', '-1')],
    ]) denied(await rpc(anon, name, payload), `Anon: ${name}`, [401, 403])
    pass('Чотири Quantity RPC доступні через PostgREST обом JWT; anon отримує 42501')
  }

  async function prepare(record, testValidation = false) {
    await mustBeAbsent(record)
    const past = stepDay((await doc(record.owner)).logical_day, -3)
    const input = { ...config, title: record.title, day: past }
    const requestId = randomUUID()
    if (testValidation) {
      for (const target_min of [0.1, '-1', '0', '1,2', '1e1', '0.00001', '9223372036854775808', '0.3']) {
        await write(record, 'create', null, { ...input, target_min }, 'invalid', requestId)
      }
      for (const patch of [{ step: '0' }, { day: '2026-02-30' }, { unit_label: ' \n ' }]) {
        await write(record, 'create', null, { ...input, ...patch }, 'invalid', requestId)
      }
      await mustBeAbsent(record)
    }
    if (testValidation) {
      const pair = await Promise.allSettled(Array.from({ length: 2 }, () =>
        command(record.owner, record, 'create', null, input, { p_request_id: requestId })))
      check(pair.every(result => result.status === 'fulfilled'), 'Один із паралельних HTTP create не завершився коректно.')
      same(pair.map(result => ok(result.value, 'Паралельний Quantity create')).sort(), ['applied', 'replayed'],
        'Паралельні HTTP create з однаковим request UUID не дали applied/replayed.')
    } else {
      await write(record, 'create', null, input, 'applied', requestId)
    }
    await write(record, 'create', null, { ...input }, 'replayed', requestId)
    await write(record, 'create', null, { ...input, title: `${record.title} unused` }, 'request_conflict', requestId)
    const initial = await item(record)
    same([initial.planner_version, initial.target_min, initial.target_max, initial.quantity_step,
      initial.occurrence?.original_day, initial.execution_count, initial.result_total, initial.single_execution_id,
      initial.snapshot_compatible], ['0', '0.1', '0.2', '0.0001', past, '0', null, null, true],
    'Початковий Quantity snapshot, десяткові межі або порожній підсумок некоректні.')
    check(initial.quantity_unit_id && initial.occurrence?.quantity_unit_id === initial.quantity_unit_id,
      'Quantity: occurrence не має очікуваної одиниці.')
    const zeroId = randomUUID()
    const zeroRequest = randomUUID()
    const zero = { execution_id: zeroId, amount: '0', day: past }
    if (testValidation) {
      for (const amount of [0, '0.00001', '-0.1']) {
        await write(record, 'add_execution', '0', { ...zero, amount }, 'invalid', zeroRequest)
      }
    }
    await write(record, 'add_execution', '0', zero, 'applied', zeroRequest)
    await write(record, 'add_execution', '0', zero, 'replayed', zeroRequest)
    await write(record, 'add_execution', '0', { ...zero, amount: '0.1' }, 'request_conflict', zeroRequest)
    await write(record, 'add_execution', '0', { ...zero, execution_id: randomUUID() }, 'conflict')
    const saved = await execution(record, '1', zeroId)
    same([saved.result_amount, saved.logical_day, saved.performed_at], ['0', past, null], 'Втрачено явний нуль або історичну дату.')
    const row = await item(record)
    same([row.execution_count, row.result_total, row.single_execution_id], ['1', '0', zeroId],
      'Не розрізнено явний нуль і відсутність виконань.')
    await write(record, 'correct_goal', '1', bounds(null, '5'))
    return { past, zero, zeroRequest, input, requestId, initial }
  }

  async function isolation(record, peer, fixture) {
    const owner = record.owner
    const before = await snapshot(owner, record)
    const row = await item(record)
    const version = row.planner_version
    const beforeHistory = await historyRows(record, version)
    check(before.every(rows => rows.length === 1 && rows[0].user_id === owner.owner),
      `${owner.label}: не підтверджено наявності всіх власних рядків.`)
    await noDirectRows(peer, record, `${peer.label}: прямий SELECT розкрив чужу фікстуру`)
    check(!(await find(peer, record)), `${peer.label}: planner_load_v2 розкрив чужу фікстуру.`)
    same(await read(peer, loadV2, { p_account: owner.owner }), null, `${peer.label}: p_account підмінив власника load.`)
    for (const accountId of [peer.owner, owner.owner]) {
      same(await history(record, version, 0, fixture.zero.execution_id, peer, accountId), null, 'Чужа історія доступна.')
    }
    const actions = [
      ['rename', { title: record.title }], ['add_execution', { ...fixture.zero, execution_id: randomUUID() }],
      ['edit_execution', { ...fixture.zero, amount: '1' }], ['delete_execution', { execution_id: fixture.zero.execution_id }],
      ['configure', config], ['correct_goal', bounds('1', '2')], ['archive', {}], ['delete', {}],
    ]
    for (const [action, payload] of actions) {
      await expectCommand(peer, record, action, version, payload, 'unavailable')
    }
    await expectCommand(peer, record, 'delete', version, {}, 'unavailable', { p_account: owner.owner })
    const spoof = track(owner, `${owner.label}-spoof`)
    await mustBeAbsent(spoof)
    await expectCommand(peer, spoof, 'create', null, { ...fixture.input, title: spoof.title }, 'unavailable',
      { p_account: owner.owner })
    await mustBeAbsent(spoof)
    const setting = await settings(owner)
    same(await read(peer, modeRpc, modeArgs(owner.owner, 'detailed', '-1')), 'unavailable', 'Чужі preferences доступні.')
    same(await settings(owner), setting, 'Чужі preferences змінилися.')
    same(await snapshot(owner, record), before, 'Чужий запис змінив рядки фікстури.')
    same(await item(record), row, 'Чужий запис змінив Quantity snapshot.')
    same(await historyRows(record, version), beforeHistory, 'Чужий запис змінив історію.')
    pass(`${peer.label} → ${owner.label}: RLS, історію, мутації й підміну p_account відхилено без змін`)
  }

  async function protectedTables(record, fixture) {
    const { owner, id } = record
    const api = owner.api
    const before = await snapshot(owner, record)
    const [, [occurrence], [saved], [goal]] = before
    check(occurrence?.id && saved?.id && goal?.occurrence_id === occurrence.id, 'Немає власних рядків для DML-перевірки.')
    const extra = track(owner, `${owner.label}-direct`)
    await mustBeAbsent(extra)
    const base = { user_id: owner.owner, task_id: id }
    const inserts = [
      { id: extra.id, user_id: owner.owner, title: extra.title },
      { ...base, id: randomUUID(), planned_day: fixture.past },
      { ...base, id: randomUUID(), occurrence_id: occurrence.id, metric: 'count', result_amount: 1, logical_day: fixture.past },
      { ...base, occurrence_id: occurrence.id, target_max: 2 },
    ]
    const changes = [{ title: record.title }, { planned_day: fixture.past }, { result_amount: 1 }, { target_max: 2 }]
    const keys = [id, occurrence.id, saved.id, occurrence.id]
    for (const [index, table] of taskTables.entries()) {
      denied(await send(api.from(table).insert(inserts[index]), { record: index === 0 ? extra : record }),
        `INSERT ${table}`, [403])
      const scoped = query => query.eq(taskKey(table), id).eq('user_id', owner.owner)
        .eq(table === overrides ? 'occurrence_id' : 'id', keys[index])
      denied(await send(scoped(api.from(table).update(changes[index])), { record }), `UPDATE ${table}`, [403])
      denied(await send(scoped(api.from(table).delete()), { record }), `DELETE ${table}`, [403])
      denied(await send(anon.api.from(table).select(taskKey(table)).eq(taskKey(table), id)), `Anon: SELECT ${table}`, [401, 403])
    }
    // Inserts target already-consumed keys. Updates/deletes deliberately match no
    // receipt: prove ACLs without ever removing tombstones under a broken grant.
    const existing = [{ task_id: id }, { task_id: id, execution_id: saved.id },
      { task_id: id, request_id: fixture.requestId, intent: '\\x00' }]
    const unused = randomUUID()
    for (const [index, table] of privateTables.entries()) {
      const source = api.from(table)
      denied(await send(source.select('task_id').eq('task_id', id)), `SELECT ${table}`, [403])
      denied(await send(source.insert(existing[index]), { record }), `INSERT ${table}`, [403])
      const never = query => query.eq('task_id', id).eq('task_id', unused)
      denied(await send(never(source.update({ task_id: id }))), `UPDATE ${table}`, [403])
      denied(await send(never(source.delete())), `DELETE ${table}`, [403])
    }
    await mustBeAbsent(extra)
    same(await snapshot(owner, record), before, 'Прямий DML змінив фікстуру.')
    pass('Прямий DML захищених таблиць та читання технічних receipts заборонено')
  }

  async function lifecycle(record, peer, fixture) {
    const { past, zero, zeroRequest, initial } = fixture
    const owner = record.owner
    const title = `${record.title} renamed`
    record.titles.add(title)
    await write(record, 'rename', '2', { title })
    same((await item(record)).title, title, 'Quantity rename не підтверджено.')
    await write(record, 'assign', '3', { day: past }, 'conflict')
    await write(record, 'configure', '3', { metric: 'binary' }, 'metric_has_history')
    const renamed = { ...config, unit_label: 'стор.', ...bounds(null, null) }
    await write(record, 'configure', '3', renamed, 'confirm_unit_rename')
    await write(record, 'configure', '3', { ...renamed, unit_change: 'replace' }, 'unit_has_history')
    await write(record, 'configure', '3', { ...renamed, unit_change: 'rename' })
    let row = await item(record)
    same([row.quantity_unit_id, row.quantity_unit_label, row.target_min, row.target_max,
      row.occurrence.quantity_unit_label, row.occurrence.target_min, row.occurrence.target_max],
    [initial.quantity_unit_id, 'стор.', null, null, config.unit_label, '0.1', '0.2'],
    'Перейменування одиниці або збереження історичного snapshot не підтверджено.')
    const oldExecution = await execution(record, '4', zero.execution_id)
    same(oldExecution.quantity_unit_label, config.unit_label, 'Перейменування змінило старий execution.')

    await write(record, 'correct_goal', '3', { reset: true }, 'conflict')
    await write(record, 'correct_goal', '4', { reset: true })
    same((await item(record)).occurrence.goal_override, null, 'Goal override не скинуто.')
    await write(record, 'correct_goal', '5', bounds(null, null))
    row = await item(record)
    check(row.occurrence.goal_override?.target_min === null && row.occurrence.goal_override.target_max === null,
      'Явне зняття цілі не відрізняється від відсутності override.')
    const atomic = { ...renamed, ...bounds('0.4', '0.6'), plan_goal: bounds('0.3', '0.3') }
    const atomicId = randomUUID()
    await write(record, 'configure_plan_goal', '6', { ...atomic, plan_goal: { target_max: '0.3' } }, 'invalid', atomicId)
    await write(record, 'configure_plan_goal', '6', atomic, 'applied', atomicId)
    await write(record, 'configure_plan_goal', '6', atomic, 'replayed', atomicId)
    row = await item(record)
    same([row.target_min, row.target_max, row.occurrence.target_max, row.occurrence.goal_override?.target_max],
      ['0.4', '0.6', '0.2', '0.3'], 'Шаблон, snapshot і корекція цілі не збережені окремо.')

    const earlier = stepDay(past, -2)
    await write(record, 'edit_execution', '7', { ...zero, amount: '0.1', day: earlier })
    const edited = await execution(record, '8', zero.execution_id)
    same([edited.result_amount, edited.logical_day, edited.created_at, edited.performed_at, edited.quantity_unit_label],
      ['0.1', earlier, oldExecution.created_at, null, config.unit_label], 'Edit не зберіг історичні поля execution.')
    const second = randomUUID()
    await write(record, 'add_execution', '8', { execution_id: second, amount: '0.2', day: past, day_intent: 'today' })
    const todayExecution = await execution(record, '9', second)
    check(todayExecution.performed_at && todayExecution.logical_day > past && todayExecution.quantity_unit_label === 'стор.',
      'Не підтверджено серверний today або новий snapshot одиниці.')
    same((await item(record)).result_total, '0.3', 'Підсумок 0.1 + 0.2 неточний.')
    same((await history(record, '8'))?.status, 'conflict', 'Історія прийняла застарілу версію.')
    await write(record, 'add_execution', '9', { execution_id: randomUUID(), amount: '9223372036854775807.9999', day: past })
    same((await item(record)).result_total, '9223372036854775808.2999', 'Підсумок біля межі Decimal неточний.')

    const deletion = randomUUID()
    const deletePayload = { execution_id: zero.execution_id }
    await write(record, 'delete_execution', '10', deletePayload, 'applied', deletion)
    await write(record, 'delete_execution', '10', deletePayload, 'replayed', deletion)
    await write(record, 'add_execution', '0', zero, 'replayed', zeroRequest)
    await write(record, 'add_execution', '11', zero, 'execution_consumed')
    same(await historyRows(record, '11', 0, zero.execution_id), [], 'Видалений execution повернувся.')
    await write(record, 'archive', '11')
    const archived = await item(record)
    check(archived.archived_at, 'Завдання не архівовано.')
    await write(record, 'edit_execution', '12', { execution_id: second, amount: '1', day: past }, 'conflict')
    await write(record, 'delete_execution', '12', { execution_id: second }, 'conflict')
    await expectCommand(peer, record, 'restore', '12', {}, 'unavailable')
    same(await item(record), archived, 'Відхилений запис змінив архівну фікстуру.')
    same((await historyRows(record, '12')).length, 2, 'Архівація змінила історію.')
    await write(record, 'restore', '12')
    same((await item(record)).archived_at, null, 'Не підтверджено відновлення.')
    await write(record, 'delete', '13')
    await write(record, 'create', null, fixture.input, 'creation_consumed', fixture.requestId)
    await mustBeAbsent(record)
    pass(`${owner.label}: lifecycle, точні Decimal, нуль, межі, snapshots, корекція й tombstones`)
  }

  async function pagination(record, fixture) {
    const ids = new Set([fixture.zero.execution_id])
    let version = '2'
    for (let i = 0; i < 51; i++) {
      const execution_id = randomUUID()
      ids.add(execution_id)
      await write(record, 'add_execution', version, { execution_id, amount: '1', day: fixture.past })
      version = next(version)
    }
    const first = await historyRows(record, version)
    const second = await historyRows(record, version, 50)
    same([first.length, second.length, first[50]?.id], [51, 2, second[0]?.id], 'Некоректна межа сторінки історії.')
    same(new Set([...first.slice(0, 50), ...second].map(row => row.id)), ids, 'Історія пропустила або підмінила execution.')
    same([(await item(record)).execution_count, (await item(record)).result_total], ['52', '51'],
      'Пагінація не узгоджується з підсумком.')
    const archivedVersion = next(version)
    await write(record, 'archive', version)
    await expectCommand(accounts[0], record, 'restore', archivedVersion, {}, 'unavailable')
    await write(record, 'restore', archivedVersion)
    await write(record, 'delete', next(archivedVersion))
    await mustBeAbsent(record)
    pass('Історія з 52 виконаннями: розмір сторінки, lookahead, повний набір UUID і каскад')
  }

  async function booleanCompatibility(account) {
    const record = track(account, `${account.label}-boolean`)
    await mustBeAbsent(record)
    const binary = async (p_action, expected, fields = {}) => same(ok(await rpc(account, 'planner_mutate', {
      p_account: account.owner, p_action, p_task_id: record.id, ...fields,
    }, { record }), `Boolean ${p_action}`), expected, `Не підтверджено Boolean ${p_action}.`)
    const past = stepDay((await doc(account)).logical_day, -3)
    await binary('create', 'applied', { p_title: record.title, p_day: past })
    const legacy = async () => {
      const row = await find(account, record, false, true)
      check(owned(row, account, record), 'Boolean load не повернув власну фікстуру.')
      return row
    }
    const oldId = randomUUID()
    await binary('complete', 'applied', { p_version: '0', p_day: past, p_execution_id: oldId })
    let row = await legacy()
    same([row.metric, row.target_min, row.target_max, row.execution?.id, row.execution?.result_amount,
      Object.hasOwn(row, 'quantity_unit_id')], ['binary', 1, 1, oldId, 1, false], 'Змінилася стара Boolean-проєкція.')
    await write(record, 'configure', '1', config, 'metric_has_history')
    await binary('undo', 'applied', { p_version: '1', p_execution_id: oldId })
    await write(record, 'configure', '2', config)
    check(!(await find(account, record, false, true)), 'Старий load показав Quantity.')
    await binary('complete', 'unavailable', { p_version: '3', p_day: past, p_execution_id: randomUUID() })
    await write(record, 'add_execution', '3', { execution_id: oldId, amount: '1', day: past }, 'execution_consumed')
    await write(record, 'configure', '3', { metric: 'binary' })
    row = await legacy()
    same([row.occurrence?.planned_day, row.occurrence?.original_day, row.planner_version], [past, past, '4'],
      'Перемикання метрики змінило Boolean occurrence.')
    await binary('complete', 'conflict', { p_version: '4', p_day: past, p_execution_id: oldId })
    await binary('complete', 'applied', { p_version: '4', p_day: past, p_execution_id: randomUUID() })
    await binary('delete', 'applied', { p_version: '5' })
    await mustBeAbsent(record)
    pass('Boolean RPC: стара проєкція, complete/undo/delete, перемикання метрик і спільні tombstones')
  }

  async function preferenceCAS(account, peer) {
    const before = await settings(account)
    const mode = before.quantity_history_mode === 'simple' ? 'detailed' : 'simple'
    const version = before.quantity_history_version
    const change = { before: before.quantity_history_mode, mode, version: next(version), applied: false, uncertain: false }
    modeChanges.set(account, change)
    const update = await rpc(account, modeRpc, modeArgs(account.owner, mode, version),
      { onUncertain: () => { change.uncertain = true } })
    const status = ok(update, `${account.label}: запис preferences`)
    change.applied = status === 'applied'
    if (!change.applied && status !== 'conflict') change.uncertain = true
    same(status, 'applied', 'CAS preferences не застосовано.')
    same(await read(account, modeRpc, modeArgs(account.owner, change.before, version)), 'conflict',
      'CAS preferences прийняв стару ревізію.')
    same(await settings(account), { ...before, quantity_history_mode: mode, quantity_history_version: change.version },
      'CAS змінив не лише history mode/revision або не виявив застарілий запис.')
    const mine = await select(account, preferences, 'user_id', account.owner)
    check(mine.length === 1 && mine[0].user_id === account.owner && mine[0].history_mode === mode,
      'Не підтверджено власний рядок Quantity preferences.')
    same(await select(peer, preferences, 'user_id', account.owner), [], 'RLS розкрила чужі Quantity preferences.')
    denied(await send(anon.api.from(preferences).select('user_id').eq('user_id', account.owner)),
      'Anon: SELECT preferences', [401, 403])
    const api = account.api.from(preferences)
    // The insert collides with our row; UPDATE/DELETE cannot reset a live CAS row
    // even if its grants are broken (revision zero can never exist).
    denied(await send(api.insert({ user_id: account.owner, history_mode: mode, history_version: change.version })),
      'INSERT preferences', [403])
    denied(await send(api.update({ history_mode: mode }).eq('user_id', account.owner).eq('history_version', '0')),
      'UPDATE preferences', [403])
    denied(await send(api.delete().eq('user_id', account.owner).eq('history_version', '0')), 'DELETE preferences', [403])
    pass(`${account.label}: Quantity preferences, CAS revision, RLS і заборона прямого запису`)
  }

  async function verify() {
    report(`RUN: ${runId}`)
    report('SKIP (потрібен привілейований SQL): підтвердження pg_locks, ін’єкція rollback, точний JSONB-ліміт у байтах, CHECK в обхід ACL, створення старих несумісних рядків і фізичний каскад приватних receipts.')
    report('SKIP (потрібні інші вхідні дані): роль authenticated без sub, сирі некоректні JSON/Unicode, які SDK не передає як є.')
    report('SKIP (без змін налаштувань): сценарій зі зміною часового поясу між викликами; today перевіряється без її зміни.')
    await probe()
    const [a, b] = accounts.map(account => track(account, account.label))
    const fixtureA = await prepare(a, true)
    const fixtureB = await prepare(b)
    await isolation(a, b.owner, fixtureA)
    await isolation(b, a.owner, fixtureB)
    await protectedTables(a, fixtureA)
    const beforePreferences = [await item(a), await item(b)]
    for (const [index, account] of accounts.entries()) await preferenceCAS(account, accounts[1 - index])
    same([await item(a), await item(b)], beforePreferences, 'Preference CAS змінив тестове завдання або його версію.')
    await lifecycle(a, b.owner, fixtureA)
    await pagination(b, fixtureB)
    await booleanCompatibility(a.owner)
    check(!signal.aborted, 'Перевірку перервано.')
  }

  async function withRenewal(operation) {
    try {
      return await operation()
    } catch (error) {
      if (!(error instanceof SessionExpired) || !renew || renewed.has(error.account)) throw error
      renewed.add(error.account)
      await renew(error.account)
      return operation()
    }
  }

  async function cleanupRecord(record) {
    if (!record.touched) return
    for (const wait of [0, 500, 1500, 3000]) {
      if (wait) await delay(wait)
      for (const account of [record.owner, ...accounts.filter(a => a !== record.owner)]) {
        await withRenewal(async () => {
          const rows = await select(account, 'tasks', 'id', record.id, true)
          const mine = rows.find(row => row.user_id === account.owner)
          if (!mine) return
          check(rows.length === 1 && owned(mine, account, record), 'Cleanup: пряме читання не підтвердило маркер.')
          const row = await find(account, record, true)
          check(owned(row, account, record) && row.title === mine.title && row.metric === mine.metric &&
            revision(row.planner_version), 'Cleanup: RPC не підтвердив UUID, маркер, власника або версію.')
          if (row.metric === 'binary') {
            await rpc(account, 'planner_mutate', { p_account: account.owner, p_action: 'delete',
              p_task_id: record.id, p_version: row.planner_version }, { record, cleanupAccount: account })
          } else {
            await command(account, record, 'delete', row.planner_version, {}, { cleanup: true })
          }
        })
      }
      let gone = true
      for (const account of accounts) {
        if (!await withRenewal(async () => empty(await snapshot(account, record, true)) &&
          !(await find(account, record, true)))) gone = false
      }
      if (gone && (!record.uncertain || wait === 3000)) {
        if (record.uncertain) report(`CLEANUP WARN: UUID=${record.id} відсутній після повторних читань; був непідтверджений запис.`)
        return
      }
    }
    throw new Error('Cleanup not confirmed')
  }

  async function cleanupMode(account, change) {
    check(!change.uncertain, 'Preferences: результат запису невідомий; автоматичне відновлення небезпечне.')
    if (!change.applied) return
    const current = await settings(account, true)
    check(current.quantity_history_mode === change.mode && current.quantity_history_version === change.version,
      'Preferences: ревізія змінилася; автоматичне відновлення небезпечне.')
    const result = await rpc(account, modeRpc, modeArgs(account.owner, change.before, change.version),
      { cleanupAccount: account })
    const after = await settings(account, true)
    check(after.quantity_history_mode === change.before && after.quantity_history_version === next(change.version),
      'Preferences: відновлення початкового режиму не підтверджено.')
    if (ok(result, `${account.label}: відновлення preferences`) !== 'applied') {
      throw new Error('Preference restore not confirmed')
    }
    report(`CLEANUP: ${account.label} початковий режим історії відновлено; ревізія збережена.`)
  }

  async function cleanup() {
    let clean = true
    for (const record of [...tracked].reverse()) {
      try {
        await cleanupRecord(record)
      } catch {
        report(`CLEANUP FAIL: не підтверджено тестовий UUID=${record.id}`)
        clean = false
      }
    }
    for (const [account, change] of modeChanges) {
      try {
        await withRenewal(() => cleanupMode(account, change))
      } catch {
        report(`CLEANUP FAIL: ${account.label} режим історії не підтверджено; перевірте вручну без скидання ревізії.`)
        clean = false
      }
    }
    if (clean) report('CLEANUP PASS: тестові задачі й доступні дочірні рядки відсутні; creation receipts збережено.')
    return clean
  }

  return { verify, cleanup }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCloudCli((accounts, anon, options) => createQuantityRun(accounts, { label: 'Anon', api: anon }, options),
    'Quantity: режим історії двох тестових акаунтів буде тимчасово змінено; рядок preferences і зростання CAS revision залишаться.')
    .catch(error => {
      printFailure(error)
      console.error('RESULT: FAIL')
      process.exitCode = 1
    })
}
