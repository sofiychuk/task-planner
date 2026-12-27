import assert from 'node:assert/strict'
import test from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { createCommandJournal, indexedCommandStore, isCommandJournalConflict, isStaleJournalCorrection } from '../src/lib/command-journal.js'
import { quantityOutcome } from '../src/lib/planner-quantity-journal.js'

const owner = 'abcde000-0000-4000-8000-000000000001'
const stranger = 'abcde000-0000-4000-8000-000000000002'
const key = n => `abcde001-0000-4000-8000-${String(n).padStart(12, '0')}`
const mixed = id => id.replace('abcde', 'aBcDe')
const group = 'boolean:closed-create'
const off = [group], on = [group, 'quantity:create']
const entry = (id, title = 'Exact title', day = '2026-12-21') => ({
  id, kind: 'create', group, command: { id, taskId: id, action: 'create', payload: { title, day } },
})
const source = (row, proof = false, ancestors = []) => ({ row, proof, ancestors, key: `${proof ? 'consumed:' : ''}${row.id}` })
const legacy = (entries = [], quantity = []) => ({ entries, quantity, retired: [] })
const empty = { ids: [], active: [], unresolved: [] }
function harness() {
  const indexedDB = new IDBFactory()
  const store = indexedCommandStore({ indexedDB })
  const client = () => createCommandJournal({ store: indexedCommandStore({ indexedDB }) })
  return { indexedDB, store, a: client(), b: client(), client, raw: id => store.transact(owner, rows => rows.find(row => row.id === id), false) }
}

// This oracle is a table of wire histories and whether the successor should
// remain actionable. It does not import identity/evidence/lineage helpers.
const histories = [
  { prior: 'creation_consumed', late: 'agree', allowed: true },
  { prior: 'creation_consumed', late: 'different_payload', allowed: false },
  { prior: 'creation_consumed', late: 'fork', allowed: false },
  { prior: 'creation_consumed', late: 'cycle', allowed: false },
  { prior: 'week_closed', late: 'agree', allowed: false },
]

test('import model: terminal proof, conflicting lineage, concurrent import, removal, and every account projection', async t => {
  let scenarios = 0, observations = 0
  for (const { prior, late, allowed } of histories) for (const flags of [[off, on], [on, off]]) {
    for (const upper of [false, true]) for (const concurrent of [false, true]) {
      const { a, b, client, raw } = harness()
      const root = entry(key(10)), next = entry(key(11), 'Exact title', prior === 'week_closed' ? null : undefined)
      const read = async (j, active, quarantined) => {
        ++observations
        const view = await j.snapshot(owner)
        assert.deepEqual(view.active.map(r => r.id), active, `${prior}/${late}`)
        assert.equal(Boolean(view.quarantined), quarantined)
        assert.deepEqual(await j.snapshot(stranger), empty)
        return view
      }
      const first = await a.admitBoolean(owner, { mode: 'new', entry: root, groups: flags[0] })
      await read(b, [root.id], false)
      await a.settleBoolean(owner, root.id, first.dispatchId, { kind: prior }, flags[0])
      const [before] = (await read(b, [root.id], false)).active
      const successor = await b.admitBoolean(owner, {
        mode: prior === 'week_closed' ? 'correct' : 'recover', entry: next, source: before, groups: flags[1],
      })
      await read(a, [next.id], false)
      const second = await a.admitBoolean(owner, { mode: 'retry', source: {
        ...successor.row, draftRevision: successor.row.draftRevision ?? 0,
      }, groups: flags[0] })
      await a.settleBoolean(owner, next.id, successor.dispatchId, { kind: 'unknown' }, flags[0])
      await read(b, [next.id], false)
      const alias = upper ? root.id.toUpperCase() : root.id
      const proof = source(entry(alias, late === 'different_payload' ? 'Different title' : undefined), true,
        late === 'cycle' ? [next.id] : [])
      const fork = late === 'fork' ? [source(entry(key(12)), true, [alias])] : []
      if (concurrent) await Promise.all([
        a.importLegacyBoolean(owner, legacy([proof]), flags[0]),
        b.importLegacyBoolean(owner, legacy([proof, ...fork]), flags[1]),
      ])
      else await a.importLegacyBoolean(owner, legacy([proof, ...fork]), flags[0])
      const view = await read(b, allowed ? [next.id] : [], !allowed)
      const savedRoot = await raw(root.id)
      assert.equal(savedRoot.state, 'replaced')
      assert.equal(savedRoot.successor, next.id)
      assert.deepEqual(savedRoot.archivedIntent.command, root.command)
      if (allowed) assert.equal(savedRoot.evidence.observations.filter(o => o.kind === 'legacy_consumed').length, 1)
      else assert.ok(view.conflicts.some(copy => copy.proof && copy.row.id === root.id))
      await b.importLegacyBoolean(owner, legacy(), flags[1])
      await read(client(), allowed ? [next.id] : [], !allowed)
      assert.equal(await a.settleBoolean(owner, next.id, second.dispatchId, { kind: 'success' }, flags[0]),
        allowed ? 'acknowledged' : 'quarantined')
      const final = await read(client(), [], !allowed)
      const kept = (allowed ? final.unresolved : final.conflicts).find(copy => copy.row?.id === next.id && copy.evidence?.attempts.length)
      assert.deepEqual(kept.row.command, next.command)
      assert.deepEqual(kept.evidence.attempts.map(attempt => attempt.result.kind), ['unknown', 'success'])
      ++scenarios
    }
  }
  t.diagnostic(JSON.stringify({ scenarios, observations }))
})

