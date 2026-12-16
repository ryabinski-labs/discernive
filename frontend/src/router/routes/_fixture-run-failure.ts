import type { RouteRecordRaw } from 'vue-router'

// Dev-only visual-verification fixtures for ui-run-failure-reason — NOT real
// screens, stripped from production builds the same way _fixture.ts's
// router-registration proof is (import.meta.env.PROD check below). They
// exist purely so a screenshot tool can render the *real* LiveRunPage.vue /
// DashboardPage.vue — the same files a real user hits, never a
// re-implementation — against committed fixtures, without needing a live
// backend or an authenticated session (`requiresAuth: false`, the same
// mechanism _fixture-subfloor.ts uses):
//
//   /__fixtures/live-run-failed/:runId
//     LiveRunPage.vue for a run that reached terminal `failed` partway
//     through testing (AC2/AC3 — ui-run-failure-reason): GET /runs/:runId
//     returns status "failed" with a failure_reason, and GET
//     /runs/:runId/events replays the phases it reached before the
//     lifecycle fix's sweeper failed it. See
//     src/fixtures/live-run-failed.json and
//     frontend/scripts/capture-run-failure-screenshots.mjs.
//   /__fixtures/dashboard-failed-run
//     DashboardPage.vue with one project whose run history holds a
//     completed, a running and a failed run side by side (AC4), proving
//     the failed row's status treatment and reason are visually distinct.
//     See src/fixtures/dashboard-failed-run.json.
const routes: RouteRecordRaw[] = import.meta.env.PROD
  ? []
  : [
      {
        path: '/__fixtures/live-run-failed/:runId',
        name: '__fixture-live-run-failed',
        component: () => import('../../pages/LiveRunPage.vue'),
        meta: { public: false, hidden: true, requiresAuth: false, title: 'Live run fixture — failed' },
      },
      {
        path: '/__fixtures/dashboard-failed-run',
        name: '__fixture-dashboard-failed-run',
        component: () => import('../../pages/DashboardPage.vue'),
        meta: { public: false, hidden: true, requiresAuth: false, title: 'Dashboard fixture — failed run' },
      },
    ]

export default routes
