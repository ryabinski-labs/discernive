import { describe, expect, it } from 'vitest'

import { pageTitle } from '..'

describe('pageTitle', () => {
  it('uses Discernive as the canonical browser-title brand', () => {
    expect(pageTitle('Sign in')).toBe('Sign in | Discernive')
    expect(pageTitle(undefined)).toBe('Discernive')
  })
})
