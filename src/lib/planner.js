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
  return { title: `${item.title} (копія)`, day: '' }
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

export function createPlannerRepository(client, userId) {
  if (!userId) throw new Error('Потрібна авторизація.')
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
    load: () => checked(client.rpc('planner_load', { p_account: userId })),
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
