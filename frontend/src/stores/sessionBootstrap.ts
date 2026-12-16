import { api, ApiError } from '../api/client'
import { useSessionStore } from './session'

/** Shape of GET /auth/me's body — see backend/internal/db/user.go's `User`
 *  and backend/internal/routes/auth.go's handleMe, which serializes it
 *  directly. */
interface MeResponse {
  user_id: string
  email: string
  tenant_id?: string
}

/**
 * Runs once at app boot (see main.ts, which awaits this before installing
 * the router — i.e. before any auth guard evaluates or first navigation
 * resolves). If session.ts rehydrated an access token from localStorage,
 * confirms it's still valid by calling GET /auth/me exactly once and
 * populates `session.user` so a reload or a direct URL to a requiresAuth
 * route (e.g. /projects/new) renders the requested screen instead of
 * bouncing to /login.
 *
 * A token GET /auth/me rejects with 401 is exactly as untrustworthy as no
 * token at all: clear it so router/guards.ts's ordinary "not authenticated"
 * redirect (to /login, with the intended destination preserved as
 * ?redirect=) handles the pending navigation the same way it would for a
 * signed-out visitor.
 */
export async function bootstrapSession(): Promise<void> {
  const session = useSessionStore()
  if (!session.accessToken) return

  try {
    const me = await api.get<MeResponse>('/auth/me')
    session.setUser({ id: me.user_id, email: me.email })
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      session.clearSession()
      return
    }

    // A network error or 5xx here says nothing about whether the token
    // itself is still good — don't destroy a possibly-valid session over a
    // transient failure. Leave the token in place; the next real API call
    // retries auth normally and 401s through the usual client handling if
    // it really is stale.
  }
}
