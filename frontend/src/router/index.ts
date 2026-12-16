import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'

import { installAuthGuard } from './guards'

interface RouteModule {
  default: RouteRecordRaw[]
}

// Every *.ts file under ./routes contributes its routes here automatically via
// Vite's import.meta.glob — this is the ONLY file that constructs the router.
// Parallel screen tasks add a file to src/router/routes/ and never touch this
// file, guards.ts, or any other route file. See
// src/router/__tests__/route-registration.spec.ts for the proof.
const modules = import.meta.glob<RouteModule>('./routes/*.ts', { eager: true })

function isCatchAll(route: RouteRecordRaw): boolean {
  return typeof route.path === 'string' && route.path.includes('*')
}

export const routes: RouteRecordRaw[] = Object.keys(modules)
  .sort()
  .flatMap((key) => modules[key]!.default)
  // Array#sort is stable (guaranteed since ES2019), so this only ever demotes
  // catch-all routes (path contains '*') to the end — it never reorders routes
  // within either group. That keeps a wildcard 404 route resolving last no
  // matter what other route files exist or how their filenames sort.
  .sort((a, b) => Number(isCatchAll(a)) - Number(isCatchAll(b)))

export const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior(to, _from, savedPosition) {
    if (savedPosition) return savedPosition
    if (to.hash) return { el: to.hash, behavior: 'smooth' }
    return { top: 0 }
  },
})

export function pageTitle(routeTitle: unknown): string {
  const siteName = 'Discernive'
  return typeof routeTitle === 'string' && routeTitle !== '' ? `${routeTitle} | ${siteName}` : siteName
}

router.afterEach((to) => {
  document.title = pageTitle(to.meta.title)
})

installAuthGuard(router)
