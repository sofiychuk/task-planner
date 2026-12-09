import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

// Invoked by check-planner-task-management.mjs --quantity on its disposable
// loopback database. This module deliberately does not connect by itself.
export async function checkQuantity({ admin, owner, tab, foreign, anon, a, b, scalar, mutate, load, waitForLock, legacyCount, connect }) {
  const load2 = (client = owner, account = a) => scalar(client, 'select public.planner_load_v2($1) as value', [account])
  const command = (client, account, action, id, version, payload = {}, req = randomUUID()) =>
    scalar(client, 'select public.planner_mutate_v2($1,$2,$3,$4,$5,$6::jsonb) as value', [account, action, id, req, version, payload])
  const write = (...args) => command(owner, a, ...args)
  const history = (id, version, offset = 0, executionId = null, client = owner, account = a) => scalar(client,
    'select public.planner_quantity_history($1,$2,$3,$4,$5) as value', [account, id, version, offset, executionId])
  const setMode = (client, account, mode, revision) => scalar(client,
    'select public.planner_set_quantity_history_mode($1,$2,$3) as value', [account, mode, revision])
  const find = async id => (await load2()).items.find(row => row.id === id)
  const version = async id => (await find(id)).planner_version
  const binary = (action, id, fields) => mutate(owner, a, action, id, fields)
  const legacyRow = await find(legacyCount)
  assert.equal(legacyRow.snapshot_compatible, false)
  assert.equal(legacyRow.result_total, null)
  assert.equal(legacyRow.target_max, '9223372036854775807')
  assert.equal(await write('configure', legacyCount, '0', { metric: 'count', unit_label: 'old' }), 'incompatible_snapshot')
  const today = (await load2()).logical_day
  const { past, earlier, tomorrow } = (await admin.query(`select ($1::date - 2)::text as past,
    ($1::date - 5)::text as earlier, ($1::date + 1)::text as tomorrow`, [today])).rows[0]

  const id = randomUUID()
  const req = randomUUID()
  const config = { metric: 'count', unit_label: 'сторінки', step: '0.0001', target_min: '0.1', target_max: '0.2' }
  const payload = { ...config, title: 'Книга', day: past }
  for (const value of [0.1, '-1', '+1', '0', '0.00001', '1.00000', '1,2', '1e1', 'NaN', 'Infinity', '9223372036854775808']) {
    assert.equal(await write('create', id, null, { ...payload, target_min: value }), 'invalid', String(value))
  }
  for (const props of [{ step: '0' }, { target_min: '0.3' }, { day: '2026-02-30' }, { unit_label: ' \n ' }]) {
    assert.equal(await write('create', id, null, { ...payload, ...props }), 'invalid')
  }
  // Two independent connections and a committed replay, not just JS Promise ordering.
  await owner.query('begin')
  assert.equal(await write('create', id, null, payload, req), 'applied')
  const duplicate = command(tab, a, 'create', id, null, payload, req)
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await duplicate, 'replayed')
  assert.equal(await write('create', id, null, { ...payload, title: 'Other' }, req), 'request_conflict')
  assert.equal((await load(owner, a)).items.some(row => row.id === id), false)
  const initial = await find(id)
  assert.deepEqual([initial.target_min, initial.target_max, initial.quantity_step, initial.occurrence.original_day],
    ['0.1', '0.2', '0.0001', past])
  assert.deepEqual([initial.execution_count, initial.result_total, initial.single_execution_id], ['0', null, null])

  const boundaryId = randomUUID()
  const boundaryReq = randomUUID()
  const sized = { ...payload, title: '📚' }
  const jsonbBytes = candidate => scalar(admin, 'select octet_length(($1::jsonb)::text) as value', [candidate])
  await assert.rejects(admin.query('select $1::jsonb', [String.raw`{"title":"abc\u0000"}`]), { code: '22P05' })
  for (const escape of [String.raw`\ud800`, String.raw`\udc00`]) {
    await assert.rejects(admin.query('select $1::jsonb', [`{"title":"abc${escape}"}`]),
      error => ['22P02', '22P05'].includes(error.code))
  }
  sized.title += 'ж'.repeat(Math.floor((16384 - await jsonbBytes(sized)) / 2))
  if (await jsonbBytes(sized) < 16384) sized.title += 'x'
  const oversized = { ...sized, title: sized.title + 'x' }
  assert.equal(await jsonbBytes(sized), 16384)
  assert.equal(await jsonbBytes(oversized), 16385)
  assert.equal(await write('create', boundaryId, null, oversized, boundaryReq), 'invalid')
  assert.equal(await find(boundaryId), undefined)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_creation_receipts where task_id=$1', [boundaryId]), 0)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_quantity_requests where task_id=$1', [boundaryId]), 0)
  assert.equal(await write('create', boundaryId, null, sized, boundaryReq), 'applied')
  assert.equal((await find(boundaryId)).title, sized.title)
  assert.equal(await write('delete', boundaryId, '0'), 'applied')

  const zero = randomUUID()
  const zeroRequest = randomUUID()
  const attempt = { execution_id: zero, amount: '0', day: past }
  assert.equal(await write('add_execution', id, '0', { ...attempt, amount: 0 }), 'invalid')
  assert.equal(await write('add_execution', id, '0', { ...attempt, amount: '0.00001' }), 'invalid')
  assert.equal(await write('add_execution', id, '0', { ...attempt, day: tomorrow }), `choose_day:${today}`)
  await owner.query('begin')
  assert.equal(await write('add_execution', id, '0', attempt, zeroRequest), 'applied')
  const stale = command(tab, a, 'add_execution', id, '0', { ...attempt, execution_id: randomUUID() })
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await stale, 'conflict')
  assert.equal(await write('add_execution', id, '0', attempt, zeroRequest), 'replayed')
  assert.equal(await write('add_execution', id, '0', { ...attempt, amount: '0.1' }, zeroRequest), 'request_conflict')
  assert.deepEqual([(await find(id)).execution_count, (await find(id)).result_total, (await find(id)).single_execution_id],
    ['1', '0', zero])
  let saved = (await history(id, '1', 0, zero)).rows[0]
  assert.equal(saved.performed_at, null)
  assert.equal(saved.logical_day, past)
  assert.equal(await write('assign', id, '1', { day: today }), 'conflict')
  assert.equal(await write('configure', id, '1', { metric: 'binary' }), 'metric_has_history')
  assert.equal(await write('configure', id, '1', { ...config, unit_label: 'стор.' }), 'confirm_unit_rename')
  assert.equal(await write('configure', id, '1', { ...config, unit_label: 'стор.', unit_change: 'replace' }), 'unit_has_history')
  assert.equal(await write('configure', id, '1', { ...config, unit_label: 'стор.', unit_change: 'rename',
    target_min: null, target_max: '5' }), 'applied')
  assert.equal((await find(id)).quantity_unit_id, initial.quantity_unit_id)
  assert.equal((await find(id)).occurrence.quantity_unit_label, 'сторінки')
  assert.equal((await find(id)).occurrence.target_min, '0.1')
  assert.equal((await history(id, '2', 0, zero)).rows[0].quantity_unit_label, 'сторінки')
  assert.equal(await write('correct_goal', id, '2', { target_min: null, target_max: null }), 'applied')
  assert.equal((await find(id)).occurrence.goal_override.target_max, null)
  assert.equal(await write('correct_goal', id, '3', { target_min: '0.3', target_max: '0.3' }), 'applied')
  assert.equal((await find(id)).occurrence.goal_override.target_min, '0.3')
  assert.equal((await find(id)).occurrence.target_max, '0.2')
  const zeroBeforeEdit = (await history(id, '4', 0, zero)).rows[0]
  assert.equal(await write('edit_execution', id, '4', { ...attempt, amount: '0.1', day: earlier }), 'applied')
  saved = (await history(id, '5', 0, zero)).rows[0]
  assert.equal(saved.logical_day, earlier)
  assert.equal(saved.created_at, zeroBeforeEdit.created_at)
  assert.equal(saved.performed_at, null)
  const second = randomUUID()
  assert.equal(await write('add_execution', id, '5', { execution_id: second, amount: '0.2', day: today }), 'applied')
  assert.equal((await find(id)).result_total, '0.3')
  const secondBeforeEdit = (await history(id, '6', 0, second)).rows[0]
  assert.equal(secondBeforeEdit.quantity_unit_label, 'стор.')
  assert.ok(secondBeforeEdit.performed_at)
  assert.equal(await write('edit_execution', id, '6', { execution_id: second, amount: '0.2', day: today }), 'applied')
  const secondAfterEdit = (await history(id, '7', 0, second)).rows[0]
  assert.equal(secondAfterEdit.performed_at, secondBeforeEdit.performed_at)
  assert.equal(secondAfterEdit.created_at, secondBeforeEdit.created_at)
  assert.equal((await history(id, '6')).status, 'conflict')
  const largest = '9223372036854775807.9999'
  assert.equal(await write('add_execution', id, '7', { execution_id: randomUUID(), amount: largest, day: past }), 'applied')
  assert.equal((await find(id)).result_total, '9223372036854775808.2999')
  await assert.rejects(admin.query("update public.task_executions set result_amount = '1.00001' where id=$1", [zero]), { code: '23514' })
  await assert.rejects(admin.query("update public.task_occurrences set target_min = 0 where id=$1", [id]), { code: '23514' })

  const deletion = randomUUID()
  assert.equal(await write('delete_execution', id, '8', { execution_id: zero }, deletion), 'applied')
  assert.equal(await write('delete_execution', id, '8', { execution_id: zero }, deletion), 'replayed')
  assert.equal(await write('add_execution', id, '0', attempt, zeroRequest), 'replayed')
  assert.equal(await write('add_execution', id, '9', attempt), 'execution_consumed')
  assert.equal(await write('edit_execution', id, '9', attempt), 'conflict')
  assert.deepEqual((await history(id, '9', 0, zero)).rows, [])

  await owner.query('begin')
  assert.equal(await write('archive', id, '9'), 'applied')
  const late = command(tab, a, 'edit_execution', id, '9', { execution_id: second, amount: '1', day: today })
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await late, 'conflict')
  assert.equal(await write('delete_execution', id, '10', { execution_id: second }), 'conflict')
  assert.equal((await history(id, '10')).rows.length, 2)
  assert.equal(await write('restore', id, '10'), 'applied')
  assert.equal(await write('delete', id, '11'), 'applied')
  assert.equal(await write('create', id, null, payload, req), 'creation_consumed')
  assert.equal(await binary('create', id, { title: 'Late' }), 'creation_consumed')
  for (const table of ['task_occurrences', 'task_executions', 'planner_quantity_goal_overrides',
    'planner_execution_receipts', 'planner_quantity_requests']) {
    assert.equal(await scalar(admin, `select count(*)::int as value from public.${table} where task_id=$1`, [id]), 0)
  }
  console.log('PASS: Quantity decimal validation, two-tab writes/replays, exact totals, unit and goal snapshots, dates and deletion')

  const sw = randomUUID()
  const oldExecution = randomUUID()
  assert.equal(await binary('create', sw, { title: 'Switch', day: past }), 'applied')
  await owner.query('begin')
  assert.equal(await binary('complete', sw, { version: '0', day: past, execution: oldExecution }), 'applied')
  const blockedConfigure = command(tab, a, 'configure', sw, '0', config)
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await blockedConfigure, 'conflict')
  assert.equal(await write('configure', sw, '1', config), 'metric_has_history')
  assert.equal(await binary('undo', sw, { version: '1', execution: oldExecution }), 'applied')
  await admin.query("insert into public.notes (user_id,task_id,body) values ($1,$2,'Historical dependency')", [a, sw])
  assert.equal(await write('configure', sw, '2', config), 'metric_has_history')
  await admin.query('delete from public.notes where task_id=$1', [sw])
  const switchReq = randomUUID()
  await owner.query('begin')
  assert.equal(await write('configure', sw, '2', config, switchReq), 'applied')
  const blockedComplete = mutate(tab, a, 'complete', sw, { version: '2', day: past, execution: randomUUID() })
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await blockedComplete, 'unavailable')
  assert.equal(await write('configure', sw, '2', config, switchReq), 'replayed')
  assert.equal(await binary('complete', sw, { version: '2', day: past, execution: randomUUID() }), 'unavailable')
  assert.equal(await write('add_execution', sw, '3', { ...attempt, execution_id: oldExecution }), 'execution_consumed')
  const qExecution = randomUUID()
  await owner.query('begin')
  assert.equal(await write('add_execution', sw, '3', { ...attempt, execution_id: qExecution }), 'applied')
  const lateSwitch = command(tab, a, 'configure', sw, '3', { metric: 'binary' })
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await lateSwitch, 'conflict')
  assert.equal(await write('delete_execution', sw, '4', { execution_id: qExecution }), 'applied')
  assert.equal(await write('configure', sw, '5', { metric: 'binary' }), 'applied')
  const switched = (await load(owner, a)).items.find(row => row.id === sw)
  assert.deepEqual([switched.occurrence.id, switched.occurrence.planned_day, switched.occurrence.original_day,
    switched.target_min, switched.target_max], [sw, past, past, 1, 1])
  assert.equal(await binary('complete', sw, { version: '6', day: past, execution: qExecution }), 'conflict')
  assert.equal(await binary('complete', sw, { version: '6', day: past, execution: oldExecution }), 'conflict')
  assert.equal(await binary('complete', sw, { version: '6', day: past, execution: randomUUID() }), 'applied')
  console.log('PASS: both metric transitions, live-history gate, legacy RPC writes and execution UUID tombstones')

  const unit = randomUUID()
  assert.equal(await write('create', unit, null, { ...config, step: '2.5', title: 'Unit', day: past }), 'applied')
  const unitInitial = await find(unit)
  assert.equal(await write('configure', unit, '0', {
    metric: 'count', unit_label: 'Pages', unit_change: 'rename', target_min: config.target_min, target_max: config.target_max,
  }), 'applied')
  assert.equal((await find(unit)).quantity_unit_id, unitInitial.quantity_unit_id)
  assert.equal((await find(unit)).quantity_step, '2.5')
  assert.equal((await find(unit)).occurrence.quantity_unit_label, config.unit_label)
  const replace = { metric: 'count', unit_label: 'л', unit_change: 'replace', target_min: null, target_max: null }
  assert.equal(await write('correct_goal', unit, '1', { target_max: '100' }), 'applied')
  assert.equal(await write('configure', unit, '2', replace), 'unit_has_history')
  assert.equal(await write('correct_goal', unit, '2', { reset: true }), 'applied')
  const dependent = (await admin.query("insert into public.notes (user_id,task_id,body) values ($1,$2,'Dependency') returning id", [a, unit])).rows[0].id
  assert.equal(await write('configure', unit, '3', replace), 'unit_has_history')
  await admin.query('delete from public.notes where id=$1', [dependent])
  const used = randomUUID()
  assert.equal(await write('add_execution', unit, '3', { ...attempt, execution_id: used }), 'applied')
  assert.equal(await write('configure', unit, '4', replace), 'unit_has_history')
  assert.equal(await write('delete_execution', unit, '4', { execution_id: used }), 'applied')
  const unitReq = randomUUID()
  assert.equal(await write('configure', unit, '5', replace, unitReq), 'applied')
  assert.equal(await write('configure', unit, '5', replace, unitReq), 'replayed')
  assert.equal(await write('configure', unit, '5', { ...replace, target_max: '10' }, unitReq), 'request_conflict')
  const replaced = await find(unit)
  assert.notEqual(replaced.quantity_unit_id, unitInitial.quantity_unit_id)
  assert.equal(replaced.quantity_step, '1', 'SQL replacement default agrees with the frontend')
  assert.equal(replaced.occurrence.quantity_unit_id, replaced.quantity_unit_id)
  for (const field of ['id', 'original_day', 'planned_day', 'created_at']) {
    assert.equal(replaced.occurrence[field], unitInitial.occurrence[field])
  }
  assert.deepEqual([replaced.target_min, replaced.target_max, replaced.occurrence.target_min, replaced.occurrence.target_max],
    [null, null, null, null])
  assert.equal(await write('add_execution', unit, '6', { ...attempt, execution_id: used }), 'execution_consumed')
  assert.equal(await write('correct_goal', unit, '6', { target_min: '2' }), 'applied')
  assert.equal(await write('correct_goal', unit, '7', { reset: true }), 'applied')
  assert.equal((await find(unit)).occurrence.goal_override, null)
  assert.equal((await find(unit)).occurrence.target_min, null)
  assert.equal(await write('delete', unit, '8'), 'applied')
  console.log('PASS: explicit unit rename/replacement, dependency guards, replacement snapshot, reset and replay')

  const goals = randomUUID()
  const readGoals = () => find(goals)
  const countGoal = max => ({ ...config, target_min: null, target_max: max })
  const bounds = max => ({ target_min: null, target_max: max })
  assert.equal(await write('create', goals, null, { ...countGoal('10'), title: 'Two goals' }), 'applied')
  assert.equal(await write('configure', goals, '0', countGoal('20')), 'applied')
  assert.equal(await write('correct_goal', goals, '0', bounds('10')), 'conflict')
  // Another commit between review of version 1 and confirmation.
  assert.equal(await command(tab, a, 'configure', goals, '1', countGoal('21')), 'applied')
  assert.equal(await write('correct_goal', goals, '1', bounds('10')), 'conflict')
  assert.equal(await write('correct_goal', goals, '2', bounds('10')), 'applied')
  const goalsBeforeAtomic = await readGoals()
  assert.deepEqual([goalsBeforeAtomic.target_max, goalsBeforeAtomic.occurrence.target_max,
    goalsBeforeAtomic.occurrence.goal_override.target_max], ['21', '10', '10'])
  for (const plan_goal of [null, [], { target_max: '8' }, bounds('0')]) {
    assert.equal(await write('configure_plan_goal', goals, '3', { ...countGoal('22'), plan_goal }), 'invalid')
  }
  assert.equal(await write('configure_plan_goal', goals, '3', countGoal('22')), 'invalid')
  assert.equal(await write('configure_plan_goal', goals, '3', { ...countGoal('22'), plan_goal: bounds('8'), apply_goal: true }), 'invalid')
  assert.equal(await write('configure', goals, '3', { ...countGoal('22'), plan_goal: bounds('8') }), 'invalid')
  assert.deepEqual(await readGoals(), goalsBeforeAtomic)
  const atomicReq = randomUUID()
  const atomic = { ...countGoal('22'), plan_goal: bounds('8') }
  assert.equal(await write('configure_plan_goal', goals, '3', atomic, atomicReq), 'applied')
  assert.equal(await write('configure_plan_goal', goals, '3', atomic, atomicReq), 'replayed')
  const goalsAfterAtomic = await readGoals()
  assert.deepEqual([goalsAfterAtomic.target_max, goalsAfterAtomic.occurrence.target_max,
    goalsAfterAtomic.occurrence.goal_override.target_max, goalsAfterAtomic.planner_version], ['22', '10', '8', '4'])
  assert.equal(await write('configure', goals, '4', { ...countGoal('23'), apply_goal: true }), 'applied')
  assert.equal((await readGoals()).occurrence.goal_override.target_max, '23')
  assert.equal(await write('delete', goals, '5'), 'applied')

  const dateTask = randomUUID()
  const dateRequest = randomUUID()
  const dateExecution = randomUUID()
  await admin.query("insert into public.user_settings (user_id,time_zone) values ($1,'Etc/GMT+12')", [a])
  const oldDay = (await load2()).logical_day
  await admin.query("update public.user_settings set time_zone='Pacific/Kiritimati' where user_id=$1", [a])
  const laterDay = (await load2()).logical_day
  assert.ok(oldDay < laterDay)
  assert.equal(await write('create', dateTask, null, { ...config, title: 'Day intent', day: earlier }), 'applied')
  const todayCommand = { ...attempt, execution_id: dateExecution, day: oldDay, day_intent: 'today' }
  assert.equal(await write('add_execution', dateTask, '0', todayCommand, dateRequest), 'applied')
  assert.equal((await history(dateTask, '1', 0, dateExecution)).rows[0].logical_day, laterDay)
  assert.equal(await write('add_execution', dateTask, '0', { ...todayCommand, day: laterDay }, dateRequest), 'request_conflict')
  await admin.query("update public.user_settings set time_zone='Etc/GMT+12' where user_id=$1", [a])
  assert.equal(await write('add_execution', dateTask, '0', todayCommand, dateRequest), 'replayed')
  assert.equal((await history(dateTask, '1', 0, dateExecution)).rows[0].logical_day, laterDay)
  const otherTask = randomUUID()
  assert.equal(await write('create', otherTask, null, { ...config, title: 'Another task' }, dateRequest), 'applied')
  assert.equal(await write('delete', otherTask, '0'), 'applied')
  const explicitDate = randomUUID()
  assert.equal(await write('add_execution', dateTask, '1', { ...attempt, execution_id: explicitDate, day: earlier }), 'applied')
  assert.equal((await history(dateTask, '2', 0, explicitDate)).rows[0].logical_day, earlier)
  assert.equal((await find(dateTask)).occurrence.planned_day, earlier)
  const deleteRequest = randomUUID()
  assert.equal(await write('delete', dateTask, '2', {}, deleteRequest), 'applied')
  assert.equal(await write('delete', dateTask, '2', {}, deleteRequest), 'unavailable')
  await admin.query('delete from public.user_settings where user_id=$1', [a])
  console.log('PASS: server logical-day intent, exact-date logging and replay across day changes')

  const pages = randomUUID()
  assert.equal(await write('create', pages, null, { title: 'Pages', metric: 'count', unit_label: 'кг' }), 'applied')
  const originalUnit = (await find(pages)).quantity_unit_id
  assert.equal(await write('configure', pages, '0', { metric: 'count', unit_label: 'л', unit_change: 'replace',
    target_max: '50' }), 'confirm_unit_replace')
  assert.equal(await write('configure', pages, '0', { metric: 'count', unit_label: 'л', unit_change: 'replace',
    target_min: null, target_max: '50' }), 'applied')
  const configured = await find(pages)
  assert.notEqual(configured.quantity_unit_id, originalUnit)
  assert.equal(configured.occurrence.target_max, '50')
  assert.equal(configured.occurrence.goal_override, null)
  assert.equal(await write('correct_goal', pages, '1', { target_max: '30' }), 'applied')
  assert.equal(await write('configure', pages, '2', { metric: 'binary' }), 'metric_has_history')
  assert.equal(await write('correct_goal', pages, '2', { target_max: '50' }), 'applied')
  const executed = new Set()
  for (let i = 1; i <= 52; i++) {
    const rowId = randomUUID()
    executed.add(rowId)
    assert.equal(await write('add_execution', pages, String(i + 2), { execution_id: rowId, amount: '1', day: today }), 'applied')
  }
  assert.equal((await find(pages)).result_total, '52')
  const firstPage = (await history(pages, '55')).rows
  const secondPage = (await history(pages, '55', 50)).rows
  assert.equal(firstPage.length, 51)
  assert.equal(secondPage.length, 2)
  assert.deepEqual(new Set([...firstPage.slice(0, 50), ...secondPage].map(row => row.id)), executed)
  assert.equal(await write('correct_goal', pages, '54', { target_min: '2' }), 'conflict')

  assert.equal(await load2(foreign, a), null)
  assert.equal(await history(pages, '55', 0, null, foreign, b), null)
  assert.equal(await command(foreign, b, 'assign', pages, '55', { day: today }), 'unavailable')
  assert.equal(await command(foreign, a, 'delete', pages, '55'), 'unavailable')
  assert.equal(await scalar(foreign, 'select count(*)::int as value from public.planner_quantity_goal_overrides'), 0)
  for (const table of ['planner_execution_receipts', 'planner_quantity_requests']) {
    await assert.rejects(owner.query(`select * from public.${table}`), { code: '42501' })
  }
  for (const table of ['tasks', 'task_occurrences', 'task_executions', 'planner_quantity_goal_overrides']) {
    await assert.rejects(owner.query(`delete from public.${table}`), { code: '42501' })
  }
  await assert.rejects(load2(anon, a), { code: '42501' })
  await assert.rejects(command(anon, a, 'archive', pages, '55'), { code: '42501' })
  await assert.rejects(history(pages, '55', 0, null, anon, a), { code: '42501' })
  const noAccount = await connect('authenticated')
  assert.equal(await mutate(noAccount, a, 'archive', pages, { version: '53' }), 'unavailable')
  assert.equal(await command(noAccount, a, 'archive', pages, '53'), 'unavailable')
  await assert.rejects(owner.query(`select public.planner_mutate_binary_internal($1,'archive',$2,'53',null,null,null)`, [a, pages]), { code: '42501' })
  await admin.query("insert into public.user_settings (user_id,time_zone,logical_day_start) values ($1,'Europe/Kyiv','04:00')", [a])
  async function probeWithoutWrites() {
    const tables = ['tasks', 'task_occurrences', 'task_executions', 'user_settings', 'planner_quantity_preferences',
      'planner_quantity_goal_overrides', 'planner_quantity_requests', 'planner_execution_receipts', 'planner_creation_receipts']
    const snapshot = async () => {
      const rows = {}
      for (const table of tables) rows[table] = await scalar(admin,
        `select coalesce(jsonb_agg(to_jsonb(r) order by to_jsonb(r)::text), '[]') as value from public.${table} r`)
      return rows
    }
    const before = await snapshot()
    assert.ok(await load2())
    assert.equal(await command(owner, a, null, null, null, {}, null), 'unavailable')
    assert.equal(await history(null, null, 0, null), null)
    assert.equal(await setMode(owner, a, null, null), 'invalid')
    assert.deepEqual(await snapshot(), before)
  }
  await probeWithoutWrites()
  assert.equal((await load2()).settings.quantity_history_mode, 'simple')
  assert.equal(await setMode(foreign, a, 'detailed', '0'), 'unavailable')
  assert.equal(await setMode(owner, a, 'x', '0'), 'invalid')
  assert.equal(await setMode(owner, a, null, null), 'invalid')
  await owner.query('begin')
  assert.equal(await setMode(owner, a, 'detailed', '0'), 'applied')
  const initialModeRace = setMode(tab, a, 'simple', '0')
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await initialModeRace, 'conflict')
  assert.deepEqual((await load2()).settings, {
    quantity_history_mode: 'detailed', quantity_history_version: '1', time_zone: 'Europe/Kyiv', logical_day_start: '04:00:00',
  })
  assert.equal(await setMode(tab, a, 'simple', '1'), 'applied')
  assert.equal(await setMode(owner, a, 'detailed', '0'), 'conflict')
  assert.equal((await load2()).settings.quantity_history_mode, 'simple')
  await owner.query('begin')
  assert.equal(await setMode(owner, a, 'detailed', '2'), 'applied')
  const laterModeRace = setMode(tab, a, 'simple', '2')
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await laterModeRace, 'conflict')
  assert.equal(await scalar(foreign, 'select count(*)::int as value from public.planner_quantity_preferences'), 0)
  await assert.rejects(owner.query("update public.planner_quantity_preferences set history_mode='detailed'"), { code: '42501' })
  await assert.rejects(setMode(anon, a, 'simple', '3'), { code: '42501' })
  assert.equal(await version(pages), '55')
  await probeWithoutWrites()
  // The legacy suite later inserts its own settings fixture.
  await admin.query('delete from public.user_settings where user_id=$1', [a])
  assert.equal((await load2()).settings.quantity_history_version, '3')
  assert.equal(await write('delete', pages, '55'), 'applied')
  console.log('PASS: Quantity page consistency, grants/RLS, settings isolation and no mutation of task versions')

  const rollback = randomUUID()
  await admin.query(`create function public.reject_quantity_receipt() returns trigger language plpgsql as $$
    begin if new.task_id = '${rollback}' then raise exception 'Injected receipt failure'; end if; return new; end $$;
    create trigger reject_quantity_receipt before insert on public.planner_quantity_requests
    for each row execute function public.reject_quantity_receipt();`)
  await assert.rejects(write('create', rollback, null, payload), { code: 'P0001' })
  assert.equal(await find(rollback), undefined)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_creation_receipts where task_id=$1', [rollback]), 0)
  await admin.query('drop trigger reject_quantity_receipt on public.planner_quantity_requests')
  assert.equal(await write('create', rollback, null, payload), 'applied')
  await admin.query(`create trigger reject_quantity_receipt before insert on public.planner_quantity_requests
    for each row execute function public.reject_quantity_receipt();`)
  const rolled = randomUUID()
  const rolledReq = randomUUID()
  await assert.rejects(write('add_execution', rollback, '0', { ...attempt, execution_id: rolled }, rolledReq), { code: 'P0001' })
  assert.equal((await find(rollback)).planner_version, '0')
  assert.equal((await find(rollback)).execution_count, '0')
  await admin.query('drop trigger reject_quantity_receipt on public.planner_quantity_requests')
  assert.equal(await write('add_execution', rollback, '0', { ...attempt, execution_id: rolled }, rolledReq), 'applied')
  assert.equal(await write('delete_execution', rollback, '1', { execution_id: rolled }), 'applied')
  await admin.query(`create trigger reject_quantity_receipt before insert on public.planner_quantity_requests
    for each row execute function public.reject_quantity_receipt();`)
  const beforeReplace = await find(rollback)
  const rollbackReplaceReq = randomUUID()
  const rollbackReplace = { ...replace, target_max: '7.5', step: '3' }
  await assert.rejects(write('configure_plan_goal', rollback, '2', { ...countGoal('22'), plan_goal: bounds('8') }), { code: 'P0001' })
  assert.deepEqual(await find(rollback), beforeReplace)
  await assert.rejects(write('configure', rollback, '2', rollbackReplace, rollbackReplaceReq), { code: 'P0001' })
  assert.deepEqual(await find(rollback), beforeReplace)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_quantity_requests where request_id=$1', [rollbackReplaceReq]), 0)
  await admin.query('drop trigger reject_quantity_receipt on public.planner_quantity_requests')
  assert.equal(await write('configure', rollback, '2', rollbackReplace, rollbackReplaceReq), 'applied')
  const rollbackReplaced = await find(rollback)
  assert.notEqual(rollbackReplaced.quantity_unit_id, beforeReplace.quantity_unit_id)
  assert.deepEqual([rollbackReplaced.quantity_step, rollbackReplaced.target_max, rollbackReplaced.occurrence.target_max],
    ['3', '7.5', '7.5'])
  assert.equal(await write('delete', rollback, '3'), 'applied')
  assert.equal(await binary('delete', sw, { version: '7' }), 'applied')
  console.log('PASS: atomic Quantity rollback after writes and safe identical retry')
}
