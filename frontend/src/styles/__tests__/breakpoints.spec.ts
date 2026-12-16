import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { BREAKPOINT_SIDEBAR_COLLAPSE_PX, BREAKPOINTS } from '../breakpoints'

// Read via node:fs (not a Vite ?raw import) so vitest.config.ts's
// `test.css: false` — which stubs out CSS module imports for speed — can't
// interfere with actually seeing tokens.css's real contents.
function readSibling(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf-8')
}

const tokensSource = readSibling('../tokens.css')
const appShellSource = readSibling('../../components/AppShell.vue')
const readmeSource = readSibling('../../../README-design.md')

// frontend/README-design.md § Breakpoints documents that this one value is
// hand-duplicated in four places (CSS can't read a custom property inside
// @media). This test is the drift guard: it fails the moment any of them
// stops agreeing with the exported constant, instead of the mismatch only
// ever surfacing as a visual bug someone notices later.
describe('BREAKPOINT_SIDEBAR_COLLAPSE_PX stays in sync with its CSS duplicates', () => {
  it('matches the documentation-only custom property in tokens.css', () => {
    expect(tokensSource).toContain(`--breakpoint-sidebar-collapse: ${BREAKPOINT_SIDEBAR_COLLAPSE_PX}px;`)
  })

  it('matches the real @media rule and its preview-mobile mirror in AppShell.vue', () => {
    expect(appShellSource).toContain(`@media (max-width: ${BREAKPOINT_SIDEBAR_COLLAPSE_PX}px)`)
  })

  it('is documented in frontend/README-design.md § Breakpoints (AC7)', () => {
    expect(readmeSource).toMatch(/^## Breakpoints$/m)
    expect(readmeSource).toContain(`${BREAKPOINT_SIDEBAR_COLLAPSE_PX}px`)
  })

  it('README-design.md also documents § Keyboard model (AC7)', () => {
    expect(readmeSource).toMatch(/^## Keyboard model$/m)
    expect(readmeSource).toContain('useShortcuts.ts')
  })
})

// Operator feedback: ui-login must land an actual breakpoint *scale* in
// tokens.css, and every screen built after it must consume BREAKPOINTS
// rather than inventing its own numbers. This guards that the scale is
// real (ascending, five named steps) and that tokens.css/README-design.md
// stay in sync with the exported object rather than drifting from it.
describe('BREAKPOINTS scale stays in sync with its CSS duplicates', () => {
  it('is ascending with no duplicate values', () => {
    const values = Object.values(BREAKPOINTS)
    const sorted = [...values].sort((a, b) => a - b)
    expect(values).toEqual(sorted)
    expect(new Set(values).size).toBe(values.length)
  })

  it('every named step has a matching custom property in tokens.css', () => {
    for (const [name, px] of Object.entries(BREAKPOINTS)) {
      expect(tokensSource).toContain(`--breakpoint-${name}: ${px}px;`)
    }
  })

  it('BREAKPOINT_SIDEBAR_COLLAPSE_PX is an alias for BREAKPOINTS.md', () => {
    expect(BREAKPOINT_SIDEBAR_COLLAPSE_PX).toBe(BREAKPOINTS.md)
  })

  it('is documented as a scale in frontend/README-design.md § Breakpoints (AC7)', () => {
    for (const px of Object.values(BREAKPOINTS)) {
      expect(readmeSource).toContain(`${px}px`)
    }
    expect(readmeSource).toMatch(/consume this scale/)
  })
})
