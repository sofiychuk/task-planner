import assert from 'node:assert/strict'
import test from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { createCommandJournal, indexedCommandStore } from '../src/lib/command-journal.js'
import { quantityOutcome } from '../src/lib/planner-quantity-journal.js'
import { quantityHttpRejection } from '../src/lib/planner.js'

const owner = 'A'
const entry = (id = 'command', action = 'add_execution', amount = '2') => ({
  kind: 'mutation', group: 'task', command: { id, action, taskId: 'task', version: '41', payload: { amount } },
})
const setup = () => {
  const indexedDB = new IDBFactory()
  const store = indexedCommandStore({ indexedDB })
  return { store, a: createCommandJournal({ store }), b: createCommandJournal({ store: indexedCommandStore({ indexedDB }) }) }
}

test('D1: existing legacy intent needs fresh proof, and manual archival keeps the entire record', async () => {
  const { a, b } = setup()
  const taskId = crypto.randomUUID(), id = crypto.randomUUID()
  const saved = { ...entry(id), id, base: { metric: 'count', title: 'Original' }, group: `quantity:task:${taskId}` }
  saved.command.taskId = taskId
  const importSaved = () => a.importLegacy(owner, [saved])
  await importSaved()
  const first = await a.retry(owner, id, saved.group)
  const settle = (flight, value) => a.settle(owner, id, flight.dispatchId, quantityOutcome(saved.command, value))
  await settle(first, undefined)
  const oldServer = await b.retry(owner, id, saved.group)
  assert.equal(await settle(oldServer, 'conflict'), 'pending')
  await importSaved()
  const [pending] = await b.list(owner)
  await assert.rejects(b.archiveStale(owner, id, pending.journalVersion))
  const proof = await b.retry(owner, id, saved.group)
  const slow = await a.retry(owner, id, saved.group)
  assert.equal(await settle(proof, 'stale_version'), 'stale')
  const [stale] = await a.list(owner)
  await assert.rejects(b.retry(owner, id, saved.group))
  await assert.rejects(b.manage(owner, id, 'discard'))
  await assert.rejects(a.archiveStale('other-owner', id, stale.journalVersion))
  await assert.rejects(a.archiveStale(owner, id, pending.journalVersion))
  assert.equal(await b.archiveStale(owner, id, stale.journalVersion), true)
  assert.equal(await settle(slow, 'unavailable'), 'discarded')
  await importSaved()
  const snapshot = await a.snapshot(owner)
  assert.deepEqual(snapshot.active, [])
  const [{ row, evidence }] = snapshot.staleHistory
  assert.equal(row.state, 'discarded')
  assert.deepEqual(row.command, saved.command)
  assert.deepEqual(row.base, saved.base)
  assert.deepEqual(evidence.attempts.map(({ result }) => result.type), ['unknown', 'decision', 'stale_version', 'unknown'])
  assert.deepEqual((await b.snapshot('other-owner')).staleHistory, undefined)
  await b.begin(owner, { ...saved, command: { ...saved.command, id: crypto.randomUUID(), version: '42' } })
})

test('D1: stale replacement uses CAS and a new version and UUID; late success is retained without reopening', async () => {
  const { a, b } = setup()
  const saved = entry()
  const original = await a.begin(owner, saved), retry = await b.retry(owner, saved.command.id, saved.group)
  const outcome = status => quantityOutcome(saved.command, status)
  assert.equal(await b.settle(owner, saved.command.id, retry.dispatchId, outcome('stale_version')), 'stale')
  const [review] = await a.list(owner)
  const replacement = { ...saved, replaces: saved.command.id, allowedStates: ['stale'],
    expectedVersion: review.journalVersion, command: { ...saved.command, id: 'next', version: '42' } }
  await assert.rejects(a.begin(owner, { ...replacement, command: saved.command }))
  await assert.rejects(a.begin(owner, { ...replacement, command: { ...replacement.command, version: '41' } }))
  const competitors = await Promise.allSettled([a.begin(owner, replacement),
    b.begin(owner, { ...replacement, command: { ...replacement.command, id: 'other-next' } })])
  assert.equal(competitors.filter(r => r.status === 'fulfilled').length, 1)
  const [{ row: predecessor }] = (await a.snapshot(owner)).staleHistory
  assert.equal(await a.settle(owner, saved.command.id, original.dispatchId, outcome('applied')), 'replaced')
  const [{ row, evidence }] = (await b.snapshot(owner)).staleHistory
  assert.equal(row.successor, predecessor.successor)
  assert.equal(row.reviewRequired, true)
  assert.deepEqual(evidence.attempts.map(attempt => attempt.result.type), ['confirmed', 'stale_version'])
  assert.deepEqual((await b.list(owner)).map(row => row.id), [predecessor.successor])
})

