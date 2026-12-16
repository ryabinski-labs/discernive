import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useSessionStore } from '../../stores/session'
import { router } from '../../router'
import { api, ApiError } from '../client'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('api client', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('is the only module that calls fetch — GET builds the URL under /api and returns the parsed body', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { ok: true }))

    const result = await api.get<{ ok: boolean }>('/projects')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('/api/projects')
    expect(result).toEqual({ ok: true })
  })

  it('retains an absolute production API origin', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.discernive.com')
    vi.resetModules()
    const { api: productionApi } = await import('../client')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { ok: true }))

    await productionApi.get('/projects')

    const [url] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('https://api.discernive.com/projects')
  })

  it('attaches the Authorization header from the session store when a token is present', async () => {
    useSessionStore().setSession('test-token', { id: 'u1', email: 'a@b.com' })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, {}))

    await api.get('/projects')

    const [, init] = fetchMock.mock.calls[0]!
    const headers = init?.headers as Headers
    expect(headers.get('Authorization')).toBe('Bearer test-token')
  })

  it('normalises the backend error envelope into an ApiError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(422, {
        error: { code: 'invalid_input', message: 'Email is required', details: { field: 'email' } },
      }),
    )

    await expect(api.post('/auth/request-link', {})).rejects.toMatchObject({
      status: 422,
      code: 'invalid_input',
      message: 'Email is required',
    })
  })

  it('wraps a network failure in an ApiError instead of throwing a raw fetch error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))

    const error = await api.get('/projects').catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('network_error')
  })

  it('on 401: clears the session store and redirects to /login', async () => {
    useSessionStore().setSession('stale-token', { id: 'u1', email: 'a@b.com' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))

    await router.push('/dashboard').catch(() => {})

    await expect(api.get('/projects')).rejects.toMatchObject({ status: 401, code: 'unauthorized' })

    expect(useSessionStore().isAuthenticated).toBe(false)
    // clearSession() removes the persisted token too (session.ts) — a 401
    // must not leave a dead token sitting in localStorage for the next boot
    // hydration (stores/sessionBootstrap.ts) to pick back up.
    expect(window.localStorage.getItem('tp:auth:access-token')).toBeNull()
    // The redirect (router.push) is fire-and-forget in the client so a 401
    // rejection isn't held up by navigation guards/async component loading —
    // wait for it to actually land before asserting on it.
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('login'))
  })

  it('on 401 from /auth/*: does not clear the session or redirect, and surfaces the server error', async () => {
    useSessionStore().setSession('still-good', { id: 'u1', email: 'a@b.com' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(401, { error: { code: 'unauthorized', message: 'link is invalid or expired' } }),
    )

    await router.push('/auth/verify?token=bad').catch(() => {})

    await expect(api.post('/auth/verify', { token: 'bad' })).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
      message: 'link is invalid or expired',
    })

    // Unlike a "real" 401 above, this must not have logged out an
    // unrelated already-signed-in session or navigated anywhere.
    expect(useSessionStore().isAuthenticated).toBe(true)
    expect(router.currentRoute.value.path.startsWith('/auth/verify')).toBe(true)
  })

  // A 204 has no body to parse. (An earlier QA pass suspected the unread
  // body stream of causing the `net::ERR_ABORTED` Chrome logs against a
  // successful DELETE, and added a cancel() here — measurement showed the
  // abort is reported with or without it, so the cancel was removed rather
  // than kept as a fix that fixes nothing. The abort is a Chrome reporting
  // artifact for a bodyless 204; scripts/qa-e2e.mjs filters it.)
  // And a 204 whose body really is null must not throw on the way past.
  it('handles a 204 with no body at all', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    await expect(api.delete('/auth/webauthn/credentials/abc')).resolves.toBeUndefined()
  })
})
