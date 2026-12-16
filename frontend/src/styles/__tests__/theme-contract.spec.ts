import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

// Replaces light-theme-only.spec.ts, which banned dark mode outright.
//
// That ban is gone (docs/adr/0016-calibration-design-system.md), but the
// reasoning behind it was never wrong and is what this file now enforces:
//
//   "A half-built dark theme is worse than none: the tokens are the single
//    source of truth for color, so a rule that redefines a handful of them
//    behind `prefers-color-scheme` leaves every component that was styled
//    from the others rendering one theme's text on the other theme's ground.
//    It fails only for viewers whose OS is set to dark, which is exactly the
//    population least likely to be the one reviewing the screenshot."
//
// So the guard is no longer "no dark variant" but "the dark variant is
// complete, and reachable in both directions". Every color token the light
// palette defines must be redefined in both dark blocks; a component must not
// define a color of its own behind a theme condition; and the two dark blocks
// must be guarded so that an explicit choice beats the OS either way.
//
// Read from disk rather than imported, for the reason nested-scroll.spec.ts
// gives: vite.config.ts sets `test.css: false`, so imported CSS never reaches
// the test. Resolved from process.cwd() (vitest's root) rather than
// `new URL(..., import.meta.url)`, which Vite rewrites in this position.
const srcDir = resolve(process.cwd(), 'src')
const tokensPath = resolve(srcDir, 'styles/tokens.css')

const EXTENSIONS = ['.css', '.vue', '.ts']

function sourceFilesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFilesIn(full)
    return EXTENSIONS.some((ext) => entry.name.endsWith(ext)) ? [full] : []
  })
}

function withoutComments(source: string): string {
  // Block and HTML comments only, never `//` to end of line — a URL in a
  // comment would take the rest of its line with it, and silently dropping
  // source is how a guard like this stops guarding.
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '')
}

/** Body of the first `{ … }` that follows `header`, brace-matched. */
function blockAfter(css: string, header: string): string {
  const start = css.indexOf(header)
  if (start === -1) return ''
  const open = css.indexOf('{', start + header.length)
  if (open === -1) return ''
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  return ''
}

function colorTokensIn(block: string): Set<string> {
  const names = new Set<string>()
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    // Destructured positionally rather than by pattern: under `strict` the
    // capture groups are `string | undefined`, and a regex with two groups
    // that matched always has both.
    const name = match[1] ?? ''
    const value = match[2] ?? ''
    if (!/^--(color|shadow)-/.test(name)) continue
    // Aliases (`--color-danger: var(--color-fail)`) resolve through whichever
    // theme is active, so they need no per-theme redefinition — requiring one
    // would force pointless duplication.
    if (value.includes('var(')) continue
    names.add(name)
  }
  return names
}

const tokensCss = withoutComments(readFileSync(tokensPath, 'utf-8'))

describe('the theme contract holds in all three states', () => {
  const lightBlock = blockAfter(tokensCss, ':root {')
  const mediaDarkBlock = blockAfter(tokensCss, ":root:not([data-theme='light'])")
  const stampedDarkBlock = blockAfter(tokensCss, ":root[data-theme='dark']")

  it('finds the three palette blocks it means to compare', () => {
    // Without this, a rename that emptied any block would leave the
    // completeness checks comparing nothing and passing.
    expect(lightBlock.length).toBeGreaterThan(500)
    expect(mediaDarkBlock.length).toBeGreaterThan(200)
    expect(stampedDarkBlock.length).toBeGreaterThan(200)
  })

  it('defines the full light palette on bare :root', () => {
    // The un-stamped, light-OS document reads only this block. A color that
    // lives solely in a dark block is undefined here.
    expect(colorTokensIn(lightBlock).size).toBeGreaterThanOrEqual(25)
  })

  it.each([
    ['the prefers-color-scheme block', () => mediaDarkBlock],
    ['the [data-theme="dark"] block', () => stampedDarkBlock],
  ])('redefines every light color token in %s', (_label, getBlock) => {
    const missing = [...colorTokensIn(lightBlock)].filter((name) => !getBlock().includes(`${name}:`))
    expect(
      missing,
      missing.length > 0
        ? 'Every color token defined for light must be redefined for dark, or a component styled ' +
            `from it renders one theme's value on the other theme's ground:\n  ${missing.join('\n  ')}`
        : '',
    ).toEqual([])
  })

  it('lets an explicit choice beat the OS in both directions', () => {
    // Dark-by-OS must yield to a chosen light theme...
    expect(tokensCss).toMatch(/prefers-color-scheme:\s*dark/)
    expect(tokensCss).toMatch(/:root:not\(\[data-theme='light'\]\)/)
    // ...and a chosen dark theme must survive a light OS, which only a
    // separate un-mediated block can do.
    expect(tokensCss).toMatch(/:root\[data-theme='dark'\]/)
  })

  it('keeps theme conditions out of component and page styles', () => {
    // The tokens are the single source of truth for color. A component that
    // reaches for `prefers-color-scheme` itself is defining a color that
    // exists in one theme only — the exact failure the old ban was written
    // to prevent. styles/ is exempt: that is where the contract lives.
    const offenders = sourceFilesIn(srcDir)
      .filter((file) => !file.startsWith(resolve(srcDir, 'styles')))
      .filter((file) =>
        /prefers-color-scheme|\[data-theme/.test(withoutComments(readFileSync(file, 'utf-8'))),
      )
      .map((file) => `  ${file.slice(srcDir.length + 1)}`)

    expect(
      offenders,
      offenders.length > 0
        ? `Style these from tokens instead — only src/styles/ may branch on theme:\n${offenders.join('\n')}`
        : '',
    ).toEqual([])
  })

  it('tells the UA which theme its own chrome belongs to', () => {
    // Without color-scheme, native scrollbars, select popups and spinner
    // buttons stay light over a dark page — the classic half-finished dark
    // mode, and invisible in a screenshot of the app's own markup.
    const main = readFileSync(resolve(srcDir, 'styles/main.css'), 'utf-8')
    expect(main).toMatch(/color-scheme:\s*light/)
    expect(main).toMatch(/color-scheme:\s*dark/)
  })

  it('still explains the contract where the tokens are defined', () => {
    // The checks above are only actionable if the reason stays next to the
    // tokens they constrain.
    const withComments = readFileSync(tokensPath, 'utf-8')
    expect(withComments).toMatch(/THEMING CONTRACT/)
  })
})