test('D1: a contradiction freezes stale review and a legacy collision stays quarantined after proof', async () => {
  const { a, b } = setup()
  const taskId = crypto.randomUUID(), id = crypto.randomUUID()
  const saved = { ...entry(id), group: `quantity:task:${taskId}` }
  saved.command.taskId = taskId
  const first = await a.begin(owner, saved), retry = await b.retry(owner, id, saved.group)
  const settle = (flight, value) => b.settle(owner, id, flight.dispatchId, quantityOutcome(saved.command, value))
  await settle(first, 'request_conflict')
  assert.equal(await settle(retry, 'stale_version'), 'stale')
  const [conflict] = await a.list(owner)
  assert.equal(conflict.reviewRequired, true)
  await assert.rejects(a.archiveStale(owner, id, conflict.journalVersion))
  await assert.rejects(a.begin(owner, { ...saved, replaces: id, expectedVersion: conflict.journalVersion, allowedStates: ['stale'],
    command: { ...saved.command, id: crypto.randomUUID(), version: '42' } }))
  const secondId = crypto.randomUUID(), another = { ...saved, group: 'another-task', command: { ...saved.command, id: secondId } }
  const flight = await a.begin(owner, another)
  await b.importLegacy(owner, [{ ...another, id: secondId, command: { ...another.command, payload: { amount: '7' } } }])
  assert.equal(await a.settle(owner, secondId, flight.dispatchId, quantityOutcome(another.command, 'stale_version')), 'quarantined')
  const snapshot = await b.snapshot(owner)
  assert.equal(snapshot.quarantined, true)
  assert.ok(snapshot.conflicts.some(({ evidence }) => evidence.attempts.some(a => a.result?.type === 'stale_version')))
  assert.equal(snapshot.active.some(row => row.id === secondId), false)
})

test('D1: a pre-D1 tab changing the projection does not erase an already recorded proof', async () => {
  const { a, b, store } = setup()
  const saved = entry()
  const sent = await a.begin(owner, saved)
  await a.settle(owner, saved.command.id, sent.dispatchId, quantityOutcome(saved.command, 'stale_version'))
  // The old reducer can still write a late generic review projection.
  await store.transact(owner, ([row], put) => put({ ...row, state: 'review', reason: 'conflict' }))
  const [review] = (await b.snapshot(owner)).active
  assert.equal(review.state, 'stale')
  await assert.rejects(b.manage(owner, saved.command.id, 'discard'))
  assert.equal(await b.archiveStale(owner, saved.command.id, review.journalVersion), true)
})

test('Closed-week replay resolves uncertainty without replacing or losing the original intent', async () => {
  const { a, b } = setup()
  for (const [action, result, expected] of [
    ['create', 'week_closed', 'rejected'],
    ['add_execution', 'week_closed', 'review'],
    ['correct_execution', 'replayed', 'confirmed'],
  ]) {
    const initial = entry(action, action, '2.375')
    const flight = await a.begin(owner, { ...initial, group: action })
    assert.equal(await a.settle(owner, action, flight.dispatchId, { type: 'unknown' }), 'pending')
    await assert.rejects(b.retry('another-account', action, action), /звірте/)
    const replay = await b.retry(owner, action, action)
    assert.deepEqual(replay.row.command, initial.command)
    assert.equal(await b.settle(owner, action, replay.dispatchId, quantityOutcome(replay.row.command, result)), expected)
    const saved = (await a.list(owner)).find(row => row.id === action)
    if (expected === 'confirmed') assert.equal(saved, undefined)
    else assert.deepEqual(saved.command, initial.command)
  }
})

