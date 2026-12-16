import { describe, expect, it } from 'vitest'

import { renderBriefMarkdown } from '../brief'
import {
  buildCapabilityMapBrief,
  buildDashboardBrief,
  buildFindingBrief,
  buildFindingsBrief,
  methodologySentence,
  buildRunBrief,
  type FindingLike,
  type ReportLike,
} from '../briefs'

const NOW = new Date('2026-08-17T09:00:00Z')

function integrity(overrides: Partial<ReportLike['score_integrity']> = {}) {
  return {
    coverage_percent: 61.7,
    recall_estimate_percent: 78,
    recall_floor_percent: 60,
    low_confidence_map: false,
    comprehension_misses: [],
    coverage_gaps: [],
    skills_bundle_version: 'skills@2.1.0',
    scoring_strategy_id: 'weighted-v3',
    runner_version: 'runner@0.9.4',
    model_version: 'claude-opus-5',
    run_mode: 'live',
    ...overrides,
  }
}

function report(overrides: Partial<ReportLike> = {}): ReportLike {
  return {
    scoring_strategy: 'weighted-v3',
    product_score: 72.4,
    product_grade: 'C',
    coverage_percent: 61.7,
    recall_estimate_percent: 78,
    recall_floor_percent: 60,
    is_baseline: false,
    capabilities: [
      {
        capability_key: 'web:/checkout:apply-promo',
        name: 'Apply a promo code',
        criticality: 'critical',
        status: 'tested',
        score: 68,
        grade: 'D',
        dimensions: [],
      },
      {
        capability_key: 'api:budget:view-budget',
        name: 'View budget',
        criticality: 'medium',
        status: 'blocked',
        dimensions: [],
      },
    ],
    coverage_gaps: [
      {
        capability_key: 'api:budget:view-budget',
        name: 'View budget',
        criticality: 'medium',
        status: 'blocked',
        reason: 'not_assessed: the testing phase produced no result',
      },
    ],
    dimension_rollups: [{ dimension: 'functional', score: 72, grade: 'C', sample_size: 9 }],
    score_integrity: integrity(),
    methodology: {
      dimensions_evaluated: [
        { dimension: 'functional', label: 'D1 · Functional correctness', weight_percent: 30, sample_size: 9 },
      ],
      dimensions_not_evaluated: [
        {
          dimension: 'reliability',
          label: 'D2 · Reliability & error handling',
          weight_percent: 10,
          sample_size: 0,
        },
        { dimension: 'usability', label: 'D3 · Usability', weight_percent: 15, sample_size: 0 },
        { dimension: 'documentation', label: 'D4 · Documentation', weight_percent: 15, sample_size: 0 },
        { dimension: 'visual', label: 'D5 · Visual quality', weight_percent: 10, sample_size: 0 },
        { dimension: 'performance', label: 'D6 · Performance', weight_percent: 10, sample_size: 0 },
        { dimension: 'security', label: 'D7 · Security', weight_percent: 10, sample_size: 0 },
      ],
      unevaluated_weight_percent: 70,
      coverage: {
        percent: 61.7,
        numerator: 1,
        denominator: 2,
        numerator_label:
          'capabilities with at least one dimension result backed by something the run observed',
        denominator_label:
          'capabilities in the map that were in scope for scoring, including those the run could not reach',
      },
      recall: {
        percent: 78,
        numerator: 7,
        denominator: 9,
        numerator_label:
          'entry points found by independent enumeration that the Capability Map also contained',
        denominator_label:
          'entry points found by independent enumeration, whether or not the map contained them',
      },
      finding_provenance: [{ source: 'reproduced', basis: 'reproduced', count: 1, scored_into: true }],
      limitations: [
        {
          id: 'finding_set_stability',
          title: 'Repeat runs do not return identical finding sets',
          detail: 'NFR-14 has not reached its 0.8 target on the M0 corpus.',
        },
      ],
    },
    ...overrides,
  }
}

