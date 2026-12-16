import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ScoreSurface, { type ScoreSurfaceProps } from '../ScoreSurface.vue'

const VALID_PROPS: ScoreSurfaceProps = {
  score: 92,
  grade: 'A',
  coverage_pct: 96,
  recall_estimate: 0.91,
  strategy_id: 'step@1',
  is_baseline: false,
  score_interval: null,
}

const COMPONENT_SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../ScoreSurface.vue'),
  'utf-8',
)

describe('ScoreSurface — structural guarantee (AC1)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('declares score, coverage_pct, recall_estimate, strategy_id and is_baseline as required props', () => {
    const required = (ScoreSurface as unknown as { props: Record<string, { required?: boolean }> }).props
    expect(required.score?.required).toBe(true)
    expect(required.coverage_pct?.required).toBe(true)
    expect(required.recall_estimate?.required).toBe(true)
    expect(required.strategy_id?.required).toBe(true)
    expect(required.is_baseline?.required).toBe(true)
  })

  it('renders the full header when every required prop is present', () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    expect(wrapper.find('.score-surface').exists()).toBe(true)
    expect(wrapper.find('.score-surface__score').text()).toBe('92')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('omitting coverage_pct renders no score value and raises a Vue prop warning', () => {
    const incomplete = { ...VALID_PROPS } as Partial<ScoreSurfaceProps>
    delete incomplete.coverage_pct

    const wrapper = mount(ScoreSurface, { props: incomplete as ScoreSurfaceProps })

    expect(wrapper.find('.score-surface__score').exists()).toBe(false)
    expect(wrapper.find('.score-surface').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('92')
    const warned = warnSpy.mock.calls.some(
      (call: unknown[]) =>
        String(call[0]).includes('Missing required prop') && String(call[0]).includes('coverage_pct'),
    )
    expect(warned).toBe(true)
  })

  it('omitting recall_estimate renders no score value and raises a Vue prop warning', () => {
    const incomplete = { ...VALID_PROPS } as Partial<ScoreSurfaceProps>
    delete incomplete.recall_estimate

    const wrapper = mount(ScoreSurface, { props: incomplete as ScoreSurfaceProps })

    expect(wrapper.find('.score-surface__score').exists()).toBe(false)
    expect(wrapper.find('.score-surface').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('92')
    const warned = warnSpy.mock.calls.some(
      (call: unknown[]) =>
        String(call[0]).includes('Missing required prop') && String(call[0]).includes('recall_estimate'),
    )
    expect(warned).toBe(true)
  })

  it('omitting is_baseline still renders the score but raises a Vue prop warning', () => {
    // Unlike coverage_pct/recall_estimate/strategy_id, an absent
    // Boolean-typed prop is cast by Vue to `false` before the component
    // ever sees it — there is no `undefined` to detect at runtime, so
    // is_baseline can only be enforced at the TypeScript/dev-warning layer
    // (see ScoreSurface.vue's isRenderable comment). The score surface
    // still renders; the caller still gets a dev warning.
    const incomplete = { ...VALID_PROPS } as Partial<ScoreSurfaceProps>
    delete incomplete.is_baseline

    const wrapper = mount(ScoreSurface, { props: incomplete as ScoreSurfaceProps })

    expect(wrapper.find('.score-surface').exists()).toBe(true)
    expect(wrapper.find('.score-surface__score').text()).toBe('92')
    const warned = warnSpy.mock.calls.some(
      (call: unknown[]) =>
        String(call[0]).includes('Missing required prop') && String(call[0]).includes('is_baseline'),
    )
    expect(warned).toBe(true)
  })
})

describe('ScoreSurface — one visible header block (AC2)', () => {
  it('renders score, grade, coverage, recall and strategy inside a single header element', () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    const header = wrapper.find('.score-surface__header')
    expect(header.exists()).toBe(true)

    // All five fields live inside that one header block, not scattered
    // across the surface — a QA agent measuring "no scrolling at 1440px"
    // is measuring exactly this: everything sits in one flex row with
    // flex-wrap: nowrap from --breakpoint-lg (1024px) upward, well under
    // 1440px (see the component's <style> for the @media rule).
    expect(header.find('.score-surface__score').exists()).toBe(true)
    expect(header.find('.score-surface__grade').text()).toBe('A')
    expect(header.text()).toContain('96%')
    expect(header.text()).toContain('91%')
    expect(header.find('code').text()).toBe('step@1')
  })

  it('keeps the header on one row at desktop width via flex-wrap: nowrap from the lg breakpoint', () => {
    expect(COMPONENT_SOURCE).toMatch(/@media \(min-width: 1024px\)/)
    expect(COMPONENT_SOURCE).toMatch(/flex-wrap:\s*nowrap/)
  })
})

