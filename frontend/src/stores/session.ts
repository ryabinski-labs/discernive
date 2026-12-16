import { defineStore } from 'pinia'

export interface SessionUser {
  id: string
  email: string
  name?: string
}

interface SessionState {
  /** Bearer access token. Persisted to localStorage on every set and removed
   *  on clearSession()/401 (see setSession/clearSession below) — a deliberate
   *  M1, single-tenant-demo choice, not an oversight; see frontend/README.md
   *  § API client for the httpOnly-cookie migration this is deferring. */
  accessToken: string | null
  user: SessionUser | null
}

/** localStorage key the token round-trips through. Namespaced (`tp:` —
 *  "testing platform") so it can't collide with another app sharing the
 *  origin in local dev. */
const ACCESS_TOKEN_STORAGE_KEY = 'tp:auth:access-token'

function readStoredAccessToken(): string | null {
  try {
    return window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY)
  } catch {
    // Storage can throw (Safari private mode, disabled storage, etc.) — fall
    // back to a signed-out boot rather than crashing the app.
    return null
  }
}

export const useSessionStore = defineStore('session', {
  // Reads whatever token localStorage already holds at store-creation time
  // so a page reload (or a direct URL hit) starts already-authenticated
  // instead of bouncing to /login before main.ts's boot hydration
  // (src/stores/sessionBootstrap.ts) even gets a chance to confirm it.
  state: (): SessionState => ({
    accessToken: readStoredAccessToken(),
    user: null,
  }),

  getters: {
    isAuthenticated: (state): boolean => state.accessToken !== null,
  },

  actions: {
    /** Called after a successful magic-link verification (see
     *  src/pages/VerifyPage.vue). */
    setSession(accessToken: string, user: SessionUser) {
      this.accessToken = accessToken
      this.user = user
      window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, accessToken)
    },

    /** Populates the current user without touching the token — used by
     *  src/stores/sessionBootstrap.ts once GET /auth/me confirms a
     *  persisted token is still valid. */
    setUser(user: SessionUser) {
      this.user = user
    },

    /** Called on logout, on any 401 the API client observes, and on boot
     *  when a persisted token is rejected by GET /auth/me. */
    clearSession() {
      this.accessToken = null
      this.user = null
      window.localStorage.removeItem(ACCESS_TOKEN_STORAGE_KEY)
    },
  },
})
