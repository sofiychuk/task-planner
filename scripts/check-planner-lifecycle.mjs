import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export const lifecycleMigration = '20261209000000_planner_lifecycle'

export async function checkLifecycle({ admin, connect, scalar, waitForLock, migrate, staleCommands = false }) {
  const account = randomUUID(), other = randomUUID()
  const historical = randomUUID(), historicalFact = randomUUID(), otherTask = randomUUID(), otherFact = randomUUID()
  await admin.query("set time zone 'UTC'")
  await admin.query('insert into auth.users (id) values ($1),($2)', [account, other])
  const owner = await connect('authenticated', account), tab = waitForLock && await connect('authenticated', account)
  const foreign = waitForLock && await connect('authenticated', other)
  await owner.query("set time zone 'UTC'")
  const v1 = (action, id, version = null, day = null, execution = null, client = owner) =>
    scalar(client, 'select public.planner_mutate($1,$2,$3,$4,$5,$6,$7) as value',
      [account, action, id, version, action === 'create' ? 'Boolean' : action === 'rename' ? 'Renamed Boolean' : null, day, execution])
  const v2 = (action, id, version = null, payload = {}, request = randomUUID(), client = owner) =>
    scalar(client, 'select public.planner_mutate_v2($1,$2,$3,$4,$5,$6) as value', [account, action, id, request, version, payload])
  const settings = (zone, boundary, version, client = owner) =>
    scalar(client, 'select public.planner_set_calendar($1,$2,$3,$4) as value', [account, zone, boundary, version])
  const policy = (zone, boundary, deadline, version, client = owner) =>
    scalar(client, 'select public.planner_set_calendar_policy($1,$2,$3,$4,$5) as value', [account, zone, boundary, deadline, version])
  const extend = (week, deadline, version, client = owner) =>
    scalar(client, 'select public.planner_extend_week($1,$2,$3,$4) as value', [account, week, deadline, version])
  const week = (day, client = owner) => scalar(client, 'select public.planner_week_status($1,$2) as value', [account, day])
  const revision = () => load().then(x => x.settings.planner_calendar_version)
  const load = (client = owner) => scalar(client, 'select public.planner_load_v2($1) as value', [account])
  const item = async id => (await load()).items.find(x => x.id === id)
  const history = (id, version) => scalar(owner, 'select public.planner_execution_history($1,$2,$3) as value', [account, id, version])
  const clock = iso => admin.query('update public.lifecycle_test_clock set instant = $1', [iso])
  const raw = id => scalar(admin, `select to_jsonb(e) - 'planner_binary_retained' as value
    from public.task_executions e where id=$1`, [id])
  const quantity = day => ({ title: 'Quantity', metric: 'count', target_min: '5', target_max: '10', unit_label: 'kg', day })
  let checks = 0
  const eq = async (actual, expected) => { assert.deepEqual(await actual, expected); checks++ }
  const denied = async attempt => { await assert.rejects(attempt, { code: '42501' }); checks++ }

  // Upgrade a real v1 positive fact; conversion must not rewrite the row.
  await admin.query('insert into public.tasks(id,user_id,title) values ($1,$2,$3)', [historical, account, 'Legacy Boolean'])
  await admin.query("insert into public.task_occurrences (id,user_id,task_id,planned_day) values ($1,$2,$1,'2026-06-21')",
    [historical, account])
  await admin.query(`insert into public.task_executions
    (id,user_id,task_id,occurrence_id,metric,result_amount,logical_day,performed_at,created_at)
    values ($1,$2,$3,$3,'binary',1,'2026-06-21',null,'2026-06-21T20:00Z')`, [historicalFact, account, historical])
  await admin.query("insert into public.tasks(id,user_id,title) values ($1,$2,'Other Boolean')", [otherTask, other])
  await admin.query("insert into public.task_occurrences (id,user_id,task_id,planned_day) values ($1,$2,$1,'2026-06-21')",
    [otherTask, other])
  await admin.query(`insert into public.task_executions
    (id,user_id,task_id,occurrence_id,metric,result_amount,logical_day)
    values ($1,$2,$3,$3,'binary',1,'2026-06-21')`, [otherFact, other, otherTask])
  const initialRaw = await raw(historicalFact)
  await migrate()
  if (foreign) {
    await eq(load(foreign), null)
    await eq(v2('correct_execution', historical, '0', {}, randomUUID(), foreign), 'unavailable')
    await denied(foreign.query("update public.user_settings set time_zone='UTC'"))
  }
  await admin.query(`
    create table public.lifecycle_test_clock (instant timestamptz not null);
    insert into public.lifecycle_test_clock values ('2026-06-28T21:45Z');
    grant select on public.lifecycle_test_clock to authenticated;
    create or replace function public.planner_write_time() returns timestamptz
        language sql volatile set search_path = '' as $$ select instant from public.lifecycle_test_clock $$;
    create or replace function public.planner_read_time() returns timestamptz
        language sql stable set search_path = '' as $$ select instant from public.lifecycle_test_clock $$;
  `)
  await eq(raw(historicalFact), initialRaw)
  await eq(item(historical).then(x => x.lifecycle.state), 'completed_manual')
  await eq(item(historical).then(x => x.lifecycle.week_closed), true)
  await eq(v1('complete', historical, '0', '2026-06-21', historicalFact), 'unchanged')
  for (const action of ['rename', 'assign', 'delete', 'undo', 'repair']) {
    await eq(v1(action, historical, '0', null, historicalFact), 'week_closed')
  }
  await eq(v1('archive', historical, '0'), 'applied')
  await eq(v1('delete', historical, '1'), 'week_closed')
  await eq(v1('restore', historical, '1'), 'applied')
  const rejectedCreate = randomUUID()
  await eq(v1('create', rejectedCreate, null, '2026-06-21'), 'week_closed')
  await eq(v1('create', rejectedCreate, null, '2026-06-21'), 'week_closed')
  await eq(v1('create', rejectedCreate), 'creation_consumed')
  await eq(v2('create', rejectedCreate, null, quantity(null)), 'creation_consumed')
  await eq(item(rejectedCreate), undefined)
  await eq(v2('create', randomUUID(), null, quantity('2026-06-21')), 'week_closed')
  const correctionId = randomUUID()
  const binaryCorrection = { execution_id: historicalFact, change_kind: 'amount', amount: '0', reason: 'Wrong checkbox' }
  await eq(v2('correct_execution', historical, '2', { ...binaryCorrection, reason: ' \t ' }), 'invalid')
  await eq(v2('correct_execution', historical, '2', binaryCorrection, correctionId), 'applied')
  await eq(v2('correct_execution', historical, '2', binaryCorrection, correctionId), 'replayed')
  await eq(v2('correct_execution', historical, '2', { ...binaryCorrection, reason: 'Other' }, correctionId), 'request_conflict')
  await eq(item(historical).then(x => [x.lifecycle.state, x.effective_result, x.result_corrected]),
    ['completed_manual', false, true])
  await eq(raw(historicalFact), initialRaw)

  await denied(owner.query("update public.task_executions set result_amount=0"))
  await denied(owner.query("delete from public.planner_execution_corrections"))
  await denied(owner.query("delete from public.planner_calendar_seals"))
  await denied(owner.query("delete from public.planner_week_extensions"))
  await denied(owner.query("select * from public.planner_closed_boolean_creates"))
  await denied(owner.query("delete from public.user_settings"))
  await denied(owner.query('select public.planner_mutate_v2_legacy($1,null,null,null)', [account]))
  await denied(owner.query('select public.planner_mutate_v1_legacy($1,null,null)', [account]))
  await denied(owner.query('select public.planner_mutate_binary_internal($1,null,null)', [account]))

  const current = randomUUID(), moved = randomUUID(), manual = randomUUID(), currentFact = randomUUID(), datedBoolean = randomUUID()
  const undated = randomUUID(), undatedFact = randomUUID(), undatedCount = randomUUID(), countFact = randomUUID()
  await eq(v2('create', current, null, quantity('2026-06-28')), 'applied')
  await eq(v1('create', moved, null, '2026-06-28'), 'applied')
  await eq(v1('assign', moved, '0', '2026-07-01'), 'applied')
  await eq(v1('create', datedBoolean, null, '2026-06-28'), 'applied')
  await eq(v1('rename', datedBoolean, '0'), 'applied')
  await eq(v2('create', manual, null, quantity('2026-06-28')), 'applied')
  await eq(v2('complete_manual', manual, '0'), 'applied')
  await eq(item(manual).then(x => [x.lifecycle.state, x.result_total, x.execution_count]), ['completed_manual', null, '0'])
  await eq(v2('rename', manual, '1', { title: 'Locked' }), 'manual_completed')
  await eq(v2('reopen', manual, '1'), 'applied')
  await eq(v2('complete_manual', manual, '2'), 'applied')
  await eq(v1('create', undated), 'applied')
  await eq(v1('complete', undated, '0', null, undatedFact), 'applied')
  await eq(v2('create', undatedCount, null, quantity(null)), 'applied')
  await eq(v2('add_execution', undatedCount, '0', { execution_id: countFact, amount: '1', day: '2026-06-28' }), 'applied')
  const add = { execution_id: currentFact, amount: '7.25', day: '2026-06-28', day_intent: 'today' }
  const addRequest = randomUUID()
  await eq(v2('add_execution', current, '0', add, addRequest), 'applied')
  await eq(item(current).then(x => [x.lifecycle.state, x.result_total]), ['open', '7.25'])
  await eq(v2('correct_execution', current, '1', { ...binaryCorrection, execution_id: currentFact }), 'not_historical')

  // Kyiv goes into Monday first. The owner can move the still-open deadline
  // immediately, but going back to UTC cannot reopen the week just sealed.
  await eq(settings('Europe/Kyiv', '01:00', '0'), 'applied')
  await eq(load().then(x => [x.logical_day, x.oldest_open_week]), ['2026-06-28', '2026-06-22'])
  await eq(clock('2026-06-28T22:00:00Z').then(() => load()).then(x => [x.logical_day, x.oldest_open_week]),
    ['2026-06-29', '2026-06-29'])
  await eq(settings('UTC', '00:00', '1'), 'applied')
  await eq(settings('Asia/Kathmandu', '00:00', '1'), 'conflict')
  await eq(load().then(x => [x.logical_day, x.oldest_open_week]), ['2026-06-28', '2026-06-29'])
  await eq(v1('create', datedBoolean, null, '2026-06-28'), 'unchanged')
  await eq(v1('rename', datedBoolean, '0'), 'unchanged')
  await eq(v1('rename', datedBoolean, '1'), 'week_closed')
  await eq(item(datedBoolean).then(x => x.planner_version), '1')
  await eq(item(current).then(x => [x.lifecycle.state, x.lifecycle.closes_at, x.result_total]),
    ['closed_auto', '2026-06-28T22:00:00+00:00', '7.25'])
  await eq(item(manual).then(x => [x.lifecycle.state, x.lifecycle.week_closed]), ['completed_manual', true])
  await eq(v2('reopen', manual, '3'), 'week_closed')
  await eq(item(moved).then(x => [x.lifecycle.state, x.occurrence.original_day, x.occurrence.planned_day]),
    ['open', '2026-06-28', '2026-07-01'])
  await eq(v2('add_execution', current, '0', add, addRequest), 'replayed')
  for (const action of ['rename', 'assign', 'delete', 'repair', 'configure', 'configure_plan_goal',
    'correct_goal', 'add_execution', 'edit_execution', 'delete_execution']) {
    await eq(v2(action, current, '1', { ...add, day: '2026-06-29' }), 'week_closed')
  }
  await eq(v2('delete_execution', undatedCount, '1', { execution_id: countFact }), 'week_closed')
  await eq(v2('edit_execution', undatedCount, '1', { execution_id: countFact, amount: '2', day: '2026-06-20' }), 'week_closed')
  await eq(v2('delete', undatedCount, '1'), 'week_closed')
  await eq(v2('assign', undatedCount, '1', { day: '2026-06-21' }), 'week_closed')
  await eq(v1('undo', undated, '1', null, undatedFact), 'applied')
  await eq(item(undated).then(x => [x.lifecycle.state, x.effective_result, x.execution_count]), ['open', true, '1'])
  await eq(v1('delete', undated, '2'), 'week_closed')
  await clock('2026-06-29T13:00Z')
  await eq(v2('add_execution', undatedCount, '1', {
    execution_id: randomUUID(), amount: '2', day: '2026-06-28', day_intent: 'today',
  }), 'week_closed')
  await eq(v1('complete', undated, '2', null, randomUUID()), 'applied')
  await eq(item(undated).then(x => [x.lifecycle.state, x.execution_count]), ['completed_manual', '2'])
  await eq(v2('archive', current, '1'), 'applied')
  await eq(v2('restore', current, '2'), 'applied')
  const preserved = await raw(currentFact)
  const adjust = { execution_id: currentFact, change_kind: 'amount', amount: '2.375', reason: 'Measured again' }
  if (tab) {
    await owner.query('begin')
    try {
      await eq(v2('correct_execution', current, '3', { ...adjust, amount: '3' }), 'applied')
      const waiting = v2('correct_execution', current, '3', adjust, randomUUID(), tab)
      await waitForLock(admin, tab, owner)
      await owner.query('commit')
      await eq(waiting, staleCommands ? 'stale_version' : 'conflict')
    } catch (cause) { await owner.query('rollback'); throw cause }
    await eq(item(current).then(x => x.result_total), '3')
  } else {
    await eq(v2('correct_execution', current, '3', { ...adjust, amount: '3' }), 'applied')
  }
  await eq(v2('correct_execution', current, '3', adjust), staleCommands ? 'stale_version' : 'conflict')
  if (tab) {
    await owner.query('begin')
    try {
      await eq(v2('correct_execution', current, '4', adjust, correctionId), 'applied')
      const waiting = v2('archive', current, '4', {}, correctionId, tab)
      await waitForLock(admin, tab, owner)
      await owner.query('commit')
      await eq(waiting, 'request_conflict')
    } catch (cause) { await owner.query('rollback'); throw cause }
  } else await eq(v2('correct_execution', current, '4', adjust, correctionId), 'applied')
  await eq(v2('correct_execution', current, '4', adjust, correctionId), 'replayed')
  await eq(v2('archive', undatedCount, '1', {}, correctionId), 'applied')
  await eq(v2('archive', undatedCount, '1', {}, correctionId), 'replayed')
  await eq(scalar(owner, `select count(*)::int as value from public.planner_execution_corrections where request_id=$1`,
    [correctionId]), 2)
  if (foreign) {
    await eq(scalar(foreign, `select count(*)::int as value from public.planner_execution_corrections where request_id=$1`,
      [correctionId]), 0)
    await eq(v2('correct_execution', current, '4', adjust, correctionId, foreign), 'unavailable')
    await eq(scalar(foreign, `select public.planner_mutate_v2($1,'correct_execution',$2,$3,'0',$4) as value`,
      [other, otherTask, correctionId, { ...binaryCorrection, execution_id: otherFact }]), 'applied')
    await eq(scalar(foreign, `select count(*)::int as value from public.planner_execution_corrections where request_id=$1`,
      [correctionId]), 1)
    await eq(scalar(owner, `select count(*)::int as value from public.planner_execution_corrections where request_id=$1`,
      [correctionId]), 2)
  }
  const dateChange = { execution_id: currentFact, change_kind: 'date', day: '2026-06-29', reason: 'Wrong date' }
  await eq(v2('correct_execution', current, '5', { ...dateChange, day: '2026-07-01' }), 'invalid')
  await eq(v2('correct_execution', current, '5', dateChange), 'applied')
  await eq(item(current).then(x => [x.result_total, x.lifecycle.state]), ['2.375', 'closed_auto'])
  await eq(history(current, '6').then(x => [x.rows[0].logical_day, x.rows[0].performed_at]), ['2026-06-29', null])
  await eq(v2('correct_execution', current, '6', { execution_id: currentFact, change_kind: 'void', reason: 'Duplicate' }), 'applied')
  await eq(item(current).then(x => [x.result_total, x.execution_count, x.history_count]), [null, '0', '1'])
  await eq(history(current, '7').then(x => x.rows[0].corrections.map(y => [y.sequence, y.change_kind, y.old_amount, y.new_amount])),
    [['1', 'amount', '7.25', '3'], ['2', 'amount', '3', '2.375'], ['3', 'date', '2.375', '2.375'], ['4', 'void', '2.375', '2.375']])
  await eq(history(current, '6'), { status: 'conflict' })
  await eq(raw(currentFact), preserved)

  const deadline = (week, zone, boundary, grace = null, oneOff = null) =>
    scalar(owner, 'select public.planner_week_deadline($1,$2,$3,$4,$5)::text as value', [week, zone, boundary, grace, oneOff])
  await eq(deadline('2026-03-23', 'Europe/Kyiv', '04:00'), '2026-03-30 01:00:00+00')
  await eq(deadline('2026-10-19', 'Europe/Kyiv', '04:00'), '2026-10-26 02:00:00+00')
  await eq(deadline('2026-06-22', 'Asia/Kathmandu', '00:00'), '2026-06-28 18:15:00+00')
  await eq(deadline('2026-06-22', 'UTC', '04:00', null, '03:00'), '2026-06-29 04:00:00+00')
  await eq(deadline('2026-06-22', 'UTC', '04:00', '20:00', '03:00'), '2026-06-29 20:00:00+00')
  await eq(deadline('2026-06-22', 'UTC', '04:00', '20:00', '21:00'), '2026-06-29 21:00:00+00')
  await eq(deadline('2022-10-24', 'America/Nuuk', '00:00'),
    await scalar(owner, "select timezone('America/Nuuk','2022-10-31 00:00'::timestamp)::text as value"))
  if (tab) {
    // The locked request is submitted before midnight but admitted after it.
    await clock('2026-07-05T23:59:59.999Z')
    const atBoundary = randomUUID()
    await eq(v2('create', atBoundary, null, quantity('2026-07-05')), 'applied')
    await admin.query('begin')
    try {
      await admin.query('select public.planner_calendar_lock($1)', [account])
      const waiting = v2('complete_manual', atBoundary, '0', {}, randomUUID(), tab)
      await waitForLock(owner, tab, admin)
      await clock('2026-07-06T00:00:00Z')
      await admin.query('commit')
      await eq(waiting, 'week_closed')
      await eq(item(atBoundary).then(x => [x.lifecycle.state, x.planner_version]), ['closed_auto', '0'])
    } catch (cause) { await admin.query('rollback'); throw cause }
  }
  // Exercise the actual reads and writes with Kyiv's post-DST UTC+02:00,
  // then with its post-DST UTC+03:00 in spring. Expected UTC times are literal.
  await clock('2026-10-25T23:50:00Z')
  let calendarVersion = await revision()
  await eq(policy('Europe/Kyiv', '02:00', '20:00', calendarVersion), 'applied')
  calendarVersion = await revision()
  await eq(week('2026-10-25').then(x => [x.closes_at, x.week_closed, x.monday_deadline]),
    ['2026-10-26T18:00:00+00:00', false, '20:00:00'])
  await eq(extend('2026-10-19', '18:00', calendarVersion), 'not_an_extension')
  await eq(extend('2026-10-19', '24:00', calendarVersion), 'invalid')
  await eq(extend('2026-10-25', '21:00', calendarVersion), 'invalid')
  await eq(extend('2026-10-19', '21:00', calendarVersion), 'applied')
  await eq(extend('2026-10-19', '22:00', calendarVersion), 'conflict')
  calendarVersion = await revision()
  await eq(week('2026-10-25').then(x => [x.closes_at, x.week_extension]), ['2026-10-26T19:00:00+00:00', '21:00:00'])
  await eq(settings('UTC', '04:00', calendarVersion), 'applied')
  await eq(week('2026-10-25').then(x => [x.closes_at, x.week_extension]), ['2026-10-26T21:00:00+00:00', '21:00:00'])
  await eq(settings('Europe/Kyiv', '02:00', await revision()), 'applied')
  calendarVersion = await revision()
  const graceQuantity = randomUUID(), graceBinary = randomUUID(), graceFact = randomUUID(), graceRequest = randomUUID()
  await clock('2026-10-26T18:59:59.999Z')
  await eq(load().then(x => [x.logical_day, x.oldest_open_week, x.next_close_at]),
    ['2026-10-26', '2026-10-19', '2026-10-26T19:00:00+00:00'])
  await eq(v1('create', graceBinary, null, '2026-10-25'), 'applied')
  await eq(v2('create', graceQuantity, null, quantity('2026-10-25')), 'applied')
  const gracePayload = { execution_id: graceFact, amount: '2', day: '2026-10-25' }
  await eq(v2('add_execution', graceQuantity, '0', gracePayload, graceRequest), 'applied')
  await eq(item(graceQuantity).then(x => x.lifecycle.closes_at), '2026-10-26T19:00:00+00:00')
  if (tab) {
    await admin.query('begin')
    try {
      await admin.query('select public.planner_calendar_lock($1)', [account])
      const waiting = extend('2026-10-19', '22:00', calendarVersion, tab)
      await waitForLock(owner, tab, admin)
      await clock('2026-10-26T19:00:00Z')
      await admin.query('commit')
      await eq(waiting, 'week_closed')
    } catch (cause) { await admin.query('rollback'); throw cause }
  } else await clock('2026-10-26T19:00:00Z')
  await eq(v1('rename', graceBinary, '0'), 'week_closed')
  await eq(v1('create', graceBinary, null, '2026-10-25'), 'unchanged')
  await eq(v2('add_execution', graceQuantity, '0', gracePayload, graceRequest), 'replayed')
  await eq(v2('edit_execution', graceQuantity, '1', gracePayload), 'week_closed')
  await eq(history(graceQuantity, '1').then(x => [x.rows.length, x.rows[0].historical]), [1, true])
  await eq(policy('UTC', '00:00', '23:00', calendarVersion), 'applied')
  await eq(week('2026-10-25').then(x => [x.closes_at, x.week_closed]), ['2026-10-26T19:00:00+00:00', true])
  await eq(extend('2026-10-19', '23:30', await revision()), 'week_closed')

  await clock('2026-11-02T18:00:00Z') // UTC permanent deadline is still 23:00.
  calendarVersion = await revision()
  await eq(policy('UTC', '00:00', null, calendarVersion), 'deadline_passed')
  await eq(policy('UTC', '00:00', '18:00', calendarVersion), 'deadline_passed')
  await eq(policy('UTC', '00:00', '20:00', calendarVersion), 'applied')
  calendarVersion = await revision()
  await eq(week('2026-11-01').then(x => x.closes_at), '2026-11-02T20:00:00+00:00')
  await eq(settings('Europe/Kyiv', '00:00', calendarVersion), 'deadline_passed')
  await eq(settings('UTC', '04:00', calendarVersion), 'applied')
  await eq(load().then(x => x.settings.monday_deadline), '20:00:00')
  calendarVersion = await revision()
  await clock('2026-11-02T20:00:00Z')
  await eq(policy('UTC', '00:00', null, calendarVersion), 'applied')
  await eq(week('2026-11-01').then(x => [x.closes_at, x.week_closed]), ['2026-11-02T20:00:00+00:00', true])
  await eq(week('2026-11-08').then(x => x.closes_at), '2026-11-09T00:00:00+00:00')
  if (foreign) {
    await eq(week('2026-10-25', foreign), null)
    await eq(extend('2026-11-09', '22:00', await revision(), foreign), 'unavailable')
    await eq(policy('UTC', '00:00', '22:00', await revision(), foreign), 'unavailable')
  }
  await clock('2027-03-28T20:00:00Z')
  await eq(policy('Europe/Kyiv', '04:00', '20:00', await revision()), 'applied')
  await eq(week('2027-03-28').then(x => x.closes_at), '2027-03-29T17:00:00+00:00')
  await clock('2027-03-29T16:59:59.999Z')
  const springTask = randomUUID()
  if (tab) {
    await owner.query('begin')
    try {
      await eq(v1('create', springTask, null, '2027-03-28'), 'applied')
      const waiting = v1('create', springTask, null, '2027-03-28', null, tab)
      await waitForLock(admin, tab, owner)
      await clock('2027-03-29T17:00:00Z')
      await owner.query('commit')
      await eq(waiting, 'unchanged')
    } catch (cause) { await owner.query('rollback'); throw cause }
  } else {
    await eq(v1('create', springTask, null, '2027-03-28'), 'applied')
    await clock('2027-03-29T17:00:00Z')
  }
  await eq(item(springTask).then(x => [x.lifecycle.week_closed, x.planner_version]), [true, '0'])
  await eq(v2('create', randomUUID(), null, quantity('2027-03-28')), 'week_closed')
  console.log(`PASS: lifecycle upgrade, API matrix, effective history, calendar and replay (${checks} assertions)`)
  return checks
}