describe('ScoreSurface — low-confidence disclosure (AC3)', () => {
  it('shows "low-confidence map" when recall_estimate is below the 0.80 floor', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, recall_estimate: 0.79 } })
    expect(wrapper.text()).toContain('low-confidence map')
  })

  it('does not show "low-confidence map" when recall_estimate is at the floor', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, recall_estimate: 0.8 } })
    expect(wrapper.text()).not.toContain('low-confidence map')
  })

  it('does not show "low-confidence map" when recall_estimate is above the floor', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, recall_estimate: 0.91 } })
    expect(wrapper.text()).not.toContain('low-confidence map')
  })

  it('honors a custom recallFloor override', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, recall_estimate: 0.85, recallFloor: 0.9 },
    })
    expect(wrapper.text()).toContain('low-confidence map')
  })
})

// A grade is arithmetic over the capabilities that scored. Rendered bare, it
// reads as a verdict on the product — which is how a run that exercised 17%
// of a product showed a green "A" with nothing beside it saying what the A
// was an A of, inside a card already warning about the map.
describe('ScoreSurface — partial-coverage qualification', () => {
  it('marks the grade as partial coverage and says what it describes', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, coverage_pct: 17 } })
    expect(wrapper.text()).toContain('partial coverage')
    expect(wrapper.text()).toContain('not the product as a whole')
    expect(wrapper.text()).toContain('17%')
  })

  it('does not let an A read as a pass when most of the product went unscored', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, grade: 'A', coverage_pct: 17 } })
    const grade = wrapper.find('.score-surface__grade')
    expect(grade.text()).toBe('A')
    expect(grade.classes()).not.toContain('app-badge--pass')
    expect(grade.classes()).toContain('app-badge--warn')
  })

  it('leaves a well-covered run grade alone', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, coverage_pct: 96 } })
    expect(wrapper.text()).not.toContain('partial coverage')
    expect(wrapper.find('.score-surface__grade').classes()).toContain('app-badge--pass')
  })

  it('treats the 90% boundary as covered, matching the A threshold it borrows', () => {
    expect(mount(ScoreSurface, { props: { ...VALID_PROPS, coverage_pct: 90 } }).text()).not.toContain(
      'partial coverage',
    )
    expect(mount(ScoreSurface, { props: { ...VALID_PROPS, coverage_pct: 89 } }).text()).toContain(
      'partial coverage',
    )
  })

  it('still marks a failing grade as partial rather than pretending the F is complete', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, grade: 'F', coverage_pct: 20 } })
    expect(wrapper.text()).toContain('partial coverage')
    expect(wrapper.find('.score-surface__grade').classes()).toContain('app-badge--fail')
  })

  // Run dd0d91df (example-math, 2026-08-13) is the worst real case so far, and
  // the one worth pinning by value rather than by a synthetic number: product
  // score 98.04 and an A, computed from 12 samples across 2 of 7 dimensions,
  // over 6 tested capabilities out of 73 — and all six were static marketing
  // and legal pages. Coverage 16.44%.
  //
  // Every figure is arithmetically correct. Presented bare they describe an
  // assessment that did not happen. A 98 is the most dangerous score to render
  // unqualified, because it is the one a reader is least likely to interrogate.
  describe('the shape production actually produced', () => {
    const LIVE_RUN = { score: 98.04, grade: 'A' as const, coverage_pct: 16.44 }

    it('refuses to present a 98/A over one sixth of a product as a pass', () => {
      const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, ...LIVE_RUN } })
      const grade = wrapper.find('.score-surface__grade')
      expect(grade.text()).toBe('A')
      expect(grade.classes()).not.toContain('app-badge--pass')
      expect(wrapper.text()).toContain('partial coverage')
      expect(wrapper.text()).toContain('not the product as a whole')
    })

    it('keeps the coverage figure that contradicts the grade on the surface', () => {
      const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, ...LIVE_RUN } })
      expect(wrapper.text()).toContain('16%')
    })

    it("flags the map as low-confidence at that run's real recall", () => {
      const wrapper = mount(ScoreSurface, {
        props: { ...VALID_PROPS, ...LIVE_RUN, recall_estimate: 0.6293, recallFloor: 0.8 },
      })
      expect(wrapper.text()).toContain('low-confidence map')
    })
  })
})

describe('ScoreSurface — Fix list control (AC4)', () => {
  it('is visible in the score header', () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    const fixList = wrapper.find('.score-surface__header .score-surface__fix-list')
    expect(fixList.exists()).toBe(true)
    expect(fixList.text()).toContain('Fix list')
  })

  it('emits exactly one fix-list event per click', async () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    await wrapper.find('.score-surface__fix-list').trigger('click')

    expect(wrapper.emitted('fix-list')).toHaveLength(1)
  })

  it('does not double-emit on repeated single clicks', async () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    await wrapper.find('.score-surface__fix-list').trigger('click')
    await wrapper.find('.score-surface__fix-list').trigger('click')

    expect(wrapper.emitted('fix-list')).toHaveLength(2)
  })
})

