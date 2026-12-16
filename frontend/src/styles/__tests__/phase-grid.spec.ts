import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { PHASE_ORDER } from '../../composables/runActivityLog'
import { BREAKPOINTS } from '../breakpoints'

// Read from disk rather than mounting, for the reason nested-scroll.spec.ts
// gives: vite.config.ts sets `test.css: false`, so a scoped <style> block is
// never applied in jsdom and nothing mounted can observe how the phase list
// wraps. Only its source can. Resolved from process.cwd() (vitest's root)
// rather than `new URL(..., import.meta.url)`, which Vite rewrites against the
// dev-server origin in this position.
const source = readFileSync(resolve(process.cwd(), 'src/pages/LiveRunPage.vue'), 'utf-8')

// The top-level rule is flush against the newline; the responsive overrides are
// indented inside their @media block. That indentation is what separates them.
const BASE_RULE = /\n\.live-run__phases \{([^}]*)\}/
const MEDIA_RULE = /@media \(min-width: (\d+)px\) \{\s*\.live-run__phases \{([^}]*)\}/g

/** Track count for the `grid-template-columns` values this file uses. */
function columnCount(declaration: string): number {
  const repeat = declaration.match(/repeat\(\s*(\d+)\s*,/)
  if (repeat) return Number(repeat[1])
  return declaration.trim().split(/\s+/).length
}

function gridTemplate(block: string): string {
  const match = block.match(/grid-template-columns:\s*([^;]+);/)
  expect(match, `no grid-template-columns in block: ${block}`).not.toBeNull()
  return match![1] as string
}

describe('the run phase list never orphans a phase', () => {
  const base = source.match(BASE_RULE)
  const media = [...source.matchAll(MEDIA_RULE)]

  // Without this the regexes could quietly stop matching after a refactor and
  // every assertion below would pass over an empty set.
  it('finds the rule it means to guard, at every width', () => {
    expect(base).not.toBeNull()
    expect(media.length).toBeGreaterThanOrEqual(1)
  })

  it('lays the phases out on a grid, not a wrapping flex row', () => {
    // flex-wrap breaks wherever it runs out of room and sizes each chip to its
    // own content, which is what produced both the ragged column at 390px and
    // the stranded last chip. Equal-width grid tracks are the fix; asserting
    // the mechanism keeps a well-meaning revert from silently undoing it.
    expect(base![1]).toMatch(/display:\s*grid/)
    expect(base![1]).not.toMatch(/flex-wrap/)
  })

  // The actual invariant. Six phases across 1, 2 or 3 columns fills every row;
  // across 4 or 5 it leaves a short last row with one or two chips adrift in
  // it. Adding a seventh phase breaks 2 and 3 at once, and this is the thing
  // that says so — at that point pick counts that divide the new total, or
  // accept the ragged row deliberately and change this test.
  it('uses column counts that divide the number of phases exactly', () => {
    const counts = [columnCount(gridTemplate(base![1] as string))].concat(
      media.map((m) => columnCount(gridTemplate(m[2] as string))),
    )
    const orphaning = counts.filter((n) => PHASE_ORDER.length % n !== 0)
    expect(
      orphaning,
      orphaning.length > 0
        ? `${PHASE_ORDER.length} phases do not divide evenly into ${orphaning.join(', ')} columns, ` +
            'so the last row would be short. Pick counts that divide the phase count.'
        : '',
    ).toEqual([])
  })

  it('never shows more columns than there are phases', () => {
    for (const m of media) {
      expect(columnCount(gridTemplate(m[2] as string))).toBeLessThanOrEqual(PHASE_ORDER.length)
    }
  })

  // README-design.md § Breakpoints: screens consume the shared scale rather
  // than inventing their own numbers, so the app collapses at the same widths
  // everywhere. CSS can't read a custom property inside @media, so the literal
  // is hand-duplicated here and this is its drift guard.
  it('breaks at widths from the shared BREAKPOINTS scale', () => {
    const scale = Object.values(BREAKPOINTS) as number[]
    for (const m of media) {
      expect(scale, `${m[1]}px is not a named breakpoint`).toContain(Number(m[1]))
    }
  })

  it('widens monotonically — more room never means fewer columns', () => {
    const ordered = media
      .map((m) => ({ width: Number(m[1]), columns: columnCount(gridTemplate(m[2] as string)) }))
      .sort((a, b) => a.width - b.width)
    let previous = columnCount(gridTemplate(base![1] as string))
    for (const step of ordered) {
      expect(step.columns, `columns drop at ${step.width}px`).toBeGreaterThanOrEqual(previous)
      previous = step.columns
    }
  })
})
