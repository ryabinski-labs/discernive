import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { useSessionStore } from '../session'

const ACCESS_TOKEN_STORAGE_KEY = 'tp:auth:access-token'

describe('session store: localStorage persistence', () => {
  it('has no token and is unauthenticated when localStorage is empty', () => {
    const session = useSessionStore()

    expect(session.accessToken).toBeNull()
    expect(session.isAuthenticated).toBe(false)
  })

  it('setSession writes the access token to localStorage', () => {
    const session = useSessionStore()

    session.setSession('a-token', { id: 'u1', email: 'demo@example.com' })

    expect(session.accessToken).toBe('a-token')
    expect(session.isAuthenticated).toBe(true)
    expect(window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY)).toBe('a-token')
  })

  it('clearSession removes the access token from localStorage', () => {
    const session = useSessionStore()
    session.setSession('a-token', { id: 'u1', email: 'demo@example.com' })

    session.clearSession()

    expect(session.accessToken).toBeNull()
    expect(session.user).toBeNull()
    expect(session.isAuthenticated).toBe(false)
    expect(window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY)).toBeNull()
  })

  it('a fresh store instance rehydrates the token an earlier instance persisted', () => {
    useSessionStore().setSession('a-token', { id: 'u1', email: 'demo@example.com' })

    // Simulates a page reload: a brand new Pinia + store, same localStorage.
    setActivePinia(createPinia())

    const rehydrated = useSessionStore()
    expect(rehydrated.accessToken).toBe('a-token')
    expect(rehydrated.isAuthenticated).toBe(true)
    // user is not persisted — sessionBootstrap.ts re-fetches it from
    // GET /auth/me at boot (see stores/__tests__/sessionBootstrap.spec.ts).
    expect(rehydrated.user).toBeNull()
  })
})
