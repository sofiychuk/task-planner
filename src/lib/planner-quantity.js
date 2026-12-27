const SCALE = 10000n
const MAX = 92233720368547758079999n
const INVALID_AMOUNT = 'Введіть невід’ємне число з не більш ніж 4 знаками після коми.'

// jsonb::text includes spaces after separators, unlike JSON.stringify.
function jsonbString(value) {
  // PostgreSQL JSONB cannot store NUL or unpaired UTF-16 surrogate escapes.
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw new Error('Текст містить символ, який не можна зберегти. Виправте введення.')
  }
  return JSON.stringify(value)
}

function jsonbText(value) {
  if (Array.isArray(value)) return `[${value.map(jsonbText).join(', ')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${jsonbString(key)}: ${jsonbText(item)}`).join(', ')}}`
  }
  return typeof value === 'string' ? jsonbString(value) : JSON.stringify(value)
}

export function checkQuantityPayload(payload) {
  if (new TextEncoder().encode(jsonbText(payload)).length > 16384) {
    throw new Error('Запит завеликий. Скоротіть назву або інші текстові поля.')
  }
}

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
  if (!['none', 'range', 'exact', 'min', 'max'].includes(mode)) throw new Error('Оберіть ціль або «Без цілі».')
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

export function confirmQuantityCompletion(item) {
  if (item.execution_count === '0' || item.result_total == null) return true
  const min = effectiveQuantityGoal(item.occurrence).target_min
  return min != null && ticks(item.result_total) < ticks(min)
}

const boundsOf = goal => ({ target_min: goal?.target_min ?? null, target_max: goal?.target_max ?? null })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const configOf = item => ({
  metric: item.metric,
  unit_id: item.quantity_unit_id ?? null,
  unit_label: item.quantity_unit_label ?? null,
  step: item.quantity_step ?? (item.metric === 'count' ? '1' : null),
  ...boundsOf(item.metric === 'count' ? item : null),
})
const occurrenceGoal = item => ({ corrected: Boolean(item.occurrence?.goal_override), ...boundsOf(effectiveQuantityGoal(item.occurrence)) })
// In a configure review an occurrence-only result uses the existing goal RPC.
export const quantityResolvedAction = (action, payload) =>
  action === 'configure' && !payload.metric ? 'correct_goal' : action

// Three-way merge. Bounds are one group; a metric/unit replacement changes the
// meaning of every measurement field and must be reviewed as a single group.
export function quantityMerge(action, original, current, payload) {
  const conflicts = []
  const identityChanged = original.metric !== current.metric || original.quantity_unit_id !== current.quantity_unit_id
    || (action === 'correct_goal' && original.occurrence?.id !== current.occurrence?.id)
  const blocked = 'Метрика, одиниця або план змінилися. Для застосування до нової одиниці відкрийте нову дію.'
  function field(key, label, base, latest, mine) {
    if (same(mine, base) || same(mine, latest)) return () => latest
    if (same(base, latest)) return () => mine
    conflicts.push({ key, label, base, latest, mine })
    return choices => choices[key] === 'mine' ? mine : latest
  }
  if (action === 'correct_goal') {
    const latest = occurrenceGoal(current)
    const mine = { corrected: !payload.reset, ...boundsOf(payload.reset ? original.occurrence : payload) }
    if (identityChanged) return { blocked, conflicts: [{
      key: 'goal', label: 'Ціль плану', base: { ...occurrenceGoal(original), unit_label: original.quantity_unit_label },
      latest: { ...latest, unit_label: current.quantity_unit_label }, mine: { ...mine, unit_label: original.quantity_unit_label },
    }] }
    const goal = field('goal', 'Ціль плану', occurrenceGoal(original), latest, mine)
    return { conflicts, resolve: choices => same(goal(choices), latest) ? null : payload }
  }

  const base = configOf(original)
  const latest = configOf(current)
  const mine = payload.metric === 'binary' ? configOf({ metric: 'binary' }) : {
    metric: 'count',
    unit_id: payload.unit_change === 'replace' || base.metric !== 'count' ? 'new' : base.unit_id,
    unit_label: payload.unit_label, step: payload.step, ...boundsOf(payload),
  }
  const measurementLabel = 'Метрика, одиниця, крок і ціль'
  if (identityChanged && !(base.metric === 'count' && latest.metric === 'count' && payload.unit_change === 'replace')) {
    return { blocked, conflicts: [{ key: 'measurement', label: measurementLabel, base, latest, mine }] }
  }
  const atomic = identityChanged || base.metric !== mine.metric || base.unit_id !== mine.unit_id
  if (atomic) {
    const measure = field('measurement', measurementLabel, base, latest, mine)
    return { conflicts, resolve: choices => same(measure(choices), latest) ? null : payload }
  }
  const unit = field('unit', 'Назва одиниці', base.unit_label, latest.unit_label, mine.unit_label)
  const step = field('step', 'Крок', base.step, latest.step, mine.step)
  const latestGoal = boundsOf(latest)
  const goal = field('goal', 'Межі цілі шаблону', boundsOf(base), latestGoal, boundsOf(mine))
  const latestPlan = occurrenceGoal(current)
  const intendedPlan = payload.plan_goal ?? (payload.apply_goal ? mine : null)
  if (intendedPlan && (!current.occurrence || original.occurrence?.id !== current.occurrence.id)) {
    return { blocked, conflicts }
  }
  const plan = intendedPlan && field('plan', 'Ціль цього плану', occurrenceGoal(original),
    latestPlan, { corrected: true, ...boundsOf(intendedPlan) })
  return {
    conflicts,
    resolve(choices) {
      const unit_label = unit(choices)
      const mergedStep = step(choices)
      const mergedGoal = goal(choices)
      const mergedPlan = plan ? plan(choices) : latestPlan
      const changePlan = !same(mergedPlan, latestPlan)
      if (unit_label === latest.unit_label && mergedStep === latest.step && same(mergedGoal, latestGoal)) {
        return changePlan ? boundsOf(mergedPlan) : null
      }
      return {
        metric: latest.metric, unit_label, step: mergedStep, ...boundsOf(mergedGoal),
        ...(unit_label !== latest.unit_label && { unit_change: 'rename' }),
        ...(changePlan && { plan_goal: boundsOf(mergedPlan) }),
      }
    },
  }
}

export function describeQuantityValue(value) {
  if (value == null) return '—'
  if (typeof value !== 'object') return /^\d+(\.\d+)?$/.test(value) ? displayQuantity(String(value)) : String(value)
  const bounds = value.target_min == null && value.target_max == null ? 'без цілі'
    : `${displayQuantity(value.target_min) || '—'} / ${displayQuantity(value.target_max) || '—'}`
  return [
    value.metric && (value.metric === 'binary' ? 'Так / Ні' : 'Кількість'),
    value.unit_label, value.step && `крок ${displayQuantity(value.step)}`,
    bounds, value.corrected === true && 'виправлена',
    value.plan && `для плану: ${describeQuantityValue(value.plan)}`,
  ].filter(Boolean).join(' · ')
}