test('mixed flags: inactive historical correction reserves its task before repair, and only its exact request is retryable', async t => {
  let scenarios = 0
  for (const flags of [[off, on], [on, off]]) for (const persisted of [false, true]) {
    const { a, b, client, store } = harness()
    const task = key(21), request = key(22)
    const command = { id: request.toUpperCase(), taskId: task.toUpperCase(), action: 'correct_execution', version: '64',
      payload: { execution_id: key(24).toUpperCase(), change_kind: 'amount', amount: '0', reason: 'Original' } }
    const row = { id: request, command, kind: 'mutation', base: { metric: 'binary' }, group: `quantity:task:${task}` }
    const historic = source(row)
    const unrelated = source({ ...row, id: key(25), group: `quantity:task:${key(26)}`, base: { metric: 'count' },
      command: { ...command, id: key(25), taskId: key(26) } })
    const incoming = legacy([], [historic, unrelated])
    const newer = { ...row, command: { ...command, id: key(27) } }
    if (persisted) {
      await store.transact(owner, (_rows, put) => put({ ...row, accountId: owner, state: 'inactive',
        uncertain: true, flights: [], legacySources: [historic] }))
      await assert.rejects(b.begin(owner, newer), isCommandJournalConflict)
    }
    await a.importLegacyBoolean(owner, incoming, flags[0])
    const state = await a.snapshot(owner)
    assert.ok(state.active.some(row => row.id === request))
    if (flags[0] === off) assert.ok(!state.active.some(row => row.id === unrelated.row.id))
    await client().importLegacyCorrections(owner, incoming, task)
    await b.importLegacyBoolean(owner, legacy(), flags[1])
    const [retry, duplicate] = await Promise.allSettled([
      a.retry(owner, request, row.group), b.begin(owner, newer),
    ])
    assert.equal(duplicate.status, 'rejected')
    assert.equal(retry.status, 'fulfilled')
    assert.deepEqual(retry.value.row.command, command)
    assert.deepEqual(await client().snapshot(stranger), empty)
    ++scenarios
  }
  t.diagnostic(JSON.stringify({ scenarios }))
})

test('closed intent export: case-equivalent sources deduplicate, different payloads quarantine, old compacted bytes stay unavailable', async t => {
  let scenarios = 0
  for (const oldFormat of [false, true]) for (const upper of [false, true]) {
    const { a, b, store, raw } = harness()
    const id = key(30)
    const exact = entry(upper ? id.toUpperCase() : id)
    const submitted = await a.admitBoolean(owner, { mode: 'new', entry: exact, groups: off })
    await a.settleBoolean(owner, id, submitted.dispatchId, { kind: 'success' }, off)
    assert.equal((await raw(id)).command, undefined)
    if (oldFormat) await store.transact(owner, (rows, put) => put({ ...rows[0], archivedIntent: undefined }))
    const alias = upper ? id : id.toUpperCase()
    await b.importLegacyBoolean(owner, legacy([source(entry(alias))]), off)
    assert.equal((await b.snapshot(owner)).conflicts, undefined)
    await a.importLegacyBoolean(owner, legacy([source(entry(alias, 'Conflicting title'))]), on)
    const { conflicts, active } = await b.snapshot(owner)
    assert.deepEqual(active, [])
    const original = conflicts.find(copy => copy.row?.state === 'confirmed')
    assert.equal(original.intentAvailability, oldFormat ? 'unavailable_legacy' : undefined)
    assert.deepEqual(original.row.command, oldFormat ? undefined : exact.command)
    assert.ok(conflicts.some(copy => copy.row.command?.payload.title === 'Conflicting title'))
    assert.equal(original.evidence.attempts[0].result.kind, 'success')
    assert.deepEqual(await b.snapshot(stranger), empty)
    ++scenarios
  }
  t.diagnostic(JSON.stringify({ scenarios }))
})

