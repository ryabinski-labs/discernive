import type { RouteRecordRaw } from 'vue-router'

// The live-run view a "Run tests" POST navigates to (ui-dashboard AC5) and
// a run row's "Watch" action opens. LiveRunPage.vue here is a minimal
// placeholder — enough to poll run status to a terminal state and hand off
// to the report — ui-live-run replaces its body with the full event
// timeline (PRD §8.2 SSE stream).
const routes: RouteRecordRaw[] = [
  {
    path: '/runs/:runId',
    name: 'live-run',
    component: () => import('../../pages/LiveRunPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth guard.
    meta: { public: false, requiresAuth: true, title: 'Run' },
  },
]

export default routes
