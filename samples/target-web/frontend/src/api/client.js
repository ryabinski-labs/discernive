// Centralizes every fetch call the app makes: same-origin JSON requests,
// cookie-session credentials, and one consistent error shape thrown to
// callers. No component or store calls fetch() directly — see
// docs/CONVENTIONS.md's frontend rule this fixture app mirrors.

async function request(path, { method = 'GET', body } = {}) {
  const headers = {}
  const opts = { method, credentials: 'include', headers }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(body)
  }

  let res
  try {
    res = await fetch(path, opts)
  } catch {
    const err = new Error('Could not reach the server. Check your connection and try again.')
    err.status = 0
    throw err
  }

  const text = await res.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }

  if (!res.ok) {
    const envelope = data && data.error
    const message =
      (envelope && typeof envelope === 'object' && envelope.message) ||
      (typeof envelope === 'string' ? envelope : null) ||
      `Request failed (${res.status})`
    const err = new Error(message)
    err.status = res.status
    err.code = envelope && typeof envelope === 'object' ? envelope.code : undefined
    throw err
  }

  return data
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: 'POST', body }),
  put: (path, body) => request(path, { method: 'PUT', body }),
  del: (path) => request(path, { method: 'DELETE' }),
}
