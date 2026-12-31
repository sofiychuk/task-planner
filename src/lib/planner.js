import { plannerText, taskTitleRules } from './planner-text.js'

export function isCalendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number(value.slice(0, 4)) < 1) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function stepCalendarDay(day, offset) {
  if (!isCalendarDay(day)) return day
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + offset)
  const next = date.toISOString().slice(0, 10)
  return isCalendarDay(next) ? next : day
}

const calendarLabel = new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long',
})

export function formatCalendarDay(day, includeYear = false) {
  if (!isCalendarDay(day)) return typeof day === 'string' ? day : ''
  const label = calendarLabel.format(new Date(`${day}T00:00:00Z`))
  return label[0].toLocaleUpperCase('uk-UA') + label.slice(1) + (includeYear ? ` ${day.slice(0, 4)}` : '')
}

export function completionChoices(plannedDay, today) {
  return {
    today,
    plannedOption: isCalendarDay(plannedDay) && plannedDay < today ? plannedDay : null,
    needsChoice: Boolean(plannedDay && plannedDay !== today),
  }
}

export function duplicateTaskDraft(item) {
  const draft = { title: `${item.title} (копія)`, day: '' }
  if (item.metric === 'count' && item.quantity_unit_id) draft.quantity = {
    metric: 'count', unit_label: item.quantity_unit_label, step: item.quantity_step,
    target_min: item.target_min, target_max: item.target_max,
  }
  return draft
}

async function checked(query) {
  const { data, error } = await query
  if (error) throw error
  return data
}

export const planLocked = item => Boolean(item?.lifecycle?.week_closed
  || item?.lifecycle?.state === 'completed_manual')

export function plannerWriteMessage(result) {
  return {
    week_closed: 'Плановий або фактичний тиждень уже закрито. Зміну не застосовано.',
    manual_completed: 'Спочатку повторно відкрийте завдання.',
    not_historical: 'Цей запис ще не потребує історичної корекції.',
  }[result]
}

// Pin the form to the journaled draft; state and revisions are checked separately.
export const createDraftFingerprint = draft => !draft ? null : draft.protocol === 2
  ? JSON.stringify([draft.title, draft.day ?? null, draft.quantity])
  : JSON.stringify([draft.protocol, draft.title, draft.day ?? null])

// Definitive for this HTTP request only; it did not check any earlier receipt.
export const quantityHttpRejection = Symbol('quantityHttpRejection')

