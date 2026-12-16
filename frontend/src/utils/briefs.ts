// What each brief says. `brief.ts` decides how it is written; this file
// decides what goes in it, and it is the only file that has to know that a
// coverage gap is a different thing from a capability.
//
// The input types here are deliberately structural and narrower than the DTOs
// the pages hold. ReportPage.vue's ReportResponse has thirty-odd fields; a run
// brief needs about twenty of them, and declaring those twenty here means the
// contract between a page and its brief is written down rather than implied by
// whatever the page happened to fetch. TypeScript's structural typing makes
// the page's richer object satisfy the narrower type with no adapter and no
// import from a `.vue` file.
//
// Two content rules run through everything below, and both exist because the
// report has broken them before:
//
//  1. A score that was never measured is *withheld*, never zero
//     (docs/adr/0030). A brief that prints "0 · F" for a run that reached no
//     capability is a brief that says the product failed when the run did.
//  2. Absence is stated, never omitted. Every table that can be partial
//     carries its true denominator, every dimension the run did not score is
//     listed as not scored rather than left out, and a brief of a selection
//     says so in its scope line. A reader must not be able to mistake a short
//     list for a complete one.

import type { BriefDocument, BriefFact, BriefSection } from './brief'
import { briefTimestamp } from './brief'
import { groupFindings, groupNote } from './findingGroups'
import { DIMENSION_ORDER, dimensionLabel } from './dimensions'
import { scoreIsWithheld } from './runMode'

// --- shared shapes -------------------------------------------------------

export interface DimensionScoreLike {
  dimension: string
  score: number
  confidence: string
  effective_weight: number
  blocked_reason?: string
  rationale?: string
  finding_count: number
  scenarios_run?: number
}

export interface CapabilityLike {
  capability_key: string
  name: string
  criticality: string
  status: string
  score?: number
  grade?: string
  dimensions: DimensionScoreLike[]
}

export interface CoverageGapLike {
  capability_key: string
  name: string
  criticality: string
  status: string
  reason: string
}

export interface DimensionRollupLike {
  dimension: string
  score: number
  grade: string
  sample_size: number
}

export interface ScoreIntegrityLike {
  coverage_percent: number
  recall_estimate_percent: number
  recall_floor_percent: number
  low_confidence_map: boolean
  comprehension_misses: string[]
  coverage_gaps: CoverageGapLike[]
  capability_edits?: {
    added: number
    edited: number
    removed: number
    detail?: { capability_key: string; provenance: string; actor: string }[]
  }
  skills_bundle_version: string
  scoring_strategy_id: string
  runner_version: string
  model_version: string
  run_mode: string
  budget?: { max_usd: number; spent_usd: number; status: string }
  effective_config?: {
    scope_preset?: string
    max_budget_usd?: number
    max_turns?: number
    timebox_minutes?: number
    capabilities_mapped: number
    capabilities_selected: number
    capabilities_out_of_scope: number
    selected_criticality?: string
  }
}

export interface ReportLike {
  scoring_strategy: string
  // Nullable because the backend withholds it rather than sending 0 when
  // nothing scored (docs/adr/0030). Optional as well, so that a brief built
  // from a payload predating that change still type-checks.
  product_score?: number | null
  product_grade?: string
  // PRD §6.3's interval. Optional the same way product_grade is: a payload
  // predating it still type-checks, and a brief built from one simply carries
  // no range. Present whenever NFR-9's measured spread is outside target.
  product_score_interval?: {
    half_width_points: number
    grade_range?: string[]
  }
  score_withheld_reason?: string
  // A withheld score and a withdrawn one read identically without this: both
  // arrive as a null product_score carrying a sentence. The difference is who
  // the reader should go and look at — the product, or us — so the verdict
  // line says which. See ADR 0047.
  voided?: { at: string; reason: string }
  coverage_percent: number
  recall_estimate_percent: number
  recall_floor_percent: number
  is_baseline: boolean
  capabilities: CapabilityLike[]
  coverage_gaps: CoverageGapLike[]
  dimension_rollups: DimensionRollupLike[]
  score_integrity: ScoreIntegrityLike
  // FR-6.5. Optional so a brief built from a payload predating the block
  // still type-checks; a brief built from one says so rather than omitting
  // the section, which would read as a run with no limits to declare.
  methodology?: MethodologyLike
}

/** Mirrors backend/internal/scoring/methodology.go — FR-6.5's Methodology &
 *  Limitations section. The brief renders it from the same payload the report
 *  screen does, so what someone pastes into a ticket carries the same
 *  disclosure the screen showed them. */
