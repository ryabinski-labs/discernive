import type { RouteRecordRaw } from 'vue-router'

// The capability map review/edit screen (ui-capability-map) — a project
// row's "Capability map" action on the dashboard (AC6) opens this. Flat,
// filterable, surface-grouped table over GET/POST /projects/{id}/capabilities
// and the PATCH/DELETE/{restore}/{history} {capId}-addressed routes (see
// backend/internal/routes/capabilities.go and
// src/stores/useCapabilityStore.ts).
const routes: RouteRecordRaw[] = [
  {
    path: '/projects/:projectId/capabilities',
    name: 'capability-map',
    component: () => import('../../pages/CapabilityMapPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth guard.
    meta: { public: false, requiresAuth: true, title: 'Capability map' },
  },
]

export default routes