test('embedded v1 and previously upgraded v2 variants export the full inherited ledger without a late reply', async t => {
  let scenarios = 0
  for (const version of [1, 2]) {
    const { indexedDB, a } = harness()
    const id = key(40).toUpperCase()
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('planner-command-journal', version)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('commands', { keyPath: ['accountId', 'id'] })
        store.createIndex('account', 'accountId')
        store.put({ accountId: owner, id: `boolean-import:${id.toLowerCase()}`, state: 'quarantined', blocksDispatch: true,
          copies: [{ row: { ...entry(id), id: version === 2 ? id.toLowerCase() : id, state: 'acknowledged',
            ackEvidence: 'applied', uncertain: true, flights: ['held'], importEvidence: ['occupied'] } }] })
      }
      request.onsuccess = () => { request.result.close(); resolve() }
      request.onerror = () => reject(request.error)
    })
    const [seen] = (await a.snapshot(owner)).conflicts
    assert.equal(seen.row.command.id, id)
    assert.deepEqual(seen.evidence, { attempts: [{ token: 'held' }], inherited: ['unknown', 'applied'],
      observations: [], priorImport: ['occupied'] })
    assert.deepEqual(await a.snapshot(stranger), empty)
    assert.equal(await a.settleBoolean(owner, id, 'held', { kind: 'unknown' }, off), 'quarantined')
    assert.deepEqual((await a.snapshot(owner)).conflicts[0].evidence.attempts, [{ token: 'held', result: { kind: 'unknown' } }])
    ++scenarios
  }
  t.diagnostic(JSON.stringify({ scenarios }))
})

test('legacy-only lineage model: matching recased proof keeps the leaf; contradictions stay blocked', async t => {
  let scenarios = 0
  for (const length of [3, 5]) for (const minimal of [false, true]) for (const alias of [mixed, id => id.toUpperCase()]) {
    for (const event of ['agree', 'payload', 'cycle', 'fork', 'protocol', 'unproven']) {
      const { a, b, store, raw } = harness()
      const rows = Array.from({ length }, (_, i) => entry(key(100 + i)))
      const root = rows[0].id, leaf = rows.at(-1)
      const chain = rows.map((row, i) => source(row, i < length - 1 && (i > 0 || event !== 'unproven'),
        rows.slice(0, i).map(parent => parent.id)))
      await a.importLegacyBoolean(owner, legacy(chain), off)
      assert.deepEqual((await b.snapshot(owner)).active.map(row => row.id), [leaf.id])
      if (minimal) {
        // Earlier v2 had only the reservation, accepted sources and lineage.
        await store.transact(owner, (rows, put) => rows.filter(row => row.state === 'replaced').forEach(row => {
          const { group, kind, evidence, flights, ...marker } = row
          put(marker)
        }))
      }
      const recased = entry(alias(root), event === 'payload' ? 'Different' : undefined)
      const proof = source(recased, true, event === 'cycle' ? [leaf.id] : [])
      const competing = event === 'fork' ? [source(entry(key(109)), false, [root])] : []
      const quantity = event === 'protocol' ? [source({ ...recased, group: 'quantity:create' })] : []
      await Promise.all([
        a.importLegacyBoolean(owner, legacy([proof, ...competing], quantity), on),
        b.importLegacyBoolean(owner, legacy([proof, ...competing], quantity), off),
      ])
      await a.importLegacyBoolean(owner, legacy(), off)
      const view = await b.snapshot(owner)
      if (event === 'agree') {
        const [active] = view.active
        assert.equal(active.id, leaf.id)
        assert.equal(view.conflicts, undefined)
        assert.equal((await raw(root)).evidence.observations.filter(o => o.kind === 'legacy_consumed').length, 2)
        const replay = await b.admitBoolean(owner, { mode: 'retry', source: { id: leaf.id, draftRevision: 0 } })
        assert.deepEqual(replay.row.command, leaf.command)
      } else {
        assert.deepEqual(view.active, [])
        assert.ok(view.conflicts.some(copy => copy.members.includes(leaf.id)))
        await assert.rejects(a.admitBoolean(owner, { mode: 'retry', source: { id: leaf.id, draftRevision: 0 } }),
          isCommandJournalConflict)
      }
      assert.deepEqual(await a.snapshot(stranger), empty)
      ++scenarios
    }
  }
  t.diagnostic(JSON.stringify({ scenarios }))
})

