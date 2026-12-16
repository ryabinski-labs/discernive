import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    path: '/login',
    name: 'login',
    component: () => import('../../pages/LoginPage.vue'),
    meta: { public: true, title: 'Sign in' },
  },
]

export default routes
