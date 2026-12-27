import assert from 'node:assert/strict'
import test from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { createCommandJournal, indexedCommandStore } from '../src/lib/command-journal.js'
import { booleanCreateEntry, booleanCreateGroup, booleanCreateOutcome, readLegacyBoolean } from '../src/lib/planner-boolean-journal.js'
import { memoryStorage } from './planner-test-utils.mjs'

const owner = 'A'
const setup = () => {
  const indexedDB = new IDBFactory()
  const store = indexedCommandStore({ indexedDB })
  return { store, a: createCommandJournal({ store }), b: createCommandJournal({ store: indexedCommandStore({ indexedDB }) }) }
}
const boolean = (key = crypto.randomUUID(), day = '2026-06-21') => booleanCreateEntry(key, 'Назва', day)
const groups = [booleanCreateGroup, 'quantity:create']
const pin = row => ({ id: row.id, journalVersion: row.journalVersion, draftRevision: row.draftRevision ?? 0 })
const admit = (journal, mode, source, input, version) =>
  journal.admitBoolean(owner, { mode, source: source && pin(source), entry: input, version, groups })
const settle = (journal, flight, status) => journal.settleBoolean(owner, flight.row.id, flight.dispatchId,
  booleanCreateOutcome(flight.row.command.action, status), groups)
const manage = (journal, row, action) => journal.manageBoolean(owner, row.id, action, row.journalVersion, groups)

test('Only authoritative Boolean statuses end exact retry, scoped to the RPC action', () => {
  assert.equal(booleanCreateOutcome('create', 'applied'), 'success')
  assert.equal(booleanCreateOutcome('create', 'unchanged'), 'occupied')
  for (const result of ['week_closed', 'creation_consumed']) {
    assert.equal(booleanCreateOutcome('create', result), result)
    assert.equal(booleanCreateOutcome('resume_create', result), 'unknown')
  }
  assert.equal(booleanCreateOutcome('resume_create', 'draft_missing'), 'draft_missing')
  for (const result of ['invalid', 'conflict', 'unavailable', 'incompatible_snapshot', 'request_conflict',
    'draft_missing', 'replayed', undefined, null, { message: 'creation_consumed' }, new Error('creation_consumed')]) {
    assert.equal(booleanCreateOutcome('create', result), 'unknown')
  }
})

for (const [x, y, interim, final] of [
  ['applied', 'creation_consumed', 'acknowledged', 'recovery'],
  ['creation_consumed', 'applied', 'recovery', 'recovery'],
  ['unchanged', 'creation_consumed', 'observed', 'recovery'],
  ['creation_consumed', 'unchanged', 'recovery', 'recovery'],
  ['week_closed', 'creation_consumed', 'rejected', 'disputed'],
  ['creation_consumed', 'week_closed', 'recovery', 'disputed'],
  ['applied', 'week_closed', 'acknowledged', 'disputed'],
  ['week_closed', 'applied', 'rejected', 'disputed'],
  ['applied', undefined, 'acknowledged', 'acknowledged'],
  [undefined, 'applied', 'pending', 'acknowledged'],
  ['week_closed', 'invalid', 'rejected', 'rejected'],
  ['invalid', 'week_closed', 'pending', 'rejected'],
  ['unchanged', 'applied', 'observed', 'confirmed'],
  ['applied', 'unchanged', 'acknowledged', 'confirmed'],
]) {
  test(`Boolean response ordering: ${x} -> ${y} = ${final}`, async () => {
    const { a, b, store } = setup()
    const first = await admit(a, 'new', null, boolean())
    const second = await admit(b, 'retry', first.row)
    assert.deepEqual(first.row.command, second.row.command)
    assert.equal(await b.settleBoolean('another-account', first.row.id, first.dispatchId, 'success', groups), null)
    assert.equal(await settle(a, first, x), interim)
    assert.equal(await settle(b, second, y), final)
    assert.equal(await settle(a, first, 'creation_consumed'), final, 'duplicate response is not new proof')
    const [row] = await store.transact(owner, rows => rows, false)
    assert.deepEqual(row.command?.payload, final === 'confirmed' ? undefined : first.row.command.payload)
  })
}