export interface MethodologyLike {
  dimensions_evaluated: readonly {
    dimension: string
    label: string
    weight_percent: number
    sample_size: number
  }[]
  dimensions_not_evaluated: readonly {
    dimension: string
    label: string
    weight_percent: number
    sample_size: number
  }[]
  // Optional: a report generated before this field existed has no key for it,
  // and absent must read as "this report does not distinguish", never as
  // "there were none".
  dimensions_not_applicable?: readonly {
    dimension: string
    label: string
    weight_percent: number
    sample_size: number
  }[]
  unevaluated_weight_percent: number
  not_applicable_weight_percent?: number
  coverage: MeasurementBasisLike
  recall: MeasurementBasisLike
  finding_provenance: readonly {
    source: string
    basis: string
    count: number
    scored_into: boolean
  }[]
  limitations: readonly { id: string; title: string; detail: string }[]
}

export interface MeasurementBasisLike {
  percent: number
  numerator: number
  denominator: number
  numerator_label: string
  denominator_label: string
}

export interface FindingLike {
  capability_key: string
  dimension: string
  finding_type?: string
  severity: string
  title: string
  user_impact: string
  location: { kind: string; value: string; line?: number }
  expected_behavior: string
  observed_behavior: string
  reproduction_steps?: readonly string[]
  evidence: readonly { kind: string; ref: string; caption?: string; captured?: boolean }[]
  recommendation: { summary?: string; detail?: string } | string
  effort_estimate?: string
  source?: string
  confidence?: string
}

// --- shared helpers ------------------------------------------------------

/**
 * The methodology headline, in two clauses because the reader's next action
 * differs between them.
 *
 * What the run owed and did not deliver is fixable — a credential, a probe we
 * have not built, a longer clock. What cannot exist for this product is not,
 * and no re-run changes it. Stated as one number they read as one hole: an
 * all-API product was told 35% of its grade went unevaluated when only D6's
 * 10% ever could have been, because D3 and D5 have nothing to measure on an
 * HTTP endpoint. See backend/internal/scoring/methodology.go.
 */
export function methodologySentence(methodology: MethodologyLike): string {
  const missing = methodology.dimensions_not_evaluated
  const inapplicable = methodology.dimensions_not_applicable ?? []
  const total = methodology.dimensions_evaluated.length + missing.length + inapplicable.length

  const inapplicableClause =
    inapplicable.length === 0
      ? ''
      : ` ${inapplicable.length} more ${
          inapplicable.length === 1 ? 'dimension does' : 'dimensions do'
        } not exist for this product at all — ${inapplicable
          .map((row) => row.label)
          .join(', ')} — carrying a further ${
          methodology.not_applicable_weight_percent ?? 0
        }%. Nothing measures ${inapplicable.length === 1 ? 'it' : 'them'} on any re-run.`

  if (missing.length === 0) {
    return inapplicable.length === 0
      ? 'This run evaluated all seven dimensions.'
      : `This run evaluated every dimension that applies to this product.${inapplicableClause}`
  }
  return `This run did not evaluate ${missing.length} of ${total} dimensions: ${missing
    .map((row) => row.label)
    .join(', ')}. Together they carry ${
    methodology.unevaluated_weight_percent
  }% of the weighting this score is defined against.${inapplicableClause}`
}

const TITLE_CASE: Record<string, string> = {
  tested: 'Tested',
  partial: 'Partial',
  blocked: 'Blocked',
  // "Not reached" and never "Excluded": excluded is this product's word for a
  // capability a human took out of scope, and printing it over one the platform
  // failed to reach tells the reader they made a decision they did not make.
  // Without the key at all, `label` would pass the wire value through and the
  // status column would read a bare lowercase "unreached" beside "Blocked".
  unreached: 'Not reached',
  excluded: 'Excluded',
  inferred: 'Inferred',
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  live: 'Live',
  replay: 'Replay',
  // Run statuses. Present for the same reason as the rest: a brief is prose,
  // and a table cell reading "completed" next to one reading "Withheld" looks
  // like two different kinds of value rather than two answers to the same
  // question.
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
  degraded: 'Degraded',
  unset: 'No ceiling configured',
  ok: 'Within budget',
  // Capability-map provenance, matching CapabilityMapPage's own wording.
  auto: 'Auto',
  user_added: 'User added',
  user_edited: 'User edited',
  user_removed: 'User removed',
}