for (const action of ['create', 'add_execution']) {
  test(`${action}: admit retry before first refusal; first refusal cannot unlock a competing dispatch`, async () => {
    const { a, b } = setup()
    const original = entry('one', action)
    const first = await a.begin(owner, original)
    const retry = await b.retry(owner, 'one', 'task')
    assert.notEqual(first.dispatchId, retry.dispatchId)
    assert.deepEqual(retry.row.command, first.row.command)
    assert.equal(await a.settle(owner, 'one', first.dispatchId, quantityOutcome(original.command, quantityHttpRejection)), 'pending')
    const [pending] = await b.list(owner)
    await assert.rejects(a.begin(owner, { ...entry('replacement', action), replaces: pending.id,
      expectedVersion: pending.journalVersion, allowedStates: ['rejected'] }), /звірте/)
    assert.equal(await b.settle(owner, 'one', retry.dispatchId, { type: 'unknown' }), 'pending')
    const replay = await a.retry(owner, 'one', 'task')
    assert.deepEqual(replay.row.command, original.command)
    assert.equal(await a.settle(owner, 'one', replay.dispatchId, quantityOutcome(original.command, 'replayed')), 'confirmed')
  })

  test(`${action}: first refusal before retry; only one concurrent correction wins`, async () => {
    const { a, b, store } = setup()
    const first = await a.begin(owner, entry('one', action))
    await b.list(owner) // Both connections are open before the calls race.
    const denial = quantityOutcome(first.row.command, quantityHttpRejection)
    const settle = a.settle(owner, 'one', first.dispatchId, denial)
    const retry = b.retry(owner, 'one', 'task')
    assert.equal(await settle, 'rejected')
    await assert.rejects(retry, /звірте/)
    const [rejected] = await a.list(owner)
    const replace = (journal, id, amount) => journal.begin(owner, {
      ...entry(id, action, amount), replaces: 'one', expectedVersion: rejected.journalVersion, allowedStates: ['rejected'],
    })
    const results = await Promise.allSettled([replace(a, 'two', '3'), replace(b, 'three', '4')])
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    const [current] = await a.list(owner)
    const winner = results.find(result => result.status === 'fulfilled').value
    assert.deepEqual(current.command, winner.row.command)
    const predecessor = await store.transact(owner, rows => rows.find(row => row.id === 'one'), false)
    assert.equal(predecessor.state, 'replaced')
    assert.equal(predecessor.successor, winner.row.id)
    assert.deepEqual(predecessor.archivedIntent.command, first.row.command)
  })
}

test('Confirmed marker wins over late choose_day or HTTP denial, including across remount and duplicate import', async () => {
  const { a, b, store } = setup()
  const { command, ...rest } = entry()
  const legacy = { ...rest, id: command.id, command }
  await Promise.all([a.importLegacy(owner, [legacy]), b.importLegacy(owner, [legacy])])
  const older = await a.retry(owner, command.id, 'task')
  const newer = await b.retry(owner, command.id, 'task')
  assert.deepEqual(older.row.command, command)
  assert.deepEqual(newer.row.command, command)
  assert.equal(await b.settle(owner, command.id, newer.dispatchId, quantityOutcome(command, 'replayed')), 'confirmed')
  assert.equal(await a.settle(owner, command.id, older.dispatchId, quantityOutcome(command, 'choose_day:2026-12-08')), 'confirmed')
  assert.equal(await a.settle(owner, command.id, older.dispatchId, quantityOutcome(command, quantityHttpRejection)), 'confirmed')
  const restored = createCommandJournal({ store })
  await restored.importLegacy(owner, [legacy])
  assert.deepEqual(await restored.list(owner), [])
  const [confirmed] = await store.transact(owner, rows => rows, false)
  assert.equal(confirmed.state, 'confirmed')
  assert.equal(confirmed.evidence.attempts.find(a => a.token === older.dispatchId).result.reason, 'choose_day:2026-12-08')
  assert.deepEqual(confirmed.archivedIntent.command, command)
  await assert.rejects(restored.retry(owner, command.id, 'task'), /звірте/)
  assert.deepEqual(await b.list('B'), [])
})

