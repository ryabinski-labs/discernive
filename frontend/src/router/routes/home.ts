import type { RouteRecordRaw } from 'vue-router'

// One file = one screen's routes. Drop a new file in this directory to register
// a route; nothing outside src/router/routes/ needs to change — see
// src/router/index.ts and src/router/__tests__/route-registration.spec.ts.
const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'home',
    component: () => import('../../pages/HomePage.vue'),
    meta: { public: true, title: 'Evidence-led product testing' },
  },
]

export default routes
