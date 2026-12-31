import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'

export const accountZoneMigration = '20261211000000_planner_account_time_zones'

export async function checkAccountZones({ admin, connect, scalar, waitForLock, migrate }) {
  const account = uuid(), fresh = uuid(), foreignId = uuid(), aliasAccount = uuid()
  const inheritedId = uuid(), policyId = uuid(), settersId = uuid(), lomeId = uuid()
  const a = uuid(), b = uuid()
  await admin.query(`
    create table public.r1_test_clock (instant timestamptz not null);
    insert into public.r1_test_clock values ('2026-06-28T12:00Z');
    grant select on public.r1_test_clock to authenticated;
    create or replace function public.planner_write_time() returns timestamptz
        language sql volatile set search_path = '' as $$ select instant from public.r1_test_clock $$;
    create or replace function public.planner_read_time() returns timestamptz
        language sql stable set search_path = '' as $$ select instant from public.r1_test_clock $$;
  `)
  await admin.query('insert into auth.users values ($1), ($2), ($3), ($4), ($5), ($6), ($7), ($8)',
    [account, fresh, foreignId, aliasAccount, inheritedId, policyId, settersId, lomeId])
  const inherited = await connect('authenticated', inheritedId)
  const explicit = await connect('authenticated', account)
  // Exercise real pre-migration origins rather than inferring from the row.
  assert.equal(await scalar(inherited, "select public.planner_extend_week($1,'2026-06-22','02:00','0') as value",
    [inheritedId]), 'applied')
  assert.equal(await scalar(explicit, "select public.planner_set_calendar($1,'UTC','01:00','0') as value", [account]), 'applied')
  await admin.query("insert into public.user_settings(user_id, time_zone) values ($1,'Europe/Kiev')", [aliasAccount])
  await migrate()
  const owner = await connect('authenticated', account), tab = await connect('authenticated', account)
  const newOwner = await connect('authenticated', fresh), foreign = await connect('authenticated', foreignId)
  const aliased = await connect('authenticated', aliasAccount), anon = await connect('anon')
  const policyOwner = await connect('authenticated', policyId), setterOwner = await connect('authenticated', settersId)
  const lomeOwner = await connect('authenticated', lomeId)
  await owner.query("set time zone 'UTC'")
  const read = (detected = null, profile = null, client = owner, id = account) => scalar(client,
    'select public.planner_read_account_zone($1,$2,$3) as value', [id, detected, profile])
  const write = (action, zone, profile, version, client = owner, id = account) => scalar(client,
    'select public.planner_change_account_zone($1,$2,$3,$4,$5,$6) as value',
    [id, action, zone, profile, version?.calendar_version, version?.zone_version])
  const mutate = async (action, zone, profile = a) => write(action, zone, profile, await read())
  const load = (api = 'planner_load') => scalar(owner, `select public.${api}($1) as value`, [account])
  const clock = iso => admin.query('update public.r1_test_clock set instant=$1', [iso])
  const policy = (zone, boundary, deadline, v) => scalar(owner,
    'select public.planner_set_calendar_policy($1,$2,$3,$4,$5) as value', [account, zone, boundary, deadline, v])
  const week = day => scalar(owner, 'select public.planner_week_status($1,$2) as value', [account, day])
  let checks = 0
  const eq = async (value, expected) => { assert.deepEqual(await value, expected); checks += 1 }
  const denied = async promise => { await assert.rejects(promise, { code: '42501' }); checks += 1 }
  try {
    const utc = await read('Etc/UTC')
    await eq([utc.primary, utc.active, utc.detected_key, utc.active_key, utc.zone_version], ['UTC', 'UTC', 'Etc/UTC', 'Etc/UTC', '0'])
    await eq(write('initialize', 'Asia/Tokyo', null, utc), 'unchanged')
    const inheritedUtc = await read('Asia/Tokyo', null, inherited, inheritedId)
    await eq([inheritedUtc.primary, inheritedUtc.active, inheritedUtc.active_key, inheritedUtc.detected_key],
      ['UTC', 'UTC', 'Etc/UTC', 'Asia/Tokyo'])
    await eq(write('initialize', 'Asia/Tokyo', null, inheritedUtc, inherited, inheritedId), 'unchanged')
    await eq(write('primary', 'Asia/Tokyo', null, inheritedUtc, inherited, inheritedId), 'applied')
    await eq(read('Asia/Tokyo', null, inherited, inheritedId).then(row => row.primary), 'Asia/Tokyo')
    // Setters accept an explicit zone; even UTC equal to fallback configures it.
    await eq(scalar(policyOwner, "select public.planner_set_calendar_policy($1,'UTC','00:00','06:00','0') as value",
      [policyId]), 'applied')
    await eq(read(null, null, policyOwner, policyId).then(row => [row.primary, row.zone_version]), ['UTC', '1'])
    await eq(scalar(setterOwner, "select public.planner_set_calendar($1,'UTC','00:00','0') as value", [settersId]), 'applied')
    await eq(read(null, null, setterOwner, settersId).then(row => [row.primary, row.zone_version]), ['UTC', '1'])
    const kyiv = await read('Europe/Kyiv', null, aliased, aliasAccount)
    await eq([kyiv.primary, kyiv.active, kyiv.detected_key, kyiv.active_key], ['Europe/Kiev', 'Europe/Kiev', 'Europe/Kyiv', 'Europe/Kyiv'])
    await eq(write('primary', 'Europe/Kyiv', null, kyiv, aliased, aliasAccount), 'unchanged')
    const lome = await read('Africa/Lome', null, lomeOwner, lomeId)
    await eq(write('initialize', 'Africa/Lome', null, lome, lomeOwner, lomeId), 'applied')
    const lagos = await read('Africa/Lagos', null, lomeOwner, lomeId)
    await eq([lagos.active_key, lagos.detected_key], ['Africa/Lome', 'Africa/Lagos'])
    await eq(write('primary', 'Africa/Lagos', null, lagos, lomeOwner, lomeId), 'applied')
    await eq(read('Africa/Lome', null, lomeOwner, lomeId).then(row => [row.active, row.detected_key]), ['Africa/Lagos', 'Africa/Lome'])
    await eq(read('Mars/Olympus').then(row => row.detected_key), null)
    await eq(mutate('primary', 'Mars/Olympus'), 'invalid')
    const unconfigured = await read('UTC', null, newOwner, fresh)
    await eq([unconfigured.primary, unconfigured.active], [null, 'UTC'])
    // A settings row created by an extension is not a timezone choice.
    await eq(scalar(newOwner, 'select public.planner_extend_week($1,$2,$3,$4) as value',
      [fresh, '2026-06-22', '02:00', '0']), 'applied')
    const extended = await read('UTC', null, newOwner, fresh)
    await eq([extended.primary, extended.calendar_version, extended.zone_version], [null, '1', '0'])
    await eq(write('initialize', 'UTC', null, extended, newOwner, fresh), 'applied')
    await eq(read('UTC', null, newOwner, fresh).then(row => [row.primary, row.zone_version]), ['UTC', '1'])
    await eq(write('initialize', 'Asia/Tokyo', null, extended, newOwner, fresh), 'conflict')
    const newOther = await read('Asia/Tokyo', null, foreign, foreignId)
    await eq(write('initialize', 'Asia/Tokyo', null, newOther, foreign, foreignId), 'applied')
    await eq(read(null, null, foreign, foreignId).then(row => [row.primary, row.active]), ['Asia/Tokyo', 'Asia/Tokyo'])
    await eq(read('UTC', a, foreign), null)
    await eq(write('end', null, a, utc, foreign), 'unavailable')
    await denied(read('UTC', a, anon))
    await denied(write('end', null, a, utc, anon))
    await denied(owner.query("update public.user_settings set planner_primary_zone='Asia/Tokyo'"))
    await denied(owner.query('select fingerprint from public.planner_temporary_zone_initiators'))
    await denied(owner.query("select public.planner_commit_calendar($1, now(), 'UTC', '04:00', null, 'UTC', null)", [account]))

    await eq(policy('UTC', '04:00', '06:00', utc.calendar_version), 'applied')
    const old = await read()
    await eq(old.zone_version, utc.zone_version)
    await eq(scalar(owner, 'select public.planner_extend_week($1,$2,$3,$4) as value',
      [account, '2026-06-22', '08:00', old.calendar_version]), 'applied')
    await eq(mutate('temporary', 'America/Los_Angeles', null), 'invalid')
    await eq(mutate('temporary', 'America/Los_Angeles'), 'applied')
    let travel = await read('US/Pacific', a)
    await eq([travel.primary, travel.active, travel.temporary, travel.initiator, travel.detected_key],
      ['UTC', 'America/Los_Angeles', 'America/Los_Angeles', true, 'America/Los_Angeles'])
    await eq(read('UTC', b, tab).then(row => [row.active, row.initiator]), ['America/Los_Angeles', false])
    await eq([travel.server_now, travel.next_close_at], ['2026-06-28T12:00:00+00:00', '2026-06-29T15:00:00+00:00'])
    await eq(policy('US/Pacific', '04:00', '06:00', travel.calendar_version), 'unchanged')
    await eq(write('auto_end', 'UTC', b, travel, tab), 'unavailable')
    await eq(write('auto_end', 'Europe/Kyiv', a, travel), 'unavailable')
    await eq(load().then(doc => doc.next_close_at), '2026-06-29T15:00:00+00:00')
    const task = uuid(), fact = uuid()
    await eq(scalar(owner, 'select public.planner_mutate($1,$2,$3,null,$4,$5) as value',
      [account, 'create', task, 'Trip fixture', '2026-06-28']), 'applied')
    await clock('2026-06-29T08:30Z')
    await eq(load('planner_load_v2').then(doc => doc.logical_day), '2026-06-28')
    await eq(scalar(owner, 'select public.planner_mutate($1,$2,$3,$4,null,null,$5) as value',
      [account, 'complete', task, '0', fact]), 'applied')
    const raw = () => scalar(admin, 'select to_jsonb(e) as value from public.task_executions e where id=$1', [fact])
    const saved = await raw()
    await eq(write('auto_end', 'Etc/UTC', a, travel), 'deadline_passed')
    await eq(write('end', null, null, travel, tab), 'deadline_passed')
    await eq(week('2026-06-28').then(row => row.week_closed), false)
    await clock('2026-06-29T15:00Z')
    await eq(write('auto_end', 'Etc/UTC', a, travel), 'applied')
    await eq(load().then(doc => [doc.logical_day, doc.oldest_open_week, doc.settings.monday_deadline]),
      ['2026-06-29', '2026-06-29', '06:00:00'])
    await eq(week('2026-06-28').then(row => [row.week_closed, row.closes_at, row.week_extension]),
      [true, '2026-06-29T15:00:00+00:00', '08:00:00'])
    await eq(raw(), saved)
    await eq(mutate('temporary', 'America/Los_Angeles'), 'applied')
    await eq(week('2026-06-28').then(row => row.week_closed), true)
    travel = await read('UTC', a)
    await owner.query('begin')
    try {
      await eq(write('temporary', 'Asia/Tokyo', a, travel), 'applied')
      const delayed = write('auto_end', 'UTC', a, travel, tab)
      await waitForLock(admin, tab, owner)
      await owner.query('commit')
      await eq(delayed, 'conflict')
    } finally { await owner.query('rollback') }
    const newer = await read('UTC', a)
    await eq(write('auto_end', 'UTC', a, { ...newer, zone_version: travel.zone_version }), 'conflict')
    await eq([newer.active, newer.temporary, newer.initiator], ['Asia/Tokyo', 'Asia/Tokyo', true])
    await eq(write('primary', 'Europe/Kyiv', b, newer, tab), 'applied')
    await eq(read(null, a).then(row => [row.active, row.primary, row.temporary, row.initiator]),
      ['Europe/Kyiv', 'Europe/Kyiv', null, false])
    await eq(mutate('temporary', 'America/Los_Angeles'), 'applied')
    const lost = await read('Europe/Kyiv')
    await eq(lost.initiator, false)
    await eq(write('auto_end', 'Europe/Kyiv', null, lost), 'unavailable')
    await eq(write('end', null, null, lost), 'applied')
    await eq(raw(), saved)

    // Exercise both DST edges through the public active-zone calendar RPC.
    await clock('2027-03-14T07:29Z')
    await eq(mutate('primary', 'America/New_York'), 'applied')
    await eq(policy('America/New_York', '02:30', null, (await read()).calendar_version), 'applied')
    await eq(load().then(doc => doc.logical_day), '2027-03-13')
    await clock('2027-03-14T07:30Z')
    await eq(load().then(doc => doc.logical_day), '2027-03-14')
    await clock('2027-11-07T05:30Z')
    await eq(policy('America/New_York', '01:30', null, (await read()).calendar_version), 'applied')
    await eq(load().then(doc => doc.logical_day), '2027-11-06')
    await clock('2027-11-07T06:30Z')
    await eq(load().then(doc => doc.logical_day), '2027-11-07')
    console.log(`PASS: R1 account time zones (${checks} checks)`)
  } finally {
    await admin.query(`
      create or replace function public.planner_write_time() returns timestamptz
          language sql volatile set search_path = '' as $$ select clock_timestamp() $$;
      create or replace function public.planner_read_time() returns timestamptz
          language sql stable set search_path = '' as $$ select statement_timestamp() $$;
      drop table public.r1_test_clock;
    `)
  }
}
