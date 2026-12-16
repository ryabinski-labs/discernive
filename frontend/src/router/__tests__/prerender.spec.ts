import { describe, expect, it } from 'vitest'

import { prerenderRoutes } from '../../../prerender.config'

describe('prerender.config.ts', () => {
  it('lists only public, static routes', () => {
    const paths = prerenderRoutes.map((route) => route.path)
    expect(paths).toContain('/')
    expect(paths).toContain('/login')
  })

  it('excludes protected, hidden and param routes', () => {
    const paths = prerenderRoutes.map((route) => route.path)
    expect(paths).not.toContain('/dashboard')
    expect(paths.some((path) => path.includes(':') || path.includes('*'))).toBe(false)
    expect(paths).not.toContain('/__fixtures/router-registration')
  })
})