/** Wire values are lowercase; a brief is prose. Unknown values pass through
 *  unchanged rather than becoming an empty cell — an unfamiliar word is
 *  readable, a blank is not. */
function label(value: string | undefined): string {
  if (!value) return ''
  return TITLE_CASE[value] ?? value
}

function percent(value: number | undefined): string {
  return typeof value === 'number' ? `${Math.round(value * 10) / 10}%` : 'not reported'
}

function usd(value: number | undefined): string {
  return typeof value === 'number' ? `$${value.toFixed(2)}` : 'not reported'
}

/**
 * `72 ±5.95 · C (could be D–B)`, or the withheld sentence. Never `0 · F` for an
 * unmeasured run.
 *
 * A brief is the copy-paste artifact — it ends up in a Slack message or a
 * ticket, detached from the score surface that qualified it. If the interval
 * were dropped here, the one rendering most likely to be quoted at someone
 * would be the one claiming the most precision. PRD §6.3 applies wherever the
 * number goes, not just on screen.
 */
function verdictLine(report: ReportLike): string {
  if (scoreIsWithheld(report.score_integrity.run_mode, report.product_score)) {
    const reason = report.score_withheld_reason?.trim()
    // "Withheld" says the run never produced a number. A voided run did
    // produce one and had it withdrawn, by a person, for a stated reason —
    // and this is the line most likely to be pasted into a ticket, so it is
    // the worst place to make the two look the same.
    const verb = report.voided
      ? `Voided${report.voided.at ? ` ${report.voided.at.slice(0, 10)}` : ''}`
      : 'Withheld'
    return reason ? `${verb} — ${reason}` : verb
  }
  const score = Math.round((report.product_score ?? 0) * 10) / 10
  const interval = report.product_score_interval
  const value = interval ? `${score} ±${Number(interval.half_width_points.toFixed(2))}` : String(score)
  if (!report.product_grade) return value

  const range = interval?.grade_range ?? []
  const qualifier = range.length > 1 ? ` (could be ${range[range.length - 1]}–${range[0]})` : ''
  return `${value} · ${report.product_grade}${qualifier}`
}

function recommendationText(value: FindingLike['recommendation']): string {
  if (typeof value === 'string') return value
  return [value?.summary, value?.detail].filter((part) => !!part && part.trim().length > 0).join('\n\n')
}

function locationText(location: FindingLike['location']): string {
  const suffix = typeof location.line === 'number' ? `:${location.line}` : ''
  return `${location.value}${suffix} (${location.kind})`
}

/** The provenance facts every brief carries, so any brief can be traced back
 *  to the run and the versions that produced it. */
function provenanceFacts(
  integrity: ScoreIntegrityLike | undefined,
  extra: BriefFact[],
  now: Date | undefined,
): BriefFact[] {
  const facts: BriefFact[] = [...extra, { label: 'Generated', value: briefTimestamp(now) }]
  if (integrity) {
    facts.push(
      { label: 'Run mode', value: label(integrity.run_mode) || 'Unknown' },
      { label: 'Runner', value: integrity.runner_version },
      { label: 'Model', value: integrity.model_version },
      { label: 'Skills bundle', value: integrity.skills_bundle_version },
      { label: 'Scoring strategy', value: integrity.scoring_strategy_id },
    )
  }
  return facts.filter((fact) => fact.value !== undefined && String(fact.value).trim().length > 0)
}

// --- run brief -----------------------------------------------------------

export interface RunBriefInput {
  runId: string
  report: ReportLike
  /** Project or target name, when the page knows one. The run ID alone is a
   *  poor title for something a person is about to paste into a ticket. */
  targetLabel?: string
  sourceUrl?: string
  now?: Date
}

/**
 * The whole run: verdict, what was measured, what was not, and under what
 * configuration.
 *
 * The dimensions table is built from DIMENSION_ORDER rather than from
 * `dimension_rollups`, because a dimension this release does not score is
 * absent from the rollups entirely. Iterating the rollups would produce a
 * table of two rows that reads as "the run looked at two dimensions and found
 * them fine", with no way to tell that five were never in scope.
 */
