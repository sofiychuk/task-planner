const SCALE = 10000n
const MAX = 92233720368547758079999n
const INVALID_AMOUNT = 'Введіть невід’ємне число з не більш ніж 4 знаками після коми.'

function ticks(text) {
  const [whole, fractional = ''] = text.split('.')
  return BigInt(whole) * SCALE + BigInt(fractional.padEnd(4, '0'))
}

function decimal(value, scale = 4) {
  const digits = value.toString().padStart(scale + 1, '0')
  const fraction = digits.slice(-scale).replace(/0+$/, '')
  return digits.slice(0, -scale) + (fraction ? `.${fraction}` : '')
}

export function quantityDecimal(raw, { optional = false, positive = false } = {}) {
  if (typeof raw !== 'string') throw new Error(INVALID_AMOUNT)
  const text = raw.trim()
  if (optional && !text) return null
  if (!/^\d+(?:[.,]\d{1,4})?$/.test(text)) throw new Error(INVALID_AMOUNT)
  const canonical = text.replace(',', '.').replace(/^0+(?=\d)/, '')
  if (canonical.length > 24) throw new Error('Значення перевищує допустиму межу.')
  const value = ticks(canonical)
  if (value > MAX) throw new Error('Значення перевищує допустиму межу.')
  if (positive && value === 0n) throw new Error('Введіть значення більше за нуль.')
  return decimal(value)
}

export function quantityBounds(mode, minimum, maximum) {
  const min = ['range', 'exact', 'min'].includes(mode) ? quantityDecimal(minimum, { positive: true }) : null
  const max = mode === 'exact' ? min : ['range', 'max'].includes(mode) ? quantityDecimal(maximum, { positive: true }) : null
  if (min !== null && max !== null && ticks(min) > ticks(max)) throw new Error('Мінімум не може перевищувати максимум.')
  return { target_min: min, target_max: max }
}

export function quantityConfig({ unit, step, mode, minimum, maximum }) {
  const unitLabel = unit.trim()
  if (!unitLabel || [...unitLabel].length > 120) throw new Error('Введіть назву одиниці (до 120 символів).')
  return {
    metric: 'count', unit_label: unitLabel, step: quantityDecimal(step, { positive: true }),
    ...quantityBounds(mode, minimum, maximum),
  }
}

export function shiftQuantity(raw, step, direction) {
  const delta = ticks(quantityDecimal(step, { positive: true }))
  const base = ticks(quantityDecimal(raw, { optional: true }) ?? '0')
  const result = direction === 1 ? base + delta : base - delta
  if (result > MAX) throw new Error('Значення перевищує допустиму межу.')
  return decimal(result > 0n ? result : 0n)
}

export const displayQuantity = value => value == null ? '' : value.replace('.', ',')

export function effectiveQuantityGoal(occurrence) {
  return occurrence?.goal_override ?? occurrence ?? { target_min: null, target_max: null }
}

export function quantityGoalFields(goal) {
  const { target_min: min, target_max: max } = goal ?? {}
  return {
    mode: min != null ? (max != null ? (min === max ? 'exact' : 'range') : 'min') : (max != null ? 'max' : 'none'),
    minimum: displayQuantity(min), maximum: displayQuantity(max),
  }
}

export function quantityIdeal({ target_min: min, target_max: max }) {
  if (min == null || max == null || min === max) return null
  return decimal((ticks(min) + ticks(max)) * 5n, 5)
}

export function quantityStatus({ target_min: min, target_max: max }, count, total) {
  if (min == null && max == null) return { tone: 'gray', label: 'Без цілі' }
  if (count === '0' || total == null || ticks(total) === 0n) return { tone: 'red', label: 'Не виконано' }
  const value = ticks(total)
  if (min != null && value < ticks(min)) return { tone: 'orange', label: 'Недовиконано' }
  if (max != null && value > ticks(max)) return { tone: 'orange', label: 'Перевиконано' }
  return { tone: 'green', label: 'У межах цілі' }
}
