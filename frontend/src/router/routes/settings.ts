import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    path: '/settings/integrations',
    name: 'settings-integrations',
    component: () => import('../../pages/SettingsIntegrationsPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth
    // guard. It reads and writes a tenant's AgentDraft credential.
    meta: { public: false, requiresAuth: true, title: 'Integrations' },
  },
]

export default routes
