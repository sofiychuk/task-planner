// Calendar arithmetic is deliberately done on local date parts, not by
// subtracting hours from an instant (which is incorrect across DST changes).
export function logicalDay(instant, settings = {}) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: settings.time_zone ?? 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant)).map(part => [part.type, part.value]))
  const [hour, minute, second = 0] = (settings.logical_day_start ?? '00:00:00').split(':').map(Number)
  const beforeBoundary = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)
    < hour * 3600 + minute * 60 + second
  const date = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`)
  if (beforeBoundary) date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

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
  const label = calendarLabel.format(new Date(`${day}T00:00:00Z`))
  return label[0].toLocaleUpperCase('uk-UA') + label.slice(1) + (includeYear ? ` ${day.slice(0, 4)}` : '')
}

async function checked(query) {
  const { data, error } = await query
  if (error) throw error
  return data
}

export function createPlannerRepository(client, userId) {
  if (!userId) throw new Error('Потрібна авторизація.')
  const owned = table => client.from(table).select('*').eq('user_id', userId)

  async function settings() {
    return await checked(owned('user_settings').maybeSingle())
      ?? { time_zone: 'UTC', logical_day_start: '00:00:00' }
  }

  async function ensureOccurrence(taskId, day = null) {
    // The same UUID is used in the two different tables. DO NOTHING on retry:
    // never reset an occurrence's already assigned day or goal snapshot.
    await checked(client.from('task_occurrences').upsert({
      id: taskId, user_id: userId, task_id: taskId,
      task_kind: 'once', planned_day: day, original_day: day,
    }, { onConflict: 'id', ignoreDuplicates: true }))
  }

  return {
    settings,
    async load() {
      const [tasks, occurrences, executions, preferences] = await Promise.all([
        checked(owned('tasks').eq('kind', 'once').eq('metric', 'binary').order('created_at')),
        checked(owned('task_occurrences').eq('task_kind', 'once').eq('metric', 'binary')),
        checked(owned('task_executions').eq('task_kind', 'once').eq('metric', 'binary').eq('result_amount', 1)),
        settings(),
      ])
      return {
        settings: preferences,
        items: tasks.map(task => ({
          ...task,
          occurrence: occurrences.find(row => row.task_id === task.id) ?? null,
          execution: executions.find(row => row.task_id === task.id) ?? null,
        })),
      }
    },
    async create(draft) {
      const title = draft.title.trim()
      if (!title) throw new Error('Введіть назву завдання.')
      const day = draft.day ?? null
      if (day !== null && !isCalendarDay(day)) throw new Error('Оберіть коректну дату.')
      await checked(client.from('tasks').upsert({
        id: draft.id, user_id: userId, title, kind: 'once', metric: 'binary',
        target_min: 1, target_max: 1,
      }, { onConflict: 'id', ignoreDuplicates: true }))
      try {
        await ensureOccurrence(draft.id, day)
      } catch {
        throw new Error('Завдання збережено, але його появу ще не створено. Повторіть спробу — дубліката не буде.')
      }
    },
    ensureOccurrence,
    async assign(occurrenceId, day) {
      if (!isCalendarDay(day)) throw new Error('Оберіть коректну дату.')
      // The existing trigger fills original_day on the first assignment.
      return checked(client.from('task_occurrences').update({ planned_day: day })
        .eq('user_id', userId).eq('id', occurrenceId).select('*').single())
    },
    async complete(item, instant = new Date()) {
      if (!item.occurrence) throw new Error('Спочатку відновіть появу завдання.')
      const preferences = await settings()
      const performedAt = new Date(instant).toISOString()
      // A stable ID also makes a lost completion response safe to retry.
      await checked(client.from('task_executions').upsert({
        id: item.occurrence.id, user_id: userId, task_id: item.id,
        occurrence_id: item.occurrence.id, task_kind: 'once', metric: 'binary',
        result_amount: 1, performed_at: performedAt,
        logical_day: logicalDay(performedAt, preferences),
      }, { onConflict: 'id', ignoreDuplicates: true }))
    },
  }
}
