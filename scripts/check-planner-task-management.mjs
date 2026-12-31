import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { setTimeout } from 'node:timers/promises'
import { checkQuantity } from './check-planner-quantity.mjs'
import { checkLifecycle, lifecycleMigration } from './check-planner-lifecycle.mjs'
import { checkStaleCommands, staleCommandsMigration } from './check-planner-stale-commands.mjs'
import { checkAccountZones, accountZoneMigration } from './check-planner-time-zones.mjs'

// Intentionally does not read .env.local or connect to Supabase. The supplied
// PostgreSQL cluster must be disposable and the caller able to create a DB.
const raw = process.env.PLANNER_TEST_PG_URL
if (!raw) throw new Error('Set PLANNER_TEST_PG_URL to an isolated loopback PostgreSQL cluster.')
const url = new URL(raw)
if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/postgres'
    || !url.port || url.search || url.hash) {
  throw new Error('Only an explicit loopback PostgreSQL URL ending in /postgres is accepted.')
}
const require = createRequire(import.meta.url)
const { Client } = require(process.env.PLANNER_TEST_PG_MODULE || 'pg')
const connection = {
  host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port),
  user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: false,
  connectionTimeoutMillis: 5000,
}
const dbName = `planner_test_${randomUUID().replaceAll('-', '')}`
const cluster = new Client({ ...connection, database: 'postgres' })
const clients = []
let created = false

async function connect(role, owner = '') {
  const client = new Client({ ...connection, database: dbName })
  clients.push(client)
  await client.connect()
  await client.query("set statement_timeout = '8s'")
  if (role) {
    assert.ok(['authenticated', 'anon'].includes(role))
    await client.query(`set role ${role}`)
    await client.query("select set_config('request.jwt.claim.sub', $1, false)", [owner])
  }
  return client
}

async function scalar(client, query, args = []) {
  return (await client.query(query, args)).rows[0]?.value
}

const load = (client, owner) => scalar(client, 'select public.planner_load($1) as value', [owner])
const mutate = (client, owner, action, id, { version = null, title = null, day = null, execution = null } = {}) =>
  scalar(client, 'select public.planner_mutate($1, $2, $3, $4, $5, $6, $7) as value',
    [owner, action, id, version, title, day, execution])
