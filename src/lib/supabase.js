import { captureAuthUrlState } from './auth-redirect'
import { getUserWithToken, updatePasswordWithToken } from './password-update'
import { createAuthRuntime } from './auth-runtime.js'
import { createSessionStorage } from './session-storage.js'
import { createPlannerTransport } from './planner-transport.js'

// Clean even when configuration is missing and startup cannot continue.
captureAuthUrlState()

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY

if (!supabaseUrl || !supabaseKey) {
    throw new Error(
        'Supabase environment variables are missing. Add VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY to .env.local.',
    )
}

// The old key is retired, not imported. All new sessions live in Auth IndexedDB.
const storageKey = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`
const authConfig = { supabaseUrl, publishableKey: supabaseKey, storageKey }
let supabase

export function getSupabase() {
    return supabase ??= { auth: createAuthRuntime({
        config: authConfig,
        storage: createSessionStorage(`planner-auth:${storageKey}`),
        onOpened() {
            // Only the previous auth record, after the new authority is usable.
            // A denial here cannot turn localStorage into a second authority.
            try { globalThis.localStorage.removeItem(storageKey) } catch { /* inaccessible legacy storage */ }
        },
    }) }
}

if (import.meta.hot) import.meta.hot.dispose(() => supabase?.auth.dispose())

export function plannerTransport(accountId, isCurrent, sessionGeneration) {
    return createPlannerTransport({
        ...authConfig, accountId, isCurrent, sessionGeneration: sessionGeneration ?? null, auth: getSupabase().auth,
        verifyUser: accessToken => getUserWithToken({ ...authConfig, accessToken }),
    })
}

export function verifyPasswordAccount(options) {
    return getUserWithToken({ ...options, ...authConfig })
}

export function updatePasswordForAccount(options) {
    return updatePasswordWithToken({ ...options, ...authConfig })
}
