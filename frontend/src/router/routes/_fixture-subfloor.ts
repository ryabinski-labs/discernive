import type { RouteRecordRaw } from 'vue-router'

// Dev-only visual-verification fixtures for ui-subfloor-evidence — NOT real
// screens, and stripped from production builds the same way
// _fixture.ts's router-registration proof is (import.meta.env.PROD check
// below). They exist purely so a screenshot tool can render the *real*
// ReportPage.vue / CapabilityMapPage.vue components — the same file a real
// user hits, never a re-implementation — against a committed fixture,
// without needing a live backend or an authenticated session:
//
//   /__fixtures/report-low-recall/:runId
//     ReportPage.vue at a recall_estimate_percent of 61% (below the 80%
//     recall_floor_percent) — see src/fixtures/report-low-recall.json and
//     ScoreSurface.vue's UX-8 "low-confidence map" badge
//     (ScoreSurface.vue:144,176-178).
//   /__fixtures/capability-map-blocked-vs-excluded/:projectId
//     CapabilityMapPage.vue with one blocked and one soft-removed
//     (excluded) capability side by side — see
//     src/fixtures/capability-map-blocked-vs-excluded.json.
//
// `requiresAuth: false` is what makes these reachable without a session:
// the real /runs/:runId/report and /projects/:projectId/capabilities routes
// both require one, which a screenshot tool has no way to establish (the
// session store is in-memory only, never persisted — see
// src/stores/session.ts). The GET requests these pages issue
// (/api/runs/{id}/report, /api/projects/{id}, /api/projects/{id}/
// capabilities, /api/projects/{id}/runs) are expected to be intercepted at
// the network layer by the capture tool (see
// frontend/scripts/capture-subfloor-screenshots.mjs), not answered by a
// live backend — visiting these paths without that interception in place
// just reproduces the pages' own loading/error states, which is harmless.
const routes: RouteRecordRaw[] = import.meta.env.PROD
  ? []
  : [
      {
        path: '/__fixtures/report-low-recall/:runId',
        name: '__fixture-report-low-recall',
        component: () => import('../../pages/ReportPage.vue'),
        meta: { public: false, hidden: true, requiresAuth: false, title: 'Report fixture — low recall' },
      },
      {
        path: '/__fixtures/capability-map-blocked-vs-excluded/:projectId',
        name: '__fixture-capability-map-blocked-vs-excluded',
        component: () => import('../../pages/CapabilityMapPage.vue'),
        meta: {
          public: false,
          hidden: true,
          requiresAuth: false,
          title: 'Capability map fixture — blocked vs. excluded',
        },
      },
    ]

export default routes
