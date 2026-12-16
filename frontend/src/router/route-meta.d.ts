import 'vue-router'

declare module 'vue-router' {
  interface RouteMeta {
    /** Pre-rendered as static HTML at build time and reachable without auth.
     *  Read by prerender.config.ts — never true for a route with a param. */
    public: boolean
    /** The auth guard (src/router/guards.ts) redirects to /login when true and
     *  the session store has no active session. */
    requiresAuth?: boolean
    /** Document title; also used as the prerender entry's label. */
    title?: string
    /** Never shown in navigation UI. Still directly routable. */
    hidden?: boolean
  }
}
