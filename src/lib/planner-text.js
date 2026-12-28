export const taskTitleRules = { label: 'Назва завдання', required: true, max: 255 }
export const unitLabelRules = { label: 'Назва одиниці вимірювання', required: true, max: 120 }
export const correctionReasonRules = { label: 'Причина корекції', required: true, max: 2000 }

export function requireStorableUnicode(value, label = 'Текст') {
  // With /u a valid surrogate pair is a single code point outside this range.
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw new Error(`${label}: текст містить неприйнятний символ (U+0000 або непарний UTF-16 surrogate). Виправте введення.`)
  }
}

export function plannerText(value, { label = 'Текст', required = false, max = Infinity } = {}) {
  if (value == null) value = ''
  if (typeof value !== 'string') throw new Error(`${label}: введіть текст.`)
  requireStorableUnicode(value, label)
  const text = value.trim()
  if (required && !text) throw new Error(`${label}: заповніть поле.`)
  let count = 0
  for (const point of text) {
    if (++count > max) throw new Error(`${label}: скоротіть текст до ${max} символів (Unicode code points).`)
  }
  return text
}

export function plannerTextError(value, rules) {
  try { plannerText(value, rules); return '' } catch (cause) { return cause.message }
}