test('old compacted Boolean and Quantity use only sources linked to the stored fingerprint', async t => {
  let scenarios = 0
  for (const kind of ['boolean', 'quantity']) for (const provenance of ['linked', 'missing', 'not-linked']) {
    for (const payload of ['same', 'different']) {
      const { a, b, store, raw } = harness()
      const id = key(50)
      const wire = entry(mixed(id))
      if (kind === 'quantity') wire.group = 'quantity:create'
      const admit = kind === 'boolean' ? a.admitBoolean(owner, { mode: 'new', entry: wire, groups: on }) : a.begin(owner, wire)
      const flight = await admit
      if (kind === 'boolean') await a.settleBoolean(owner, id, flight.dispatchId, { kind: 'success' }, on)
      else await a.settle(owner, id, flight.dispatchId, quantityOutcome(wire.command, 'applied'))
      const pack = copy => kind === 'boolean' ? legacy([copy]) : legacy([], [copy])
      await a.importLegacyBoolean(owner, pack(source(wire)), on)
      await store.transact(owner, (rows, put) => {
        const row = rows.find(row => row.id === id)
        put({ ...row, archivedIntent: undefined, legacySources: provenance === 'missing' ? []
          : row.legacySources.map(copy => provenance === 'linked' ? copy : { ...copy, tag: 'other', previousTag: 'other' }) })
      })
      const lower = { ...entry(id, payload === 'same' ? undefined : 'Another intent'), group: wire.group }
      await b.importLegacyBoolean(owner, pack(source(lower)), on)
      const view = await a.snapshot(owner)
      const safe = provenance === 'linked' && payload === 'same'
      assert.equal(Boolean(view.conflicts), !safe)
      assert.equal((await raw(id)).archivedIntent, undefined)
      if (!safe) assert.ok(view.conflicts.some(copy => copy.intentAvailability === 'unavailable_legacy'))
      assert.deepEqual(await b.snapshot(stranger), empty)
      ++scenarios
    }
  }
  t.diagnostic(JSON.stringify({ scenarios }))
})

test('confirmed historical correction fences a stale version in the write transaction but never changes exact retry', async t => {
  let scenarios = 0
  for (const [result, metric, compacted] of [
    ['applied', 'binary', false], ['replayed', 'binary', false],
    ['applied', 'count', false], ['replayed', 'count', false],
    ['applied', 'binary', true], ['replayed', 'count', true],
  ]) {
    const { a, b, raw, store } = harness()
    const task = key(60), id = key(61), version = '9007199254740996'
    const row = { kind: 'mutation', group: `quantity:task:${task}`, base: { metric },
      command: { id, taskId: mixed(task), action: 'correct_execution', version, payload: { execution_id: key(62), amount: '1' } } }
    const fresh = (request, v, taskId = task) => ({ ...row, group: `quantity:task:${taskId}`,
      command: { ...row.command, taskId, id: request, version: v } })
    const first = await a.begin(owner, row)
    await assert.rejects(b.begin(owner, fresh(key(63), version)), isCommandJournalConflict)
    await a.settle(owner, id, first.dispatchId, { type: 'unknown' })
    const retry = await b.retry(owner, id, row.group)
    assert.deepEqual(retry.row.command, row.command)
    await b.settle(owner, id, retry.dispatchId, quantityOutcome(row.command, result))
    if (compacted) {
      await a.importLegacyBoolean(owner, legacy([], [source({ ...row, id })]), on)
      await store.transact(owner, (rows, put) => put({ ...rows.find(r => r.id === id), archivedIntent: undefined }))
    }
    for (const old of [version, '9007199254740995']) {
      await assert.rejects(b.begin(owner, fresh(key(64), old)), isStaleJournalCorrection)
      assert.equal(await raw(key(64)), undefined)
    }
    assert.equal((await b.begin(stranger, fresh(key(65), version))).row.state, 'pending')
    assert.equal((await a.begin(owner, fresh(key(66), version, key(67)))).row.state, 'pending')
    assert.equal((await b.begin(owner, fresh(key(68), '9007199254740997'))).row.state, 'pending')
    ++scenarios
  }
  t.diagnostic(JSON.stringify({ scenarios }))
})

test('a stored quarantine is not removed by an agreeing alias, even with no current conflicting source', async () => {
  const { a, b, store } = harness()
  const root = entry(key(75)), leaf = entry(key(76))
  const prior = source(root, true)
  await a.importLegacyBoolean(owner, legacy([prior, source(leaf, false, [root.id])]), off)
  // Reproduce the durable shape left by the previous false positive; a
  // positive import alone is not authority to remove a recorded block.
  await store.transact(owner, (_rows, put) => put({
    accountId: owner, id: `boolean-import:${root.id}`, state: 'quarantined', blocksDispatch: true,
    members: [root.id, leaf.id], reasons: ['late_consumed'], copies: [prior, source(entry(mixed(root.id)), true)],
  }))
  await b.importLegacyBoolean(owner, legacy([source(entry(mixed(root.id)), true)]), on)
  await a.importLegacyBoolean(owner, legacy(), off)
  const view = await b.snapshot(owner)
  assert.deepEqual(view.active, [])
  assert.ok(view.conflicts.some(copy => copy.members.includes(leaf.id)))
  await assert.rejects(b.admitBoolean(owner, { mode: 'retry', source: { id: leaf.id, draftRevision: 0 } }),
    isCommandJournalConflict)
})