export function createPlannerRepository(client, userId, { quantity = false } = {}) {
  if (!userId) throw new Error('Потрібна авторизація.')
  let quantityAvailable = false
  async function quantityCall(name, args, classifyRejection = false) {
    const request = client.rpc(name, args)
    // Installed PostgREST retries only GET/HEAD/OPTIONS, not mutation POSTs.
    // Also explicitly disable retries: a later HTTP rejection may not settle
    // an earlier hidden attempt. Unknown clients cannot prove single dispatch.
    const forceSingle = classifyRejection && typeof request.retry === 'function'
    const singleAttempt = classifyRejection && (forceSingle || client.singleAttempt)
    const { data, error } = await (forceSingle ? request.retry(false) : request)
    if (error?.code === 'PGRST202') quantityAvailable = false
    // PostgREST rejected the JSON body, or PostgreSQL rejected its Unicode
    // escape. Do not classify arbitrary HTTP statuses or thrown SDK errors.
    if (singleAttempt && (error?.code === 'PGRST102'
      || (error?.code === '22P05' && /unsupported Unicode escape sequence/i.test(error.message ?? '')))) return quantityHttpRejection
    if (error) throw error
    return data
  }
  async function probeQuantity() {
    // These inputs cannot mutate data, even if a caller has a valid session.
    const results = await Promise.all([
      client.rpc('planner_mutate_v2', {
        p_account: userId, p_action: null, p_task_id: null, p_request_id: null, p_version: null, p_payload: {},
      }),
      client.rpc('planner_quantity_history', {
        p_account: userId, p_task_id: null, p_version: null, p_offset: 0, p_execution_id: null,
      }),
      client.rpc('planner_set_quantity_history_mode', { p_account: userId, p_mode: null, p_version: null }),
    ])
    const unexpected = results.find(({ error }) => error && error.code !== 'PGRST202')
    if (unexpected) throw unexpected.error
    if (results.some(({ error }) => error)) return false
    if (results[0].data !== 'unavailable' || results[1].data !== null || results[2].data !== 'invalid') {
      throw new Error('Не вдалося підтвердити доступ до Quantity.')
    }
    return true
  }
  function mutate(action, item, fields = {}) {
    return checked(client.rpc('planner_mutate', {
      p_account: userId, p_action: action, p_task_id: item.id,
      ...(item.planner_version != null && { p_version: item.planner_version }),
      ...fields,
    }))
  }

  function dateFields(day) {
    if (day == null || day === '') return { p_day: null }
    if (!isCalendarDay(day)) throw new Error('Оберіть коректну дату.')
    return { p_day: day }
  }

  function titleFields(title) {
    return { p_title: plannerText(title, taskTitleRules) }
  }

  return {
    async load({ probe = false } = {}) {
      if (quantity) {
        // A transient auth or transport failure is not loss of capability.
        // Keep the last known mode so an open Quantity form stays mounted.
        const { data, error } = await client.rpc('planner_load_v2', { p_account: userId })
        if (!error) {
          if (!data) {
            quantityAvailable = false
            return null
          }
          if ((!probe && quantityAvailable) || await probeQuantity()) {
            quantityAvailable = true
            return data
          }
        }
        // Never fall back on an ambiguous network, authorization or server error.
        if (error && error.code !== 'PGRST202') throw error
        quantityAvailable = false
      }
      return checked(client.rpc('planner_load', { p_account: userId }))
    },
    quantityAvailable: () => quantityAvailable,
    async accountZone(detected, profile) {
      const { data, error } = await client.rpc('planner_read_account_zone', {
        p_account: userId, p_detected: detected, p_profile: profile,
      })
      if (error?.code === 'PGRST202') return null // Server has not deployed R1 yet.
      if (error) throw error
      return data
    },
    changeAccountZone: (action, zone, profile, state) => checked(client.rpc('planner_change_account_zone', {
      p_account: userId, p_action: action, p_zone: zone, p_profile: profile,
      p_version: state.calendar_version, p_zone_version: state.zone_version,
    })),
    quantityTaskAbsent: taskId => client.quantityTaskAbsent(taskId),
    quantityCommand: ({ action, taskId, id, version, payload }) => quantityCall('planner_mutate_v2', {
      // Older v2 implementations reject the distinct action instead of
      // silently ignoring the separate occurrence goal in the JSON.
      p_account: userId, p_action: action === 'configure' && payload.plan_goal ? 'configure_plan_goal' : action,
      p_task_id: taskId, p_request_id: id,
      p_version: version ?? null, p_payload: payload,
    }, true),
    quantityHistory: (item, offset = 0, executionId = null) => quantityCall('planner_quantity_history', {
      p_account: userId, p_task_id: item.id, p_version: item.planner_version,
      p_offset: offset, p_execution_id: executionId,
    }),
    executionHistory: (item, offset = 0, executionId = null) => checked(client.rpc('planner_execution_history', {
      p_account: userId, p_task_id: item.id, p_version: item.planner_version,
      p_offset: offset, p_execution_id: executionId,
    })),
    quantityMode: (mode, version) => quantityCall('planner_set_quantity_history_mode', {
      p_account: userId, p_mode: mode, p_version: version,
    }),
    async create(draft) {
      return mutate('create', draft, { ...titleFields(draft.title), ...dateFields(draft.day) })
    },
    booleanCreateCommand: ({ action, taskId, version, payload }) => action === 'resume_create'
      ? mutate(action, { id: taskId, planner_version: version }, { p_day: payload.day })
      : mutate('create', { id: taskId }, { p_title: payload.title, p_day: payload.day }),
    repair: (item, day) => mutate('repair', item, dateFields(day)),
    rename: (item, title) => mutate('rename', item, titleFields(title)),
    assign: (item, day) => mutate('assign', item, dateFields(day)),
    archive: item => mutate('archive', item),
    restore: item => mutate('restore', item),
    remove: item => mutate('delete', item),
    complete: (item, executionId, day) => mutate('complete', item, {
      p_execution_id: executionId, ...dateFields(day),
    }),
    undo: item => mutate('undo', item, { p_execution_id: item.execution?.id }),
  }
}
