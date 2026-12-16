import { routes } from './src/router'
import type { RouteRecordRaw } from 'vue-router'

/**
 * Routes to pre-render as static HTML at build time. Computed from the same
 * route table the app runs (src/router/index.ts) so this can never drift from
 * what's actually routable — a route becomes eligible by setting
 * `meta.public: true` on itself, not by being hand-listed here.
 *
 * Only static, public paths qualify: anything requiring auth (meta.public
 * false/absent) or containing a param (":", "*") is excluded, since neither
 * can be rendered to a single static file.
 */
export interface PrerenderRoute {
  path: string
  title?: string
}

function isPrerenderable(route: RouteRecordRaw): boolean {
  return (
    route.meta?.public === true &&
    typeof route.path === 'string' &&
    !route.path.includes(':') &&
    !route.path.includes('*')
  )
}

export const prerenderRoutes: PrerenderRoute[] = routes.filter(isPrerenderable).map((route) => ({
  path: route.path as string,
  title: route.meta?.title as string | undefined,
}))

export default prerenderRoutes
