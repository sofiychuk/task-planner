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
    assert.deepEqual(await store.transact(owner, rows => rows.find(row => row.id === 'one'), false), {
      accountId: owner, id: 'one', state: 'replaced',
    })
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
  assert.deepEqual(await store.transact(owner, rows => rows, false), [{ accountId: owner, id: command.id, state: 'confirmed' }])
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
  assert.deepEqual(await store.transact(owner, rows => rows, false), [
    { accountId: owner, id: 'retired', state: 'confirmed' },
  ])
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

test('A reconciled delete keeps a minimal terminal marker against late replies and imports', async () => {
  const { a, b, store } = setup()
  const original = entry('delete', 'delete')
  const first = await a.begin(owner, original)
  const replay = await b.retry(owner, 'delete', 'task')
  assert.equal(await b.settle(owner, 'delete', replay.dispatchId,
    quantityOutcome(original.command, 'unavailable', false, true)), 'reconciled')
  assert.equal(await a.settle(owner, 'delete', first.dispatchId, { type: 'confirmed' }), 'reconciled')
  await a.importLegacy(owner, [{ ...original, id: 'delete' }])
  assert.deepEqual(await b.list(owner), [])
  assert.deepEqual(await store.transact(owner, rows => rows, false), [
    { accountId: owner, id: 'delete', state: 'reconciled' },
  ])
})