const migrationSql = name => readFile(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8')
async function migration(client, name) {
  const sql = await migrationSql(name)
  await client.query(`begin;\n${sql}\ncommit;`)
}

async function waitForLock(observer, blocked, blocker) {
  for (let i = 0; i < 100; i += 1) {
    if (await scalar(observer, 'select $2 = any(pg_blocking_pids($1)) as value',
      [blocked.processID, blocker.processID])) return
    await setTimeout(20)
  }
  assert.fail('Expected concurrent request to wait for the transaction lock')
}

try {
  const accountZones = process.argv.includes('--account-zones')
  if (accountZones) assert.ok(['--quantity', '--lifecycle', '--stale-commands'].every(flag => process.argv.includes(flag)),
    'Use --account-zones together with --quantity --lifecycle --stale-commands')
  if (process.argv.includes('--stale-commands')) assert.ok(process.argv.includes('--lifecycle'),
    'Use --stale-commands together with --lifecycle')
  await cluster.connect()
  await cluster.query(`create database ${dbName}`)
  created = true
  const admin = await connect()
  await admin.query(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    end $$;
    create schema auth;
    grant usage on schema auth to anon, authenticated;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
  `)
  const a = randomUUID()
  const b = randomUUID()
  await admin.query('insert into auth.users values ($1), ($2)', [a, b])
  if (process.argv.includes('--quantity')) {
    // Exercise an empty install as well as the fixture-backed upgrade below.
    await admin.query('begin')
    try {
      for (const name of [
        '20261201000000_create_planner_schema', '20261206000000_manage_planner_tasks',
        '20261208000000_planner_quantity_schema', '20261208010000_planner_quantity_rpc',
      ]) await admin.query(await migrationSql(name))
      if (process.argv.includes('--lifecycle')) await admin.query(await migrationSql(lifecycleMigration))
      if (process.argv.includes('--stale-commands')) await admin.query(await migrationSql(staleCommandsMigration))
      if (accountZones) await admin.query(await migrationSql(accountZoneMigration))
      await admin.query("select set_config('request.jwt.claim.sub', $1, true)", [a])
      const fresh = await scalar(admin, 'select public.planner_load_v2($1) as value', [a])
      assert.deepEqual(fresh.items, [])
      assert.equal(fresh.settings.quantity_history_mode, 'simple')
      if (process.argv.includes('--lifecycle')) assert.equal(fresh.settings.planner_calendar_version, '0')
    } finally {
      await admin.query('rollback')
    }
    console.log('PASS: clean install with both Planner API versions')
  }
  await migration(admin, '20261201000000_create_planner_schema')
  const legacy = randomUUID()
  const legacyOccurrence = randomUUID()
  const legacyExecution = randomUUID()
  const legacyZeroTask = randomUUID()
  const legacyZeroExecution = randomUUID()
  const legacyMissing = randomUUID()
  const legacyResumable = randomUUID()
  const legacyDeleted = randomUUID()
  const mixed = randomUUID()
  await admin.query(`insert into public.tasks (id,user_id,title) values ($1,$2,'Legacy'),
    ($3,$2,'Legacy without occurrence'), ($4,$2,'Old partial creation'), ($5,$2,'Deleted before migration')`,
  [legacy, a, legacyMissing, legacyResumable, legacyDeleted])
  await admin.query('delete from public.tasks where id=$1', [legacyDeleted])
  await admin.query("insert into public.tasks (id,user_id,title,metric,target_max) values ($1,$2,'Mixed legacy','count',10)", [mixed, a])
  await admin.query('insert into public.task_occurrences (id,user_id,task_id) values ($1,$2,$1)', [mixed, a])
  await admin.query("update public.tasks set metric='binary', target_max=1 where id=$1", [mixed])
  await admin.query('insert into public.task_occurrences (id,user_id,task_id) values ($1,$2,$3)', [legacyOccurrence, a, legacy])
  await admin.query(`insert into public.task_executions
    (id,user_id,task_id,occurrence_id,metric,result_amount,logical_day,performed_at)
    values ($1,$2,$3,$4,'binary',1,'2025-02-03','2025-02-03T12:00:00Z')`,
    [legacyExecution, a, legacy, legacyOccurrence])
  await admin.query("insert into public.tasks (id,user_id,title) values ($1,$2,'Legacy Boolean zero')", [legacyZeroTask, a])
  await admin.query('insert into public.task_occurrences (id,user_id,task_id,planned_day) values ($1,$2,$1,$3)',
    [legacyZeroTask, a, '2025-02-01'])
  await admin.query(`insert into public.task_executions
    (id,user_id,task_id,occurrence_id,metric,result_amount,logical_day,performed_at)
    values ($1,$2,$3,$3,'binary',0,'2025-02-03','2025-02-03T18:00:00Z')`, [legacyZeroExecution, a, legacyZeroTask])
  await migration(admin, '20261206000000_manage_planner_tasks')

  const owner = await connect('authenticated', a)
  const tab = await connect('authenticated', a)
  const foreign = await connect('authenticated', b)
  const anon = await connect('anon')
  const readZero = () => scalar(admin, `select to_jsonb(e) - '{quantity_unit_id,quantity_unit_label}'::text[] as value
    from public.task_executions e where e.id=$1`, [legacyZeroExecution])
  const zeroBefore = await readZero()
  const assignZeroTask = (v, day) => mutate(owner, a, 'assign', legacyZeroTask, { version: v, day })
  assert.equal(await assignZeroTask('0', '2025-02-02'), 'applied')
  assert.deepEqual(await readZero(), zeroBefore)
  if (process.argv.includes('--quantity')) {
    const legacyCount = randomUUID()
    const legacyDuration = randomUUID()
    const countExecution = randomUUID()
    await admin.query(`insert into public.tasks (id,user_id,title,metric,target_max)
      values ($1,$3,'Legacy count','count',9223372036854775807),
             ($2,$3,'Legacy duration','duration',9223372036854775807)`, [legacyCount, legacyDuration, a])
    await admin.query('insert into public.task_occurrences (id,user_id,task_id) values ($1,$3,$1), ($2,$3,$2)',
      [legacyCount, legacyDuration, a])
    await admin.query(`insert into public.task_executions (id,user_id,task_id,metric,result_amount,logical_day)
      values ($1,$2,$3,'count',9223372036854775807,'2025-02-03')`, [countExecution, a, legacyCount])
    const before = await load(owner, a)
    await admin.query("alter table public.tasks add constraint unrelated_goal_check check (target_min::text <> '7')")
    const unrelatedCheck = () => scalar(admin, `select pg_get_constraintdef(oid) as value from pg_constraint
      where conrelid='public.tasks'::regclass and conname='unrelated_goal_check'`)
    const unrelatedBefore = await unrelatedCheck()
    assert.match(unrelatedBefore, /target_min/)
    const checkStillEnforced = () => assert.rejects(admin.query(
      "insert into public.tasks (user_id,title,metric,target_min,target_max) values ($1,'CHECK proof','count',7,8)", [a]),
    { code: '23514', constraint: 'unrelated_goal_check' })
    await checkStillEnforced()
    await admin.query('begin')
    try {
      await admin.query('alter table public.tasks add constraint ambiguous_goal_check check (target_min > 0 and target_max >= target_min)')
      await assert.rejects(admin.query(await migrationSql('20261208000000_planner_quantity_schema')), { code: 'P0003' })
    } finally { await admin.query('rollback') }
    assert.deepEqual((await load(owner, a)).items, before.items, 'ambiguity must not change the legacy schema or rows')
    await migration(admin, '20261208000000_planner_quantity_schema')
    assert.deepEqual((await load(owner, a)).items, before.items, 'v1 load shape and Boolean data after schema-only deploy')
    assert.equal(await unrelatedCheck(), unrelatedBefore)
    await checkStillEnforced()
    assert.equal(await scalar(admin, "select to_regprocedure('public.planner_load_v2(uuid)') is null as value"), true)
    assert.equal(await assignZeroTask('1', '2025-02-03'), 'applied')
    const beforeV2 = await load(owner, a)
    await migration(admin, '20261208010000_planner_quantity_rpc')
    assert.deepEqual((await load(owner, a)).items, beforeV2.items, 'v1 load shape after v2 deploy')
    assert.equal(await unrelatedCheck(), unrelatedBefore)
    await checkStillEnforced()
    assert.equal(await assignZeroTask('2', '2025-02-04'), 'applied')
    assert.deepEqual(await readZero(), zeroBefore)
    const zeroV2 = (await scalar(owner, 'select public.planner_load_v2($1) as value', [a]))
      .items.find(row => row.id === legacyZeroTask)
    assert.equal(zeroV2.execution, null)
    assert.equal(zeroV2.has_executions, true)
    assert.equal(zeroV2.occurrence.planned_day, '2025-02-04')
    assert.equal(zeroV2.occurrence.original_day, '2025-02-01')
    assert.equal(await scalar(owner, `select public.planner_mutate_v2($1,'configure',$2,$3,'3',
      '{"metric":"count","unit_label":"kg"}'::jsonb) as value`, [a, legacyZeroTask, randomUUID()]), 'metric_has_history')
    assert.equal(await scalar(admin, 'select result_amount::text as value from public.task_executions where id=$1', [countExecution]),
      '9223372036854775807')
    assert.equal(await scalar(admin, 'select target_max::text as value from public.tasks where id=$1', [legacyDuration]),
      '9223372036854775807')
    await checkQuantity({ admin, owner, tab, foreign, anon, a, b, scalar, mutate, load, waitForLock, legacyCount, connect })
  }
  const write = (action, id, payload) => mutate(owner, a, action, id, payload)
  const find = async id => (await load(owner, a)).items.find(item => item.id === id)
  assert.equal((await find(legacy)).occurrence.id, legacyOccurrence)
  assert.equal((await find(legacy)).execution.id, legacyExecution)
  assert.equal(new Date((await find(legacy)).execution.performed_at).toISOString(), '2025-02-03T12:00:00.000Z')
  assert.equal((await find(legacyMissing)).occurrence, null)
  assert.equal((await find(legacyMissing)).execution, null)
  assert.equal(await write('create', legacy, { title: 'No overwrite' }), 'unchanged')
  assert.equal((await find(legacy)).title, 'Legacy')
  assert.equal(await write('repair', legacyMissing, { version: '0' }), 'applied')
  assert.equal((await find(legacyMissing)).occurrence.task_id, legacyMissing)
  assert.equal(await write('resume_create', legacyDeleted, { day: '2026-12-01' }), 'draft_missing')
  assert.equal(await find(legacyDeleted), undefined)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_creation_receipts where task_id=$1', [legacyDeleted]), 0)
  assert.equal(await write('resume_create', legacyResumable, { version: '0', day: '2026-12-01' }), 'applied')
  assert.equal(await write('resume_create', legacyResumable, { version: '0', day: '2026-12-02' }), 'unchanged')
  assert.equal((await find(legacyResumable)).occurrence.planned_day, '2026-12-01')
  assert.equal(await mutate(foreign, b, 'resume_create', legacy, { version: '0' }), 'draft_missing')
  assert.equal(await mutate(foreign, a, 'resume_create', legacy, { version: '0' }), 'unavailable')
  assert.equal(await load(foreign, a), null)
  assert.equal(await mutate(foreign, b, 'delete', legacy, { version: '0' }), 'unavailable')
  assert.equal(await mutate(foreign, a, 'create', randomUUID(), { title: 'Wrong account' }), 'unavailable')
  assert.equal(await mutate(foreign, b, 'create', legacy, { title: 'Foreign UUID' }), 'creation_consumed')
  assert.equal(await scalar(foreign, 'select count(*)::int as value from public.tasks'), 0)
  await assert.rejects(load(anon, a), { code: '42501' })
  await assert.rejects(mutate(anon, a, 'create', randomUUID(), { title: 'Anon' }), { code: '42501' })
  await assert.rejects(owner.query("update public.tasks set title = 'Bypass'"), { code: '42501' })
  await assert.rejects(owner.query('delete from public.task_executions'), { code: '42501' })
  await assert.rejects(owner.query('select * from public.planner_creation_receipts'), { code: '42501' })
  console.log('PASS: migration on legacy rows, owner isolation, RPC grants and private receipts')

  const mixedBefore = await find(mixed)
  assert.equal(mixedBefore.snapshot_compatible, false)
  assert.equal(mixedBefore.occurrence.metric, 'count')
  assert.equal(await write('assign', mixed, { version: '0', day: '2026-12-01' }), 'incompatible_snapshot')
  for (let i = 0; i < 2; i += 1) {
    assert.equal(await write('complete', mixed, { version: '0', execution: randomUUID() }), 'incompatible_snapshot')
  }
  assert.deepEqual(await find(mixed), mixedBefore)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.task_executions where task_id=$1', [mixed]), 0)
  assert.equal(await write('rename', mixed, { version: '0', title: 'Metadata is still editable' }), 'applied')
  assert.deepEqual((await find(mixed)).occurrence, mixedBefore.occurrence)

  const dayAt = (instant, zone, boundary) => scalar(owner,
    'select public.planner_logical_day($1, $2, $3)::text as value', [instant, zone, boundary])
  for (const [instant, zone, boundary, expected] of [
    ['2026-11-01T05:29:59Z', 'America/New_York', '01:30', '2026-10-31'],
    ['2026-11-01T05:30:00Z', 'America/New_York', '01:30', '2026-10-31'],
    ['2026-11-01T06:00:00Z', 'America/New_York', '01:30', '2026-10-31'],
    ['2026-11-01T06:30:00Z', 'America/New_York', '01:30', '2026-11-01'],
    ['2026-03-08T07:00:00Z', 'America/New_York', '02:30', '2026-03-07'],
    ['2026-03-08T07:29:59Z', 'America/New_York', '02:30', '2026-03-07'],
    ['2026-03-08T07:30:00Z', 'America/New_York', '02:30', '2026-03-08'],
    ['2026-03-29T00:30:00Z', 'Europe/Kyiv', '04:00', '2026-03-28'],
    ['2026-03-29T01:00:00Z', 'Europe/Kyiv', '04:00', '2026-03-29'],
    ['2026-01-01T00:00:00Z', 'Europe/Kyiv', '04:00', '2025-12-31'],
    ['2026-12-01T18:20:00Z', 'Asia/Kathmandu', '00:00', '2026-12-02'],
    ['2011-12-30T10:00:00Z', 'Pacific/Apia', '00:00', '2011-12-31'],
  ]) assert.equal(await dayAt(instant, zone, boundary), expected, `${instant} ${zone}`)
  const dateEdges = randomUUID()
  for (const day of ['0001-01-01 BC', '10000-01-01', 'infinity', '-infinity']) {
    assert.equal(await write('create', dateEdges, { title: 'Out of range', day }), 'invalid')
  }
  assert.equal(await write('create', dateEdges, { title: 'Endpoints', day: '9999-12-31' }), 'applied')
  assert.equal(await write('assign', dateEdges, { version: '0', day: '10000-01-01' }), 'invalid')
  assert.equal(await write('complete', dateEdges, { version: '0', execution: randomUUID(), day: '0001-01-01 BC' }), 'invalid')
  assert.equal(await write('complete', dateEdges, { version: '0', execution: randomUUID(), day: '0001-01-01' }), 'applied')
  assert.equal((await find(dateEdges)).execution.logical_day, '0001-01-01')
  console.log('PASS: mixed snapshots blocked without rewriting, shared date limits, DST folds and gaps')

  // IndexedDB admits one explicit replacement UUID; a second tab may only
  // replay that immutable choice. Here we test the server half of that race.
  const id = randomUUID()
  assert.notEqual(id, legacyDeleted)
  const [firstCreate, secondCreate] = await Promise.all([
    write('create', id, { title: '  One task  ' }),
    mutate(tab, a, 'create', id, { title: '  One task  ' }),
  ])
  assert.deepEqual([firstCreate, secondCreate].sort(), ['applied', 'unchanged'])
  assert.equal(await write('create', id, { title: 'A different intent', day: '2026-12-01' }), 'unchanged')
  assert.equal((await find(id)).title, 'One task')
  assert.equal((await find(id)).occurrence.planned_day, null)
  assert.equal(await find(legacyDeleted), undefined)
  const dates = (await admin.query(`
    select d::text as today, (d - 2)::text as past, (d - 5)::text as other, (d + 1)::text as future
      from (select (clock_timestamp() at time zone 'UTC')::date as d) as days
  `)).rows[0]
  assert.equal(await write('assign', id, { version: '0', day: dates.past }), 'applied')
  assert.equal(await write('assign', id, { version: '1', day: null }), 'applied')
  assert.equal((await find(id)).occurrence.original_day, dates.past)
  assert.equal(await write('assign', id, { version: '2', day: dates.future }), 'applied')
  assert.equal(await write('complete', id, { version: '3', execution: randomUUID() }), `choose_day:${dates.today}`)
  assert.equal(await write('complete', id, { version: '3', execution: randomUUID(), day: dates.future }), `choose_day:${dates.today}`)
  const backdated = randomUUID()
  assert.equal(await write('complete', id, { version: '3', execution: backdated, day: dates.other }), 'applied')
  const completed = await find(id)
  assert.equal(completed.title, 'One task')
  assert.equal(completed.execution.logical_day, dates.other)
  assert.equal(completed.execution.performed_at, null)
  assert.ok(Date.now() - Date.parse(completed.execution.created_at) < 60_000)
  assert.equal(completed.occurrence.id, id)
  assert.equal(completed.occurrence.planned_day, dates.future)
  assert.equal(completed.occurrence.original_day, dates.past)
  assert.equal(await write('assign', id, { version: '4', day: null }), 'conflict')
  assert.equal(await write('rename', id, { version: '4', title: 'Renamed' }), 'applied')
  await assert.rejects(admin.query("update public.task_occurrences set metric='count' where id=$1", [id]), { code: '23514' })
  await assert.rejects(admin.query(
    `insert into public.task_executions (user_id,task_id,occurrence_id,metric,result_amount,logical_day)
      values ($1,$2,$2,'binary',1,$3)`, [a, id, dates.today]), { code: '23505' })
  console.log('PASS: create race, date clearing, immutable snapshot, day choice and date-only backdating')

  const independent = randomUUID()
  await admin.query("insert into public.notes (user_id, task_id, body) values ($1,$2,'Task note')", [a, id])
  await admin.query("insert into public.notes (user_id, execution_id, body) values ($1,$2,'Execution note')", [a, backdated])
  await admin.query("insert into public.notes (id,user_id,logical_day,body) values ($1,$2,$3,'Day note')", [independent, a, dates.today])
  await admin.query('insert into public.user_settings (user_id) values ($1)', [a])
  assert.equal(await write('archive', id, { version: '5' }), 'applied')
  assert.ok((await find(id)).archived_at)
  assert.deepEqual((await find(id)).execution, completed.execution)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.notes'), 3)
  assert.equal(await write('undo', id, { version: '6', execution: backdated }), 'conflict')
  assert.equal(await write('restore', id, { version: '6' }), 'applied')
  assert.equal(await write('undo', id, { version: '7', execution: backdated }), 'applied')
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.notes where execution_id=$1', [backdated]), 0)
  assert.equal(await write('complete', id, { version: '3', execution: backdated, day: dates.other }), 'conflict')
  assert.equal(await write('assign', id, { version: '8', day: dates.today }), 'applied')
  const fresh = randomUUID()
  await owner.query('begin')
  assert.equal(await write('complete', id, { version: '9', execution: fresh }), 'applied')
  const competing = mutate(tab, a, 'assign', id, { version: '9', day: null })
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await competing, 'conflict')
  assert.equal(await write('undo', id, { version: '10', execution: backdated }), 'conflict')
  assert.equal((await find(id)).execution.id, fresh)
  assert.ok((await find(id)).execution.performed_at)
  assert.equal((await find(id)).execution.logical_day, dates.today)
  await admin.query("insert into public.notes (user_id, execution_id, body) values ($1,$2,'Final execution note')", [a, fresh])
  assert.equal(await write('archive', id, { version: '10' }), 'applied')
  const archivedBefore = await find(id)
  assert.equal(await mutate(tab, a, 'complete', id, { version: '9', execution: fresh }), 'unchanged')
  assert.equal(await write('complete', id, { version: '11', execution: randomUUID() }), 'conflict')
  assert.deepEqual(await find(id), archivedBefore)
  await owner.query('begin')
  assert.equal(await write('delete', id, { version: '11' }), 'applied')
  const lateCreate = mutate(tab, a, 'create', id, { title: 'Late request' })
  await waitForLock(admin, tab, owner)
  await owner.query('commit')
  assert.equal(await lateCreate, 'creation_consumed')
  assert.equal(await write('delete', id, { version: '11' }), 'unavailable')
  assert.equal(await mutate(foreign, b, 'delete', id, { version: '11' }), 'unavailable')
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_creation_receipts where task_id=$1', [id]), 1)
  for (const table of ['task_occurrences', 'task_executions', 'notes']) {
    assert.equal(await scalar(admin, `select count(*)::int as value from public.${table} where task_id=$1`, [id]), 0)
  }
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.notes where execution_id=$1', [fresh]), 0)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.notes where id=$1', [independent]), 1)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.user_settings where user_id=$1', [a]), 1)
  assert.ok(await find(legacy))
  console.log('PASS: archive, undo, new execution, competing write, permanent delete and preserved independent records')

  const rollback = randomUUID()
  await admin.query(`create function public.reject_test_occurrence() returns trigger language plpgsql as $$
    begin if new.task_id='${rollback}' then raise exception 'Injected occurrence failure'; end if; return new; end $$;
    create trigger reject_test_occurrence before insert on public.task_occurrences
      for each row execute function public.reject_test_occurrence();`)
  await assert.rejects(write('create', rollback, { title: 'Rollback' }), { code: 'P0001' })
  assert.equal(await find(rollback), undefined)
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.planner_creation_receipts where task_id=$1', [rollback]), 0)
  await admin.query('drop trigger reject_test_occurrence on public.task_occurrences')
  assert.equal(await write('create', rollback, { title: 'Retry' }), 'applied')
  assert.equal(await write('complete', rollback, { version: '0', execution: randomUUID() }), 'applied')
  assert.equal((await find(rollback)).execution.logical_day, dates.today)

  await owner.query("update public.user_settings set time_zone='Asia/Kathmandu', logical_day_start='04:00'")
  const nonUtc = randomUUID()
  assert.equal(await write('create', nonUtc, { title: 'Local logical day' }), 'applied')
  assert.equal(await write('complete', nonUtc, { version: '0', execution: randomUUID() }), 'applied')
  const { execution: actual } = await find(nonUtc)
  assert.equal(actual.logical_day, await dayAt(actual.created_at, 'Asia/Kathmandu', '04:00'))
  assert.equal(await scalar(owner, `select (public.planner_load($1)->>'logical_day') =
    public.planner_logical_day(statement_timestamp(), 'Asia/Kathmandu', '04:00')::text as value`, [a]), true)

  const recurring = randomUUID()
  const slot = randomUUID()
  const recurringOccurrence = randomUUID()
  const recurringExecution = randomUUID()
  await admin.query("insert into public.tasks (id,user_id,title,kind) values ($1,$2,'Recurring fixture','recurring')", [recurring, b])
  await admin.query('insert into public.task_schedules (id,user_id,task_id) values ($1,$2,$3)', [slot, b, recurring])
  await admin.query('insert into public.task_occurrences (id,user_id,task_id,schedule_id,planned_day) values ($1,$2,$3,$4,$5)',
    [recurringOccurrence, b, recurring, slot, dates.today])
  await admin.query(`insert into public.task_executions (id,user_id,task_id,task_kind,occurrence_id,metric,result_amount,logical_day)
    values ($1,$2,$3,'recurring',$4,'binary',1,$5)`, [recurringExecution, b, recurring, recurringOccurrence, dates.today])
  await admin.query("insert into public.notes (user_id, execution_id, body) values ($1,$2,'Recurring note')", [b, recurringExecution])
  await assert.rejects(admin.query('update public.task_occurrences set planned_day=null where id=$1', [recurringOccurrence]), { code: '23514' })
  await assert.rejects(admin.query('delete from public.task_schedules where id=$1', [slot]), { code: '23503' })
  await admin.query('delete from public.tasks where id=$1', [recurring])
  for (const table of ['task_schedules', 'task_occurrences', 'task_executions']) {
    assert.equal(await scalar(admin, `select count(*)::int as value from public.${table} where task_id=$1`, [recurring]), 0)
  }
  assert.equal(await scalar(admin, 'select count(*)::int as value from public.notes where execution_id=$1', [recurringExecution]), 0)
  console.log('PASS: atomic rollback/retry, undated execution and full recurring FK cascade')
  if (process.argv.includes('--lifecycle')) {
    assert.ok(process.argv.includes('--quantity'), 'Use --lifecycle together with --quantity')
    if (accountZones) await migration(admin, lifecycleMigration)
    else await checkLifecycle({ admin, connect, scalar, waitForLock, migrate: () => migration(admin, lifecycleMigration) })
  }
  if (process.argv.includes('--stale-commands')) {
    await checkStaleCommands({ admin, connect, scalar, waitForLock,
      migrate: async () => {
        await migration(admin, staleCommandsMigration)
        if (accountZones) await checkAccountZones({ admin, connect, scalar, waitForLock,
          migrate: () => migration(admin, accountZoneMigration) })
      } })
  }
  if (accountZones) {
    await checkLifecycle({ admin, connect, scalar, waitForLock, migrate: async () => {}, staleCommands: true })
  }
} finally {
  await Promise.allSettled(clients.map(client => client.end()))
  try {
    if (created) await cluster.query(`drop database ${dbName}`)
  } finally {
    await cluster.end()
  }
}