export function buildRunBrief(input: RunBriefInput): BriefDocument {
  const { report, runId } = input
  const integrity = report.score_integrity
  const capabilities = report.capabilities ?? []
  const gaps = report.coverage_gaps ?? []
  const scored = capabilities.filter((row) => row.status === 'tested' || row.status === 'partial')
  // Not folded into `scored`: an unreached capability was scored on its
  // documentation and on nothing else, and documentation is assessed by reading
  // the repository, so counting it as covered is exactly the mistake the status
  // exists to undo.
  const unreached = capabilities.filter((row) => row.status === 'unreached')

  const rollupByDimension = new Map(report.dimension_rollups.map((row) => [row.dimension, row]))
  // Two reasons a dimension has no rollup, and they are not the same fact.
  // "Not scored in this run" over a dimension that cannot exist for this
  // product reads as a hole the next run could fill; it never will.
  const inapplicableDimensions = new Set(
    (report.methodology?.dimensions_not_applicable ?? []).map((row) => row.dimension),
  )
  const dimensionRows = DIMENSION_ORDER.map((dimension) => {
    const rollup = rollupByDimension.get(dimension)
    if (rollup) {
      return [
        dimensionLabel(dimension),
        String(Math.round(rollup.score * 10) / 10),
        rollup.grade,
        String(rollup.sample_size),
      ]
    }
    return [
      dimensionLabel(dimension),
      inapplicableDimensions.has(dimension) ? 'Does not exist for this product' : 'Not scored in this run',
      '—',
      '0',
    ]
  })

  const sections: BriefSection[] = [
    {
      heading: 'Verdict',
      blocks: [
        {
          kind: 'facts',
          entries: [
            { label: 'Product score', value: verdictLine(report) },
            {
              label: 'Coverage',
              value: `${percent(report.coverage_percent)} — ${scored.length} of ${capabilities.length} capabilities tested or partially tested`,
            },
            // A separate line rather than a qualifier on the coverage one,
            // because the two answer different questions and the brief is the
            // artifact that gets pasted into a ticket without the report screen
            // around it. Nothing else here would carry the number: an unreached
            // capability is absent from the coverage numerator and itemised only
            // row by row in the gaps table below, so a run that reached 6 of 79
            // capabilities would be quoted as a coverage percentage with no sign
            // that most of the rest carry a documentation grade.
            {
              label: 'Not reached',
              value: unreached.length
                ? `${unreached.length} of ${capabilities.length} capabilities scored on documentation alone — read from the repository, with nothing in this run exercising the capability itself`
                : 'None — no capability was scored on its documentation alone',
            },
            {
              label: 'Recall estimate',
              value: `${percent(report.recall_estimate_percent)} (floor ${percent(report.recall_floor_percent)})`,
            },
            { label: 'Baseline run', value: report.is_baseline ? 'Yes' : 'No' },
            {
              label: 'Capability map confidence',
              value: integrity.low_confidence_map ? 'Low — comprehension was incomplete' : 'Normal',
            },
          ],
        },
      ],
    },
    {
      heading: 'Scoring dimensions',
      blocks: [
        {
          kind: 'table',
          headers: ['Dimension', 'Score', 'Grade', 'Findings sampled'],
          rows: dimensionRows,
          caption:
            'All seven PRD §6 dimensions are listed. A dimension this run did not score is shown as such rather than omitted — an absent row would read as a clean one.',
        },
      ],
    },
    {
      heading: `Capabilities (${capabilities.length})`,
      blocks: [
        {
          kind: 'table',
          headers: ['Capability', 'Key', 'Criticality', 'Status', 'Score'],
          rows: capabilities.map((row) => [
            row.name,
            row.capability_key,
            label(row.criticality),
            label(row.status),
            typeof row.score === 'number'
              ? `${Math.round(row.score * 10) / 10}${row.grade ? ` · ${row.grade}` : ''}`
              : 'Not scored',
          ]),
        },
      ],
    },
  ]

  sections.push({
    heading: `Coverage gaps (${gaps.length} of ${capabilities.length} capabilities)`,
    blocks: gaps.length
      ? [
          {
            kind: 'paragraph',
            text: 'None of these capabilities was measured. A blocked or excluded one carries no score at all; a capability marked Not reached carries only a documentation score, read from the repository rather than from the capability running. Each row is a question this run did not answer, not a capability that passed.',
          },
          {
            kind: 'table',
            headers: ['Capability', 'Key', 'Criticality', 'Status', 'Reason'],
            rows: gaps.map((gap) => [
              gap.name,
              gap.capability_key,
              label(gap.criticality),
              label(gap.status),
              gap.reason,
            ]),
          },
        ]
      : [{ kind: 'paragraph', text: 'None — every capability in the map produced a score.' }],
  })

  const misses = integrity.comprehension_misses ?? []
  sections.push({
    heading: `Comprehension misses (${misses.length})`,
    blocks: misses.length
      ? [
          {
            kind: 'paragraph',
            text: 'Capabilities a human identified that comprehension did not, recorded so the recall estimate can be read against something concrete.',
          },
          { kind: 'list', items: [...misses] },
        ]
      : [{ kind: 'paragraph', text: 'None recorded.' }],
  })

  const edits = integrity.capability_edits
  if (edits && (edits.added || edits.edited || edits.removed)) {
    sections.push({
      heading: 'Capability map edits',
      blocks: [
        {
          kind: 'facts',
          entries: [
            { label: 'Added', value: String(edits.added) },
            { label: 'Edited', value: String(edits.edited) },
            { label: 'Removed', value: String(edits.removed) },
          ],
        },
        ...(edits.detail?.length
          ? [
              {
                kind: 'table' as const,
                headers: ['Capability', 'Change', 'Actor'],
                rows: edits.detail.map((row) => [row.capability_key, row.provenance, row.actor]),
              },
            ]
          : []),
      ],
    })
  }

  const config = integrity.effective_config
  sections.push({
    heading: 'Run configuration',
    blocks: config
      ? [
          {
            kind: 'facts',
            entries: [
              { label: 'Scope preset', value: config.scope_preset ?? 'not recorded' },
              {
                label: 'Capabilities',
                value: `${config.capabilities_selected} selected of ${config.capabilities_mapped} mapped, ${config.capabilities_out_of_scope} out of scope`,
              },
              { label: 'Criticality filter', value: config.selected_criticality ?? 'none' },
              {
                label: 'Budget ceiling',
                value:
                  typeof config.max_budget_usd === 'number' ? usd(config.max_budget_usd) : 'none configured',
              },
              {
                label: 'Turn ceiling',
                value: config.max_turns ? String(config.max_turns) : 'none configured',
              },
              {
                label: 'Timebox',
                value: config.timebox_minutes ? `${config.timebox_minutes} min` : 'none configured',
              },
              ...(integrity.budget
                ? [
                    {
                      label: 'Spend',
                      value: `${usd(integrity.budget.spent_usd)} of ${usd(integrity.budget.max_usd)} — ${label(integrity.budget.status)}`,
                    },
                  ]
                : []),
            ],
          },
        ]
      : [
          {
            kind: 'paragraph',
            text: 'Not recorded. This run completed before the runner began stamping its effective configuration, which is a different fact from having run with no limits configured.',
          },
        ],
  })

  // FR-6.5, last per FR-6.1's report order. A brief is what gets pasted into
  // a ticket or a channel, which is exactly where a report's limits get lost
  // — so the section travels with it rather than staying on the screen the
  // reader has already closed.
  const methodology = report.methodology
  sections.push({
    heading: 'Methodology & limitations',
    blocks: methodology
      ? [
          {
            kind: 'paragraph',
            text: methodologySentence(methodology),
          },
          {
            kind: 'facts',
            entries: [
              {
                label: 'Coverage',
                value: `${percent(methodology.coverage.percent)} = ${methodology.coverage.numerator} ÷ ${methodology.coverage.denominator} — ${methodology.coverage.numerator_label}, out of ${methodology.coverage.denominator_label}`,
              },
              {
                label: 'Recall estimate',
                value: `${percent(methodology.recall.percent)} = ${methodology.recall.numerator} ÷ ${methodology.recall.denominator} — ${methodology.recall.numerator_label}, out of ${methodology.recall.denominator_label}`,
              },
            ],
          },
          ...(methodology.finding_provenance.length > 0
            ? [
                {
                  kind: 'table' as const,
                  headers: ['Source', 'What stands behind it', 'Findings', 'Scored'],
                  rows: methodology.finding_provenance.map((row) => [
                    row.source,
                    label(row.basis),
                    String(row.count),
                    row.scored_into ? 'yes' : 'no',
                  ]),
                },
              ]
            : []),
          {
            kind: 'table',
            headers: ['Limitation', 'What it means'],
            rows: methodology.limitations.map((row) => [row.title, row.detail]),
          },
        ]
      : [
          {
            kind: 'paragraph',
            text: 'Not recorded. This run predates the Methodology & limitations block, so the platform cannot state what it did not measure or how coverage and recall were computed for it.',
          },
        ],
  })

  return {
    title: `Run brief — ${input.targetLabel ?? runId}`,
    facts: provenanceFacts(
      integrity,
      [
        { label: 'Run', value: runId },
        ...(input.sourceUrl ? [{ label: 'Source', value: input.sourceUrl }] : []),
      ],
      input.now,
    ),
    scope: `Covers all ${capabilities.length} capabilities in this run's capability map, including the ${gaps.length} the run did not measure.`,
    sections,
  }
}

