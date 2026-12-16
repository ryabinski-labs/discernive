import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    // Catch-all. src/router/index.ts sorts any path containing '*' to the end of
    // the assembled route table regardless of file/glob order, so this always
    // matches last no matter what other route files exist or how they're named.
    path: '/:pathMatch(.*)*',
    name: 'not-found',
    component: () => import('../../pages/NotFoundPage.vue'),
    // Excluded from prerender.config.ts because the path contains a param.
    meta: { public: true, title: 'Page not found' },
  },
]

export default routes
