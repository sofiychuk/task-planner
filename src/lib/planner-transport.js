import { PostgrestClient } from '@supabase/postgrest-js'

class PlannerNotSent extends Error {
  constructor(message) {
    super(message)
    this.name = 'PlannerNotSent'
  }
}

export const isPlannerNotSent = cause => cause instanceof PlannerNotSent
const accountChanged = () => new PlannerNotSent('Акаунт Planner і сесія ще не узгоджені. Оновіть дані перед повтором. Запит не надіслано.')
const sessionUnavailable = () => new PlannerNotSent('Не вдалося перевірити сесію Planner. Оновіть дані перед повтором. Запит не надіслано.')

// Correlate the SDK session with the token being sent; the server still
// authenticates the JWT. Never use decoded claims as authentication.
function tokenSubject(token) {
  try {
    const parts = token.split('.')
    if (parts.length === 3) return JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))).sub
  } catch { /* malformed token */ }
}

export function createPlannerTransport({ supabaseUrl, publishableKey, auth, accountId, isCurrent, sessionGeneration,
  verifyUser, fetchImpl = globalThis.fetch }) {
  const url = new URL('rest/v1', `${supabaseUrl.replace(/\/+$/, '')}/`).href

  function requireCurrent() {
    if (!isCurrent()) throw accountChanged()
  }

  async function sessionToken() {
    requireCurrent()
    let result
    try { result = await auth.getSession() } catch { throw sessionUnavailable() }
    requireCurrent()
    const session = result?.data?.session
    if (result?.error || !session?.access_token) throw sessionUnavailable()
    if (session.user?.id !== accountId ||
        (sessionGeneration !== undefined && (result.data.generation !== sessionGeneration ||
          tokenSubject(session.access_token) !== accountId))) throw accountChanged()
    return session.access_token
  }

  async function execute(build, proveOwner = false) {
    let refusal
    // One builder and one fetch boundary per request. PostgREST normalizes
    // fetch exceptions, so retain an explicit local refusal separately.
    const data = new PostgrestClient(url, {
      headers: { apikey: publishableKey },
      retry: false,
      fetch: async (input, init) => {
        let headers
        try {
          const token = await sessionToken()
          if (proveOwner) {
            requireCurrent()
            const verified = await verifyUser(token)
            if (verified?.error || verified?.data?.user?.id !== accountId) throw sessionUnavailable()
            if (await sessionToken() !== token) throw sessionUnavailable()
          }
          headers = new Headers(init.headers)
          headers.set('Authorization', `Bearer ${token}`)
          requireCurrent()
        } catch (cause) {
          refusal = isPlannerNotSent(cause) ? cause : sessionUnavailable()
          throw refusal
        }
        // No SDK token selection or await after the final generation check.
        // From this point even a transport failure is not proof of non-send.
        return fetchImpl(input, { ...init, headers, redirect: 'error' })
      },
    })
    try {
      const result = await build(data)
      if (refusal) throw refusal
      return result
    } catch (cause) { throw refusal ?? cause }
  }

  return {
    singleAttempt: true,
    rpc(name, args) {
      if (args.p_account !== accountId) throw accountChanged()
      return execute(data => data.rpc(name, args))
    },
    async quantityTaskAbsent(taskId) {
      try {
        const { data, error, status } = await execute(rest => rest.from('tasks').select('id')
          .eq('user_id', accountId).eq('id', taskId), true)
        if (error || status !== 200 || !Array.isArray(data) || data.length !== 0) return false
        await sessionToken()
        return isCurrent()
      } catch { return false }
    },
  }
}