function finding(overrides: Partial<FindingLike> = {}): FindingLike {
  return {
    capability_key: 'web:/checkout:apply-promo',
    dimension: 'functional',
    severity: 'high',
    title: 'Promo code silently ignored on checkout',
    user_impact: 'A shopper who enters a valid promo code is charged full price with no error.',
    location: { kind: 'route', value: '/checkout', line: 42 },
    expected_behavior: 'The discount is applied and the total updates.',
    observed_behavior: 'The field clears and the total is unchanged.',
    reproduction_steps: ['Open /checkout', 'Enter SAVE10', 'Submit'],
    evidence: [{ kind: 'screenshot', ref: 'shot-1.png', caption: 'total unchanged', captured: true }],
    recommendation: { summary: 'Surface a validation error', detail: 'Reject unknown codes explicitly.' },
    source: 'reproduced',
    confidence: 'tested',
    ...overrides,
  }
}

describe('buildRunBrief', () => {
  // FR-6.5 (gap register #186). The brief is what gets pasted into a ticket
  // or a channel, which is exactly where a report's limits get lost — so the
  // section travels with it rather than staying on a screen the reader closed.
  describe('methodology & limitations', () => {
    it('names every dimension the run did not evaluate', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
      expect(md).toContain('Methodology & limitations')
      expect(md).toContain('did not evaluate 6 of 7 dimensions')
      expect(md).toContain('D7 · Security')
      expect(md).toContain('70% of the weighting')
    })

    it('shows coverage and recall dividing by different denominators', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
      expect(md).toContain('1 ÷ 2')
      expect(md).toContain('7 ÷ 9')
      expect(md).toContain('capabilities in the map that were in scope for scoring')
      expect(md).toContain('entry points found by independent enumeration')
    })

    it('carries the stated limitations rather than only the numbers', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
      expect(md).toContain('Repeat runs do not return identical finding sets')
      expect(md).toContain('NFR-14 has not reached its 0.8 target')
    })

    it('says the block is missing rather than dropping the section', () => {
      const md = renderBriefMarkdown(
        buildRunBrief({ runId: 'run_1', report: report({ methodology: undefined }), now: NOW }),
      )
      expect(md).toContain('Methodology & limitations')
      expect(md).toContain('predates the Methodology & limitations block')
    })
  })

  it('prints the measured verdict when there is one', () => {
    const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
    expect(md).toContain('**Product score:** 72.4 · C')
  })

  // docs/adr/0030 — the defect this replaced published `0 · F` for a run that
  // never reached a capability, which reads as a verdict on the product rather
  // than on the run.
  it('prints the withheld reason instead of a zero when nothing scored', () => {
    const md = renderBriefMarkdown(
      buildRunBrief({
        runId: 'run_1',
        report: report({
          product_score: null,
          product_grade: '',
          score_withheld_reason: 'every capability in the map was blocked',
        }),
        now: NOW,
      }),
    )
    const verdict = md.split('\n').find((line) => line.startsWith('**Product score:**'))
    expect(verdict).toBe('**Product score:** Withheld — every capability in the map was blocked  ')
    // No number and no letter grade anywhere on that line — the whole point of
    // ADR 0030 is that an unmeasured run publishes neither.
    expect(verdict).not.toMatch(/\d/)
    expect(verdict).not.toMatch(/·\s*[A-F]\b/)
  })

  // This line is the one most likely to be pasted into a ticket, and
  // "Withheld" over a voided run tells the reader to go and look at the
  // product. The whole point of voiding is that they should look at us.
  it('names a voided run voided, with its date, rather than merely withheld', () => {
    const md = renderBriefMarkdown(
      buildRunBrief({
        runId: 'run_1',
        report: report({
          product_score: null,
          product_grade: '',
          score_withheld_reason: 'the identity never decrypted',
          voided: { at: '2026-08-27T04:59:27.930547000Z', reason: 'the identity never decrypted' },
        }),
        now: NOW,
      }),
    )
    const verdict = md.split('\n').find((line) => line.startsWith('**Product score:**'))
    expect(verdict).toBe('**Product score:** Voided 2026-08-27 — the identity never decrypted  ')
    expect(verdict).not.toContain('Withheld')
  })

  it('falls back to a bare Voided when a voided run carries no timestamp', () => {
    const md = renderBriefMarkdown(
      buildRunBrief({
        runId: 'run_1',
        report: report({
          product_score: null,
          product_grade: '',
          score_withheld_reason: '',
          voided: { at: '', reason: 'withdrawn' },
        }),
        now: NOW,
      }),
    )
    expect(md).toContain('**Product score:** Voided')
    expect(md).not.toContain('Withheld')
  })

  it('withholds the verdict when the run mode is not one a reader can trust', () => {
    const md = renderBriefMarkdown(
      buildRunBrief({
        runId: 'run_1',
        report: report({ score_integrity: integrity({ run_mode: '' }) }),
        now: NOW,
      }),
    )
    expect(md).toContain('**Product score:** Withheld')
    expect(md).not.toContain('72.4')
  })

  // The report has rendered absence as completeness before; the brief must
  // not. Five of seven dimensions are unscored in this release, and a table
  // built from the rollups alone would show two clean rows and no hint that
  // five questions were never asked.
  it('lists every dimension, marking the ones the run never scored', () => {
    const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
    expect(md).toContain('D1 · Functional correctness')
    for (const name of ['D2 · Reliability', 'D3 · Usability', 'D7 · Security']) {
      expect(md).toContain(name)
    }
    expect((md.match(/Not scored in this run/g) ?? []).length).toBe(6)
  })

  it('states the true denominator for coverage rather than a bare count', () => {
    const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
    expect(md).toContain('1 of 2 capabilities tested or partially tested')
  })

  it('names every coverage gap with the reason it produced no score', () => {
    const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
    expect(md).toContain('Coverage gaps (1 of 2 capabilities)')
    expect(md).toContain('not_assessed: the testing phase produced no result')
  })

  // A production run reached 6 of 79 capabilities and scored the other 73 on
  // documentation alone, which is read from the repository. Before the
  // `unreached` status those 73 left the gap list, entered the coverage
  // numerator and took a grade. The brief is what gets pasted into a ticket, so
  // these tests are about that run not reading as near-total coverage there.
  describe('capabilities the run never reached', () => {
    function unreachedReport() {
      return report({
        capabilities: [
          {
            capability_key: 'web:/checkout:apply-promo',
            name: 'Apply a promo code',
            criticality: 'critical',
            status: 'tested',
            score: 68,
            grade: 'D',
            dimensions: [],
          },
          {
            capability_key: 'android:app:sign-in',
            name: 'Sign in on Android',
            criticality: 'critical',
            status: 'unreached',
            dimensions: [],
          },
        ],
        coverage_gaps: [
          {
            capability_key: 'android:app:sign-in',
            name: 'Sign in on Android',
            criticality: 'critical',
            status: 'unreached',
            reason: 'mobile_unavailable: the runner host has no JDK, so the app was never built',
          },
        ],
      })
    }

    // "Excluded" is this product's word for a capability a human took out of
    // scope. Printing it over one the platform could not reach tells the reader
    // they made a decision they did not make.
    it('names the status "Not reached", never "Excluded" and never the wire value', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: unreachedReport(), now: NOW }))
      expect(md).toContain('| Not reached |')
      expect(md).not.toContain('Excluded')
      expect(md).not.toContain('| unreached |')
    })

    // The capability carries a documentation score and no measurement of
    // itself, so it is neither covered nor blocked. It must stay out of the
    // coverage numerator and out of the blocked count, and still be counted
    // somewhere — otherwise the number exists nowhere in the pasted artifact.
    it('keeps it out of the coverage numerator and states it on its own line', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: unreachedReport(), now: NOW }))
      expect(md).toContain('1 of 2 capabilities tested or partially tested')
      expect(md).toContain('**Not reached:** 1 of 2 capabilities scored on documentation alone')
      expect(md).not.toContain('Blocked')
    })

    it('says none rather than dropping the line when the run reached everything', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
      expect(md).toContain('**Not reached:** None')
    })

    // The old lede said these capabilities produced no score, which is false of
    // an unreached row: the documentation dimension scored it, and a reader who
    // finds that grade after being told no score exists stops trusting the
    // sentence rather than the number.
    it('does not claim a gap produced no score at all', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: unreachedReport(), now: NOW }))
      expect(md).not.toContain('These capabilities produced no score')
      expect(md).toContain('None of these capabilities was measured')
      expect(md).toContain('carries only a documentation score')
      expect(md).toContain('mobile_unavailable')
    })

    it('does not promise the scope line covers only capabilities without a score', () => {
      const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: unreachedReport(), now: NOW }))
      expect(md).toContain('including the 1 the run did not measure')
    })
  })

  it('says the configuration was not recorded rather than printing zeroes', () => {
    const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
    expect(md).toContain('Not recorded.')
    expect(md).not.toContain('0 selected of 0 mapped')
  })

  it('carries the provenance needed to trace it back to the run', () => {
    const md = renderBriefMarkdown(buildRunBrief({ runId: 'run_1', report: report(), now: NOW }))
    expect(md).toContain('**Run:** run_1')
    expect(md).toContain('**Generated:** 2026-08-17 09:00:00 UTC')
    expect(md).toContain('**Runner:** runner@0.9.4')
    expect(md).toContain('**Model:** claude-opus-5')
    expect(md).toContain('**Run mode:** Live')
  })
})

