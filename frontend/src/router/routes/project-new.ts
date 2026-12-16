import type { RouteRecordRaw } from 'vue-router'

// NewProjectPage.vue doubles as the edit screen (AC3 requires "for an
// existing project" behavior) — /projects/:projectId/edit mounts the same
// component with a projectId route param instead of a second file.
const routes: RouteRecordRaw[] = [
  {
    path: '/projects/new',
    name: 'new-project',
    component: () => import('../../pages/NewProjectPage.vue'),
    // Not public: excluded from prerender.config.ts and gated by the auth guard.
    meta: { public: false, requiresAuth: true, title: 'New project' },
  },
  {
    path: '/projects/:projectId/edit',
    name: 'project-edit',
    component: () => import('../../pages/NewProjectPage.vue'),
    meta: { public: false, requiresAuth: true, title: 'Edit project' },
  },
]

export default routes
