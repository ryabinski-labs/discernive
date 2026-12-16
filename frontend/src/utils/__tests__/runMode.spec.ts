import { describe, expect, it } from 'vitest'

import { isValidRunMode, scoreIsWithheld, SCORE_WITHHELD_REASON } from '../runMode'

// score-integrity-run-mode (FR-6.6) — the single gate ReportPage.vue and
// DashboardPage.vue both apply to every score-bearing element they render.
describe('isValidRunMode', () => {
  it.each([
    ['live', true],
    ['replay', true],
    [undefined, false],
    [null, false],
    ['', false],
    ['simulated', false],
    ['Live', false], // case-sensitive — the backend only ever emits lowercase
  ] as const)('isValidRunMode(%p) -> %p', (input, expected) => {
    expect(isValidRunMode(input)).toBe(expected)
  })
})

describe('SCORE_WITHHELD_REASON', () => {
  it('names both the cause (missing/unrecognised run mode) and what is withheld', () => {
    expect(SCORE_WITHHELD_REASON).toContain('run mode')
    expect(SCORE_WITHHELD_REASON.toLowerCase()).toContain('score')
    expect(SCORE_WITHHELD_REASON.toLowerCase()).toContain('coverage')
    expect(SCORE_WITHHELD_REASON.toLowerCase()).toContain('recall')
  })
})

describe('scoreIsWithheld — two routes to the same rule', () => {
  it('withholds when the run mode is unrecognised, whatever the score', () => {
    expect(scoreIsWithheld(undefined, 100)).toBe(true)
    expect(scoreIsWithheld('', 100)).toBe(true)
    expect(scoreIsWithheld('mystery', 100)).toBe(true)
  })

  it('withholds when the backend withheld the score, on a valid run mode', () => {
    // ADR 0030: no capability scored, so there is no score. Before that a zero
    // denominator published `0 · F` — a verdict about a product, from a run
    // that never reached it.
    expect(scoreIsWithheld('live', null)).toBe(true)
    expect(scoreIsWithheld('replay', undefined)).toBe(true)
  })

  it('renders a real zero — a measured failure is not an absent measurement', () => {
    expect(scoreIsWithheld('live', 0)).toBe(false)
  })

  it('renders a normal score', () => {
    expect(scoreIsWithheld('live', 87.5)).toBe(false)
    expect(scoreIsWithheld('replay', 100)).toBe(false)
  })
})