const basis = () => ({
  percent: 100,
  numerator: 1,
  denominator: 1,
  numerator_label: 'n',
  denominator_label: 'd',
})

describe('methodologySentence', () => {
  const dim = (dimension: string, label: string, weight: number, samples = 0) => ({
    dimension,
    label,
    weight_percent: weight,
    sample_size: samples,
  })

  // The defect a live all-API report surfaced. D3 and D5 cannot exist for an
  // HTTP endpoint, so filing them beside D6 told the reader 35% of the grade
  // went unmeasured when only D6's 10% ever could have been.
  it('separates what the run owed from what cannot exist for this product', () => {
    const text = methodologySentence({
      dimensions_evaluated: [dim('functional', 'D1 · Functional correctness', 30, 2)],
      dimensions_not_evaluated: [dim('performance', 'D6 · Performance', 10)],
      dimensions_not_applicable: [
        dim('usability', 'D3 · Usability', 15),
        dim('visual', 'D5 · Visual quality', 10),
      ],
      unevaluated_weight_percent: 10,
      not_applicable_weight_percent: 25,
      coverage: basis(),
      recall: basis(),
      finding_provenance: [],
      limitations: [],
    })

    expect(text).toContain('did not evaluate 1 of 4 dimensions: D6 · Performance')
    expect(text).toContain('carry 10% of the weighting')
    expect(text).not.toContain('35%')
    expect(text).toContain('2 more dimensions do not exist for this product at all')
    expect(text).toContain('a further 25%')
    expect(text).toContain('Nothing measures them on any re-run')
  })

  it('says so plainly when every applicable dimension was evaluated', () => {
    const text = methodologySentence({
      dimensions_evaluated: [dim('functional', 'D1 · Functional correctness', 30, 2)],
      dimensions_not_evaluated: [],
      dimensions_not_applicable: [dim('visual', 'D5 · Visual quality', 10)],
      unevaluated_weight_percent: 0,
      not_applicable_weight_percent: 10,
      coverage: basis(),
      recall: basis(),
      finding_provenance: [],
      limitations: [],
    })

    expect(text).toContain('evaluated every dimension that applies to this product')
    expect(text).toContain('1 more dimension does not exist')
    expect(text).toContain('Nothing measures it on any re-run')
  })

  // A report generated before the field existed carries no key for it. Absent
  // must read as "this report does not distinguish", never as "there were
  // none" — and the original sentence must come back verbatim.
  it('falls back to the original sentence for a report that predates the field', () => {
    const text = methodologySentence({
      dimensions_evaluated: [dim('functional', 'D1 · Functional correctness', 30, 2)],
      dimensions_not_evaluated: [dim('visual', 'D5 · Visual quality', 10)],
      unevaluated_weight_percent: 10,
      coverage: basis(),
      recall: basis(),
      finding_provenance: [],
      limitations: [],
    })

    expect(text).toBe(
      'This run did not evaluate 1 of 2 dimensions: D5 · Visual quality. Together they carry 10% of the weighting this score is defined against.',
    )
  })
})

