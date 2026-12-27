import assert from 'node:assert/strict'
import test from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { createCommandJournal, indexedCommandStore, isCommandJournalConflict } from '../src/lib/command-journal.js'
import { booleanCreateOutcome } from '../src/lib/planner-boolean-journal.js'
import { quantityOutcome } from '../src/lib/planner-quantity-journal.js'

test('D1 model: stale proofs, unknown outcomes and acknowledged writes in every delivery order', async t => {
  const indexedDB = new IDBFactory()
  const a = createCommandJournal({ store: indexedCommandStore({ indexedDB }) })
  const b = createCommandJournal({ store: indexedCommandStore({ indexedDB }) })
  let scenarios = 0, transitions = 0
  for (const status of ['lost', 'conflict', 'stale_version', 'unchanged', 'applied', 'replayed', 'request_conflict']) {
    for (const order of orders([0, 1, 2])) {
      const taskId = id(++scenarios), owner = `D1-${scenarios}`, group = `quantity:task:${taskId}`
      const command = { id: id(1000 + scenarios), taskId, action: 'rename', version: '2', payload: { title: 'D1' } }
      const flights = [await a.begin(owner, { command, group, kind: 'mutation' }),
        await b.retry(owner, command.id, group), await a.retry(owner, command.id, group)]
      const input = ['lost', 'stale_version', status], delivered = new Set()
      for (const n of order) {
        delivered.add(input[n])
        const success = ['applied', 'replayed', 'unchanged'].some(reply => delivered.has(reply))
        const stale = delivered.has('stale_version')
        const expected = success ? 'confirmed' : stale ? 'stale' : 'pending'
        const client = n % 2 ? b : a
        assert.equal(await client.settle(owner, command.id, flights[n].dispatchId,
          quantityOutcome(command, input[n] === 'lost' ? undefined : input[n])), expected)
        const view = await b.snapshot(owner)
        const found = success ? view.staleHistory?.[0]?.row : view.active[0]
        if (found) {
          assert.deepEqual(found.command, command)
          assert.equal(Boolean(found.reviewRequired), stale && ['applied', 'replayed', 'request_conflict'].some(reply => delivered.has(reply)))
        }
        transitions++
      }
    }
  }
  assert.equal(scenarios, 42)
  t.diagnostic(JSON.stringify({ scenarios, transitions }))
})

