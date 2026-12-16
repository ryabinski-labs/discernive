import type { Router } from 'vue-router'

import { useSessionStore } from '../stores/session'

/** Redirects to /login (preserving the intended destination) whenever a route
 *  flagged meta.requiresAuth is visited without an active session. Pairs with
 *  the 401 handling in src/api/client.ts, which clears the session store and
 *  performs the same redirect when a request comes back unauthorized mid-visit. */
export function installAuthGuard(router: Router): void {
  router.beforeEach((to) => {
    if (!to.meta.requiresAuth) return true

    const session = useSessionStore()
    if (session.isAuthenticated) return true

    return { name: 'login', query: { redirect: to.fullPath } }
  })
}