test('A lost dispatch cannot be discarded or made editable by a later choose_day; payload is copied on admission', async () => {
  const { a, b } = setup()
  const input = entry()
  const beginning = a.begin(owner, input)
  input.command.payload.amount = '99'
  const first = await beginning
  const retry = await b.retry(owner, first.row.id, 'task')
  assert.equal(retry.row.command.payload.amount, '2')
  assert.equal(await b.settle(owner, retry.row.id, retry.dispatchId, quantityOutcome(retry.row.command, 'choose_day:2026-12-08')), 'pending')
  await assert.rejects(b.manage(owner, retry.row.id, 'discard'), /не підтверджено/)
  assert.deepEqual((await b.list(owner))[0].flights, [first.dispatchId])
  assert.equal(await a.settle(owner, first.row.id, first.dispatchId, quantityOutcome(first.row.command, 'applied')), 'confirmed')
})

test('begin checks the same UUID and intent it writes, even when the caller mutates the input', async () => {
  const { a, b, store } = setup()
  const first = await a.begin(owner, entry('retired'))
  await a.settle(owner, 'retired', first.dispatchId, { type: 'confirmed' })
  const input = entry('retired', 'add_execution', '99')
  const collision = b.begin(owner, input)
  input.command.id = 'different'
  await assert.rejects(collision, /звірте/)
  const [reservation] = await store.transact(owner, rows => rows, false)
  assert.equal(reservation.id, 'retired')
  assert.equal(reservation.state, 'confirmed')
  assert.equal(reservation.command, undefined, 'closed command is no longer actionable')
  assert.deepEqual(reservation.archivedIntent.command, first.row.command, 'a later conflict can export the original')
  assert.deepEqual(reservation.evidence.attempts, [{ token: first.dispatchId, result: { type: 'confirmed' } }])
  const fresh = entry('fresh')
  const admission = b.begin(owner, fresh)
  Object.assign(fresh.command, { id: 'retired', version: '42', action: 'delete', payload: {} })
  const flight = await admission
  assert.deepEqual(flight.row.command, entry('fresh').command)
  assert.equal(flight.row.id, 'fresh')
})

test('legacy import and transition decisions snapshot caller input before the transaction', async () => {
  const { a, b, store } = setup()
  const first = await a.begin(owner, entry('retired'))
  await a.settle(owner, 'retired', first.dispatchId, { type: 'confirmed' })
  const legacy = { ...entry('legacy'), id: 'legacy', ancestors: ['ancestor'] }
  const importing = b.importLegacy(owner, [legacy])
  legacy.id = 'retired'
  legacy.ancestors.push('foreign')
  Object.assign(legacy.command, { id: 'retired', version: '0', payload: {} })
  await importing
  const [row] = await a.list(owner)
  assert.deepEqual(row.command, entry('legacy').command)
  assert.deepEqual((await store.transact(owner, rows => rows, false)).map(row => [row.id, row.state]), [
    ['ancestor', 'replaced'], ['legacy', 'pending'], ['retired', 'confirmed'],
  ])
  const attempt = await a.begin(owner, { ...entry('decision'), group: 'other' })
  const outcome = { type: 'unknown' }
  const settling = b.settle(owner, 'decision', attempt.dispatchId, outcome)
  outcome.type = 'confirmed'
  assert.equal(await settling, 'pending')
})

