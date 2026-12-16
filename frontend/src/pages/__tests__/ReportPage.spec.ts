import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import ReportPage from '../ReportPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

// Mirrors backend/internal/scoring.Report (see types.go and its golden
// fixtures under backend/internal/scoring/testdata) — every field
// ReportPage.vue's hand-typed ReportResponse declares, so a test that wants
// to omit one (AC1) does so explicitly via `overrides` rather than the
// fixture never having carried it.
function report(overrides: Record<string, unknown> = {}) {
  return {
    scoring_strategy: 'step@1',
    product_score: 82,
    product_grade: 'B',
    coverage_percent: 91,
    recall_estimate_percent: 62,
    recall_floor_percent: 80,
    is_baseline: false,
    capabilities: [
      {
        capability_key: 'api:/checkout:apply-promo',
        name: 'Apply promo code at checkout',
        criticality: 'high',
        status: 'tested',
        score: 88,
        grade: 'B',
        dimensions: [
          {
            dimension: 'functional',
            score: 4,
            confidence: 'tested',
            effective_weight: 0.3,
            rationale: 'evaluated against acceptance criteria',
            finding_count: 1,
          },
        ],
      },
      {
        capability_key: 'web:login:sign-in',
        name: 'Sign in',
        criticality: 'critical',
        status: 'partial',
        score: 70,
        grade: 'C',
        dimensions: [
          {
            dimension: 'reliability',
            score: 3,
            confidence: 'partial',
            effective_weight: 0.1,
            rationale: 'evaluated against acceptance criteria',
            finding_count: 2,
          },
        ],
      },
      {
        capability_key: 'api:/webhooks:stripe',
        name: 'Stripe webhook handler',
        criticality: 'medium',
        status: 'blocked',
        dimensions: [],
      },
    ],
    coverage_gaps: [
      {
        capability_key: 'api:/webhooks:stripe',
        name: 'Stripe webhook handler',
        criticality: 'medium',
        status: 'blocked',
        reason: 'Sandbox credentials were unavailable this run.',
      },
      {
        capability_key: 'cli:export:legacy',
        name: 'Legacy export command',
        criticality: 'low',
        status: 'excluded',
        reason: 'Removed: superseded by export v2.',
      },
    ],
    // Only two dimensions have samples — exactly the shape a real run
    // produces, and the shape the page used to render as if it were the
    // whole picture. `weights` always carries all seven.
    dimension_rollups: [
      { dimension: 'functional', score: 84, grade: 'B', sample_size: 1 },
      { dimension: 'reliability', score: 70, grade: 'C', sample_size: 1 },
    ],
    weights: [
      { dimension: 'functional', weight: 0.3 },
      { dimension: 'reliability', weight: 0.1 },
      { dimension: 'usability', weight: 0.15 },
      { dimension: 'documentation', weight: 0.15 },
      { dimension: 'visual', weight: 0.1 },
      { dimension: 'performance', weight: 0.1 },
      { dimension: 'security', weight: 0.1 },
    ],
    weights_are_default: true,
    score_integrity: {
      coverage_percent: 91,
      recall_estimate_percent: 62,
      recall_floor_percent: 80,
      low_confidence_map: true,
      comprehension_misses: [],
      coverage_gaps: [
        {
          capability_key: 'api:/webhooks:stripe',
          name: 'Stripe webhook handler',
          criticality: 'medium',
          status: 'blocked',
          reason: 'Sandbox credentials were unavailable this run.',
        },
        {
          capability_key: 'cli:export:legacy',
          name: 'Legacy export command',
          criticality: 'low',
          status: 'excluded',
          reason: 'Removed: superseded by export v2.',
        },
      ],
      capability_edits: {
        added: 1,
        edited: 1,
        removed: 1,
        detail: [
          { capability_key: 'cli:export:legacy', provenance: 'user_removed', actor: 'operator@example.com' },
        ],
      },
      skills_bundle_version: '2024.1.0',
      scoring_strategy_id: 'step@1',
      runner_version: 'runner@1.0.0',
      model_version: 'claude-x',
      run_mode: 'live',
      budget: { max_usd: 50, spent_usd: 42.5, status: 'degraded' },
    },
    // FR-6.5. Mirrors backend/internal/scoring/methodology.go — the backend
    // guarantees all seven dimensions are accounted for across the two lists
    // (Methodology.MarshalJSON refuses to serialise otherwise), so the
    // fixture does too.
    methodology: {
      dimensions_evaluated: [
        { dimension: 'functional', label: 'D1 · Functional correctness', weight_percent: 30, sample_size: 1 },
        {
          dimension: 'reliability',
          label: 'D2 · Reliability & error handling',
          weight_percent: 10,
          sample_size: 1,
        },
      ],
      dimensions_not_evaluated: [
        { dimension: 'usability', label: 'D3 · Usability', weight_percent: 15, sample_size: 0 },
        { dimension: 'documentation', label: 'D4 · Documentation', weight_percent: 15, sample_size: 0 },
        { dimension: 'visual', label: 'D5 · Visual quality', weight_percent: 10, sample_size: 0 },
        { dimension: 'performance', label: 'D6 · Performance', weight_percent: 10, sample_size: 0 },
        { dimension: 'security', label: 'D7 · Security', weight_percent: 10, sample_size: 0 },
      ],
      unevaluated_weight_percent: 60,
      coverage: {
        percent: 91,
        numerator: 2,
        denominator: 3,
        numerator_label:
          'capabilities with at least one dimension result backed by something the run observed',
        denominator_label:
          'capabilities in the map that were in scope for scoring, including those the run could not reach',
      },
      recall: {
        percent: 62,
        numerator: 5,
        denominator: 8,
        numerator_label:
          'entry points found by independent enumeration that the Capability Map also contained',
        denominator_label:
          'entry points found by independent enumeration, whether or not the map contained them',
      },
      finding_provenance: [
        { source: 'reproduced', basis: 'reproduced', count: 2, scored_into: true },
        { source: 'simulated_persona', basis: 'simulated', count: 1, scored_into: true },
      ],
      limitations: [
        {
          id: 'score_interval',
          title: 'The score carries measured run-to-run variance',
          detail: 'The Product Score is published as an interval of ±5.95 points, not a bare number.',
        },
        {
          id: 'dimensions_not_evaluated',
          title: '5 of 7 dimensions were not evaluated',
          detail: 'They are named individually above and carry 60% of the weighting.',
        },
      ],
    },
    ...overrides,
  }
}