// Deliberately not imported from the journal. This oracle works on server
// observations and their delivery, not on persisted rows or production states.
const createGroup = 'boolean:closed-create'
const groups = [createGroup, 'quantity:create']
const outcomes = ['applied', 'unchanged', 'lost', 'creation_consumed', 'week_closed', 'invalid', 'unavailable', 'not_sent']
const id = n => `abcdefab-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
function* vectors(alphabet, size) {
  if (!size) { yield []; return }
  for (const prefix of vectors(alphabet, size - 1)) for (const item of alphabet) yield [...prefix, item]
}
function* orders(rest) {
  if (!rest.length) { yield []; return }
  for (const [i, item] of rest.entries()) {
    for (const suffix of orders(rest.filter((_, j) => i !== j))) yield [item, ...suffix]
  }
}

// A lookup for conclusive server facts, indexed by [closed, consumed,
// observed occupation, positive evidence]. Both positive and negative
// evidence may occur in real histories; impossible exact-close histories
// are deliberately tested as contradictions too.
const conclusive = {
  '1000': 'rejected', '1001': 'disputed', '1010': 'disputed', '1011': 'disputed',
  '1100': 'disputed', '1101': 'disputed', '1110': 'disputed', '1111': 'disputed',
  '0100': 'recovery', '0101': 'recovery', '0110': 'recovery', '0111': 'recovery',
}
const checks = new Set(['acknowledged', 'observed', 'needs_review', 'disputed'])
function expectation(delivered, { match, mismatch, accepted }) {
  if (accepted) return 'reconciled'
  const present = status => delivered.includes(status)
  const applied = present('applied'), occupation = present('unchanged')
  const facts = [present('week_closed'), present('creation_consumed'), occupation, applied || match].map(Number).join('')
  if (conclusive[facts]) return conclusive[facts]
  if (mismatch) return 'needs_review'
  if (!applied && !match) return occupation ? 'observed' : 'pending'
  return delivered.some(result => result == null || ['lost', 'invalid', 'unavailable'].includes(result)) ? 'acknowledged'
    : applied ? 'confirmed' : 'reconciled'
}

function harness() {
  const indexedDB = new IDBFactory()
  const store = indexedCommandStore({ indexedDB })
  const second = indexedCommandStore({ indexedDB })
  let tokens = 0
  const client = (adapter = store) => createCommandJournal({ store: adapter, id: () => `flight-${++tokens}` })
  let scenarios = 0, transitions = 0
  async function scenario(replies, order, hooks = []) {
    const owner = `owner-${++scenarios}`
    const key = id(scenarios)
    const command = { id: key, taskId: key, action: 'create', payload: { title: 'Доказ', day: null } }
    const clients = [client(), client(second)]
    const flights = [], delivered = []
    const log = { match: false, mismatch: false, accepted: false }
    const label = `${owner} ${replies.join('/')} via ${order}`
    const read = () => store.transact(owner, rows => rows.find(row => row.id === key), false)
    async function verify() {
      ++transitions
      const row = await read()
      const expected = expectation(delivered, log)
      assert.equal(row.state, expected, label)
      assert.deepEqual(row.flights, flights.filter((_, i) => delivered[i] == null).map(x => x.dispatchId), label)
      assert.equal(row.evidence.attempts.length, flights.length)
      for (const [i, attempt] of row.evidence.attempts.entries()) {
        const original = delivered[i]
        assert.equal(attempt.token, flights[i].dispatchId)
        assert.equal(attempt.result?.response ?? attempt.result?.kind, original === 'lost' ? 'unknown' : original ?? undefined)
      }
      const saved = row.command ?? row.archivedIntent?.command
      if (saved) assert.deepEqual(saved, command)
      else assert.ok(!log.accepted && ['confirmed', 'reconciled'].includes(expected) && !row.flights.length, label)
      const view = await clients[1].snapshot(owner)
      assert.equal(Boolean(view.checks?.length), checks.has(expected))
      assert.equal(view.active.some(row => row.id === key), ['pending', 'recovery', 'rejected'].includes(expected))
      if (log.accepted) assert.ok(view.unresolved.some(copy => copy.row.command?.id === key), label)
      assert.deepEqual((await clients[0].snapshot('not-the-owner')).active, [])
    }
    for (let i = 0; i < replies.length; i++) {
      const flight = await clients[i % 2].admitBoolean(owner, i === 0
        ? { mode: 'new', groups, entry: { id: key, group: createGroup, kind: 'create', command } }
        : { mode: 'retry', groups, source: { id: key.toUpperCase(), draftRevision: 0 } })
      flights.push(flight)
      delivered.push(null)
      assert.deepEqual(flight.row.command, command)
      await verify()
    }
    for (let i = 0; i <= order.length; i++) {
      for (const hook of hooks.filter(event => event.at === i)) {
        const row = await read()
        if (hook.kind === 'remount') {
          clients[1] = client()
          await verify()
          continue
        }
        const explicit = hook.kind === 'accept' || hook.kind === 'stale'
        const positive = hook.kind !== 'mismatch'
        const revision = hook.kind === 'stale' ? row.journalVersion - 1 : row.journalVersion
        const observation = { id: key, title: positive ? 'Доказ' : 'Edited', day: null, compatible: true,
          explicit, expectedVersion: revision }
        const canRead = ['pending', 'observed', 'acknowledged', 'needs_review'].includes(row.state)
        const changed = await clients[1].reconcileBoolean(owner, [observation])
        if (canRead && hook.kind !== 'stale') {
          if (explicit) { assert.equal(changed, true); log.accepted = true }
          if (positive) log.match = true
          else log.mismatch = true
        } else assert.equal(changed, false)
        await verify()
      }
      if (i === order.length) break
      const slot = order[i], result = replies[slot]
      const kind = result === 'not_sent' ? result : booleanCreateOutcome('create', result === 'lost' ? undefined : result)
      const evidence = { kind, ...(result !== 'lost' && { response: result }) }
      const settle = j => j.settleBoolean(owner, key, flights[slot].dispatchId, evidence, groups)
      if (hooks.some(h => h.at === i && h.kind === 'remount')) {
        const abort = client({ transact: (owner, decide, write) => store.transact(owner, (rows, put) => decide(rows, row => {
          put(row)
          throw new Error('abort after put')
        }), write) })
        for (let retry = 0; retry < 2; retry++) {
          await assert.rejects(settle(abort), /журнал/)
          await verify()
        }
      }
      delivered[slot] = result
      assert.equal(await settle(clients[i % 2]), expectation(delivered, log), label)
      await verify()
      if (i === 0) {
        const before = await read()
        assert.equal(await clients[1].settleBoolean(owner, key, flights[slot].dispatchId, 'creation_consumed', groups), before.state)
        assert.deepEqual(await read(), before, 'duplicate result never mutates the ledger')
        await verify()
      }
    }
    const end = await read()
    if (checks.has(end.state) || ['confirmed', 'reconciled'].includes(end.state)) {
      await assert.rejects(clients[0].admitBoolean(owner, {
        mode: 'recover', groups, source: { id: key, draftRevision: end.draftRevision ?? 0, journalVersion: end.journalVersion },
        entry: { id: id(100000 + scenarios), group: createGroup, kind: 'create', command: {
          ...command, id: id(100000 + scenarios), taskId: id(100000 + scenarios),
        } },
      }), isCommandJournalConflict)
      await verify()
    }
  }
  return { scenario, totals: () => ({ scenarios, transitions }) }
}

test('independent model: all responses and delivery permutations for two and three Boolean dispatches', async t => {
  const { scenario, totals } = harness()
  for (const count of [2, 3]) {
    const arrivals = [...orders(Array.from({ length: count }, (_, i) => i))]
    for (const replies of vectors(outcomes, count)) for (const order of arrivals) await scenario(replies, order)
  }
  assert.equal(totals().scenarios, 3200)
  t.diagnostic(JSON.stringify(totals()))
})

test('independent model: seeded four to eight dispatches with snapshots, stale acceptance, repeated abort and remount', async t => {
  const { scenario, totals } = harness()
  let seed = 0x5ab2026
  const random = limit => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
    return (seed >>> 0) % limit
  }
  for (let count = 4; count <= 8; count++) {
    for (let sample = 0; sample < 32; sample++) {
      const order = Array.from({ length: count }, (_, i) => i)
      for (let i = order.length - 1; i > 0; i--) {
        const k = random(i + 1)
        ;[order[i], order[k]] = [order[k], order[i]]
      }
      const replies = Array.from({ length: count }, () => outcomes[random(outcomes.length)])
      if (sample % 4 === 0) {
        // Possible server history: creation, exact/occupied replay, delete,
        // then consumption; delivery is shuffled independently.
        replies.splice(0, 3, 'applied', 'unchanged', sample % 8 ? 'lost' : 'creation_consumed')
      }
      await scenario(replies, order, [
        { at: 0, kind: sample % 3 === 0 ? 'match' : 'stale' },
        { at: random(count), kind: 'remount' },
        { at: 1 + random(count), kind: sample % 2 ? 'accept' : 'mismatch' },
        { at: count, kind: sample % 3 ? 'match' : 'accept' },
      ])
    }
  }
  assert.equal(totals().scenarios, 160)
  t.diagnostic(JSON.stringify(totals()))
})
