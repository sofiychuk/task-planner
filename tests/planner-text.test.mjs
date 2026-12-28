import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import { correctionReasonRules, plannerText, taskTitleRules, unitLabelRules } from '../src/lib/planner-text.js'
import { plannerTextView } from '../src/lib/planner-text-input.js'

test('textarea writeback preserves the current model on a no-op, but accepts a real edit', () => {
  const original = 'Початок\rсередина\r\nкінець'
  const model = ref(original)
  const writes = []
  const view = plannerTextView(() => model.value, text => { writes.push(text); model.value = text })
  assert.equal(view.value, 'Початок\nсередина\nкінець')
  view.value = view.value
  assert.equal(model.value, original)
  assert.deepEqual(writes, [])

  const mixed = 'Ручне редагування\r\nновий рядок'
  model.value = mixed
  view.value = view.value
  assert.equal(model.value, mixed, 'a no-op uses the latest model, not the first value')
  const edited = `${view.value}日本`
  view.value = edited
  view.value = view.value
  assert.equal(model.value, edited)
  assert.deepEqual(writes, [edited])

  model.value = 7 // Stored legacy data may not satisfy the new-command field rules.
  assert.equal(view.value, '7')
  view.value = view.value
  assert.equal(model.value, 7)
})

test('Planner text accepts Unicode without normalization and retains trim semantics', () => {
  for (const value of ['Українська', 'English', '日本語', '\uD83D\uDCDA', 'e\u0301', '👩‍💻']) {
    assert.equal(plannerText(`  ${value}  `, taskTitleRules), value)
  }
  assert.equal(plannerText('  '), '')
  assert.throws(() => plannerText('  ', taskTitleRules), /заповніть поле/)
})

test('Planner text rejects NUL anywhere and unpaired high/low surrogate code units', () => {
  for (const value of ['\0ABC', 'A\0BC', 'ABC\0', '\uD800', 'X\uDC00Y', '\uDC00\uD800']) {
    assert.throws(() => plannerText(` ${value} `, taskTitleRules), /неприйнятний символ/)
  }
})

test('Planner text limits count code points, not UTF-16 code units or grapheme clusters', () => {
  const emoji = '📚'
  for (const count of [254, 255]) assert.equal(plannerText(emoji.repeat(count), taskTitleRules), emoji.repeat(count))
  assert.throws(() => plannerText(emoji.repeat(256), taskTitleRules), /255/)
  assert.throws(() => plannerText('e\u0301'.repeat(128), taskTitleRules), /255/)
  for (const rules of [unitLabelRules, correctionReasonRules]) {
    const atLimit = emoji.repeat(rules.max)
    assert.equal(plannerText(atLimit, rules), atLimit)
    assert.throws(() => plannerText(`${atLimit}a`, rules), new RegExp(String(rules.max)))
  }
})
