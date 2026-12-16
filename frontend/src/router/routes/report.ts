import type { RouteRecordRaw } from 'vue-router'

// The report view a completed run row's "Open report" action navigates to
// (ui-dashboard AC1). ReportPage.vue here is a minimal placeholder — the
// Product Score via ScoreSurface plus a link to this run's findings —
// ui-report replaces its body with the full findings/fix-list surface.
const routes: RouteRecordRaw[] = [
  {
    path: '/runs/:runId/report',
    name: 'report',
    component: () => import('../../pages/ReportPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth guard.
    meta: { public: false, requiresAuth: true, title: 'Report' },
  },
]

export default routes