describe('ScoreSurface — blocked count is a coverage gap, never a passing/scored count (AC5)', () => {
  it('renders nothing about blocked capabilities when blockedCount is omitted', () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    expect(wrapper.find('.score-surface__gaps').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('blocked')
  })

  it('renders blockedCount only under a "Coverage gaps" label', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, blockedCount: 3 } })
    const gaps = wrapper.find('.score-surface__gaps')
    expect(gaps.exists()).toBe(true)
    expect(gaps.attributes('aria-label')).toBe('Coverage gaps')
    expect(gaps.text()).toContain('Coverage gaps')
    expect(gaps.text()).toContain('3 blocked')
  })

  it('never folds the blocked count into the score, coverage or metrics block', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, blockedCount: 3 } })
    const metrics = wrapper.find('.score-surface__metrics')
    expect(metrics.text()).not.toContain('3')
    expect(wrapper.find('.score-surface__score').text()).toBe('92')
  })

  it('does not render the gaps footer when blockedCount is zero', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, blockedCount: 0 } })
    expect(wrapper.find('.score-surface__gaps').exists()).toBe(false)
  })
})

describe('ScoreSurface — a capability that was never reached is counted apart from a blocked one (ADR 0046)', () => {
  it('renders the not-reached count beside the blocked one, as two figures', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, blockedCount: 3, unreachedCount: 73 },
    })
    const gaps = wrapper.find('.score-surface__gaps')
    expect(gaps.text()).toContain('3 blocked')
    expect(gaps.text()).toContain('73 not reached')
  })

  // The whole point of the status. A capability whose documentation scored is
  // not one that produced nothing, and a reader who is told "76 blocked" will
  // not go looking for the documentation grade sitting beside 73 of them.
  it('never adds the two together', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, blockedCount: 3, unreachedCount: 73 },
    })
    expect(wrapper.find('.score-surface__gaps').text()).not.toContain('76')
  })

  it('shows the gaps footer for unreached capabilities even when nothing was blocked', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, blockedCount: 0, unreachedCount: 73 },
    })
    const gaps = wrapper.find('.score-surface__gaps')
    expect(gaps.exists()).toBe(true)
    expect(gaps.text()).toContain('73 not reached')
    expect(gaps.text()).not.toContain('0 blocked')
  })

  it('says nothing about unreached capabilities when there are none', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, blockedCount: 3, unreachedCount: 0 },
    })
    expect(wrapper.find('.score-surface__gaps').text()).not.toContain('not reached')
  })

  // "Excluded" is this product's word for a capability a person removed.
  it('never describes an unreached capability as excluded', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, unreachedCount: 73 } })
    expect(wrapper.text().toLowerCase()).not.toContain('excluded')
  })
})

describe('ScoreSurface — capability edit counts render on the surface itself (FR-1.6)', () => {
  it('renders nothing about edit counts when none of the three are passed', () => {
    const wrapper = mount(ScoreSurface, { props: VALID_PROPS })
    expect(wrapper.find('.score-surface__edits').exists()).toBe(false)
  })

  it('renders Added/Edited/Removed under a "Capability edits" label when passed', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, addedCount: 4, editedCount: 2, removedCount: 1 },
    })
    const edits = wrapper.find('.score-surface__edits')
    expect(edits.exists()).toBe(true)
    expect(edits.attributes('aria-label')).toBe('Capability edits')
    expect(edits.text()).toContain('Added 4')
    expect(edits.text()).toContain('Edited 2')
    expect(edits.text()).toContain('Removed 1')
  })

  it('renders the row even when only one of the three counts is passed', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, removedCount: 3 } })
    const edits = wrapper.find('.score-surface__edits')
    expect(edits.exists()).toBe(true)
    expect(edits.text()).toContain('Removed 3')
    expect(edits.text()).not.toContain('Added')
    expect(edits.text()).not.toContain('Edited')
  })

  it('renders zero counts explicitly rather than hiding the row (0 added is still information)', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, addedCount: 0, editedCount: 0, removedCount: 0 },
    })
    const edits = wrapper.find('.score-surface__edits')
    expect(edits.exists()).toBe(true)
    expect(edits.text()).toContain('Added 0')
  })

  it('never folds edit counts into the score, coverage or metrics block', () => {
    const wrapper = mount(ScoreSurface, {
      props: { ...VALID_PROPS, addedCount: 4, editedCount: 2, removedCount: 1 },
    })
    expect(wrapper.find('.score-surface__metrics').text()).not.toContain('Added')
  })
})

