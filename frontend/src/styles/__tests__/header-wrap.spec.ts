import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

// Read from disk (not a Vite `?raw` import) for the same reason
// breakpoints.spec.ts does: vite.config.ts sets `test.css: false`, so a scoped
// <style> block is never actually applied in jsdom. Nothing mounted in a test
// can observe that a page header wraps — only its source can.
//
// Resolved from process.cwd() (vitest's root, i.e. frontend/) rather than
// `new URL(..., import.meta.url)`. Under jsdom, Vite resolves import.meta.url
// against the dev-server origin in this position, so that idiom yields
// `http://localhost:3000/src/pages` and node's fileURLToPath rejects it with
// "The URL must be of scheme file" — which fails the *suite* with zero failed
// assertions, i.e. this file silently stops running while the summary still
// looks green. The pageFiles assertion below is the backstop for that.
const pagesDir = resolve(process.cwd(), 'src/pages')
const pageFiles = readdirSync(pagesDir).filter((f) => f.endsWith('.vue'))

// Every top-of-page header in this app is a `display:flex` row with a title on
// the left and an action on the right, held apart by `justify-content:
// space-between`. That row cannot shrink below its action's label, so without
// `flex-wrap: wrap` it stays wider than a phone and the action is clipped by
// the shell — with no horizontal scroll to reach it, because the overflow is
// hidden rather than scrollable.
//
// ReportPage.vue's header was the one that omitted it while .dashboard__header
// and .capmap__header both had it. On a 390px iPhone the right edge of "Export
// report.json" sat at 394px and on a 375px one it sat at 394px too — the whole
// button progressively disappearing off the edge as the viewport narrowed, so
// exporting a report from a phone was impossible.
//
// This is a source check rather than a rendered one, so it is deliberately
// narrow: it only asks that a space-between flex rule named `*__header`
// declares a wrapping behaviour, not that any particular value is chosen. A
// header that genuinely must not wrap can say `flex-wrap: nowrap` and this
// passes — the point is that the choice is made on purpose.
describe('page headers wrap rather than clipping their action off a phone', () => {
  const headerRuleRe = /\.([a-z0-9-]+__header)\s*\{([^}]*)\}/g

  const headers = pageFiles.flatMap((file) => {
    const source = readFileSync(resolve(pagesDir, file), 'utf-8')
    return [...source.matchAll(headerRuleRe)].map((m) => ({
      file,
      selector: m[1] as string,
      block: m[2] as string,
    }))
  })

  it('finds the page headers it means to guard', () => {
    // If a refactor renames these rules or moves them into a shared component,
    // this test would otherwise pass by inspecting nothing at all.
    expect(headers.length).toBeGreaterThanOrEqual(3)
    expect(headers.map((h) => h.file)).toContain('ReportPage.vue')
  })

  it.each(headers.filter((h) => h.block.includes('space-between')))(
    '$file .$selector declares a flex-wrap',
    ({ block }) => {
      expect(block).toMatch(/flex-wrap:\s*(wrap|nowrap|wrap-reverse)\s*;/)
    },
  )
})
