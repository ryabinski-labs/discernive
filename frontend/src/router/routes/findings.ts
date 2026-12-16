import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    path: '/runs/:runId/findings',
    name: 'findings-list',
    component: () => import('../../pages/FindingsListPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth guard.
    meta: { public: false, requiresAuth: true, title: 'Findings' },
  },
  {
    path: '/findings/:findingId',
    name: 'finding-detail',
    component: () => import('../../pages/FindingDetailPage.vue'),
    meta: { public: false, requiresAuth: true, title: 'Finding' },
  },
]

export default routes