// --- finding briefs ------------------------------------------------------

/** One finding, rendered as a section. Shared by the single-finding brief and
 *  the findings-list brief so a finding reads identically whichever screen it
 *  was downloaded from. */
function findingSection(finding: FindingLike, heading: string, alsoAffects?: string | null): BriefSection {
  const blocks: BriefSection['blocks'] = [
    {
      kind: 'facts',
      entries: [
        { label: 'Severity', value: label(finding.severity) },
        { label: 'Dimension', value: dimensionLabel(finding.dimension) },
        { label: 'Capability', value: finding.capability_key },
        { label: 'Location', value: locationText(finding.location) },
        { label: 'Type', value: finding.finding_type ?? '' },
        { label: 'Effort', value: finding.effort_estimate ?? '' },
        { label: 'Source', value: label(finding.source) },
        { label: 'Confidence', value: label(finding.confidence) },
      ],
    },
    { kind: 'paragraph', text: `**User impact.** ${finding.user_impact}` },
    { kind: 'paragraph', text: `**Expected.** ${finding.expected_behavior}` },
    { kind: 'paragraph', text: `**Observed.** ${finding.observed_behavior}` },
  ]

  // Stated either way. A finding marked `reproduced` that carries no steps is
  // a real defect in the run's evidence, and a brief that simply omits the
  // heading hides it from the person best placed to notice.
  if (finding.reproduction_steps?.length) {
    blocks.push({ kind: 'paragraph', text: '**Reproduction.**' })
    blocks.push({ kind: 'list', ordered: true, items: [...finding.reproduction_steps] })
  } else {
    blocks.push({
      kind: 'paragraph',
      text: '**Reproduction.** No steps were recorded for this finding.',
    })
  }

  if (finding.evidence?.length) {
    blocks.push({
      kind: 'table',
      caption: '**Evidence.**',
      headers: ['Kind', 'Reference', 'Caption', 'Captured'],
      rows: finding.evidence.map((item) => [
        item.kind,
        item.ref,
        item.caption ?? '',
        // Three states, not two: a run predating the capture check recorded
        // nothing, which is not the same fact as "not captured".
        item.captured === undefined ? 'not recorded' : item.captured ? 'yes' : 'no',
      ]),
    })
  }

  const recommendation = recommendationText(finding.recommendation)
  if (recommendation) {
    blocks.push({ kind: 'paragraph', text: `**Recommendation.** ${recommendation}` })
  }

  // Last, and named rather than counted: which other capabilities carry the
  // same defect is the content of a grouped finding, not a footnote to it.
  if (alsoAffects) {
    blocks.push({ kind: 'paragraph', text: `**Also recorded against.** ${alsoAffects}` })
  }

  return { heading, blocks }
}

