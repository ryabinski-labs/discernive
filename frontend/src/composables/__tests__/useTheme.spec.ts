import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cycleTheme, initTheme, setTheme, useTheme } from '../useTheme'

const STORAGE_KEY = 'tp:ui:theme'
const root = document.documentElement

function currentAttribute(): string | null {
  return root.getAttribute('data-theme')
}

beforeEach(() => {
  localStorage.clear()
  root.removeAttribute('data-theme')
  // The composable holds one module-level ref, so every test starts from the
  // documented default rather than from whatever the previous test left.
  setTheme('system')
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  root.removeAttribute('data-theme')
})

describe('useTheme — the three-state contract', () => {
  it("writes no data-theme attribute for 'system', so the document falls through to prefers-color-scheme", () => {
    setTheme('dark')
    expect(currentAttribute()).toBe('dark')

    setTheme('system')

    // Resolving the OS preference to a literal here would freeze the theme at
    // page-load time; removing the attribute is what lets an OS that flips at
    // sunset take effect without a reload.
    expect(root.hasAttribute('data-theme')).toBe(false)
  })

  it('stamps the explicit choice for light and dark', () => {
    setTheme('light')
    expect(currentAttribute()).toBe('light')

    setTheme('dark')
    expect(currentAttribute()).toBe('dark')
  })

  it('persists the choice so it survives a reload', () => {
    setTheme('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')

    setTheme('system')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('system')
  })

  it('exposes the choice as a readonly ref that tracks setTheme', () => {
    const { theme } = useTheme()
    expect(theme.value).toBe('system')

    setTheme('light')
    expect(theme.value).toBe('light')
  })
})

describe('useTheme — cycleTheme', () => {
  it('advances system → light → dark → system so one control reaches all three', () => {
    const { theme } = useTheme()
    expect(theme.value).toBe('system')

    cycleTheme()
    expect(theme.value).toBe('light')
    expect(currentAttribute()).toBe('light')

    cycleTheme()
    expect(theme.value).toBe('dark')
    expect(currentAttribute()).toBe('dark')

    cycleTheme()
    expect(theme.value).toBe('system')
    expect(root.hasAttribute('data-theme')).toBe(false)
  })
})

describe('useTheme — initTheme', () => {
  it('re-applies the current choice to <html>', () => {
    setTheme('dark')
    root.removeAttribute('data-theme')

    initTheme()

    // main.ts calls this before mount so the attribute is in place for the
    // first paint — an onMounted hook would let one frame of the wrong theme
    // through.
    expect(currentAttribute()).toBe('dark')
  })
})

describe('useTheme — hostile storage', () => {
  it('falls back to system when reading localStorage throws', async () => {
    vi.resetModules()
    // Replace the whole object rather than spying on Storage.prototype: the
    // composable reads `globalThis.localStorage`, and jsdom hands back a proxy
    // that a prototype spy does not intercept — an earlier version of this
    // test mocked the prototype, never threw, and passed anyway.
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('The operation is insecure.')
      },
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    })

    // localStorage throws in private-mode Safari, and the read happens at
    // module init — a theme preference is never worth failing a page load over,
    // so this import must resolve rather than reject.
    const fresh = await import('../useTheme')

    expect(fresh.useTheme().theme.value).toBe('system')
  })

  it('falls back to system when the stored value is not a theme choice', async () => {
    vi.resetModules()
    localStorage.setItem(STORAGE_KEY, 'solarized')

    const fresh = await import('../useTheme')

    expect(fresh.useTheme().theme.value).toBe('system')
  })

  it('restores a valid stored choice on load', async () => {
    vi.resetModules()
    localStorage.setItem(STORAGE_KEY, 'dark')

    const fresh = await import('../useTheme')

    expect(fresh.useTheme().theme.value).toBe('dark')
  })

  it('still applies the theme to the document when the write is rejected', () => {
    // Same reason as above — stub the object, not Storage.prototype.
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {},
      clear: () => {},
    })

    setTheme('dark')

    // A rejected write only costs persistence across reloads, not the current
    // page's theme — so this call must not throw, and the attribute must land.
    expect(currentAttribute()).toBe('dark')
    expect(useTheme().theme.value).toBe('dark')
  })
})
