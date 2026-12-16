const STORAGE_KEY = 'tp:auth:post-login-redirect'

/** True only for a same-origin, in-app path — never an absolute or
 *  protocol-relative URL. Guards against the `redirect` query param (fully
 *  attacker-controlled — it arrives on a URL) being used to send a
 *  freshly-authenticated user off-site (open-redirect) once it round-trips
 *  through storage and back into a router navigation. */
function isSafeInternalPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//') && !path.includes('://')
}

/**
 * Persists the route the auth guard (src/router/guards.ts) wanted before it
 * redirected to /login. Storage — not component state — because the user
 * very often finishes the round trip (clicks the emailed link) in a
 * different tab than the one that requested it: MailHog's web UI in dev,
 * or a real mail client, almost always is a separate tab/window from the
 * app. localStorage (not sessionStorage) so that still works across tabs.
 */
export function rememberPostLoginRedirect(path: string): void {
  if (!isSafeInternalPath(path)) return
  window.localStorage.setItem(STORAGE_KEY, path)
}

/**
 * Called once, from the /auth/verify callback, right after a successful
 * verification. Reads and clears in the same call so a stale redirect can
 * never leak into some unrelated later sign-in.
 */
export function consumePostLoginRedirect(): string | null {
  const path = window.localStorage.getItem(STORAGE_KEY)
  window.localStorage.removeItem(STORAGE_KEY)
  return path && isSafeInternalPath(path) ? path : null
}