export interface FindingBriefInput {
  finding: FindingLike
  runId?: string
  findingId?: string
  sourceUrl?: string
  now?: Date
}

export function buildFindingBrief(input: FindingBriefInput): BriefDocument {
  const { finding } = input
  return {
    title: `Finding — ${finding.title}`,
    facts: provenanceFacts(
      undefined,
      [
        ...(input.runId ? [{ label: 'Run', value: input.runId }] : []),
        ...(input.findingId ? [{ label: 'Finding', value: input.findingId }] : []),
        ...(input.sourceUrl ? [{ label: 'Source', value: input.sourceUrl }] : []),
      ],
      input.now,
    ),
    sections: [findingSection(finding, 'Detail')],
  }
}

export interface FindingsBriefInput {
  runId: string
  /** The findings this brief covers — already filtered and, when the reader
   *  has made a selection, already narrowed to it. */
  findings: readonly FindingLike[]
  /** How many scored findings the run has in total, before filters and
   *  selection. The denominator, without which a four-finding brief reads as
   *  a four-finding run. */
  totalCount: number
  /** Human-readable filter state, e.g. `severity: critical`. */
  filters?: readonly string[]
  selectionCount?: number
  unconfirmed?: readonly FindingLike[]
  sourceUrl?: string
  now?: Date
}

/**
 * A set of findings — the whole filtered list, or just the rows the reader
 * ticked.
 *
 * The scope line is the load-bearing part. This brief is the one most likely
 * to be pasted somewhere as if it were the run's full finding set, so it says
 * in its first sentence exactly which subset of what it is.
 */
