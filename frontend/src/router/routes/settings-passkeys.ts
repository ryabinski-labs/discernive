import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    path: '/settings/passkeys',
    name: 'settings-passkeys',
    component: () => import('../../pages/SettingsPasskeysPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth
    // guard. Registering a passkey requires proving who you are first.
    meta: { public: false, requiresAuth: true, title: 'Passkeys' },
  },
]

export default routes
