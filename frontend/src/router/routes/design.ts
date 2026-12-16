import type { RouteRecordRaw } from 'vue-router'

// The living style guide (docs/CONVENTIONS.md § UI rules). Public — no
// session required to view it — and hidden from the sidebar nav since it's
// documentation, not a product screen. Registered only outside production
// builds (import.meta.env.PROD), the same convention
// src/router/routes/_fixture.ts already uses: DesignGalleryPage exists to
// demonstrate components with illustrative example copy, not to be a real
// product screen reachable from a deployed build, so /_design must not
// resolve to anything in prod (AC6/AC7 — a reachable example score with no
// recall estimate attached would itself violate CONVENTIONS.md invariant 7).
const routes: RouteRecordRaw[] = import.meta.env.PROD
  ? []
  : [
      {
        path: '/_design',
        name: 'design-gallery',
        component: () => import('../../pages/DesignGalleryPage.vue'),
        meta: { public: true, hidden: true, title: 'Design system' },
      },
    ]

export default routes