export function buildFindingsBrief(input: FindingsBriefInput): BriefDocument {
  const findings = input.findings ?? []

  // Grouped first, because everything below counts what the reader will see.
  // Four of one self-test run's ten findings were one observation about one
  // README, recorded once per capability - forty per cent of a report that
  // promises a prioritized list, spent restating the same remedy. Each
  // duplicate is a true fact about its own capability, so none is dropped;
  // they are named inside the entry that survives.
  const groups = groupFindings(findings)
  const duplicatesFolded = findings.length - groups.length

  // Over distinct defects, not records. A summary saying six Medium above a
  // list of three is a brief arguing with itself, and the number a reader
  // acts on is the number of things to fix.
  const bySeverity = new Map<string, number>()
  for (const group of groups) {
    bySeverity.set(group.lead.severity, (bySeverity.get(group.lead.severity) ?? 0) + 1)
  }

  const selected = typeof input.selectionCount === 'number'
  const scopeParts = [
    selected
      ? `${findings.length} of ${input.totalCount} findings, selected by hand.`
      : `${findings.length} of ${input.totalCount} findings in this run.`,
  ]
  if (input.filters?.length) {
    scopeParts.push(`Filters applied: ${input.filters.join(', ')}.`)
  }
  if (findings.length < input.totalCount) {
    scopeParts.push('This is a subset — it is not the run’s complete finding set.')
  }
  if (duplicatesFolded > 0) {
    scopeParts.push(
      `${String(groups.length)} distinct defects: ${String(
        duplicatesFolded,
      )} of the findings were the same defect recorded against another capability, and are named inside the entry they belong to rather than listed again.`,
    )
  }

  const sections: BriefSection[] = [
    {
      heading: 'Summary',
      blocks: [
        {
          kind: 'table',
          headers: ['Severity', 'Count'],
          rows: ['critical', 'high', 'medium', 'low'].map((severity) => [
            label(severity),
            String(bySeverity.get(severity) ?? 0),
          ]),
        },
      ],
    },
  ]

  if (groups.length) {
    sections.push({
      heading: `Findings (${groups.length})`,
      sections: groups.map((group, index) =>
        findingSection(group.lead, `${index + 1}. ${group.lead.title}`, groupNote(group)),
      ),
    })
  } else {
    sections.push({
      heading: 'Findings (0)',
      blocks: [{ kind: 'paragraph', text: 'No findings match this scope.' }],
    })
  }

  if (input.unconfirmed?.length) {
    sections.push({
      heading: `Not classified as bugs (${input.unconfirmed.length})`,
      blocks: [
        {
          kind: 'paragraph',
          text: 'FR-3.3 — suspected issues that could not be reproduced. Excluded from scoring and not counted as bugs, kept visible so a human can investigate.',
        },
        {
          kind: 'table',
          headers: ['Finding', 'Severity', 'Dimension', 'Capability'],
          rows: input.unconfirmed.map((finding) => [
            finding.title,
            label(finding.severity),
            dimensionLabel(finding.dimension),
            finding.capability_key,
          ]),
        },
      ],
    })
  }

  return {
    title: `Findings brief — run ${input.runId}`,
    facts: provenanceFacts(
      undefined,
      [
        { label: 'Run', value: input.runId },
        ...(input.sourceUrl ? [{ label: 'Source', value: input.sourceUrl }] : []),
      ],
      input.now,
    ),
    scope: scopeParts.join(' '),
    sections,
  }
}

// --- capability map brief ------------------------------------------------

export interface CapabilityMapEntryLike {
  capability_key: string
  name: string
  surface: string
  criticality: string
  provenance?: string
  entry_points?: readonly string[]
  /** `false` for a capability that was removed or excluded from scoring. */
  in_scope?: boolean
  /** Why it is out of scope. Carried because "excluded" without a reason is
   *  the same shape of omission the coverage-gap table exists to prevent. */
  exclusion_reason?: string
}

export interface CapabilityMapBriefInput {
  projectId: string
  projectName?: string
  capabilities: readonly CapabilityMapEntryLike[]
  /** Total before any filter the page applied. */
  totalCount?: number
  filters?: readonly string[]
  selectionCount?: number
  sourceUrl?: string
  now?: Date
}