async function mountReport(runId = 'run-1') {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push(`/runs/${runId}/report`)
  await router.isReady()
  const wrapper = mount(ReportPage, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

describe('ReportPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('fetches GET /runs/{id}/report and renders the score only through ScoreSurface', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport('run-42')

    const getCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/runs/run-42/report'))
    expect(getCall).toBeDefined()

    const scoreSurface = wrapper.find('.score-surface')
    expect(scoreSurface.exists()).toBe(true)
    expect(scoreSurface.text()).toContain('82')
    // recall_estimate_percent/recall_floor_percent (0-100) are divided by
    // 100 at this boundary — ScoreSurface's contract is a 0-1 fraction.
    expect(scoreSurface.text()).toContain('62%')
    expect(scoreSurface.text()).toContain('91%')
  })

  // FR-8.1 — a Quick pass over the critical capabilities and a full assessment
  // produce the same shape of report. Without this row a reader cannot tell
  // them apart, and assuming the second about the first overstates coverage.
  describe('scope disclosure', () => {
    function withScope(effective_config: Record<string, unknown> | undefined) {
      const base = report()
      return {
        ...base,
        score_integrity: { ...(base.score_integrity as Record<string, unknown>), effective_config },
      }
    }

    it('names the preset and how much of the map it left untested', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          withScope({
            scope_preset: 'quick',
            max_turns: 120,
            timebox_minutes: 20,
            capabilities_mapped: 67,
            capabilities_selected: 4,
            capabilities_out_of_scope: 63,
            selected_criticality: 'critical',
          }),
        ),
      )
      const { wrapper } = await mountReport()

      const integrity = wrapper.find('.report__integrity')
      expect(integrity.text()).toContain('quick')
      expect(integrity.text()).toContain('4 of 67')
      expect(integrity.text()).toContain('63 were out of scope')
      // The ceilings the run enforced, not whatever the project holds now.
      expect(integrity.text()).toContain('120 turns')
      expect(integrity.text()).toContain('20 min timebox')
    })

    it('says plainly that a full run left nothing out', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          withScope({
            scope_preset: 'standard',
            capabilities_mapped: 12,
            capabilities_selected: 12,
            capabilities_out_of_scope: 0,
          }),
        ),
      )
      const { wrapper } = await mountReport()

      const integrity = wrapper.find('.report__integrity')
      expect(integrity.text()).toContain('all 12 mapped')
      expect(integrity.text()).not.toContain('out of scope')
    })

    it('shows no scope row at all for a run recorded before the field existed', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, withScope(undefined)))
      const { wrapper } = await mountReport()

      // "Not recorded" is a fact. Rendering "0 of 0 capabilities" for it
      // would be a false one, on a report about a run that may well have
      // assessed the whole product.
      const rows = wrapper.findAll('.report__integrity-fact')
      expect(rows.some((row) => row.text().includes('Scope'))).toBe(false)
      expect(wrapper.find('.report__integrity').text()).not.toContain('0 of 0')
    })
  })

  it('shows an ErrorBanner with retry when the report fails to load, and retry re-fetches', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(404, { error: { message: 'Run not found.' } }))
      .mockResolvedValueOnce(jsonResponse(200, report()))
      // A successful report load also fires two best-effort follow-ups: GET
      // /runs/{id}/findings for the score surface's one-click "Top finding"
      // link (ReportPage.vue's loadTopFinding) and GET /runs/{id}/evidence
      // for the Score integrity block's captured-evidence list — see their
      // own dedicated coverage below.
      .mockResolvedValueOnce(jsonResponse(200, { findings: [] }))
      .mockResolvedValueOnce(jsonResponse(200, { evidence: [] }))
    const { wrapper } = await mountReport()

    const banner = wrapper.find('.error-banner')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('Run not found.')

    await wrapper.find('.error-banner__retry').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(wrapper.find('.score-surface').exists()).toBe(true)
  })

  // A withheld assessment and a broken request are opposite claims about the
  // system, and the Report screen used to make the wrong one. A completed
  // production run that mapped 67 capabilities and exercised none of them
  // rendered "Report failed to load" over a Retry button that could never
  // succeed, explained by a raw internal string. The refusal to score is the
  // product working; it must not be dressed as a fault.
  describe('a run the platform declined to score', () => {
    const withheldBody = {
      error: {
        code: 'conflict',
        message:
          'reports: BuildReport: assessment unavailable because this run produced no tested capability: conflict',
        details: { reason: 'no_tested_capability', capabilities_mapped: 67, dimensions_recorded: 2 },
      },
    }

    it('explains that no score was produced instead of reporting a load failure', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(409, withheldBody))
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).toContain('No score for this run')
      expect(wrapper.text()).not.toContain('Report failed to load')
      expect(wrapper.find('.error-banner').exists()).toBe(false)
    })

    it('offers no retry control, because there is nothing to retry', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(409, withheldBody))
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.find('.error-banner__retry').exists()).toBe(false)
    })

    it('never shows the caller an internal error string', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(409, withheldBody))
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).not.toContain('BuildReport')
      expect(wrapper.text()).not.toContain('conflict')
    })

    it('reports how many capabilities were mapped but left untested', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(409, withheldBody))
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).toContain('67')
    })

    function withheldBodyWithReason(details: Record<string, unknown>) {
      return { error: { ...withheldBody.error, details: { ...withheldBody.error.details, ...details } } }
    }

    // "No score" is true of a policy-blocked run and of a crashed one alike,
    // and only one of them is something the operator can act on.
    it('names the production policy, and what to do about it, as the reason', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          409,
          withheldBodyWithReason({
            blocked_reason_code: 'production_policy',
            blocked_reason_detail:
              'dynamic capability testing is disabled for production targets; only non-destructive readiness and recall inspection are authorized.',
          }),
        ),
      )
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).toContain('production environment')
      expect(wrapper.text()).toContain('non-production deployment')
    })

    it('distinguishes a platform fault from a deliberate refusal', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(409, withheldBodyWithReason({ blocked_reason_code: 'testing_phase_failed' })),
      )
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).toContain('platform fault')
      expect(wrapper.text()).not.toContain('production environment')
    })

    it('falls back to the operator-authored detail for a code it has no copy for', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          409,
          withheldBodyWithReason({
            blocked_reason_code: 'some_future_reason',
            blocked_reason_detail: 'the sandbox reaper removed the target mid-run',
          }),
        ),
      )
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).toContain('the sandbox reaper removed the target mid-run')
    })

    it('says nothing extra when the backend sent no reason at all', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(409, withheldBody))
      const { wrapper } = await mountReport('run-withheld')

      expect(wrapper.text()).toContain('No score for this run')
      expect(wrapper.find('.report__withheld-reason').exists()).toBe(false)
    })

    // A 409 that is not the withheld case is still a genuine failure — for
    // example, asking for the report of a run that has not finished.
    it('still shows the error banner for a conflict that is not a withheld assessment', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(409, { error: { code: 'conflict', message: 'assessment is not completed' } }),
      )
      const { wrapper } = await mountReport('run-running')

      expect(wrapper.find('.error-banner').exists()).toBe(true)
      expect(wrapper.text()).toContain('Report failed to load')
    })
  })

  // --- AC1's report -> findings leg ---
  it("navigates to this run's findings when ScoreSurface's Fix list control is clicked", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper, router } = await mountReport('run-77')
    const pushSpy = vi.spyOn(router, 'push')

    const fixListButton = wrapper.findAll('button').find((b) => b.text().includes('Fix list'))
    expect(fixListButton).toBeDefined()
    await fixListButton!.trigger('click')
    // router.push()'s own returned promise only resolves once the
    // destination's (lazy-loaded) route component has actually finished
    // resolving — a couple of bare setTimeout(0) ticks isn't long enough
    // for that dynamic import to settle, so await the real navigation
    // promise directly rather than guessing at a tick count.
    await pushSpy.mock.results[0]!.value
    await flushPromises()

    expect(pushSpy).toHaveBeenCalledWith({ name: 'findings-list', params: { runId: 'run-77' } })
    expect(router.currentRoute.value.name).toBe('findings-list')
    expect(router.currentRoute.value.params.runId).toBe('run-77')
  })

  // Reachability requirement: a finding must be reachable in exactly one
  // click directly from the score surface — distinct from the Fix list leg
  // above, which is one click to the findings LIST, not to a finding.
  it('reaches finding detail in exactly one click directly from the score surface (Top finding)', async () => {
    const topFinding = {
      id: 'finding-1',
      capability_key: 'web:login:sign-in',
      dimension: 'functional',
      severity: 'critical',
      title: 'Login accepts an empty password',
      user_impact: 'Any account can be taken over.',
      location: { file: 'internal/web/auth.go', line: 42 },
      expected_behavior: 'Empty passwords are rejected.',
      observed_behavior: 'Empty passwords are accepted.',
      evidence: [{ kind: 'api_response', description: 'POST /login 200', location: 'evidence.txt' }],
      recommendation: 'Reject empty passwords in internal/web/auth.go.',
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/findings')) return jsonResponse(200, { findings: [topFinding] })
      return jsonResponse(200, report())
    })
    const { wrapper, router } = await mountReport('run-99')
    const pushSpy = vi.spyOn(router, 'push')

    const topFindingCard = wrapper.find('.report__top-finding')
    expect(topFindingCard.exists()).toBe(true)
    expect(topFindingCard.text()).toContain('Login accepts an empty password')
    expect(topFindingCard.text()).toContain('Critical')

    await topFindingCard.trigger('click')
    await pushSpy.mock.results[0]!.value
    await flushPromises()

    expect(pushSpy).toHaveBeenCalledWith({
      name: 'finding-detail',
      params: { findingId: 'finding-1' },
      query: { run_id: 'run-99' },
    })
    expect(router.currentRoute.value.name).toBe('finding-detail')
    expect(router.currentRoute.value.params.findingId).toBe('finding-1')
  })

  it('omits the Top finding link when this run has no findings', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/findings')) return jsonResponse(200, { findings: [] })
      return jsonResponse(200, report())
    })
    const { wrapper } = await mountReport('run-100')

    expect(wrapper.find('.report__top-finding').exists()).toBe(false)
  })

  // --- AC5, second hop: capability -> findings, filtered ---
  it('navigates to findings filtered by capability_id when a capability row is clicked', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper, router } = await mountReport('run-5')
    const pushSpy = vi.spyOn(router, 'push')

    const row = wrapper.findAll('.app-table__row:not(.app-table__row--head)')[0]
    expect(row).toBeDefined()
    await row!.trigger('click')
    await pushSpy.mock.results[0]!.value
    await flushPromises()

    expect(pushSpy).toHaveBeenCalledWith({
      name: 'findings-list',
      params: { runId: 'run-5' },
      query: { capability_id: 'api:/checkout:apply-promo' },
    })
  })

  // --- AC1: the score cannot render when coverage or recall is missing -----
  describe('AC1 — the score cannot render without coverage or recall', () => {
    it('renders no ScoreSurface when coverage_percent is missing from the payload', async () => {
      const payload = report() as Record<string, unknown>
      delete payload.coverage_percent
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.score-surface').exists()).toBe(false)
      // The rest of the page still renders off the fields that are present
      // — a missing score doesn't have to take the whole page down with it.
      expect(wrapper.find('.report__integrity').exists()).toBe(true)
    })

    it('renders no ScoreSurface when recall_estimate_percent is missing from the payload', async () => {
      const payload = report() as Record<string, unknown>
      delete payload.recall_estimate_percent
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.score-surface').exists()).toBe(false)
    })

    // score-integrity-run-mode (FR-6.6): run_mode joins coverage/recall as a
    // field the score cannot render without — "a product this strict about
    // never showing a score without coverage and recall must not show one
    // without saying whether a model ran" (backend/internal/scoring/types.go
    // ScoreIntegrity.MarshalJSON's own doc comment).
    it('renders no ScoreSurface when score_integrity.run_mode is missing from the payload', async () => {
      const payload = report() as Record<string, unknown>
      const integrity = { ...(payload.score_integrity as Record<string, unknown>) }
      delete integrity.run_mode
      payload.score_integrity = integrity
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.score-surface').exists()).toBe(false)
      // The rest of the page, Score Integrity block included, still renders.
      expect(wrapper.find('.report__integrity').exists()).toBe(true)
    })

    it('renders no ScoreSurface when score_integrity.run_mode is outside live/replay', async () => {
      const payload = report({
        score_integrity: { ...report().score_integrity, run_mode: 'simulated' },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.score-surface').exists()).toBe(false)
    })

    // --- every other score-bearing element on the page shares the same gate ---
    it('withholds the dimension rollup score and grade badge, and states why in Score Integrity, when run_mode is missing/garbage', async () => {
      const payload = report({
        score_integrity: { ...report().score_integrity, run_mode: 'simulated' },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      // Only the measured cards carry a score to withhold; the unmeasured
      // ones have no number in the first place and say so.
      const cards = wrapper
        .findAll('.report__dimension-card')
        .filter((card) => !card.classes().includes('report__dimension-card--unmeasured'))
      expect(cards.length).toBeGreaterThan(0)
      for (const card of cards) {
        expect(card.find('.app-badge').exists()).toBe(false)
        const score = card.find('.report__dimension-score')
        expect(score.text()).toBe('Withheld')
        expect(score.classes()).toContain('report__dimension-score--withheld')
      }

      // The Score Integrity block states why, rather than the page just
      // going quiet where the score used to be.
      const notice = wrapper.find('.score-withheld-notice')
      expect(notice.exists()).toBe(true)
      expect(notice.text()).toContain('Score withheld')
      expect(wrapper.find('.report__integrity').exists()).toBe(true)
    })

    it('withholds the per-capability score+grade cell when run_mode is missing/garbage', async () => {
      const payload = report({
        score_integrity: { ...report().score_integrity, run_mode: 'simulated' },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      const capabilitiesSection = wrapper.find('.report__capabilities')
      // Fixture's real scores render as "{score} · {grade}" (e.g. "88 · B") —
      // that pattern must not appear anywhere in the table when withheld.
      expect(capabilitiesSection.text()).not.toContain('· B')
      expect(capabilitiesSection.text()).not.toContain('· C')
    })
  })

  // --- AC2 (valid run): dimension rollups and per-capability scores render,
  // exactly as they do today, alongside a fully-populated ScoreSurface -----
  it('renders dimension rollup scores/grades and per-capability score cells for a valid run_mode, alongside Coverage/Recall/Strategy on ScoreSurface', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, report({ score_integrity: { ...report().score_integrity, run_mode: 'live' } })),
    )
    const { wrapper } = await mountReport()

    const scoreSurface = wrapper.find('.score-surface')
    expect(scoreSurface.exists()).toBe(true)
    expect(scoreSurface.text()).toContain('91%') // coverage
    expect(scoreSurface.text()).toContain('62%') // recall
    expect(scoreSurface.text()).toContain('step@1') // strategy id

    // All seven dimensions render, not just the two with samples.
    const cards = wrapper.findAll('.report__dimension-card')
    expect(cards.length).toBe(7)
    const measured = cards.filter((c) => !c.classes().includes('report__dimension-card--unmeasured'))
    expect(measured.length).toBe(2)
    expect(measured.some((c) => c.find('.report__dimension-score').text() === '84')).toBe(true)
    expect(measured.every((c) => c.find('.app-badge').exists())).toBe(true)

    const capabilitiesSection = wrapper.find('.report__capabilities')
    expect(capabilitiesSection.text()).toContain('88 · B')
    expect(capabilitiesSection.text()).toContain('70 · C')
  })

  // --- UX-3: D1/D2 dimension rollups drill into findings, filtered --------
  describe('dimension rollup drill-down', () => {
    it('navigates to findings filtered by ?dimension= when a dimension rollup card is clicked', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
      const { wrapper, router } = await mountReport('run-9')
      const pushSpy = vi.spyOn(router, 'push')

      const cards = wrapper.findAll('.report__dimension-card')
      expect(cards.length).toBe(7)
      await cards[0]!.trigger('click')
      await pushSpy.mock.results[0]!.value
      await flushPromises()

      expect(pushSpy).toHaveBeenCalledWith({
        name: 'findings-list',
        params: { runId: 'run-9' },
        query: { dimension: 'functional' },
      })
      expect(router.currentRoute.value.name).toBe('findings-list')
      expect(router.currentRoute.value.query.dimension).toBe('functional')
    })

    // A dimension with no rollup has no findings behind it, so offering it as
    // a drill-down would send the reader to an empty list and imply the
    // dimension was looked at.
    it('does not offer a drill-down on a dimension that was never measured', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
      const { wrapper, router } = await mountReport('run-9')
      const pushSpy = vi.spyOn(router, 'push')

      const unmeasured = wrapper
        .findAll('.report__dimension-card')
        .filter((c) => c.classes().includes('report__dimension-card--unmeasured'))
      expect(unmeasured.length).toBe(5)
      await unmeasured[0]!.trigger('click')
      await flushPromises()

      expect(pushSpy).not.toHaveBeenCalled()
    })
  })

  // --- Absence must not render as completeness ------------------------------
  //
  // The report used to render only the dimensions that had samples, so a run
  // measuring 2 of 7 produced a page reading "Functional B, Reliability C" —
  // which looks like a finished assessment. Security in particular was
  // omitted silently, on a product being sold an assessment.
  describe('unmeasured dimensions', () => {
    it('names every dimension it did not measure, including security, rather than omitting it', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
      const { wrapper } = await mountReport()

      const section = wrapper.find('.report__dimensions')
      for (const label of ['Usability', 'Documentation', 'Visual quality', 'Performance', 'Security']) {
        expect(section.text()).toContain(label)
      }
      const unmeasuredCards = wrapper
        .findAll('.report__dimension-card')
        .filter((c) => c.classes().includes('report__dimension-card--unmeasured'))
      expect(unmeasuredCards).toHaveLength(5)
      for (const card of unmeasuredCards) {
        expect(card.text()).toContain('Not measured')
      }
    })

    it('states how much of the weighting went unmeasured, so the omission has a size', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
      const { wrapper } = await mountReport()

      const summary = wrapper.find('.report__dimensions-summary')
      expect(summary.exists()).toBe(true)
      // usability .15 + documentation .15 + visual .10 + performance .10 +
      // security .10 = 60% of the profile the score is defined against.
      expect(summary.text()).toContain('60%')
      expect(summary.text()).toContain('2 of 7')
    })

    it('shows each unmeasured dimension its own weight', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
      const { wrapper } = await mountReport()

      const security = wrapper
        .findAll('.report__dimension-card')
        // Code first, name after — the one label shape shared with the
        // findings list and the finding detail (src/utils/dimensions.ts).
        .find((c) => c.text().includes('D7 · Security'))
      expect(security).toBeDefined()
      expect(security!.text()).toContain('Not measured')
      expect(security!.text()).toContain('10% of the weighting')
    })

    it('falls back to all seven dimensions when the payload predates the weights field', async () => {
      const payload = report()
      delete (payload as { weights?: unknown }).weights
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      expect(wrapper.findAll('.report__dimension-card').length).toBe(7)
      // No weights means no honest percentage to quote, so none is invented.
      expect(wrapper.find('.report__dimensions-summary').exists()).toBe(false)
    })

    it('shows no unmeasured-weight summary when every dimension was measured', async () => {
      const full = report({
        dimension_rollups: [
          { dimension: 'functional', score: 84, grade: 'B', sample_size: 1 },
          { dimension: 'reliability', score: 70, grade: 'C', sample_size: 1 },
          { dimension: 'usability', score: 80, grade: 'B', sample_size: 1 },
          { dimension: 'documentation', score: 80, grade: 'B', sample_size: 1 },
          { dimension: 'visual', score: 80, grade: 'B', sample_size: 1 },
          { dimension: 'performance', score: 80, grade: 'B', sample_size: 1 },
          { dimension: 'security', score: 80, grade: 'B', sample_size: 1 },
        ],
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, full))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.report__dimensions-summary').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('Not measured')
    })
  })

  // --- Run mode renders on the Score Integrity block (score-integrity-run-mode, FR-6.6) ---
  describe('Score Integrity block — run mode', () => {
    it('reads "Live" in a token-coloured badge for a live run', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(200, report({ score_integrity: { ...report().score_integrity, run_mode: 'live' } })),
      )
      const { wrapper } = await mountReport()

      const facts = wrapper.findAll('.report__integrity-fact')
      const runModeFact = facts.find((f) => f.find('dt').text() === 'Run mode')
      expect(runModeFact).toBeDefined()
      const badge = runModeFact!.find('.app-badge')
      expect(badge.exists()).toBe(true)
      expect(badge.text()).toBe('Live')
      expect(badge.classes()).toContain('app-badge--neutral')
    })

    it('reads "Replay" in an accent-toned badge, distinct from the neutral facts around it', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(200, report({ score_integrity: { ...report().score_integrity, run_mode: 'replay' } })),
      )
      const { wrapper } = await mountReport()

      const facts = wrapper.findAll('.report__integrity-fact')
      const runModeFact = facts.find((f) => f.find('dt').text() === 'Run mode')
      expect(runModeFact).toBeDefined()
      const badge = runModeFact!.find('.app-badge')
      expect(badge.exists()).toBe(true)
      expect(badge.text()).toBe('Replay')
      // Distinct from the neutral tone Live uses, and rendered as an
      // AppBadge rather than the plain <code> text the Skills
      // bundle/Scoring strategy facts use for their values.
      expect(badge.classes()).toContain('app-badge--accent')
      expect(badge.classes()).not.toContain('app-badge--neutral')

      const skillsBundleFact = facts.find((f) => f.find('dt').text() === 'Skills bundle')
      expect(skillsBundleFact!.find('.app-badge').exists()).toBe(false)
    })

    it('falls back to an explicit "Unknown" neutral badge for an unrecognised run_mode, never a blank field', async () => {
      const payload = report({
        score_integrity: { ...report().score_integrity, run_mode: 'simulated' },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      const facts = wrapper.findAll('.report__integrity-fact')
      const runModeFact = facts.find((f) => f.find('dt').text() === 'Run mode')
      expect(runModeFact).toBeDefined()
      expect(runModeFact!.find('.app-badge').text()).toBe('Unknown')
    })
  })

  // --- AC2: low-confidence map ------------------------------------------
  it("reads 'low-confidence map' in the header when recall is below 80%", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, report({ recall_estimate_percent: 62 })),
    )
    const { wrapper } = await mountReport()

    expect(wrapper.find('.score-surface').text()).toContain('low-confidence map')
  })

  // --- AC3: Score Integrity block -----------------------------------------
  it('renders the Score Integrity block with bundle version, strategy id, edit counts+detail, budget and blocked reasons', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport()

    const integrity = wrapper.find('.report__integrity')
    expect(integrity.exists()).toBe(true)
    expect(integrity.text()).toContain('Live')
    expect(integrity.text()).toContain('2024.1.0')
    expect(integrity.text()).toContain('step@1')
    expect(integrity.text()).toContain('Added 1')
    expect(integrity.text()).toContain('Edited 1')
    expect(integrity.text()).toContain('Removed 1')
    expect(integrity.text()).toContain('cli:export:legacy')
    expect(integrity.text()).toContain('Budget degraded')
    expect(integrity.text()).toContain('42.50')
    expect(integrity.text()).toContain('50.00')
    // Blocked capability, named with its reason.
    expect(integrity.text()).toContain('api:/webhooks:stripe')
    expect(integrity.text()).toContain('Sandbox credentials were unavailable this run.')
    expect(integrity.text()).toContain('Blocked')
  })

  // --- FR-1.6: edit counts render on the score surface itself ------------
  it('renders capability edit counts on the ScoreSurface, not only in the Score Integrity card', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport()

    const edits = wrapper.find('.score-surface__edits')
    expect(edits.exists()).toBe(true)
    expect(edits.text()).toContain('Added 1')
    expect(edits.text()).toContain('Edited 1')
    expect(edits.text()).toContain('Removed 1')
  })

  // --- Comprehension misses render individually, never aggregated away ---
  it('renders each comprehension miss as its own named row', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        report({
          score_integrity: {
            ...report().score_integrity,
            comprehension_misses: [
              'DELETE /v1/customers/{id} — implemented but undocumented',
              'CLI flag --dry-run on export — no acceptance criteria found',
            ],
          },
        }),
      ),
    )
    const { wrapper } = await mountReport()

    const misses = wrapper.find('.report__misses-list')
    expect(misses.exists()).toBe(true)
    expect(misses.text()).toContain('DELETE /v1/customers/{id} — implemented but undocumented')
    expect(misses.text()).toContain('CLI flag --dry-run on export — no acceptance criteria found')
    expect(misses.findAll('.report__misses-row')).toHaveLength(2)
  })

  it('shows an explicit empty note when there are no comprehension misses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport()

    expect(wrapper.find('.report__misses-list').exists()).toBe(false)
    expect(wrapper.text()).toContain('No comprehension misses')
  })

  // --- how many there are must survive the list's 16rem scroll box ---------
  // .report__misses-list and .report__gaps-list are capped at max-height:16rem
  // and scroll. A real run enumerated 18 misses and 10 coverage gaps into
  // boxes that showed 6 and 3; on a platform with overlay scrollbars, nothing
  // rendered said the rest existed, so the two lists whose entire job is to
  // disclose what the run did not cover under-reported themselves by ~2/3.
  it('names how many comprehension misses and coverage gaps there are, not only the ones that fit', async () => {
    const many = Array.from({ length: 18 }, (_, i) => `GET /v1/thing-${i} — undocumented`)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        report({
          score_integrity: { ...report().score_integrity, comprehension_misses: many },
        }),
      ),
    )
    const { wrapper } = await mountReport()

    // Every one is still rendered — FR-1.8 forbids collapsing them into a
    // bare count, so the count is additive, not a replacement.
    expect(wrapper.findAll('.report__misses-row')).toHaveLength(18)

    const counts = wrapper.findAll('.report__integrity-count').map((c) => c.text())
    expect(counts).toContain('18')
    // The fixture carries one blocked and one excluded coverage gap.
    expect(counts).toContain('2')
  })

  it('does not print a count beside a list that was replaced by its empty note', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport()

    // The base fixture has no comprehension misses, so that heading gets the
    // "No comprehension misses" sentence and must not also carry a "0" pill
    // contradicting it. Coverage gaps (2) still counts.
    expect(wrapper.findAll('.report__integrity-count').map((c) => c.text())).toEqual(['2'])
  })

  // --- blockedCount on ScoreSurface counts "blocked" only, never "excluded" -
  it('passes only status:"blocked" gaps to ScoreSurface, not soft-removed ("excluded") ones', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport()

    // Fixture has exactly one "blocked" and one "excluded" coverage gap.
    const gaps = wrapper.find('.score-surface__gaps')
    expect(gaps.exists()).toBe(true)
    expect(gaps.text()).toContain('1 blocked')
  })

  // --- AC4: blocked/excluded capabilities only under Coverage gaps -------
  it('never lists a blocked or excluded capability in the capability table or its count', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
    const { wrapper } = await mountReport()

    const capabilitiesSection = wrapper.find('.report__capabilities')
    expect(capabilitiesSection.text()).not.toContain('Stripe webhook handler')
    expect(capabilitiesSection.text()).not.toContain('Legacy export command')
    // Only the two passing (tested/partial) capabilities are counted as
    // scored — invariant 6. The denominator names the other two rather than
    // hiding them: "2 of 2" was true of the numerator and false as a
    // sentence, because it read as "we covered everything".
    const count = wrapper.find('.report__capabilities-count').text()
    expect(count).toContain('2 of 4 mapped capabilities scored')
    expect(count).toContain('2 not scored')

    // The same two appear exactly once, under "Coverage gaps", with reasons.
    expect(wrapper.text()).toContain('Coverage gaps')
    const gapsList = wrapper.find('.report__gaps-list')
    expect(gapsList.exists()).toBe(true)
    expect(gapsList.text()).toContain('api:/webhooks:stripe')
    expect(gapsList.text()).toContain('cli:export:legacy')
  })

  // --- Why coverage is low (audit #5) --------------------------------------
  //
  // Forty individually-accurate blocked reasons read as forty problems. The
  // reader needs the three settings changes that would fix most of them.
  describe('why coverage is low', () => {
    /** Reason strings taken verbatim (shortened) from a real run's report. */
    function gappyReport() {
      const reasons = [
        ['api:/auth/logout', 'blocked_by_agent: Requires POST /auth/logout with an established session.'],
        [
          'api:/auth/refresh',
          'blocked_by_agent: Requires POST /auth/refresh with a refresh cookie obtained from a completed sign-in.',
        ],
        ['api:/app/me', 'blocked_by_agent: GET /app/me requires a bearer key; no credentials supplied.'],
        [
          'api:/health',
          'blocked_by_agent: GET /health is an API-origin endpoint; on the target base URL that path is served the SPA shell by CloudFront’s fallback.',
        ],
        ['api:/version', 'blocked_by_agent: GET /version is API-origin-only and returns the SPA shell here.'],
        [
          'api:/webhooks/stripe',
          'blocked_by_agent: Requires POST /webhooks/stripe with a valid Stripe signature over a raw body — a write against production billing state.',
        ],
        [
          'job:scheduler',
          'blocked_by_agent: Scheduler Lambda; no runnable environment (no shell in this run).',
        ],
      ] as const

      const gaps = reasons.map(([capability_key, reason]) => ({
        capability_key,
        name: capability_key,
        criticality: 'medium' as const,
        status: 'blocked' as const,
        reason,
      }))
      return report({
        coverage_gaps: gaps,
        score_integrity: { ...report().score_integrity, coverage_gaps: gaps },
      })
    }

    // ADR 0046. The gap badge used to be a two-branch ternary — blocked, else
    // "Excluded" — so the day a third status arrived it told every customer
    // whose run could not reach a capability that they had removed it
    // themselves.
    it('calls a capability the run could not reach "Not reached", never "Excluded"', async () => {
      const gaps = [
        {
          capability_key: 'mobile:chat:send-message',
          name: 'Send message',
          criticality: 'high' as const,
          status: 'unreached' as const,
          reason:
            'mobile_unavailable: the android app could not be built, so it was never installed on a device',
        },
      ]
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          report({
            coverage_gaps: gaps,
            score_integrity: { ...report().score_integrity, coverage_gaps: gaps },
          }),
        ),
      )
      const { wrapper } = await mountReport()

      const row = wrapper.find('.report__gaps-row')
      expect(row.exists()).toBe(true)
      expect(row.text()).toContain('Not reached')
      expect(row.text()).not.toContain('Excluded')
      // And the reason the run recorded still leads, so the reader learns what
      // to fix rather than only that something went wrong.
      expect(row.text()).toContain('android app could not be built')
    })

    // An unreached capability that DOES carry a blocked reason must group with
    // the blocked capabilities that share its cause — otherwise the grouped
    // summary, which exists to turn forty individual reasons into three
    // settings changes, splits every cause in two.
    it('groups an unreached capability by its real cause, not by its status', async () => {
      const gaps = [
        {
          capability_key: 'mobile:chat:send-message',
          name: 'Send message',
          criticality: 'high' as const,
          status: 'unreached' as const,
          reason: 'mobile_unavailable: no app was reached on a device for this batch',
        },
        {
          capability_key: 'mobile:chat:view-thread',
          name: 'View thread',
          criticality: 'high' as const,
          status: 'blocked' as const,
          reason: 'mobile_unavailable: no app was reached on a device for this batch',
        },
      ]
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          report({
            coverage_gaps: gaps,
            score_integrity: { ...report().score_integrity, coverage_gaps: gaps },
          }),
        ),
      )
      const { wrapper } = await mountReport()

      const groups = wrapper.findAll('.report__gap-cause')
      expect(groups).toHaveLength(1)
      expect(groups[0]!.text()).toContain('This run could not reach a mobile app')
      expect(groups[0]!.find('.app-badge').text()).toBe('2')
    })

    it('groups the gaps by what would unblock them, counting every one exactly once', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, gappyReport()))
      const { wrapper } = await mountReport()

      const groups = wrapper.findAll('.report__gap-cause')
      expect(groups.length).toBeGreaterThan(0)

      const counted = groups.reduce((sum, g) => sum + Number(g.find('.app-badge').text()), 0)
      // The totals must reconcile with the individual list — a grouping that
      // silently drops a capability is worse than no grouping.
      expect(counted).toBe(7)
    })

    it('separates the three causes a reader can actually act on', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, gappyReport()))
      const { wrapper } = await mountReport()

      // Both lists: the section is now split by whose problem each group is,
      // and these three are the reader's.
      const text = wrapper
        .findAll('.report__gap-causes')
        .map((list) => list.text())
        .join('')
      expect(text).toContain('No authenticated session or credentials')
      expect(text).toContain('The API is on an origin this run could not reach')
      expect(text).toContain('Blocked by the non-destructive policy')
      expect(text).toContain('No runnable environment for this surface')
    })

    // A self-test run put 14 runner limitations and 30 restatements of our own
    // policy in one list with the capabilities a reader could actually
    // unblock, under a heading asking why THEIR coverage was low. Every group
    // already opened with some version of "nothing on your side"; nothing
    // said so before the reader had read all fourteen.
    it('says which gaps are ours before listing the ones the reader can act on', async () => {
      const gaps = [
        {
          capability_key: 'web:a:one',
          name: 'One',
          criticality: 'high' as const,
          status: 'blocked' as const,
          reason: 'browser_unavailable: the runner image ships no browser',
        },
        {
          capability_key: 'web:b:two',
          name: 'Two',
          criticality: 'high' as const,
          status: 'blocked' as const,
          reason: 'timebox: the assessment phase ran out of clock before this capability',
        },
        {
          capability_key: 'api:c:three',
          name: 'Three',
          criticality: 'high' as const,
          status: 'blocked' as const,
          reason: 'No authenticated session for this endpoint',
        },
      ]
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          report({
            coverage_gaps: gaps,
            score_integrity: { ...report().score_integrity, coverage_gaps: gaps },
          }),
        ),
      )
      const { wrapper } = await mountReport()

      const owners = wrapper.findAll('.report__gap-causes-owner').map((p) => p.text())
      expect(owners[0]).toContain('2 of these are ours, not yours')
      expect(owners[0]).toContain('Nothing you change to your product affects them')
      expect(owners[1]).toContain('reachable from your side')

      // Ours first: a reader scrolling a list of things to fix meets our
      // shortfalls before theirs rather than hunting for them among theirs.
      const lists = wrapper.findAll('.report__gap-causes')
      expect(lists[0]?.text()).toContain('No runnable environment for this surface')
      expect(lists[0]?.text()).toContain('ran out of time')
      expect(lists[1]?.text()).toContain('No authenticated session or credentials')
    })

    it('gives each group a remediation, not just a label', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, gappyReport()))
      const { wrapper } = await mountReport()

      for (const group of wrapper.findAll('.report__gap-cause')) {
        expect(group.find('.report__gap-cause-remediation').text().length).toBeGreaterThan(20)
      }
    })

    it('counts a scheduler capability under its missing runtime, not its missing mailbox', async () => {
      const gaps = [
        {
          capability_key: 'job:scheduler',
          name: 'Scheduler',
          criticality: 'medium' as const,
          status: 'blocked' as const,
          reason:
            'blocked_by_agent: Scheduler job requiring account data, a mailbox and a run trigger; not reachable over HTTP GET.',
        },
      ]
      const payload = report({
        coverage_gaps: gaps,
        score_integrity: { ...report().score_integrity, coverage_gaps: gaps },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, payload))
      const { wrapper } = await mountReport()

      const groups = wrapper.findAll('.report__gap-cause')
      expect(groups).toHaveLength(1)
      expect(groups[0]!.text()).toContain('No runnable environment')
    })

    it('does not ask the reader to fix a capability they removed on purpose', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report()))
      const { wrapper } = await mountReport()

      const excluded = wrapper
        .findAll('.report__gap-cause')
        .find((g) => g.text().includes('Removed from scoring by a user'))
      expect(excluded).toBeDefined()
      // The fixture has 1 blocked + 1 excluded; only the blocked one is
      // presented as recoverable.
      expect(wrapper.find('.report__gap-causes-intro').text()).toContain('1 of')
    })

    it('says the grouping is inferred rather than presenting it as fact', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, gappyReport()))
      const { wrapper } = await mountReport()
      expect(wrapper.find('.report__gap-causes-intro').text()).toContain('inferred')
    })

    it('shows nothing when there are no gaps to explain', async () => {
      const clean = report({
        score_integrity: { ...report().score_integrity, coverage_gaps: [] },
        coverage_gaps: [],
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, clean))
      const { wrapper } = await mountReport()
      expect(wrapper.find('.report__gap-causes').exists()).toBe(false)
    })
  })

  // --- AC6a: first-run baseline framing -----------------------------------
  it('shows the baseline framing sentence on a first run (is_baseline: true)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report({ is_baseline: true })))
    const { wrapper } = await mountReport()

    const scoreSurface = wrapper.find('.score-surface')
    expect(scoreSurface.text()).toContain('baseline')
    expect(scoreSurface.text()).toContain('not a verdict')
  })

  it('does not show the baseline sentence for a non-baseline run', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, report({ is_baseline: false })))
    const { wrapper } = await mountReport()

    expect(wrapper.find('.score-surface__baseline-note').exists()).toBe(false)
  })

  // --- AC6b: Export downloads report.json ---------------------------------
  it('Export fetches GET /runs/{id}/report.json and triggers a report.json download', async () => {
    // A fresh Response per call — a Response body can only be read once, and
    // this test's initial page-load GET and the Export click's second GET
    // both read theirs; mockResolvedValue would hand back the same
    // already-consumed Response object on the second call.
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => jsonResponse(200, report()))
    const createObjectURL = vi.fn(() => 'blob:mock-url')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL
    URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const { wrapper } = await mountReport('run-99')

    const exportButton = wrapper.findAll('button').find((b) => b.text().includes('Export'))
    expect(exportButton).toBeDefined()
    await exportButton!.trigger('click')
    await flushPromises()

    const exportCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/runs/run-99/report.json'))
    expect(exportCall).toBeDefined()
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url')

    const anchor = clickSpy.mock.instances[0] as unknown as HTMLAnchorElement
    expect(anchor.download).toBe('report.json')
  })

  // A run that mapped nothing must not narrate a clean bill of health. The
  // production incident this locks in: an intake failure produced an empty
  // hand-off, and the report rendered "No coverage gaps - every mapped
  // capability scored" and "No comprehension misses" under a 0/F headline,
  // each sentence true of the empty set and each read by a human as "we
  // looked and found nothing wrong".
  it('says nothing was assessed, not that nothing was wrong, when the run mapped no capabilities', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, report({ capabilities: [], dimension_rollups: [], coverage_gaps: [] })),
    )
    const { wrapper } = await mountReport('run-empty')
    const text = wrapper.text()

    expect(text).not.toContain('every mapped capability scored')
    expect(text).not.toContain('independent enumeration found nothing the map missed')
    expect(text).toContain('This run assessed nothing')
    expect(text.match(/Not assessed/g) ?? []).toHaveLength(3)
  })
  // Captured evidence — the artifacts a finding rests on, opened from the
  // report. Before this existed a finding's evidence[].ref named a file
  // nothing produced, stored or served; these tests exist to keep the
  // difference between "captured nothing" and "could not tell you" visible.
  describe('captured evidence', () => {
    const ARTIFACT = 'GET /v1/orders\n\nHTTP 200 OK\n\n{"orders":[]}'

    function routedFetch(overrides: {
      evidenceList?: unknown
      evidenceListStatus?: number
      evidenceBody?: unknown
      evidenceBodyStatus?: number
    }) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (/\/evidence\/[^/]+$/.test(url)) {
          return Promise.resolve(
            jsonResponse(overrides.evidenceBodyStatus ?? 200, overrides.evidenceBody ?? { body: ARTIFACT }),
          )
        }
        if (url.endsWith('/evidence')) {
          return Promise.resolve(
            jsonResponse(overrides.evidenceListStatus ?? 200, overrides.evidenceList ?? { evidence: [] }),
          )
        }
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, report()))
      })
    }

    const capturedItem = {
      evidence_id: 'e031acd7d2a0a13081112896146071e8',
      kind: 'api_response',
      content_type: 'application/json',
      captured_at: '2026-08-11T00:00:00.000Z',
      caption: 'GET /v1/orders \u2192 200',
      sha256: 'e031acd7d2a0a13081112896146071e8e031acd7d2a0a13081112896146071e8',
      size_bytes: 42,
    }

    it('opens the stored artifact and shows the digest computed over it', async () => {
      routedFetch({ evidenceList: { evidence: [capturedItem] } })
      const { wrapper } = await mountReport('run-evidence')

      const head = wrapper.find('.report__evidence-head')
      expect(head.exists()).toBe(true)
      expect(head.text()).toContain('GET /v1/orders')

      await head.trigger('click')
      await flushPromises()

      // The bytes themselves, not a description of them. This is the whole
      // point of the drill chain ending here.
      expect(wrapper.find('.report__evidence-body').text()).toContain('{"orders":[]}')
      expect(wrapper.find('.report__evidence-digest').text()).toContain(capturedItem.sha256)
    })

    it('does not ship artifact bodies just to render the list', async () => {
      const fetchMock = routedFetch({ evidenceList: { evidence: [capturedItem] } })
      await mountReport('run-evidence')

      const bodyFetched = fetchMock.mock.calls.some((c) => /\/evidence\/[^/]+$/.test(String(c[0])))
      expect(bodyFetched).toBe(false)
    })

    it('says a failure to load is a display failure, not an empty run', async () => {
      routedFetch({ evidenceListStatus: 500, evidenceList: { error: { code: 'internal', message: 'boom' } } })
      const { wrapper } = await mountReport('run-evidence')
      const text = wrapper.text()

      // Claiming the run captured nothing would be an unearned statement
      // about the run, made on the strength of our own request failing.
      expect(text).toContain('could not be loaded')
      expect(text).not.toContain('stored no artifacts of any kind')
    })

    // The empty state used to offer two causes — "either no target was
    // provisioned, or the run predates evidence capture" — and on the
    // production run that prompted this rewrite (#174) both were false: a
    // target was provisioned, 31 capabilities were scored against it, and
    // the run was hours old. It also promised findings citing evidence on a
    // run that had no findings at all. Guessing a cause and getting it wrong
    // is worse than naming none, so this asserts what the copy must NOT do
    // as tightly as what it must.
    it('names no cause it cannot support when nothing was captured', async () => {
      routedFetch({ evidenceList: { evidence: [] } })
      const { wrapper } = await mountReport('run-evidence')
      const text = wrapper.text()

      expect(text).toContain('stored no artifacts of any kind')
      // What the absence means for the score above — the part a reader needs.
      expect(text).toContain('rests on reasoning you cannot check here')
      expect(text).not.toContain('no target was provisioned')
      expect(text).not.toContain('predates evidence capture')
      // There are no findings on this fixture, so promising some would be a
      // second false statement in the same paragraph.
      expect(text).not.toContain('cite evidence that cannot be opened here')
    })

    it('calls an evidence-free Live run what it is', async () => {
      routedFetch({ evidenceList: { evidence: [] } })
      const { wrapper } = await mountReport('run-evidence')

      // run_mode is 'live' on the fixture. A Live run that stored nothing is
      // not a normal outcome, and the page says so where the absence is
      // rather than leaving the reader to conclude their product has no
      // observable surface.
      expect(wrapper.text()).toContain('tracked as a platform defect')
    })

    // Regression: `evidence.value = response.evidence` set undefined when a
    // response carried no list, and the template then read .length off it.
    // Vitest reports that as an unhandled error, not a failed assertion, so
    // 305 tests still "passed" while CI failed on exit code 2.
    it('treats an unreadable list response as a display failure, not an empty run', async () => {
      routedFetch({ evidenceList: { unexpected: true } })
      const { wrapper } = await mountReport('run-evidence')

      expect(wrapper.text()).toContain('could not be loaded')
      expect(wrapper.text()).not.toContain('stored no artifacts of any kind')
    })

    it('surfaces an artifact that cannot be opened rather than rendering it blank', async () => {
      routedFetch({
        evidenceList: { evidence: [capturedItem] },
        evidenceBodyStatus: 404,
        evidenceBody: { error: { code: 'not_found', message: 'This artifact could not be found.' } },
      })
      const { wrapper } = await mountReport('run-evidence')

      await wrapper.find('.report__evidence-head').trigger('click')
      await flushPromises()

      expect(wrapper.find('.report__evidence-body').exists()).toBe(false)
      expect(wrapper.find('.report__evidence-detail').text()).toContain('could not be found')
    })

    // --- Kinds and thumbnails ------------------------------------------------
    // "14 artifacts" says nothing about whether anyone looked at the product.
    // "3 screenshots, 11 API responses" says what kind of looking happened.
    it('counts what was captured by kind, not just how much', async () => {
      routedFetch({
        evidenceList: {
          evidence: [
            capturedItem,
            { ...capturedItem, evidence_id: 'b', kind: 'api_response' },
            { ...capturedItem, evidence_id: 'c', kind: 'log', content_type: 'text/plain' },
          ],
        },
      })
      const { wrapper } = await mountReport('run-evidence')

      const summary = wrapper.find('.report__evidence-summary')
      expect(summary.text()).toContain('2 api responses')
      expect(summary.text()).toContain('1 log')
    })

    it('names an artifact kind rather than printing its wire value', async () => {
      routedFetch({ evidenceList: { evidence: [capturedItem] } })
      const { wrapper } = await mountReport('run-evidence')

      const head = wrapper.find('.report__evidence-head')
      expect(head.text()).toContain('API response')
      expect(head.text()).not.toContain('api_response')
    })

    const screenshotItem = {
      evidence_id: 'shot-1',
      kind: 'screenshot',
      content_type: 'image/png',
      captured_at: '2026-08-11T00:00:00.000Z',
      caption: 'Checkout, promo applied',
      sha256: 'f'.repeat(64),
      size_bytes: 9001,
    }

    it('renders screenshots as thumbnails rather than as another row to click', async () => {
      routedFetch({
        evidenceList: { evidence: [screenshotItem, { ...screenshotItem, evidence_id: 'shot-2' }] },
        evidenceBody: { body_base64: 'AAAA', content_type: 'image/png' },
      })
      const { wrapper } = await mountReport('run-evidence')

      const thumbs = wrapper.findAll('.report__thumb')
      expect(thumbs).toHaveLength(2)
      const image = wrapper.find('.report__thumb-image')
      expect(image.attributes('src')).toBe('data:image/png;base64,AAAA')
      // A screenshot with no accessible description is evidence only for
      // readers who can see it.
      expect(image.attributes('alt')).toBe('Checkout, promo applied')
    })

    it('opens a thumbnail into the lightbox at the one that was clicked', async () => {
      routedFetch({
        evidenceList: { evidence: [screenshotItem, { ...screenshotItem, evidence_id: 'shot-2' }] },
        evidenceBody: { body_base64: 'AAAA', content_type: 'image/png' },
      })
      const { wrapper } = await mountReport('run-evidence')

      await wrapper.findAll('.report__thumb')[1]!.trigger('click')
      await flushPromises()

      expect(document.body.querySelector('.evidence-lightbox__position')?.textContent).toContain(
        'Screenshot 2 of 2',
      )
    })

    // A strip that quietly shows the first twelve of forty is the same class
    // of omission this page exists to stop making.
    it('discloses the thumbnail cap instead of silently truncating the strip', async () => {
      const many = Array.from({ length: 15 }, (_, i) => ({ ...screenshotItem, evidence_id: `shot-${i}` }))
      routedFetch({
        evidenceList: { evidence: many },
        evidenceBody: { body_base64: 'AAAA', content_type: 'image/png' },
      })
      const { wrapper } = await mountReport('run-evidence')

      expect(wrapper.findAll('.report__thumb')).toHaveLength(12)
      expect(wrapper.text()).toContain('Showing the first 12 of 15 screenshots')
    })

    // A screenshot already has a thumbnail; repeating it as an accordion row
    // makes the same artifact appear twice in one section.
    it('keeps the accordion for the artifacts a thumbnail cannot show', async () => {
      routedFetch({
        evidenceList: { evidence: [screenshotItem, capturedItem] },
        evidenceBody: { body_base64: 'AAAA', content_type: 'image/png' },
      })
      const { wrapper } = await mountReport('run-evidence')

      const heads = wrapper.findAll('.report__evidence-head')
      expect(heads).toHaveLength(1)
      expect(heads[0]!.text()).toContain('API response')
    })
  })

  // --- The rail ---------------------------------------------------------------
  describe('report rail', () => {
    it('carries the page’s live counts so a reader four screens down still has them', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, report()))
      })
      const { wrapper } = await mountReport()

      const rail = wrapper.find('.report-rail')
      expect(rail.exists()).toBe(true)
      const text = rail.text()
      expect(text).toContain('Score')
      expect(text).toContain('82 · B')
      // 2 blocked/excluded gaps, 2 of 7 dimensions measured, 2 of 4 mapped.
      //
      // "Coverage gaps" and not "Blocked": this entry's count has always been
      // `coverageGaps.length` — every gap, whatever its status — as the comment
      // above it says in the same breath as calling it Blocked. With a third
      // gap status it also disagreed with the score surface's own blocked chip
      // on the same screen, by exactly the number of unreached capabilities.
      expect(text).toContain('Coverage gaps')
      expect(text).toContain('2 of 7')
      expect(text).toContain('2 of 4')
    })

    it('scrolls to sections that actually exist on the page', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, report()))
      })
      const { wrapper } = await mountReport()

      for (const link of wrapper.findAll('.report-rail__link')) {
        const id = link.attributes('href')!.slice(1)
        expect(wrapper.find(`#${CSS.escape(id)}`).exists(), id).toBe(true)
      }
    })

    // Loading is not zero. A rail that reads "Evidence 0" while the request is
    // still in flight tells the reader the run captured nothing — the exact
    // false statement the evidence section is written to avoid.
    it('does not report a still-loading evidence list as an empty one', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return new Promise(() => {})
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, report()))
      })
      const { wrapper } = await mountReport()

      const evidenceLink = wrapper.findAll('.report-rail__link').find((l) => l.text().includes('Evidence'))
      expect(evidenceLink!.text()).not.toContain('0')
    })
  })

  // --- Issue #174: a score with nothing behind it -----------------------------
  //
  // The runner now admits an unevidenced "tested" claim as `inferred`, which
  // changes what the report is handed. These cover the two things the report
  // owes a reader in return: say how much was actually done per capability,
  // and say it at the score when a Live run recorded nothing at all.
  describe('depth of testing', () => {
    function withDimensions(dimensions: Record<string, unknown>[]) {
      const base = report()
      return {
        ...base,
        capabilities: [
          {
            capability_key: 'api:/checkout:apply-promo',
            name: 'Apply promo code at checkout',
            criticality: 'high',
            status: 'partial',
            score: 88,
            grade: 'B',
            dimensions,
          },
        ],
      }
    }

    function mockReport(body: unknown, evidence: unknown[] = [{ evidence_id: 'a', kind: 'api_response' }]) {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence }))
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, body))
      })
    }

    function statusCell(wrapper: ReturnType<typeof mount>) {
      return wrapper.find('.report__capability-status-cell').text()
    }

    it('sums the scenarios the run reported across a capability’s dimensions', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'tested',
            effective_weight: 0.3,
            finding_count: 0,
            scenarios_run: 5,
          },
          {
            dimension: 'reliability',
            score: 3,
            confidence: 'tested',
            effective_weight: 0.1,
            finding_count: 0,
            scenarios_run: 3,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).toContain('8 scenarios')
    })

    it('singularises a single scenario', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'tested',
            effective_weight: 0.3,
            finding_count: 0,
            scenarios_run: 1,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).toContain('1 scenario')
      expect(statusCell(wrapper)).not.toContain('1 scenarios')
    })

    // "The runner did not say" and "the runner said zero" are different facts.
    // Printing 0 for the first invents a claim about the run — the same class
    // of failure #174 is about, one field smaller.
    it('never prints zero for a count the run did not report', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'tested',
            effective_weight: 0.3,
            finding_count: 0,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).not.toContain('0 scenarios')
      expect(statusCell(wrapper)).not.toContain('scenario')
    })

    // The regression the previous redesign shipped and this one must not:
    // eighteen rows repeating one sentence that was true of the run, not of
    // any row. An unreported count is the same non-answer for every
    // capability, so it is said once under the heading.
    it('states an unreported count once under the heading, never once per row', async () => {
      const base = report()
      const dimensions = [
        {
          dimension: 'functional',
          score: 4,
          confidence: 'tested',
          effective_weight: 0.3,
          finding_count: 0,
        },
      ]
      mockReport({
        ...base,
        capabilities: ['one', 'two', 'three'].map((n) => ({
          capability_key: `api:/x:${n}`,
          name: `Capability ${n}`,
          criticality: 'high',
          status: 'tested',
          score: 88,
          grade: 'B',
          dimensions,
        })),
      })
      const { wrapper } = await mountReport()

      const note = wrapper.find('.report__capabilities-note')
      expect(note.exists()).toBe(true)
      expect(note.text()).toContain('no scenario counts')
      expect(wrapper.findAll('.report__capability-depth')).toHaveLength(0)
    })

    it('drops the run-level note as soon as any capability reports a count', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'tested',
            effective_weight: 0.3,
            finding_count: 0,
            scenarios_run: 3,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(wrapper.find('.report__capabilities-note').exists()).toBe(false)
    })

    // An inferred capability is row-specific even with no count, so the line
    // survives the suppression above.
    it('still marks an inferred capability that reported no count', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'inferred',
            effective_weight: 0.18,
            finding_count: 0,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).toContain('Inferred')
    })

    it('distinguishes an explicit zero from an unreported count', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'inferred',
            effective_weight: 0.18,
            finding_count: 0,
            scenarios_run: 0,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).toContain('0 scenarios')
      expect(wrapper.find('.report__capabilities-note').exists()).toBe(false)
    })

    // What separates a Partial that was partly blocked from a Partial that was
    // reasoned. The badge says the same word for both.
    it('marks a capability whose score was inferred rather than observed', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'inferred',
            effective_weight: 0.18,
            finding_count: 0,
            scenarios_run: 2,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).toContain('2 scenarios · inferred')
    })

    it('does not mark a capability inferred when only a blocked dimension is missing evidence', async () => {
      mockReport(
        withDimensions([
          {
            dimension: 'functional',
            score: 4,
            confidence: 'tested',
            effective_weight: 0.3,
            finding_count: 0,
            scenarios_run: 2,
          },
          {
            dimension: 'reliability',
            score: 0,
            confidence: 'blocked',
            effective_weight: 0,
            finding_count: 0,
            blocked_reason: 'no target',
          },
        ]),
      )
      const { wrapper } = await mountReport()

      expect(statusCell(wrapper)).not.toContain('inferred')
      // The blocked dimension contributes no scenarios of its own either.
      expect(statusCell(wrapper)).toContain('2 scenarios')
    })
  })

  describe('an evidence-free Live run announces itself at the score', () => {
    function mockWith(evidenceHandler: () => Promise<Response> | Promise<never>, runMode = 'live') {
      const base = report()
      const body = {
        ...base,
        score_integrity: { ...(base.score_integrity as Record<string, unknown>), run_mode: runMode },
      }
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return evidenceHandler()
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, body))
      })
    }

    const empty = () => Promise.resolve(jsonResponse(200, { evidence: [] }))

    it('states it beside the score, not only in the evidence section', async () => {
      mockWith(empty)
      const { wrapper } = await mountReport()

      const notice = wrapper.find('.report__score-unevidenced')
      expect(notice.exists()).toBe(true)
      expect(notice.text()).toContain('Nothing was recorded from your product')
      expect(notice.text()).toContain('reduced weight')
      expect(notice.text()).toContain('platform defect')
      // Inside the score block, so a reader who never scrolls still sees it.
      expect(wrapper.find('#report-score').text()).toContain('Nothing was recorded from your product')
    })

    it('stays quiet when the run captured something', async () => {
      mockWith(() =>
        Promise.resolve(jsonResponse(200, { evidence: [{ evidence_id: 'a', kind: 'screenshot' }] })),
      )
      const { wrapper } = await mountReport()

      expect(wrapper.find('.report__score-unevidenced').exists()).toBe(false)
    })

    // An empty artifact list is expected for a replayed run — the tools are
    // never executed. Announcing a defect there would cry wolf on every
    // fixture replay, and the Replay badge in Score integrity already says it.
    it('stays quiet on a replayed run', async () => {
      mockWith(empty, 'replay')
      const { wrapper } = await mountReport()

      expect(wrapper.find('.report__score-unevidenced').exists()).toBe(false)
    })

    // A failed request is not a run that captured nothing. Same reasoning the
    // evidence section's own error copy is built on.
    it('stays quiet when the evidence request failed', async () => {
      mockWith(() => Promise.resolve(jsonResponse(500, { error: { message: 'boom' } })))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.report__score-unevidenced').exists()).toBe(false)
    })

    it('stays quiet while the evidence request is still in flight', async () => {
      mockWith(() => new Promise<never>(() => {}))
      const { wrapper } = await mountReport()

      expect(wrapper.find('.report__score-unevidenced').exists()).toBe(false)
    })
  })

  // --- Plain English ----------------------------------------------------------
  describe('plain English', () => {
    function withGaps(gaps: Record<string, unknown>[]) {
      const base = report()
      return {
        ...base,
        coverage_gaps: gaps,
        score_integrity: { ...(base.score_integrity as Record<string, unknown>), coverage_gaps: gaps },
      }
    }

    function mockReport(payload: unknown) {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, payload))
      })
    }

    it('puts the decoder for a metric within reach of the metric', async () => {
      mockReport(report())
      const { wrapper } = await mountReport()

      const info = wrapper.findAll('.metric-info__trigger')
      expect(info.length).toBeGreaterThan(4)

      const budgetInfo = wrapper
        .findAll('.metric-info__trigger')
        .find((t) => t.attributes('aria-label')?.includes('Budget'))!
      await budgetInfo.trigger('click')
      expect(wrapper.text()).toContain('what it actually spent')
    })

    // `no dimension results submitted` appeared 18 times on a real report. It
    // is the runner's own bookkeeping, it says nothing about why, and it told
    // the reader nothing eighteen times over.
    it('replaces internal bookkeeping with a sentence, keeping the raw string underneath', async () => {
      mockReport(
        withGaps([
          {
            capability_key: 'web:profile:edit',
            name: 'Edit profile',
            criticality: 'medium',
            status: 'blocked',
            reason: 'no dimension results submitted',
          },
        ]),
      )
      const { wrapper } = await mountReport()

      const row = wrapper.find('.report__gaps-row')
      expect(row.find('.report__gaps-reason').text()).toContain('finished without recording a score')
      // Never thrown away — just no longer the thing that leads.
      expect(row.find('.report__gaps-raw').text()).toContain('no dimension results submitted')
    })

    // Each row names the cause it was filed under; the fix for that cause is
    // stated once, in the grouped section directly above.
    //
    // Carrying the full remediation on every row was tried first and was
    // worse than what it replaced: on a run where 19 of 20 gaps share one
    // cause it printed the same paragraph 19 times, directly beneath the
    // group that had already said it. Taller, and no more informative.
    it('points each gap at its cause rather than repeating the fix per row', async () => {
      mockReport(report())
      const { wrapper } = await mountReport()

      const rows = wrapper.findAll('.report__gaps-row')
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        expect(row.find('.report__gaps-cause').exists()).toBe(true)
      }

      // Every cause named on a row is one the grouped section explains.
      const groupTitles = wrapper.findAll('.report__gap-cause-title').map((t) => t.text())
      for (const row of rows) {
        const named = row
          .find('.report__gaps-cause')
          .text()
          .replace(/^Cause\s*/, '')
        expect(groupTitles).toContain(named)
      }
    })

    // The regression this guards: the same remediation paragraph, once per
    // row, under a section that already stated it.
    it('does not repeat a shared remediation once per row', async () => {
      const shared = Array.from({ length: 6 }, (_, i) => ({
        capability_key: `api:/thing-${i}`,
        name: `Thing ${i}`,
        criticality: 'medium',
        status: 'blocked',
        reason: 'no dimension results submitted',
      }))
      mockReport(withGaps(shared))
      const { wrapper } = await mountReport()

      const remediation = wrapper.find('.report__gap-cause-remediation').text()
      expect(remediation.length).toBeGreaterThan(20)
      // Stated once, in the group — and nowhere in the rows beneath it.
      const rowsText = wrapper.findAll('.report__gaps-row').map((r) => r.text())
      for (const text of rowsText) {
        expect(text).not.toContain(remediation)
      }
    })

    // The classifier knew every reason a *target* produces and none of the
    // ones the platform emits about itself, so "Other · 19" was the largest
    // group and the answer to "why is coverage low" was "we do not know".
    it.each([
      ['no dimension results submitted', 'The run never reported a result'],
      ['Requires Complete tier, current test account is Free tier', 'The test account’s plan'],
      [
        'Stripe keys are not configured on the target environment',
        'third-party integration is not configured',
      ],
    ])('files %j under a named cause rather than Other', async (reason, expected) => {
      mockReport(
        withGaps([
          {
            capability_key: 'x:y:z',
            name: 'Something',
            criticality: 'medium',
            status: 'blocked',
            reason,
          },
        ]),
      )
      const { wrapper } = await mountReport()

      const causes = wrapper.find('.report__gap-causes').text()
      expect(causes).toContain(expected)
      expect(causes).not.toContain('Other')
    })

    // The grouping heuristic must never drop a capability: the totals have to
    // sum to the number of gaps or the section is quietly lying about scale.
    it('counts every gap exactly once across the groups', async () => {
      mockReport(report())
      const { wrapper } = await mountReport()

      const counts = wrapper.findAll('.report__gap-cause').map((c) => Number(c.find('.app-badge').text()))
      expect(counts.reduce((a, b) => a + b, 0)).toBe(2)
    })
  })

  // --- The blocked list, folded -----------------------------------------------
  describe('coverage gap list', () => {
    function manyGaps(count: number) {
      const gaps = Array.from({ length: count }, (_, i) => ({
        capability_key: `api:/thing-${i}`,
        name: `Thing ${i}`,
        criticality: 'medium',
        status: 'blocked',
        reason: 'No authenticated session was available this run.',
      }))
      const base = report()
      return {
        ...base,
        coverage_gaps: gaps,
        score_integrity: { ...(base.score_integrity as Record<string, unknown>), coverage_gaps: gaps },
      }
    }

    async function mountWithGaps(count: number) {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, manyGaps(count)))
      })
      return mountReport()
    }

    // This list was about 2,300 of a phone report's 5,900 vertical pixels —
    // roughly a third of the document, sitting between the reader and the
    // capability table.
    it('folds to five, and says exactly how many are behind the fold', async () => {
      const { wrapper } = await mountWithGaps(19)

      expect(wrapper.findAll('.report__gaps-row')).toHaveLength(5)
      expect(wrapper.find('.report__gaps-toggle').text()).toBe('Show all 19')
    })

    it('shows all of them when asked, and can fold them back', async () => {
      const { wrapper } = await mountWithGaps(19)

      await wrapper.find('.report__gaps-toggle').trigger('click')
      expect(wrapper.findAll('.report__gaps-row')).toHaveLength(19)
      expect(wrapper.find('.report__gaps-toggle').text()).toBe('Show fewer')

      await wrapper.find('.report__gaps-toggle').trigger('click')
      expect(wrapper.findAll('.report__gaps-row')).toHaveLength(5)
    })

    // A control that says "Show all 4" over a list already showing all four
    // is noise, and pressing it changes nothing.
    it('offers no toggle when nothing is hidden', async () => {
      const { wrapper } = await mountWithGaps(4)

      expect(wrapper.findAll('.report__gaps-row')).toHaveLength(4)
      expect(wrapper.find('.report__gaps-toggle').exists()).toBe(false)
    })

    // The count in the heading is the denominator; folding must not change it,
    // or the collapse starts redefining how much was blocked.
    it('keeps the heading count at the true total while folded', async () => {
      const { wrapper } = await mountWithGaps(19)
      expect(wrapper.find('#report-coverage-gaps-title').text()).toContain('19')
    })
  })

  // --- Deep links --------------------------------------------------------------
  describe('capability deep links', () => {
    it('makes a capability name a real link to its filtered findings', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
        if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, report()))
      })
      const { wrapper } = await mountReport('run-7')

      // A row that is only activatable cannot be middle-clicked, copied, or
      // opened in a new tab — and a capability's filtered findings list is
      // exactly the kind of URL a reader sends to someone else.
      const link = wrapper.find('a.report__capability-name')
      expect(link.exists()).toBe(true)

      const href = link.attributes('href')!
      const [path, query] = href.split('?')
      expect(path).toBe('/runs/run-7/findings')
      // Compared decoded: how vue-router chooses to percent-encode a
      // capability key is its business, and asserting the encoding would
      // make this test fail on a router upgrade that changed nothing real.
      expect(new URLSearchParams(query).get('capability_id')).toBe('api:/checkout:apply-promo')
    })
  })
})

