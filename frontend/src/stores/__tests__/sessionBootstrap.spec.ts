import { createMemoryHistory, createRouter } from 'vue-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { installAuthGuard } from '../../router/guards'
import { useSessionStore } from '../session'
import { bootstrapSession } from '../sessionBootstrap'

// This is the persistence bugfix's core regression suite: a reload or a
// direct URL to a requiresAuth route (e.g. /projects/new) must not bounce to
// /login when a still-valid session was persisted to localStorage by an
// earlier visit, and a rejected/stale token must not silently let the user
// in. Each test builds its own router (rather than importing the app
// singleton from src/router) so installAuthGuard runs against a route table
// with no other test's navigation history.
const ACCESS_TOKEN_STORAGE_KEY = 'tp:auth:access-token'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function freshRouter() {
  const router = createRouter({ history: createMemoryHistory(), routes })
  installAuthGuard(router)
  return router
}

describe('session persistence: boot hydration + requiresAuth guard', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('rehydrates accessToken from localStorage when the session store is created', () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, 'persisted-token')

    const session = useSessionStore()

    expect(session.accessToken).toBe('persisted-token')
    expect(session.isAuthenticated).toBe(true)
  })

  it('does nothing and makes no request when no token was persisted', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    await bootstrapSession()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(useSessionStore().user).toBeNull()
  })

  it('calls GET /auth/me exactly once for a persisted token and populates the user', async () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, 'persisted-token')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse(200, { user_id: 'u1', email: 'demo@example.com', tenant_id: 'default' }),
      )

    await bootstrapSession()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('/api/auth/me')

    const session = useSessionStore()
    expect(session.accessToken).toBe('persisted-token')
    expect(session.user).toEqual({ id: 'u1', email: 'demo@example.com' })
  })

  it('a requiresAuth route resolves without redirecting when boot hydration confirms a valid persisted token', async () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, 'persisted-token')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, { user_id: 'u1', email: 'demo@example.com', tenant_id: 'default' }),
    )

    // Mirrors main.ts's ordering: bootstrapSession() is awaited before the
    // router (and therefore its guard) ever evaluates a navigation.
    await bootstrapSession()

    const router = freshRouter()
    await router.push('/projects/new')

    expect(router.currentRoute.value.name).toBe('new-project')
  })

  it('a persisted but rejected token (401 from /auth/me) is cleared from storage and state', async () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, 'stale-token')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(401, { error: { code: 'unauthorized', message: 'session expired' } }),
    )

    await bootstrapSession()

    const session = useSessionStore()
    expect(session.accessToken).toBeNull()
    expect(session.isAuthenticated).toBe(false)
    expect(window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY)).toBeNull()
  })

  it('a rejected persisted token redirects a requiresAuth navigation to /login with ?redirect= set to the intended destination', async () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, 'stale-token')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(401, { error: { code: 'unauthorized', message: 'session expired' } }),
    )

    await bootstrapSession()

    const router = freshRouter()
    await router.push('/projects/new')

    expect(router.currentRoute.value.name).toBe('login')
    expect(router.currentRoute.value.query.redirect).toBe('/projects/new')
  })

  it('leaves a persisted token in place when /auth/me fails with a network error rather than a 401', async () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, 'persisted-token')
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))

    await bootstrapSession()

    const session = useSessionStore()
    expect(session.accessToken).toBe('persisted-token')
    expect(window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY)).toBe('persisted-token')
  })
})