test('A reconciled delete stays terminal and keeps late evidence and the ambiguous intent', async () => {
  const { a, b, store } = setup()
  const original = entry('delete', 'delete')
  const first = await a.begin(owner, original)
  const replay = await b.retry(owner, 'delete', 'task')
  assert.equal(await b.settle(owner, 'delete', replay.dispatchId,
    quantityOutcome(original.command, 'unavailable', false, true)), 'reconciled')
  assert.equal(await a.settle(owner, 'delete', first.dispatchId, { type: 'confirmed' }), 'reconciled')
  await a.importLegacy(owner, [{ ...original, id: 'delete' }])
  assert.deepEqual(await b.list(owner), [])
  const [reservation] = await store.transact(owner, rows => rows, false)
  assert.equal(reservation.state, 'reconciled')
  assert.deepEqual(reservation.archivedIntent.command, original.command)
  assert.deepEqual(reservation.evidence.attempts, [
    { token: first.dispatchId, result: { type: 'confirmed' } },
    { token: replay.dispatchId, result: { type: 'reconciled' } },
  ])
})

for (const consumedFirst of [false, true]) {
  test(`Quantity create settles applied and consumed without losing either (${consumedFirst})`, async () => {
    const { a, b } = setup()
    const id = crypto.randomUUID()
    const command = { id, taskId: id, action: 'create', payload: { title: 'Count', target_min: '2.375', metric: 'count' } }
    const first = await a.begin(owner, { group: 'quantity:create', kind: 'create', command })
    const second = await b.retry(owner, id, 'quantity:create')
    const success = () => a.settle(owner, id, first.dispatchId, quantityOutcome(command, 'applied'))
    const consumed = () => b.settle(owner, id, second.dispatchId, quantityOutcome(command, 'creation_consumed'))
    if (consumedFirst) {
      assert.equal(await consumed(), 'recovery')
      assert.equal(await success(), 'recovery')
    } else {
      assert.equal(await success(), 'acknowledged')
      assert.equal((await a.snapshot(owner)).active.length, 0)
      assert.equal(await consumed(), 'recovery')
    }
    const [row] = await a.list(owner)
    assert.deepEqual(row.command, command)
    assert.deepEqual(row.evidence.attempts.map(a => a.result.result ?? a.result.reason), ['applied', 'creation_consumed'])
  })
}

test('Different rejection provenance is retained without making equivalent decisions contradictory', async () => {
  const { a, b } = setup()
  const row = entry()
  const first = await a.begin(owner, row)
  const second = await b.retry(owner, first.row.id, row.group)
  const refusal = quantityOutcome(row.command, 'invalid')
  assert.equal(await a.settle(owner, first.row.id, first.dispatchId, refusal), 'pending')
  assert.equal(await b.settle(owner, first.row.id, second.dispatchId, { ...refusal, response: 'invalid' }), 'rejected')
  const [saved] = await a.list(owner)
  assert.deepEqual(saved.evidence.attempts.map(a => a.result.response), [undefined, 'invalid'])
})

test('Quantity off reserves an observed legacy intent; Quantity on does not need the legacy source again', async () => {
  const { a, b } = setup()
  const id = crypto.randomUUID()
  const command = { id, taskId: id, action: 'create', payload: { title: 'Persisted Quantity', metric: 'count' } }
  const row = { id, kind: 'create', group: 'quantity:create', command }
  await a.importLegacyBoolean(owner, { entries: [], retired: [], quantity: [{ row }] }, ['boolean:closed-create'])
  assert.deepEqual(await a.list(owner), [])
  assert.deepEqual((await a.snapshot(owner)).unresolved[0].row.command, command)
  await b.importLegacyBoolean(owner, { entries: [], retired: [], quantity: [] }, ['boolean:closed-create', 'quantity:create'])
  const [pending] = await b.list(owner)
  assert.equal(pending.state, 'pending')
  assert.deepEqual(pending.command, command)
  const exact = await a.retry(owner, id, row.group)
  assert.deepEqual(exact.row.command, command)
})