describe('ReportPage — a score the backend withheld', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  /**
   * The shape production run `085edab6` published: a Live run, zero artifacts,
   * every scored capability at 100 · A. With every capability blocked instead,
   * the backend now withholds the score rather than dividing by a zero
   * denominator and publishing `0 · F` — a verdict about a product, from a run
   * that never reached it.
   */
  const WITHHELD = () =>
    report({
      product_score: null,
      product_grade: '',
      score_withheld_reason:
        'Every capability in scope was blocked, so no capability was scored. This is a statement about what the run could reach, not about the product — see the coverage gaps for what stopped each one.',
    })

  it('renders no score and no grade', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, WITHHELD()))
    const { wrapper } = await mountReport()

    expect(wrapper.find('.score-surface').exists()).toBe(false)
    // The report rail's Score entry reads Withheld rather than a number·grade.
    expect(wrapper.find('.report__rail, .report-rail').text()).toContain('Withheld')
  })

  it('shows the reason the backend gave, not the run-mode wording', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, WITHHELD()))
    const { wrapper } = await mountReport()

    const notice = wrapper.find('.score-withheld-notice')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('Every capability in scope was blocked')
    expect(notice.text()).toContain('not about the product')
    expect(notice.text()).not.toContain('run mode is missing or unrecognised')
  })

  /**
   * A voided run: it produced a score, and the score was withdrawn because the
   * apparatus rather than the product produced it. Same withheld rendering,
   * different headline — "Score withheld" would send a reader hunting for a
   * measurement problem in a run whose problem is already named.
   */
  const VOIDED = () =>
    report({
      product_score: null,
      product_grade: '',
      score_withheld_reason:
        "The run's browser could not decrypt the identity it was handed, so every capability recorded the target crashing.",
      voided: {
        at: '2026-08-27T09:14:02.113Z',
        reason:
          "The run's browser could not decrypt the identity it was handed, so every capability recorded the target crashing.",
      },
    })

  it('names a voided run as voided rather than as a withheld score', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, VOIDED()))
    const { wrapper } = await mountReport()

    const notice = wrapper.find('.score-withheld-notice')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('Run voided on 2026-08-27')
    expect(notice.text()).not.toContain('Score withheld')
    expect(notice.text()).toContain('could not decrypt the identity')
  })

  it('publishes no score or grade for a voided run', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, VOIDED()))
    const { wrapper } = await mountReport()

    expect(wrapper.find('.score-surface').exists()).toBe(false)
  })

  it('still says Score withheld when nothing was voided', async () => {
    // The regression that would matter most: a truthy check written the wrong
    // way round relabels every withheld score in the product as a void.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, WITHHELD()))
    const { wrapper } = await mountReport()

    expect(wrapper.find('.score-withheld-notice').text()).toContain('Score withheld')
  })

  it('still renders a real zero — a measured failure is not an absent measurement', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, report({ product_score: 0, product_grade: 'F' })),
    )
    const { wrapper } = await mountReport()

    expect(wrapper.find('.score-surface').exists()).toBe(true)
    expect(wrapper.find('.score-withheld-notice').exists()).toBe(false)
  })
})