describe('buildFindingsBrief', () => {
  it('declares a hand-picked subset in its scope line', () => {
    const md = renderBriefMarkdown(
      buildFindingsBrief({
        runId: 'run_1',
        findings: [finding()],
        totalCount: 47,
        selectionCount: 1,
        now: NOW,
      }),
    )
    expect(md).toContain('> 1 of 47 findings, selected by hand.')
    expect(md).toContain('it is not the run’s complete finding set')
  })

  // The run that prompted this filed four of its ten findings as one
  // observation about one README, once per capability. The brief listed all
  // four, at forty per cent of a document that promises a prioritized list.
  it('lists one entry for a defect recorded against four capabilities', () => {
    const docsFinding = (capability: string) =>
      finding({
        capability_key: capability,
        dimension: 'documentation',
        finding_type: 'missing-api-docs',
        severity: 'medium',
        title: `${capability} is undocumented`,
        location: { kind: 'doc', value: 'backend/README.md' },
      })

    const md = renderBriefMarkdown(
      buildFindingsBrief({
        runId: 'run_1',
        findings: [
          docsFinding('api:capabilities:list-capabilities'),
          docsFinding('api:evidence:list-evidence'),
          docsFinding('api:github:list-installations'),
          docsFinding('api:projects:create-project'),
        ],
        totalCount: 4,
        now: NOW,
      }),
    )

    expect(md).toContain('Findings (1)')
    expect(md).toContain('1 distinct defects: 3 of the findings were the same defect')
    // None is lost. Which APIs are undocumented is the content of the
    // finding, and folding must not cost a reader that.
    expect(md).toContain('api:evidence:list-evidence')
    expect(md).toContain('api:github:list-installations')
    expect(md).toContain('api:projects:create-project')
    // The summary counts what the list shows, or the brief argues with itself.
    expect(md).toContain('| Medium | 1 |')
  })

  it('leaves distinct findings alone and says nothing about folding', () => {
    const md = renderBriefMarkdown(
      buildFindingsBrief({
        runId: 'run_1',
        findings: [
          finding({ finding_type: 'missing-redirect' }),
          finding({
            capability_key: 'api:orders:list',
            finding_type: 'internal-server-error',
            severity: 'critical',
          }),
        ],
        totalCount: 2,
        now: NOW,
      }),
    )

    expect(md).toContain('Findings (2)')
    expect(md).not.toContain('the same defect')
  })

  it('does not claim a selection when the reader made none', () => {
    const md = renderBriefMarkdown(
      buildFindingsBrief({ runId: 'run_1', findings: [finding()], totalCount: 1, now: NOW }),
    )
    expect(md).toContain('> 1 of 1 findings in this run.')
    expect(md).not.toContain('selected by hand')
    expect(md).not.toContain('This is a subset')
  })

  it('names the filters that narrowed the list', () => {
    const md = renderBriefMarkdown(
      buildFindingsBrief({
        runId: 'run_1',
        findings: [],
        totalCount: 12,
        filters: ['severity: critical', 'dimension: functional'],
        now: NOW,
      }),
    )
    expect(md).toContain('Filters applied: severity: critical, dimension: functional.')
  })

  it('counts every severity, including the ones with none', () => {
    const md = renderBriefMarkdown(
      buildFindingsBrief({ runId: 'run_1', findings: [finding()], totalCount: 1, now: NOW }),
    )
    expect(md).toContain('| High | 1 |')
    expect(md).toContain('| Critical | 0 |')
  })

  it('keeps unconfirmed findings visible and labelled as not-bugs', () => {
    const md = renderBriefMarkdown(
      buildFindingsBrief({
        runId: 'run_1',
        findings: [],
        totalCount: 0,
        unconfirmed: [finding({ title: 'Maybe a race', source: 'unconfirmed' })],
        now: NOW,
      }),
    )
    expect(md).toContain('Not classified as bugs (1)')
    expect(md).toContain('FR-3.3')
    expect(md).toContain('Maybe a race')
  })
})

