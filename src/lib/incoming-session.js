import { AuthClient } from '@supabase/supabase-js'
import { getUserWithToken } from './password-update.js'

let isolatedSequence = 0

export function createAuthClient({ supabaseUrl, publishableKey, fetchImpl, ...options }) {
  return new AuthClient({
    url: new URL('auth/v1', `${supabaseUrl.replace(/\/+$/, '')}/`).href,
    headers: { apikey: publishableKey, Authorization: `Bearer ${publishableKey}` },
    fetch: fetchImpl,
    flowType: 'implicit',
    detectSessionInUrl: false,
    ...options,
  })
}

export async function isolatedAuth(config, action) {
  const client = createAuthClient({
    ...config, storageKey: `${config.storageKey}-incoming:${++isolatedSequence}`,
    persistSession: false, autoRefreshToken: false, skipAutoInitialize: true,
  })
  try { return await action(client) } finally { await client.dispose() }
}

// Used only for expiry and correlation after Supabase has verified the token.
function tokenMetadata(token) {
  try {
    const text = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(globalThis.atob(text))
  } catch { return {} }
}

export async function inspectImplicit(config, credentials, signal) {
  const accessToken = credentials.access_token
  const { exp, session_id: sessionId } = tokenMetadata(accessToken)
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) throw { code: 'otp_expired' }
  const { data, error } = await getUserWithToken({ ...config, accessToken, signal })
  if (error) throw error
  return { user: data.user, credentials, sessionId }
}

export async function resolveIncoming(config, candidate, active) {
  if (candidate.session) return candidate.session
  const { credentials, user, sessionId } = candidate
  const sameSession = credentials.access_token === active?.access_token ||
    Boolean(sessionId && sessionId === tokenMetadata(active?.access_token).session_id)
  if (sameSession && active?.user.id === user.id) return active
  if (credentials.refresh_token === active?.refresh_token) throw { code: 'otp_expired' }

  // Only after admission/consent: validate the refresh half of the pair on the
  // isolated SDK. Never install a pair with credentials for different users.
  const { data, error } = await isolatedAuth(config, client =>
    client.refreshSession({ refresh_token: credentials.refresh_token }))
  if (error) throw error
  if (data.session?.user?.id !== user.id ||
      (sessionId && tokenMetadata(data.session?.access_token).session_id !== sessionId)) {
    throw { code: 'otp_expired' }
  }
  return data.session
}
