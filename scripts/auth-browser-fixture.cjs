const key = 'sb-127-auth-token'
const dbName = `planner-auth:${key}`

// Run only on the test origin. Await commit before navigating to production UI.
function authRow({ value, expire, notify, dbName: name }) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('auth').add({
      session: null, generation: crypto.randomUUID(), revision: 0, intent: { seq: 0, phase: 'done' },
    }, 'active')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const write = value !== undefined || expire
      const tx = db.transaction('auth', write ? 'readwrite' : 'readonly')
      const store = tx.objectStore('auth')
      const get = store.get('active')
      let row
      get.onsuccess = () => {
        row = get.result
        if (expire) {
          row.session.expires_at = Math.floor(Date.now() / 1000) - 5
          row.revision++
        } else if (write) {
          row = { session: value, generation: crypto.randomUUID(), revision: row.revision + 1,
            intent: { seq: row.intent.seq + 1, phase: 'done' } }
        }
        if (write) store.put(row, 'active')
      }
      tx.onabort = () => { db.close(); reject(tx.error) }
      tx.oncomplete = () => {
        db.close()
        if (notify) {
          const bus = new BroadcastChannel(`planner:auth-hints:${name.slice('planner-auth:'.length)}`)
          bus.postMessage('read')
          bus.close()
        }
        resolve(row)
      }
    }
  })
}

function fixtureSession(id) {
  const expires_at = Math.floor(Date.now() / 1000) + 3600
  const b64 = data => Buffer.from(JSON.stringify(data)).toString('base64url')
  return { access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: id, exp: expires_at })}.local`,
    refresh_token: 'local', expires_at, user: { id, aud: 'authenticated', email: 'fixture@example.test' } }
}

async function primeAuth(context, app, id) {
  const page = await context.newPage()
  const url = `${app}/__auth_seed`
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  try {
    await page.goto(url)
    await page.evaluate(authRow, { dbName, value: fixtureSession(id) })
  } finally { await page.close() }
}

module.exports = { key, dbName, authRow, primeAuth, fixtureSession }
