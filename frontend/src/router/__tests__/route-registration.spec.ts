import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../index'

describe('router auto-registration (import.meta.glob over src/router/routes/*.ts)', () => {
  it('assembles every routes/*.ts file into the route table without any file importing another', () => {
    const names = routes.map((route) => route.name)
    expect(names).toEqual(
      expect.arrayContaining(['home', 'login', 'dashboard', '__fixture-router-registration', 'not-found']),
    )
  })

  it('resolves the fixture route contributed solely by src/router/routes/_fixture.ts', () => {
    const resolved = routes.find((route) => route.path === '/__fixtures/router-registration')
    expect(resolved).toBeDefined()
    expect(resolved?.name).toBe('__fixture-router-registration')
  })

  it('keeps the catch-all route last regardless of glob/alphabetical file order', () => {
    const lastRoute = routes[routes.length - 1]
    expect(lastRoute?.name).toBe('not-found')
    expect(String(lastRoute?.path)).toContain('*')
  })

  it('mounts a router instance built from the assembled table and navigates to the fixture route', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/__fixtures/router-registration')
    expect(router.currentRoute.value.name).toBe('__fixture-router-registration')
    expect(router.currentRoute.value.matched.length).toBeGreaterThan(0)
  })

  it('includes /_design (design-gallery) outside production builds', () => {
    // The default under vitest ('test' mode) — proves the assertion below
    // is actually exercising the PROD branch, not just an always-empty route.
    const designRoute = routes.find((route) => route.name === 'design-gallery')
    expect(designRoute).toBeDefined()
    expect(designRoute?.path).toBe('/_design')
  })

  // src/router/routes/design.ts (AC6/AC7) — DesignGalleryPage carries
  // illustrative example copy only ("Score 91 · Coverage 96% · Recall
  // 89%.", not a real report), so /_design must never resolve to anything
  // reachable in a deployed build.
  describe('production build', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('excludes /_design (design-gallery) from the route table under import.meta.env.PROD', async () => {
      vi.stubEnv('PROD', true)
      vi.resetModules()
      const { routes: prodRoutes } = await import('../index')

      expect(prodRoutes.find((route) => route.name === 'design-gallery')).toBeUndefined()
      expect(prodRoutes.find((route) => route.path === '/_design')).toBeUndefined()

      // Navigating there resolves to the app's ordinary not-found handling,
      // not a 404 the router itself has no route for.
      const router = createRouter({ history: createMemoryHistory(), routes: prodRoutes })
      await router.push('/_design')
      expect(router.currentRoute.value.name).toBe('not-found')

      vi.resetModules()
    })
  })
})
