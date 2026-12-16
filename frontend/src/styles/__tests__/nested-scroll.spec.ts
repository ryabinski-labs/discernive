import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

// Read from disk rather than importing, for the reason breakpoints.spec.ts and
// header-wrap.spec.ts do: vite.config.ts sets `test.css: false`, so a scoped
// <style> block is never applied in jsdom and nothing mounted can observe that
// a list scrolls inside itself. Only its source can.
//
// Resolved from process.cwd() (vitest's root) rather than
// `new URL(..., import.meta.url)`, which Vite rewrites against the dev-server
// origin in this position — that idiom fails the whole suite with zero failed
// assertions, so the file would silently stop running while the summary stayed
// green. The "finds the rules" assertion below is the backstop.
const srcDir = resolve(process.cwd(), 'src')

function vueFilesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : vueFilesIn(full)
    return entry.name.endsWith('.vue') ? [full] : []
  })
}

// A capped, self-scrolling region inside a scrolling page costs two things.
// It hides content with no affordance — macOS and iOS hide overlay scrollbars
// until something is already moving, so a run that enumerated 14 capabilities
// into a 352px box showed 10 and said nothing about the rest. And on touch it
// traps the gesture: a drag started over the region scrolls the region, and
// once that hits its end the gesture is spent rather than passed to the page.
//
// It is occasionally right — a live feed that would otherwise push the
// controls beside it off the page keeps its box. So this does not ban the
// pattern; it requires that each instance be listed here with a reason, which
// is the difference between a decision and a default.
const ALLOWED = new Map<string, string>([
  [
    'live-run__activity-log',
    'A run appends events for twenty minutes. Uncapped, the capability grid, budget meter and Cancel drift ' +
      'further down the page with every event, so the controls a watching operator needs recede exactly ' +
      'because the run is progressing. The newest line — the one that matters — is always in view.',
  ],
  [
    'report__edit-detail',
    'The provenance list inside an expanded disclosure, already opened deliberately and read in place; it is ' +
      'not where a reader goes to find out what a run missed.',
  ],
  [
    'finding-detail__evidence-body',
    'A captured response body, which can be 256KB of JSON. The artifact is the exhibit, not the page: ' +
      'inlining all of it would bury the recommendation below it.',
  ],
  [
    'report__evidence-body',
    'Same as finding-detail__evidence-body — a stored artifact, not a list of results.',
  ],
])

describe('lists of results are not boxed into their own scroll region', () => {
  // Rules that both cap their height and scroll. Either alone is fine: a
  // max-height that clips without scrolling is a different bug, and
  // overflow:auto with no cap never actually scrolls.
  const ruleRe = /\.([a-z0-9_-]+)\s*\{([^}]*)\}/g

  const offenders = vueFilesIn(srcDir).flatMap((file) => {
    const source = readFileSync(file, 'utf-8')
    const styleStart = source.indexOf('<style')
    if (styleStart === -1) return []
    return [...source.slice(styleStart).matchAll(ruleRe)]
      .filter((match) => {
        const block = match[2] ?? ''
        return /max-height:\s*[0-9]/.test(block) && /overflow(-y)?:\s*(auto|scroll)/.test(block)
      })
      .map((match) => ({ file: file.slice(srcDir.length + 1), selector: match[1] as string }))
  })

  it('finds the stylesheets it means to guard', () => {
    // Without this, a refactor that moved every style into a shared sheet
    // would leave this suite inspecting nothing and passing.
    expect(vueFilesIn(srcDir).length).toBeGreaterThanOrEqual(10)
  })

  it('has a stated reason for every scroll region that remains', () => {
    const unexplained = offenders.filter((o) => !ALLOWED.has(o.selector))
    expect(
      unexplained,
      unexplained.length > 0
        ? `Add a reason to ALLOWED in this file, or drop the cap:\n${unexplained
            .map((o) => `  .${o.selector} (${o.file})`)
            .join('\n')}`
        : '',
    ).toEqual([])
  })

  // The list above is only meaningful if it stays current. An entry whose rule
  // has been deleted is a reason nobody can check, and it would silently
  // pre-approve any future rule that happened to reuse the class name.
  it('does not carry reasons for rules that no longer exist', () => {
    const present = new Set(offenders.map((o) => o.selector))
    expect([...ALLOWED.keys()].filter((selector) => !present.has(selector))).toEqual([])
  })
})
