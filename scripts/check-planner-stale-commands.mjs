import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'

export const staleCommandsMigration = '20261210000000_planner_stale_commands'

export async function checkStaleCommands({ admin, connect, scalar, waitForLock, migrate }) {
  const account = uuid(), foreignAccount = uuid(), boolean = uuid(), fact = uuid(), count = uuid()
  await admin.query('insert into auth.users values ($1),($2)', [account, foreignAccount])
  const owner = await connect('authenticated', account), tab = await connect('authenticated', account)
  const foreign = await connect('authenticated', foreignAccount), anon = await connect('anon')
  const v2 = (action, task, request, version, payload = {}, client = owner) => scalar(client,
    'select public.planner_mutate_v2($1,$2,$3,$4,$5,$6) as value', [account, action, task, request, version, payload])
  const v1 = (action, version) => scalar(owner,
    'select public.planner_mutate($1,$2,$3,$4) as value', [account, action, boolean, version])
  const receipts = (task, request) => scalar(admin,
    'select count(*)::int as value from public.planner_quantity_requests where task_id=$1 and request_id=$2', [task, request])
  const corrections = () => scalar(admin,
    'select count(*)::int as value from public.planner_execution_corrections where task_id=$1', [boolean])
  const version = task => scalar(admin, 'select planner_version::text as value from public.tasks where id=$1', [task])
  const definition = () => scalar(admin, `select pg_get_functiondef(
    'public.planner_mutate_v2(uuid,text,uuid,uuid,text,jsonb)'::regprocedure) as value`)
  let checks = 0
  const eq = async (actual, expected) => { assert.deepEqual(await actual, expected); checks++ }
  const denied = async promise => { await assert.rejects(promise, { code: '42501' }); checks++ }
  const correct = { execution_id: fact, change_kind: 'amount', amount: '0', reason: 'Історична корекція' }
  const missed = uuid(), rename = { title: 'Переглянута назва' }, quantity = { title: 'D1', metric: 'count', unit_label: 'kg' }
  await admin.query('insert into public.tasks(id,user_id,title) values ($1,$2,$3)', [boolean, account, 'Historical'])
  await admin.query(`insert into public.task_occurrences(id,user_id,task_id,planned_day) values ($1,$2,$1,'2020-01-01')`,
    [boolean, account])
  await admin.query(`insert into public.task_executions(id,user_id,task_id,occurrence_id,metric,result_amount,logical_day)
    values ($1,$2,$3,$3,'binary',1,'2020-01-01')`, [fact, account, boolean])
  await eq(v1('archive', '0'), 'applied')
  await eq(v2('correct_execution', boolean, missed, '0', correct), 'conflict') // Previous RPC contract
  const before = await definition()
  await migrate()
  await eq((await definition()).replace(/    if t\.id is not null and p_version is distinct from t\.planner_version::text then\n[\s\S]*?\n    end if;/,
    "    if t.id is not null and p_version is distinct from t.planner_version::text then return 'conflict'; end if;"), before)
  await eq(v2('correct_execution', boolean, missed, '0', correct), 'stale_version')
  await eq(receipts(boolean, missed), 0)
  await eq(corrections(), 0)
  await eq(v1('restore', '1'), 'applied')
  await eq(v2('correct_execution', boolean, missed, '0', correct), 'stale_version')
  await eq(v1('delete', '2'), 'week_closed')
  await eq(v2('correct_execution', boolean, missed, '0', correct, foreign), 'unavailable')
  await denied(v2('correct_execution', boolean, missed, '0', correct, anon))
  await denied(owner.query('update public.tasks set planner_version=0 where id=$1', [boolean]))
  await denied(owner.query('delete from public.planner_quantity_requests where task_id=$1', [boolean]))

  const successful = uuid()
  await owner.query('begin')
  try {
    await eq(v2('correct_execution', boolean, successful, '2', correct), 'applied')
    const waiting = v2('correct_execution', boolean, successful, '2', correct, tab)
    await waitForLock(admin, tab, owner)
    await eq(receipts(boolean, successful), 0)
    await owner.query('commit')
    await eq(waiting, 'replayed')
  } finally { await owner.query('rollback') }
  await eq(receipts(boolean, successful), 1)
  await eq(corrections(), 1)
  await eq(v1('archive', '3'), 'applied')
  await eq(v2('correct_execution', boolean, successful, '2', correct), 'replayed')
  await eq(v2('correct_execution', boolean, successful, '2', { ...correct, reason: 'different' }), 'request_conflict')
  await eq(v2('assign', boolean, uuid(), '0', { day: null }), 'week_closed')

  await eq(v2('create', count, count, null, quantity), 'applied')
  await eq(v2('create', count, count, null, quantity), 'replayed')
  const rolledBack = uuid()
  await owner.query('begin')
  try { await eq(v2('rename', count, rolledBack, '0', rename), 'applied') }
  finally { await owner.query('rollback') }
  await eq(receipts(count, rolledBack), 0)
  await eq(version(count), '0')
  const noop = uuid()
  await eq(v2('reopen', count, noop, '0'), 'unchanged')
  await eq(receipts(count, noop), 0)
  await owner.query('begin')
  try {
    await eq(v2('rename', count, rolledBack, '0', rename), 'applied')
    const waiting = v2('rename', count, missed, '0', { title: 'Stale' }, tab)
    await waitForLock(admin, tab, owner)
    await owner.query('commit')
    await eq(waiting, 'stale_version')
  } finally { await owner.query('rollback') }
  await eq(receipts(count, missed), 0)
  await eq(receipts(count, rolledBack), 1)
  await eq(version(count), '1')
  await eq(v2('reopen', count, noop, '0'), 'stale_version')
  for (const text of [null, '', '-1', '00', '+0', '0\n', ' 0', '2', '9223372036854775807', '9223372036854775808', '9'.repeat(100)]) {
    await eq(v2('rename', count, missed, text, rename), 'conflict')
  }
  const future = uuid()
  await eq(v2('restore', count, future, '2'), 'conflict')
  await eq(v2('archive', count, uuid(), '1'), 'applied')
  await eq(v2('reopen', count, uuid(), '2'), 'conflict') // Same-version, archived
  await eq(v2('restore', count, future, '2'), 'applied')
  await admin.query("update public.tasks set planner_version='9223372036854775807' where id=$1", [count])
  await eq(v2('rename', count, missed, '9223372036854775806', rename), 'stale_version')
  await eq(v2('delete', count, uuid(), '9223372036854775807'), 'applied')
  await eq(receipts(count, rolledBack), 0)
  await eq(v2('rename', count, rolledBack, '0', rename), 'unavailable')
  await eq(v2('rename', count, missed, '0', rename), 'unavailable')
  await eq(v2('create', count, count, null, quantity), 'creation_consumed')
  console.log(`PASS: D1 stale proof, identity, locking, rollback, version limits and deletion (${checks} assertions)`)
}
