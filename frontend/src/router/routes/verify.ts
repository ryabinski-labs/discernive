import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    path: '/auth/verify',
    name: 'auth-verify',
    component: () => import('../../pages/VerifyPage.vue'),
    // Public: reachable while signed out by definition — this is the
    // callback the magic-link email points at (see LoginPage.vue and
    // backend/internal/routes/auth.go's GET/POST /auth/verify).
    meta: { public: true, title: 'Signing you in' },
  },
]

export default routes
