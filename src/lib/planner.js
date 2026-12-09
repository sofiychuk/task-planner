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

export async function recoveryDraftId(account, draftId) {
  // A versioned namespace gives both tabs the same UUID without a storage lock.
  const name = JSON.stringify(['planner-draft-recovery-v1', account.toLowerCase(), draftId.toLowerCase()])
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(name)), 0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80 // application-defined UUID v8
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC variant
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

async function checked(query) {
  const { data, error } = await query
  if (error) throw error
  return data
}

// Quantity payloads are immutable in the journal. Pin the persisted Boolean
// intent as well, since its draft slot is reread from localStorage.
export const booleanDraftFingerprint = draft => !draft || draft.protocol === 2
  ? null : JSON.stringify([draft.protocol, draft.title, draft.day ?? null])

export const createDraftFingerprint = draft => draft?.protocol === 2
  ? JSON.stringify([draft.title, draft.day ?? null, draft.quantity]) : booleanDraftFingerprint(draft)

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
    const singleAttempt = classifyRejection && typeof request.retry === 'function'
    const { data, error } = await (singleAttempt ? request.retry(false) : request)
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
    const text = title.trim()
    if (!text) throw new Error('Введіть назву завдання.')
    return { p_title: text }
  }

  return {
    async load({ probe = false } = {}) {
      if (quantity) {
        if (probe) quantityAvailable = false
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
    async quantityTaskAbsent(taskId) {
      const { data: sessionData, error: sessionError } = await client.auth.getSession()
      const token = sessionData?.session?.access_token
      if (sessionError || !token || sessionData.session.user?.id !== userId) return false
      // An empty RLS result under another JWT is not proof. Verify and pin the
      // same token on the table read, without the Planner list's business filters.
      const { data: verified, error: authError } = await client.auth.getUser(token)
      if (authError || verified?.user?.id !== userId) return false
      const { data, error, status } = await client.from('tasks').select('id')
        .eq('user_id', userId).eq('id', taskId).retry(false).setHeader('Authorization', `Bearer ${token}`)
      if (error || status !== 200 || !Array.isArray(data) || data.length !== 0) return false
      const latest = await client.auth.getSession()
      return !latest.error && latest.data?.session?.user?.id === userId
    },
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
    quantityMode: (mode, version) => quantityCall('planner_set_quantity_history_mode', {
      p_account: userId, p_mode: mode, p_version: version,
    }),
    async create(draft) {
      return mutate('create', draft, { ...titleFields(draft.title), ...dateFields(draft.day) })
    },
    resumeCreate: (draft, item) => mutate('resume_create', item ?? draft, dateFields(draft.day)),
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