describe('buildFindingBrief', () => {
  it('renders impact, expected, observed, steps, evidence and recommendation', () => {
    const md = renderBriefMarkdown(buildFindingBrief({ finding: finding(), runId: 'run_1', now: NOW }))
    expect(md).toContain('**User impact.** A shopper who enters a valid promo code')
    expect(md).toContain('**Expected.** The discount is applied')
    expect(md).toContain('**Observed.** The field clears')
    expect(md).toContain('1. Open /checkout')
    expect(md).toContain('shot-1.png')
    expect(md).toContain('**Recommendation.** Surface a validation error')
    expect(md).toContain('/checkout:42 (route)')
  })

  // A finding claiming `source: reproduced` with no steps is a known defect in
  // this product's seed data. The brief has to make that visible, not tidy it
  // away by dropping the heading.
  it('says outright when a finding recorded no reproduction steps', () => {
    const md = renderBriefMarkdown(
      buildFindingBrief({ finding: finding({ reproduction_steps: undefined }), now: NOW }),
    )
    expect(md).toContain('**Reproduction.** No steps were recorded for this finding.')
  })

  it('distinguishes evidence that was never checked from evidence that failed the check', () => {
    const notRecorded = renderBriefMarkdown(
      buildFindingBrief({
        finding: finding({ evidence: [{ kind: 'log', ref: 'a.log' }] }),
        now: NOW,
      }),
    )
    const notCaptured = renderBriefMarkdown(
      buildFindingBrief({
        finding: finding({ evidence: [{ kind: 'log', ref: 'a.log', captured: false }] }),
        now: NOW,
      }),
    )
    expect(notRecorded).toContain('not recorded')
    expect(notCaptured).toContain('| no |')
  })
})