// Production run c91603a4 (2026-08-17) filed 33 of its 35 coverage gaps under
// "No authenticated session or credentials" and told the reader to go and add
// project credentials. Every one of those 35 reasons was the runner's own
// `not_covered:` bookkeeping — the *testing* session ended — and no credential
// would have changed any of them. The classifier matched the bare word
// "session" before anything looked at the machine prefix that says what
// actually happened.
describe('ReportPage coverage-gap cause classification', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  // Verbatim from the production report, including the quoting.
  const NOT_COVERED =
    'not_covered: the session ended without producing a dimension_result for capability "api:auth:logout" dimension "functional".'

  async function mountWithGapReason(reason: string) {
    const gaps = [
      {
        capability_key: 'api:auth:logout',
        name: 'Log out',
        criticality: 'high',
        status: 'blocked',
        reason,
      },
    ]
    const base = report()
    const payload = {
      ...base,
      coverage_gaps: gaps,
      score_integrity: { ...(base.score_integrity as Record<string, unknown>), coverage_gaps: gaps },
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
      if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
      return Promise.resolve(jsonResponse(200, payload))
    })
    return mountReport()
  }

  it('files a not_covered gap under "the run never reported a result", not under credentials', async () => {
    const { wrapper } = await mountWithGapReason(NOT_COVERED)
    const text = wrapper.text()

    expect(text).toContain('The run never reported a result')
    expect(text).not.toContain('No authenticated session or credentials')
    // The remedy is the part that was actively misleading.
    expect(text).not.toContain('Add project credentials for a test account')
  })

  it('files a not_assessed gap the same way', async () => {
    const { wrapper } = await mountWithGapReason(
      'not_assessed: the testing phase produced no result for this capability.',
    )
    expect(wrapper.text()).toContain('The run never reported a result')
    expect(wrapper.text()).not.toContain('No authenticated session or credentials')
  })

  it('files a browser_unavailable gap under the environment cause even when it mentions signing in', async () => {
    const { wrapper } = await mountWithGapReason(
      'browser_unavailable: the browser never rendered a page, so the sign-in screen could not be reached.',
    )
    expect(wrapper.text()).toContain('No runnable environment for this surface')
    expect(wrapper.text()).not.toContain('No authenticated session or credentials')
  })

  // ADR 0040's prefix. Unmatched it fell to "Other" — "these did not fall into
  // a common pattern" — which is precisely backwards: every mobile capability
  // on every run lands here, and telling the reader to go and read the raw
  // strings hides the most uniform gap the section has.
  it('files a mobile_unavailable gap under its own cause, not Other and not environment', async () => {
    const { wrapper } = await mountWithGapReason(
      'mobile_unavailable: no app was reached on a device for this batch (no mobile runtime is configured for this run, so no app was installed, launched or driven).',
    )
    expect(wrapper.text()).toContain('This run could not reach a mobile app')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
    // The environment remediation tells the reader to install a browser in the
    // runner image, which would not help and which they cannot do.
    expect(wrapper.text()).not.toContain('No runnable environment for this surface')
  })

  // The bucket matches on the prefix, so every reason the runner can now put
  // after it has to land here — a build failure, an app that never reached an
  // interactive screen, a host that cannot build for the platform at all.
  it.each([
    'the android app could not be built, so it was never installed on a device (./gradlew exited with code 1) — the build failed in the repository under test',
    'io.example.app started but never reached an interactive screen: the only view on screen is a launch or developer shell screen',
    'this runner cannot build or simulate an iOS app: this runner is linux, and Xcode exists only on macOS',
    'the supplied app artifact was refused: an .ipa is built and signed for a physical device',
  ])('files every mobile failure reason under the same cause: %s', async (detail) => {
    const { wrapper } = await mountWithGapReason(
      `mobile_unavailable: no app was reached on a device for this batch (${detail}).`,
    )
    expect(wrapper.text()).toContain('This run could not reach a mobile app')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
  })

  // The remediation used to say "Nothing on your side", which was true when the
  // platform could not reach an app at all. It now tries, so telling a reader
  // there is nothing to do when their app failed to build would render an
  // actionable defect as a platform limitation.
  it('does not tell the reader there is nothing they can do about a mobile gap', async () => {
    const { wrapper } = await mountWithGapReason(
      'mobile_unavailable: no app was reached on a device for this batch (the android app could not be built).',
    )
    expect(wrapper.text()).not.toContain('Nothing on your side')
    expect(wrapper.text()).toContain('a build failure is yours to fix')
  })

  // The prefixes below are the platform's own, and both were emitted
  // for months with no rule here — so each landed in "Other", whose remediation
  // tells the reader these "did not fall into a common pattern". Each is a
  // single pattern with a single remedy, and in both the remedy is ours.
  it('files an assessment timebox gap under the clock, not Other', async () => {
    const { wrapper } = await mountWithGapReason(
      'timebox: the 600s usability assessment timebox elapsed after 40 message(s).',
    )
    expect(wrapper.text()).toContain('The run ran out of time before reaching these')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
  })

  // The testing phase writes its own sentence for the same fact, and it is the
  // near miss that matters: it says "before a dimension_result was produced",
  // which is not one of `no_result`'s prose forms, so nothing caught it.
  it('files the testing phase timebox wording under the same cause', async () => {
    const { wrapper } = await mountWithGapReason(
      'timebox: the 5400s testing timebox elapsed before a dimension_result was produced for capability "web:auth:sign-in" dimension "functional".',
    )
    expect(wrapper.text()).toContain('The run ran out of time before reaching these')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
  })

  // The reason string states outright that it is "a limit of the platform, not
  // an observation about the product". Filed under Other, the page told the
  // reader the opposite of what the runner had written for them.
  it('files identity_out_of_reach under its own cause, not Other and not credentials', async () => {
    const { wrapper } = await mountWithGapReason(
      'identity_out_of_reach: this product has no accounts — its identity is a key its own client holds in origin storage for https://app.example.com, and only code running on that origin can sign with it. This capability is reached at https://api.example.com, where the platform can send a request but cannot prove the identity, so it was not tested.',
    )
    expect(wrapper.text()).toContain('identity cannot leave its own origin')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
    // A product with no accounts cannot be unblocked by supplying credentials
    // for one, and the API is not on an origin the run failed to reach — it
    // reached it and could not prove who it was.
    expect(wrapper.text()).not.toContain('No authenticated session or credentials')
    expect(wrapper.text()).not.toContain('The API is on an origin this run could not reach')
  })

  // Both reasons are written by backend/internal/runs/turned_away.go for a run
  // the target refused rather than answered. Unmatched, the first falls to
  // Other and the second to credentials — which is nearly right and points the
  // reader at the wrong lever: the run may hold a perfectly good credential
  // and simply have called without it.
  it('files rate_limited under its own cause, not Other', async () => {
    const { wrapper } = await mountWithGapReason(
      'rate_limited: the target rate-limited this run (HTTP 429), so its answer describes our request rate rather than the product; nothing about this capability was measured',
    )
    expect(wrapper.text()).toContain('Throttled by the target')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
  })

  it('files identity_not_sent under its own cause, not Other and not credentials', async () => {
    const { wrapper } = await mountWithGapReason(
      'identity_not_sent: this run called the capability with no session attached and was refused (HTTP 401/403), which is the target behaving correctly; nothing about this capability was measured',
    )
    expect(wrapper.text()).toContain('Called without a session')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
    expect(wrapper.text()).not.toContain('No authenticated session or credentials')
  })

  // A dispatch failure is the platform falling over, which is the same fact
  // `not_covered:` records — no result exists, and the target is not why.
  it('files assessment_dispatch_failed with the other platform faults', async () => {
    const { wrapper } = await mountWithGapReason('assessment_dispatch_failed: fetch failed')
    expect(wrapper.text()).toContain('The run never reported a result')
    expect(wrapper.text()).not.toContain('these did not fall into a common pattern')
  })

  // The classifier must still do its original job — a real credentials gap
  // belongs under credentials.
  it('still files a genuine credentials gap under credentials', async () => {
    const { wrapper } = await mountWithGapReason(
      'No test account credentials were configured, so no authenticated session could be established.',
    )
    expect(wrapper.text()).toContain('No authenticated session or credentials')
  })

  it('replaces the runner bookkeeping with a sentence a reader can act on', async () => {
    const { wrapper } = await mountWithGapReason(NOT_COVERED)
    expect(wrapper.text()).toContain('The testing session ended before this capability produced a score.')
  })

  // --- Methodology & limitations (FR-6.5, gap register #186) ---------------
  //
  // The page already held every ingredient of this section and stated none of
  // them as a claim about what the run did NOT do. These pin the four
  // acceptance criteria: it renders on every report including a withheld one,
  // it names the unevaluated dimensions individually, it states coverage's
  // and recall's denominators separately, and it cannot collapse to nothing.

  async function mountReportWithFetch(payload: unknown) {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/evidence')) return Promise.resolve(jsonResponse(200, { evidence: [] }))
      if (url.includes('/findings')) return Promise.resolve(jsonResponse(200, { findings: [] }))
      return Promise.resolve(jsonResponse(200, payload))
    })
    return mountReport()
  }

  it('renders a Methodology & limitations section naming every dimension it did not evaluate', async () => {
    const { wrapper } = await mountReportWithFetch(report())
    const section = wrapper.find('#report-methodology')
    expect(section.exists()).toBe(true)

    const text = section.text()
    expect(text).toContain('Methodology & limitations')
    // Named individually, never aggregated into a bare count.
    for (const label of [
      'D3 · Usability',
      'D4 · Documentation',
      'D5 · Visual quality',
      'D6 · Performance',
      'D7 · Security',
    ]) {
      expect(text).toContain(label)
    }
    expect(text).toContain('did not evaluate 5 of 7 dimensions')
    // The weight is what turns the count into a claim about the score.
    expect(text).toContain('60%')
  })

  it('states the coverage denominator and the recall denominator separately', async () => {
    const { wrapper } = await mountReportWithFetch(report())
    const text = wrapper.find('#report-methodology').text()

    expect(text).toContain('capabilities in the map that were in scope for scoring')
    expect(text).toContain('entry points found by independent enumeration')
    // The arithmetic itself, not just the percentages: 2 ÷ 3 and 5 ÷ 8 are
    // different denominators, and a reader who assumes they share one is the
    // reader §6.4.1 warns about.
    expect(text).toContain('2 ÷ 3')
    expect(text).toContain('5 ÷ 8')
  })

  it('separates simulated findings from reproduced ones', async () => {
    const { wrapper } = await mountReportWithFetch(report())
    const text = wrapper.find('#report-methodology').text()

    expect(text).toContain('Reproduced — observed against the running target')
    expect(text).toContain('Simulated — a model’s hypothesis about a user’s reaction')
  })

  it('lists every limitation the run declared, with its detail', async () => {
    const { wrapper } = await mountReportWithFetch(report())
    const text = wrapper.find('#report-methodology').text()

    expect(text).toContain('The score carries measured run-to-run variance')
    expect(text).toContain('±5.95 points')
    expect(text).toContain('5 of 7 dimensions were not evaluated')
  })

  // AC4: not collapsible and not strippable. A <details> here would let the
  // one section stating what the report cannot support default to closed,
  // which a reader cannot distinguish from it not being shipped.
  it('does not put the section behind a disclosure widget', async () => {
    const { wrapper } = await mountReportWithFetch(report())
    expect(wrapper.find('#report-methodology').findAll('details')).toHaveLength(0)
  })

  it('says so, rather than rendering silence, when the payload carries no methodology block', async () => {
    const base = report() as Record<string, unknown>
    delete base.methodology
    const { wrapper } = await mountReportWithFetch(base)

    const text = wrapper.find('#report-methodology').text()
    expect(text).toContain('predates the Methodology & limitations block')
    // The failure mode this whole section exists to remove: an empty section
    // reads as a report with no limits to declare.
    expect(text).not.toBe('Methodology & limitations')
  })

  // AC1's hardest case. A 409 means there is no report payload at all, so
  // this block is built from what the error's own details establish — and a
  // withheld run silently omitting its methodology is the same defect as a
  // scored one omitting it, with less for the reader to go on.
  it('renders the section on a withheld run, which has no report payload', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(409, {
        error: {
          code: 'conflict',
          message: 'This run finished without scoring any capability, so there is no assessment to show.',
          details: { reason: 'no_tested_capability', capabilities_mapped: 67, dimensions_recorded: 0 },
        },
      }),
    )
    const { wrapper } = await mountReport()

    const text = wrapper.text()
    expect(text).toContain('Methodology & limitations')
    expect(text).toContain('None of the seven dimensions was evaluated')
    expect(text).toContain('Coverage is 0 of 67 mapped capabilities')
    expect(text).toContain('No recall estimate was computed')
  })
})