export function buildCapabilityMapBrief(input: CapabilityMapBriefInput): BriefDocument {
  const rows = input.capabilities ?? []
  const total = input.totalCount ?? rows.length
  const selected = typeof input.selectionCount === 'number'

  const bySurface = new Map<string, number>()
  for (const row of rows) {
    bySurface.set(row.surface, (bySurface.get(row.surface) ?? 0) + 1)
  }

  const scopeParts = [
    selected
      ? `${rows.length} of ${total} capabilities, selected by hand.`
      : `${rows.length} of ${total} capabilities in this project’s map.`,
  ]
  if (input.filters?.length) scopeParts.push(`Filters applied: ${input.filters.join(', ')}.`)
  if (rows.length < total) scopeParts.push('This is a subset — it is not the complete map.')

  return {
    title: `Capability map — ${input.projectName ?? input.projectId}`,
    facts: provenanceFacts(
      undefined,
      [
        { label: 'Project', value: input.projectId },
        ...(input.sourceUrl ? [{ label: 'Source', value: input.sourceUrl }] : []),
      ],
      input.now,
    ),
    scope: scopeParts.join(' '),
    sections: [
      {
        heading: 'By surface',
        blocks: [
          {
            kind: 'table',
            headers: ['Surface', 'Capabilities'],
            rows: [...bySurface.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([surface, count]) => [surface, String(count)]),
          },
        ],
      },
      {
        heading: `Capabilities (${rows.length})`,
        blocks: [
          {
            kind: 'table',
            headers: ['Capability', 'Key', 'Surface', 'Criticality', 'Entry points', 'Origin', 'In scope'],
            rows: rows.map((row) => [
              row.name,
              row.capability_key,
              row.surface,
              label(row.criticality),
              (row.entry_points ?? []).join(', '),
              label(row.provenance),
              row.in_scope === undefined
                ? ''
                : row.in_scope
                  ? 'Yes'
                  : // An out-of-scope row that does not say why is the same
                    // omission the run brief's coverage-gap table exists to
                    // prevent, one level up.
                    `No — ${row.exclusion_reason?.trim() || 'no reason recorded'}`,
            ]),
          },
        ],
      },
    ],
  }
}

// --- dashboard brief -----------------------------------------------------

export interface DashboardRunLike {
  run_id: string
  project_name?: string
  target?: string
  status: string
  started_at?: string
  finished_at?: string
  product_score?: number | null
  product_grade?: string
  coverage_percent?: number
  run_mode?: string
  score_withheld_reason?: string
  // Presence only: the score column is one word wide, and the reason already
  // travels with the run everywhere it has room to.
  voided?: { at: string; reason: string }
}

export interface DashboardBriefInput {
  runs: readonly DashboardRunLike[]
  totalCount?: number
  filters?: readonly string[]
  selectionCount?: number
  sourceUrl?: string
  now?: Date
}

/**
 * The run list, as a status snapshot.
 *
 * The score column goes through the same withheld check as every screen: a run
 * whose score was withheld reads "Withheld" here, not "0 · F" and not a blank
 * cell. A blank would be read as "still running". A voided run reads "Voided",
 * because a withdrawn measurement and an absent one send a reader to different
 * places.
 */
export function buildDashboardBrief(input: DashboardBriefInput): BriefDocument {
  const runs = input.runs ?? []
  const total = input.totalCount ?? runs.length
  const selected = typeof input.selectionCount === 'number'

  const scopeParts = [
    selected ? `${runs.length} of ${total} runs, selected by hand.` : `${runs.length} of ${total} runs.`,
  ]
  if (input.filters?.length) scopeParts.push(`Filters applied: ${input.filters.join(', ')}.`)

  return {
    title: 'Run dashboard brief',
    facts: provenanceFacts(
      undefined,
      input.sourceUrl ? [{ label: 'Source', value: input.sourceUrl }] : [],
      input.now,
    ),
    scope: scopeParts.join(' '),
    sections: [
      {
        heading: `Runs (${runs.length})`,
        blocks: [
          {
            kind: 'table',
            headers: ['Run', 'Project', 'Status', 'Score', 'Coverage', 'Mode', 'Finished'],
            rows: runs.map((run) => [
              run.run_id,
              run.project_name ?? run.target ?? '',
              label(run.status),
              scoreIsWithheld(run.run_mode, run.product_score)
                ? run.voided
                  ? 'Voided'
                  : 'Withheld'
                : `${Math.round((run.product_score ?? 0) * 10) / 10}${run.product_grade ? ` · ${run.product_grade}` : ''}`,
              typeof run.coverage_percent === 'number' ? percent(run.coverage_percent) : '',
              label(run.run_mode) || 'Unknown',
              run.finished_at ?? '',
            ]),
          },
        ],
      },
    ],
  }
}