describe('ScoreSurface — first-run baseline framing (AC7)', () => {
  it('shows the baseline framing sentence on the surface itself when is_baseline is true', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, is_baseline: true } })
    expect(wrapper.text()).toContain('baseline')
    expect(wrapper.text()).toContain('not a verdict')
    expect(wrapper.find('.score-surface__baseline-note').exists()).toBe(true)
  })

  it('does not show the baseline framing when is_baseline is false', () => {
    const wrapper = mount(ScoreSurface, { props: { ...VALID_PROPS, is_baseline: false } })
    expect(wrapper.find('.score-surface__baseline-note').exists()).toBe(false)
    expect(wrapper.find('.score-surface__baseline-badge').exists()).toBe(false)
  })
})

describe('ScoreSurface — design tokens only (AC6)', () => {
  it('contains no hard-coded colour literal in its <style> block', () => {
    const styleMatch = COMPONENT_SOURCE.match(/<style scoped>([\s\S]*)<\/style>/)
    expect(styleMatch).not.toBeNull()
    const style = styleMatch![1]!

    // No hex literals, no rgb()/rgba()/hsl()/hsla() with hand-typed values —
    // every colour must come through a var(--color-*) token.
    expect(style).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(style).not.toMatch(/\b(rgb|rgba|hsl|hsla)\(/)
  })
})

// PRD §6.3: "A score is published as a bare number only if M0 demonstrates
// that it deserves to be one." docs/m0-verdict.md returned NO-GO on
// reproducibility, so it does not. R11 — "score presented as more objective
// than it is" — is what these tests hold the line on.
describe('ScoreSurface — interval, not point estimate (PRD §6.3)', () => {
  const INTERVAL = {
    half_width_points: 5.95,
    measured_spread_points: 11.89,
    basis: 'NFR-9 measured a 11.89-point Product Score spread across 5 repeat runs.',
    grade_range: ['B', 'A'] as const,
  }

  function mountWithInterval(overrides: Partial<ScoreSurfaceProps> = {}) {
    return mount(ScoreSurface, {
      props: {
        ...VALID_PROPS,
        score: 86.67,
        grade: 'B',
        score_interval: { ...INTERVAL, grade_range: [...INTERVAL.grade_range] },
        ...overrides,
      },
    })
  }

  it('renders the half-width beside the score', () => {
    const wrapper = mountWithInterval()
    expect(wrapper.find('.score-surface__interval').text()).toBe('±5.95')
    expect(wrapper.find('.score-surface__score').text()).toBe('87')
  })

  it('says which grades the interval reaches when it crosses a boundary', () => {
    const wrapper = mountWithInterval()
    const badge = wrapper.find('.score-surface__grade-range-badge')
    expect(badge.exists()).toBe(true)
    // Highest first, matching how a reader scans a grade: "could be A down to B".
    expect(badge.text()).toContain('A–B')
  })

  it('does not let an unresolved grade render as a pass', () => {
    // 86.67 is a B and coverage is 96%, so nothing else downgrades this chip.
    // Its own interval reaching into A is the only reason it must not read green:
    // the letter is not something the measurement settles.
    const wrapper = mountWithInterval()
    expect(wrapper.find('.score-surface__grade').classes()).toContain('app-badge--warn')
  })

  it('carries the interval into the accessible label', () => {
    const label = mountWithInterval().find('.score-surface').attributes('aria-label')
    expect(label).toContain('plus or minus 5.95')
    expect(label).toContain('may be any of B, A')
  })

  it('shows no interval, and keeps a pass tone, once the bare number is earned', () => {
    const wrapper = mountWithInterval({ score_interval: null })
    expect(wrapper.find('.score-surface__interval').exists()).toBe(false)
    expect(wrapper.find('.score-surface__grade-range-badge').exists()).toBe(false)
    expect(wrapper.find('.score-surface__grade').classes()).toContain('app-badge--pass')
  })

  it('renders a single-band range as a settled grade', () => {
    const wrapper = mountWithInterval({
      score: 30,
      grade: 'F',
      score_interval: { ...INTERVAL, grade_range: ['F'] },
    })
    expect(wrapper.find('.score-surface__interval').text()).toBe('±5.95')
    expect(wrapper.find('.score-surface__grade-range-badge').exists()).toBe(false)
  })

  it('refuses to render at all when the caller never passed the prop', () => {
    // The structural guarantee of AC1, extended: a caller that bypasses
    // TypeScript and omits score_interval must not get a bare number. `null`
    // is a deliberate statement; `undefined` is a forgotten one.
    const withoutInterval: Record<string, unknown> = { ...VALID_PROPS }
    delete withoutInterval.score_interval
    const wrapper = mount(ScoreSurface, {
      props: withoutInterval as unknown as ScoreSurfaceProps,
    })
    expect(wrapper.find('.score-surface').exists()).toBe(false)
  })
})