describe('buildDashboardBrief', () => {
  it('reads Withheld, not a zero and not a blank, for a run whose score was withheld', () => {
    const md = renderBriefMarkdown(
      buildDashboardBrief({
        runs: [
          { run_id: 'run_1', status: 'completed', product_score: null, run_mode: 'live' },
          { run_id: 'run_2', status: 'completed', product_score: 88, product_grade: 'B', run_mode: 'live' },
        ],
        now: NOW,
      }),
    )
    expect(md).toContain('| run_1 |  | Completed | Withheld |')
    expect(md).toContain('| run_2 |  | Completed | 88 · B |')
  })

  it('separates a voided run from one that never produced a score', () => {
    const md = renderBriefMarkdown(
      buildDashboardBrief({
        runs: [
          { run_id: 'run_1', status: 'completed', product_score: null, run_mode: 'live' },
          {
            run_id: 'run_2',
            status: 'completed',
            product_score: null,
            run_mode: 'live',
            voided: { at: '2026-08-27T04:59:27Z', reason: 'the apparatus failed, not the target' },
          },
        ],
        now: NOW,
      }),
    )
    expect(md).toContain('| run_1 |  | Completed | Withheld |')
    expect(md).toContain('| run_2 |  | Completed | Voided |')
  })
})

describe('buildCapabilityMapBrief', () => {
  it('summarises by surface and declares a filtered subset', () => {
    const md = renderBriefMarkdown(
      buildCapabilityMapBrief({
        projectId: 'proj_1',
        projectName: 'example-math',
        capabilities: [
          {
            capability_key: 'web:/login:sign-in',
            name: 'Sign in',
            surface: 'web',
            criticality: 'critical',
            in_scope: true,
          },
        ],
        totalCount: 90,
        filters: ['surface: web'],
        now: NOW,
      }),
    )
    expect(md).toContain('# Capability map — example-math')
    expect(md).toContain('> 1 of 90 capabilities in this project’s map.')
    expect(md).toContain('This is a subset')
    expect(md).toContain('| web | 1 |')
  })
})