test('Boolean recovery A → B → C protects stale retry, discard and predecessor settlement', async () => {
  const { a, b } = setup()
  const first = await admit(a, 'new', null, boolean())
  await assert.rejects(admit(b, 'new', null, boolean()), /звірте/)
  const late = await admit(b, 'retry', first.row)
  await settle(b, late, 'creation_consumed')
  await assert.rejects(admit(a, 'retry', first.row), /звірте/)
  await assert.rejects(manage(a, first.row, 'discard'), /звірте/)
  const [source] = await b.list(owner)
  await assert.rejects(admit(a, 'recover', source, boolean(undefined, null)), /звірте/)
  const results = await Promise.allSettled([
    admit(a, 'recover', source, boolean()), admit(b, 'recover', source, boolean()),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const second = results.find(result => result.status === 'fulfilled').value
  await assert.rejects(manage(b, source, 'discard'), /звірте/)
  assert.equal(await settle(a, first, 'applied'), 'replaced')
  await settle(a, second, 'creation_consumed')
  const [again] = await b.list(owner)
  const third = await admit(b, 'recover', again, boolean())
  assert.equal(new Set([first.row.id, second.row.id, third.row.id]).size, 3)
  assert.equal(await settle(b, third, 'applied'), 'confirmed')
  assert.deepEqual(await a.list(owner), [])
})

test('Boolean correction wins once; pending discard, same date and postpone/resume ABA are rejected', async () => {
  const { a, b } = setup()
  const first = await admit(a, 'new', null, boolean())
  await assert.rejects(manage(b, first.row, 'discard'), /не підтверджено/)
  await manage(b, first.row, 'postpone')
  const [postponed] = await a.list(owner)
  await manage(a, postponed, 'resume')
  await assert.rejects(admit(b, 'retry', first.row), /звірте/)
  await settle(a, first, 'week_closed')
  const [closed] = await b.list(owner)
  await assert.rejects(admit(b, 'correct', closed, boolean()), /звірте/)
  const replacements = await Promise.allSettled([admit(a, 'correct', closed, boolean(undefined, null)),
    admit(b, 'correct', closed, boolean(undefined, '2026-06-29'))])
  assert.equal(replacements.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(await settle(b, first, 'unknown'), 'replaced')
})

test('Legacy Boolean import is repeatable, retains proofs and conflicts, and freezes resume arguments', async () => {
  const { a, b, store } = setup()
  const storage = memoryStorage()
  const base = `planner:pending:${owner}`
  const [root, middle, head, conflict, retired, resume] = Array.from({ length: 6 }, () => crypto.randomUUID())
  const set = (suffix, id, fields = {}) => storage.setItem(suffix ? `${base}:${suffix}` : base,
    JSON.stringify({ id, title: 'Imported', day: null, protocol: 1, ...fields }))
  set(root, root)
  set(middle, middle, { closedReplacement: true, replacedIds: [root] })
  set(`consumed:${head}`, head, { replacedIds: [root, middle], postponed: true })
  set(conflict, conflict)
  set('', conflict, { title: 'Other payload' })
  set(retired, retired)
  storage.setItem(`${base}:retired-closed:${retired}`, '1')
  set(resume, resume, { protocol: undefined, postponed: true })
  storage.setItem(`${base}:bad`, '{')
  const incoming = readLegacyBoolean(storage, owner)
  await Promise.all([a.importLegacyBoolean(owner, incoming, groups), b.importLegacyBoolean(owner, incoming, groups)])
  assert.equal(storage.length, 9)
  assert.deepEqual((await a.list(owner)).map(row => [row.id, row.state, row.postponed]).sort(),
    [[resume, 'pending', true], [head, 'recovery', true]].sort())
  assert.equal((await b.snapshot(owner)).quarantined, true)
  for (const key of [root, middle, retired]) assert.equal(await a.booleanState(owner, key), 'replaced')
  const old = (await a.list(owner)).find(row => row.id === resume)
  await manage(a, old, 'resume')
  const attempt = await admit(a, 'retry', (await b.list(owner)).find(row => row.id === resume), null, '41')
  await settle(b, attempt, 'week_closed')
  const replay = await admit(b, 'retry', (await b.list(owner)).find(row => row.id === resume), null, '99')
  assert.deepEqual(replay.row.command, attempt.row.command)
  await settle(b, replay, 'draft_missing')
  const missing = (await a.snapshot(owner)).checks.find(row => row.id === resume)
  assert.deepEqual(missing.command, attempt.row.command)
  await assert.rejects(manage(a, missing, 'discard'), /звірте/)
  await assert.rejects(admit(a, 'recover', missing, boolean()), /звірте/)
  await a.importLegacyBoolean(owner, incoming, groups)
  assert.equal(await b.booleanState(owner, resume), 'needs_review')
  assert.equal((await store.transact(owner, all => all.find(row => row.state === 'quarantined'), false)).copies.length, 2)
  assert.deepEqual(await b.list('another-account'), [])
})

test('Existing corrected journal rows need no migration; positive reconciliation cannot win over consumed', async () => {
  const { a, b, store } = setup()
  const initial = boolean()
  await store.transact(owner, (_rows, put) => put({
    ...initial, accountId: owner, journalVersion: 4, state: 'pending', flights: ['old-dispatch'], uncertain: true,
  }))
  const seen = { id: initial.id, ...initial.command.payload, compatible: true, expectedVersion: 4 }
  assert.equal(await a.reconcileBoolean(owner, [seen]), true)
  assert.equal(await b.booleanState(owner, initial.id), 'acknowledged')
  const other = await admit(b, 'new', null, boolean())
  assert.equal(await a.settleBoolean(owner, initial.id, 'old-dispatch', 'creation_consumed', groups), 'recovery')
  assert.equal(await b.reconcileBoolean(owner, [seen]), false)
  const [saved] = (await a.list(owner)).filter(row => row.id === initial.id)
  assert.equal(saved.postponed, true, 'do not replace another active draft')
  assert.deepEqual(saved.command, initial.command)
  await assert.rejects(manage(a, saved, 'resume'), /звірте/)
  await settle(b, other, 'applied')
  await manage(a, saved, 'resume')
  assert.equal((await b.list(owner))[0].id, initial.id)
})

test('A late legacy child cannot bypass an existing atomic replacement, even if conflicting keys disappear', async () => {
  const { a, b } = setup()
  const initial = await admit(a, 'new', null, boolean())
  await settle(a, initial, 'creation_consumed')
  const [source] = await a.list(owner)
  const next = await admit(a, 'recover', source, boolean())
  const storage = memoryStorage()
  const child = crypto.randomUUID()
  const base = `planner:pending:${owner}`
  storage.setItem(`${base}:${child}`, JSON.stringify({
    id: child, protocol: 1, title: 'Other old successor', replacedIds: [source.id],
  }))
  await b.importLegacyBoolean(owner, readLegacyBoolean(storage, owner), groups)
  assert.equal((await b.snapshot(owner)).quarantined, true)
  assert.equal(await a.booleanState(owner, child), 'quarantined')
  assert.equal(await settle(a, next, 'applied'), 'quarantined')
  storage.setItem(`${base}:${child}`, JSON.stringify({ id: child, protocol: 1, title: 'Other old successor' }))
  await b.importLegacyBoolean(owner, readLegacyBoolean(storage, owner), groups)
  assert.deepEqual(await a.list(owner), [])
})

test('An ambiguous legacy fork quarantines its predecessor as well as both possible successors', async () => {
  const { a, b, store } = setup()
  const storage = memoryStorage()
  const [root, left, right] = Array.from({ length: 3 }, () => crypto.randomUUID())
  for (const id of [root, left, right]) storage.setItem(`planner:pending:${owner}:${id}`, JSON.stringify({
    id, title: 'Legacy branch', protocol: 1, replacedIds: id === root ? [] : [root],
  }))
  await a.importLegacyBoolean(owner, readLegacyBoolean(storage, owner), groups)
  assert.deepEqual(await b.list(owner), [])
  assert.equal(await store.transact(owner, all => all.filter(row => row.state === 'quarantined').length, false), 3)
  storage.removeItem(`planner:pending:${owner}:${left}`)
  storage.removeItem(`planner:pending:${owner}:${right}`)
  await b.importLegacyBoolean(owner, readLegacyBoolean(storage, owner), groups)
  assert.deepEqual(await a.list(owner), [])
})

test('Acknowledged survives two aborted settle commits and can be verified exactly beside another active draft', async () => {
  const { a, b, store } = setup()
  const first = await admit(a, 'new', null, boolean())
  const consumed = await admit(b, 'retry', first.row)
  await settle(a, first, 'applied')
  const abortRecovery = createCommandJournal({ store: { transact: (account, decide, write) =>
    store.transact(account, (records, put) => decide(records, row => {
      put(row)
      if (row.state === 'recovery') throw new Error('abort')
    }), write) } })
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(settle(abortRecovery, consumed, 'creation_consumed'), /журнал/)
  const restored = createCommandJournal({ store })
  const [ack] = (await restored.snapshot(owner)).checks
  assert.deepEqual(ack.command, first.row.command)
  assert.deepEqual(ack.flights, [consumed.dispatchId])
  await assert.rejects(admit(a, 'retry', ack), /звірте/)
  await assert.rejects(admit(b, 'recover', ack, boolean()), /звірте/)
  await assert.rejects(manage(a, ack, 'discard'), /звірте/)
  const unrelated = await admit(a, 'new', null, boolean())
  const verify = await admit(restored, 'verify', ack)
  assert.deepEqual(verify.row.command, first.row.command)
  await settle(restored, verify, 'creation_consumed')
  assert.deepEqual((await a.list(owner)).map(row => [row.id, row.state, Boolean(row.postponed)]).sort(),
    [[unrelated.row.id, 'pending', false], [first.row.id, 'recovery', true]].sort())
  await assert.rejects(admit(b, 'verify', ack), /звірте/)
})

for (const order of ['boolean-first', 'quantity-first', 'concurrent', 'terminal']) {
  test(`Cross-protocol legacy UUID collision preserves both commands: ${order}`, async () => {
    const { a, b } = setup()
    const command = boolean()
    const id = command.id
    const quantity = { key: `quantity:${id}`, raw: 'Quantity source', row: {
      id, group: 'quantity:create', kind: 'create', command: { id, taskId: id,
        action: 'create', payload: { title: 'Different', day: null, metric: 'count' } },
    } }
    const legacy = { key: `boolean:${id}`, raw: 'Boolean source', row: command, ancestors: [] }
    const bool = journal => journal.importLegacyBoolean(owner, { entries: [legacy], retired: [] }, [booleanCreateGroup])
    const quant = journal => journal.importLegacyBoolean(owner, { entries: [], retired: [], quantity: [quantity] }, groups)
    if (order === 'boolean-first') { await bool(a); await quant(b) }
    if (order === 'quantity-first') { await quant(b); await bool(a) }
    if (order === 'concurrent') await Promise.all([bool(a), quant(b)])
    if (order === 'terminal') {
      const first = await admit(a, 'new', null, command)
      await settle(a, first, 'applied')
      await b.importLegacyBoolean(owner, { entries: [legacy], retired: [], quantity: [quantity] }, [booleanCreateGroup])
      assert.equal(await a.booleanState(owner, id), 'confirmed')
    }
    const restored = await a.snapshot(owner)
    assert.deepEqual(restored.active, [])
    assert.ok(restored.conflicts.some(copy => copy.row?.command?.payload.title === 'Назва'))
    assert.ok(restored.conflicts.some(copy => copy.row?.command?.payload.title === 'Different'))
    await assert.rejects(a.retry(owner, id, 'quantity:create'), /звірте/)
    await assert.rejects(admit(a, 'new', null, command), /звірте/)
  })
}

test('An occupied UUID and a renamed or moved task do not confirm, retire or permit a new UUID for the saved intent', async () => {
  const { a, b } = setup()
  const command = boolean()
  await a.importLegacyBoolean(owner, { retired: [], entries: [{ row: command, ancestors: [] }] }, groups)
  const [pending] = await b.list(owner)
  const flight = await admit(b, 'retry', pending)
  assert.equal(await settle(b, flight, 'unchanged'), 'observed')
  const [observed] = (await b.snapshot(owner)).checks
  const current = { id: command.id, title: 'Renamed', day: null, compatible: true, expectedVersion: observed.journalVersion }
  assert.equal(await a.reconcileBoolean(owner, [current]), true)
  const [review] = (await a.snapshot(owner)).checks
  assert.equal(review.state, 'needs_review')
  assert.deepEqual(review.command, command.command)
  assert.deepEqual(review.observed, { title: current.title, day: current.day, compatible: true })
  await assert.rejects(admit(b, 'verify', review), /звірте/)
  await assert.rejects(admit(a, 'recover', review, boolean()), /звірте/)
  assert.equal(await a.reconcileBoolean(owner, [{ id: command.id, ...command.command.payload, compatible: true }]), false)
})

test('Pre-audit acknowledgements are not retroactively treated as exact applied receipts', async () => {
  const { a, store } = setup()
  const old = boolean()
  await store.transact(owner, (_rows, put) => put({
    ...old, accountId: owner, journalVersion: 3, state: 'acknowledged', flights: ['pre-audit'],
  }))
  assert.equal(await a.settleBoolean(owner, old.id, 'pre-audit', 'occupied', groups), 'acknowledged')
  const [ack] = (await a.snapshot(owner)).checks
  assert.equal(ack.ackEvidence, 'unverified')
  const verify = await admit(a, 'verify', ack)
  assert.equal(await settle(a, verify, 'unchanged'), 'acknowledged')
  const [beforeAccept] = (await a.snapshot(owner)).checks
  assert.equal(await a.reconcileBoolean(owner, [{ id: old.id, ...old.command.payload, compatible: true, explicit: true,
    expectedVersion: beforeAccept.journalVersion }]), true)
  assert.equal(await a.booleanState(owner, old.id), 'reconciled')
})

test('Late retired marker and quarantined recovery freeze the existing predecessor before any stale dispatch', async () => {
  const { a, b } = setup()
  const root = boolean()
  const old = { row: root, ancestors: [] }
  await a.importLegacyBoolean(owner, { retired: [], entries: [old] }, groups)
  const [stale] = await a.list(owner)
  const sent = await admit(a, 'retry', stale)
  const child = { row: boolean(), proof: true, ancestors: [root.id] }
  await b.importLegacyBoolean(owner, { retired: [root.id], entries: [old, child] }, groups)
  await assert.rejects(admit(a, 'retry', stale), /звірте/)
  assert.equal(await settle(a, sent, 'applied'), 'quarantined')
  const view = await a.snapshot(owner)
  assert.deepEqual(view.active, [])
  assert.ok(view.conflicts.some(copy => copy.row?.id === root.id))
  assert.ok(view.conflicts.some(copy => copy.row?.id === child.row.id && copy.proof))
  assert.ok(view.conflicts.some(copy => copy.id === root.id && copy.marker === 'retired-closed'))
})

test('v1 legacy missing recovery is migrated without a replacement grant; late tokens and wire values survive', async () => {
  const indexedDB = new IDBFactory()
  const name = 'upgrade-missing'
  const key = 'ABCDABCD-ABCD-4000-8000-ABCDABCDABCD'
  const entry = booleanCreateEntry(key, 'Legacy exact', null, 'resume_create')
  entry.command.version = 'v1-exact'
  const old = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('commands', { keyPath: ['accountId', 'id'] })
      store.createIndex('account', 'accountId')
      store.put({ ...entry, accountId: owner, state: 'recovery', reason: 'draft_missing', flights: ['old-flight'] })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  old.close()
  const a = createCommandJournal({ store: indexedCommandStore({ indexedDB, name }) })
  const [row] = (await a.snapshot(owner)).checks
  assert.equal(row.id, key.toLowerCase())
  assert.equal(row.state, 'needs_review')
  assert.deepEqual(row.command, entry.command)
  await assert.rejects(admit(a, 'recover', row, boolean()), /звірте/)
  assert.equal(await a.settleBoolean(owner, key, 'old-flight', 'success', groups), 'needs_review')
  const [saved] = (await a.snapshot(owner)).checks
  assert.deepEqual(saved.evidence.attempts, [{ token: 'old-flight', result: 'success' }])
  assert.equal(saved.evidence.inherited.includes('draft_missing'), true)
})

test('a cycle exposed by a later snapshot remains quarantined even when every legacy key disappears', async () => {
  const { a, b } = setup()
  const root = boolean(), child = boolean(), leaf = boolean()
  const importRows = (journal, entries) => journal.importLegacyBoolean(owner, { entries, retired: [] }, groups)
  await importRows(a, [
    { row: root, ancestors: [] }, { row: child, ancestors: [root.id] }, { row: leaf, proof: true, ancestors: [root.id, child.id] },
  ])
  const [ready] = await b.list(owner)
  assert.equal(ready.id, leaf.id)
  await importRows(b, [{ row: root, ancestors: [leaf.id] }])
  await importRows(a, [])
  await assert.rejects(admit(a, 'recover', ready, boolean()), /звірте/)
  assert.deepEqual((await a.snapshot(owner)).active, [])
  const conflicts = (await a.snapshot(owner)).conflicts
  assert.ok([root.id, child.id, leaf.id].every(id => conflicts.some(copy => copy.row?.id === id)))
  assert.ok(conflicts.some(copy => copy.reasons.includes('replacement_cycle')))
})
