<script setup lang="ts">
import { computed } from 'vue'

import AppBadge from './AppBadge.vue'
import AppButton from './AppButton.vue'

// Mirrors backend/internal/scoring/types.go's Grade — a letter-grade
// rendering of a 0-100 score (PRD §6.3). Not part of the generated
// types.gen.ts (that file covers CapabilityMap/Finding wire shapes only),
// so it's declared here rather than invented ad hoc by every consumer.
export type Grade = 'A' | 'B' | 'C' | 'D' | 'F'

/**
 * Mirrors backend/internal/scoring/interval.go's ScoreInterval — PRD §6.3's
 * point-estimate-vs-interval rule.
 *
 * "A score is published as a bare number only if M0 demonstrates that it
 * deserves to be one." M0 returned NO-GO on reproducibility (NFR-9), so it
 * does not, and every score renders as a range until that gate passes.
 */
export interface ScoreInterval {
  /** ± half-width in score points, e.g. 5.95. */
  half_width_points: number
  /** The measured NFR-9 spread this was derived from. */
  measured_spread_points: number
  /** Plain-language explanation of where the interval comes from. */
  basis: string
  /** Letter grades this interval spans, lowest first. More than one means the
   *  grade is not resolved by the measurement. */
  grade_range: Grade[]
}

/**
 * The one place a Product Score renders, anywhere in the app
 * (docs/PRD.md §6.4.1, §6.5, UX-2, UX-7; CONVENTIONS.md invariant 7 — "A
 * Product Score is never rendered, logged, exported or serialised without
 * Coverage % and the recall estimate attached").
 *
 * `score`, `grade`, `coverage_pct`, `recall_estimate` and `strategy_id` are
 * declared with no default and no `?` — Vue's <script setup> compiler turns
 * every non-optional property of the type literal below into a runtime
 * `required: true` prop declaration. That makes three things true at once:
 *   1. TypeScript refuses to compile a call site that omits one.
 *   2. A caller that bypasses TS anyway (spreads a partial object, mounts
 *      the component directly in a test) gets a `[Vue warn]` in dev.
 *   3. `isRenderable` below is the runtime backstop for case 2 — the header
 *      block, including the bare score digits, never renders unless every
 *      one of these fields is actually present. A prop being *declared*
 *      required doesn't stop Vue from rendering `undefined` if the caller
 *      hands it that anyway; this guard is what makes it structurally
 *      impossible, not just linted-against.
 * There is deliberately no version of this component that takes `score`
 * alone — see ScoreSurface.spec.ts AC1.
 */
export interface ScoreSurfaceProps {
  /** Product Score, 0-100 (PRD §6.5). Always the raw criticality-weighted
   *  average — see backend Report.ProductScore. */
  score: number
  /** Letter grade for `score` (PRD §6.3) — backend Report.ProductGrade. */
  grade: Grade
  /** The ± interval `score` must be published with, or `null` when the bare
   *  number has been earned — backend Report.ProductScoreInterval.
   *
   *  Required with no default and no `?`, exactly like score/coverage_pct/
   *  recall_estimate/strategy_id above and for the same reason. "74" and
   *  "74 ±6" are different claims about how much the number is worth, and a
   *  caller that forgets this prop would silently publish the stronger one.
   *  A caller whose score genuinely needs no interval passes `null` and says
   *  so; there is deliberately no way to omit it. See ScoreSurface.spec.ts. */
  score_interval: ScoreInterval | null
  /** Coverage %, 0-100 — (tested+partial) / mapped (PRD §6.4). Never shown
   *  without `recall_estimate` alongside it (§6.4.1 — coverage divides by
   *  the model's own map, so it cannot alone detect a map that missed
   *  half the product). */
  coverage_pct: number
  /** Independent recall estimate, 0-1 (PRD FR-1.8, §6.4.1) — mapped
   *  capabilities ÷ independently-discovered surface. Below `recallFloor`
   *  the surface renders the "low-confidence map" disclosure (FR-1.8.4). */
  recall_estimate: number
  /** name@version of the Strategy this score was computed under (PRD
   *  §6.2) — e.g. "step@1". Scores are only ever comparable within the
   *  same strategy, so it is never optional here. */
  strategy_id: string
  /** True when this run has no prior run to compare against — the
   *  project's first scored run (backend Report.IsBaseline). Declared with
   *  no default, the same way coverage_pct/recall_estimate/strategy_id are,
   *  so PRD UX-7's "a first run is framed as a baseline, not a verdict" is
   *  carried by the score surface itself and cannot be left off as
   *  page-level copy one screen remembers to add and another forgets. */
  is_baseline: boolean
  /** Recall floor, 0-1, below which the map is labeled low-confidence.
   *  Defaults to 0.80 — PRD FR-1.8.4's "configurable floor (default
   *  80%)". */
  recallFloor?: number
  /** Count of blocked capabilities (PRD §6.4 CapabilityStatusBlocked /
   *  CoverageGap). Renders only inside the "Coverage gaps" footer below —
   *  never folded into the score, coverage % or any passing/scored count
   *  (CONVENTIONS.md invariant 6 — blocked never reads as passing). */
  blockedCount?: number
  /** Count of capabilities that were scored but never reached
   *  (CapabilityStatusUnreached; ADR 0046, not PRD §6.4 — §6.4's table
   *  predates the status and names `blocked` as the only non-scoring value). Separate from blockedCount because the two
   *  are different facts and a reader acts on them differently: a blocked
   *  capability produced no usable score at all, while an unreached one
   *  carries a real documentation score read out of the repository and no
   *  measurement of the capability itself. Folding them together would hide
   *  that the second kind looks scored — which is the entire reason the
   *  status exists. Rendered in the same "Coverage gaps" footer, never in the
   *  score or coverage %. */
  unreachedCount?: number
  /** Optional count shown on the Fix list control, e.g. "Fix list (12)". */
  findingsCount?: number
  /** Capability map edit counts (FR-1.6 — "every report renders the edit
   *  counts on the score surface"). All three are independent and each
   *  renders only when present, the same opt-in convention as
   *  blockedCount/findingsCount above — a caller with no edit-count data
   *  (e.g. no run yet) simply omits them rather than passing zeros. Never
   *  folded into the score/coverage/recall metrics — this is provenance
   *  bookkeeping, not a judgment. */
  addedCount?: number
  editedCount?: number
  removedCount?: number
}

const props = withDefaults(defineProps<ScoreSurfaceProps>(), {
  recallFloor: 0.8,
  blockedCount: undefined,
  unreachedCount: undefined,
  findingsCount: undefined,
  addedCount: undefined,
  editedCount: undefined,
  removedCount: undefined,
})

const emit = defineEmits<{
  /** UX-7 — the one-click affordance from a score to its severity-ordered
   *  fix list. This component never navigates itself (it has no route or
   *  run context); the host page owns routing to the findings list. */
  'fix-list': []
}>()

// Runtime backstop described above — see the block comment on
// ScoreSurfaceProps for why a `required: true` declaration alone isn't
// enough. `is_baseline` is deliberately NOT part of this check: Vue casts
// an absent Boolean-typed prop to `false` before a component's props are
// ever readable (the special-cased "boolean absent -> false" coercion
// happens regardless of `required: true`), so there is no runtime value
// that distinguishes "caller passed false" from "caller passed nothing" —
// unlike score/coverage_pct/recall_estimate/strategy_id, whose absence
// surfaces as `undefined`. `is_baseline` is required only at the
// TypeScript/dev-warning layer (see ScoreSurfaceProps and the Vue prop
// declaration `withDefaults` generates from it) — a caller that omits it
// gets a compile error and a `[Vue warn]`, but the score itself still
// renders. See ScoreSurface.spec.ts's "omitting is_baseline" test.
const isRenderable = computed(
  () =>
    typeof props.score === 'number' &&
    Number.isFinite(props.score) &&
    typeof props.coverage_pct === 'number' &&
    Number.isFinite(props.coverage_pct) &&
    typeof props.recall_estimate === 'number' &&
    Number.isFinite(props.recall_estimate) &&
    typeof props.strategy_id === 'string' &&
    props.strategy_id.length > 0 &&
    typeof props.grade === 'string' &&
    props.grade.length > 0 &&
    // `null` is a valid, deliberate value here ("no interval owed"); only
    // `undefined` — the caller never passed it — blocks the render, the same
    // way an absent score does.
    props.score_interval !== undefined,
)

const GRADE_TONE: Record<Grade, 'pass' | 'warn' | 'fail'> = {
  A: 'pass',
  B: 'pass',
  C: 'warn',
  D: 'fail',
  F: 'fail',
}

/**
 * Coverage at or above which the grade is treated as describing the product
 * rather than a sample of it.
 *
 * Deliberately the same 90 as GradeThresholdA (PRD §6.3) rather than a new
 * number invented here: a report that scored 17% of a product was rendering
 * a green "A" with nothing beside it qualifying what the A was an A *of*,
 * inside a card that was simultaneously warning about the map. The letter is
 * arithmetically correct over the capabilities that scored; presented bare,
 * it reads as a verdict on the product.
 */
const PARTIAL_COVERAGE_CEILING = 90

const roundedScore = computed(() => Math.round(props.score))
const isPartialCoverage = computed(
  () => Number.isFinite(props.coverage_pct) && props.coverage_pct < PARTIAL_COVERAGE_CEILING,
)
// A grade over a fraction of the product is not a pass, whatever the letter.
// Downgrading the chip's tone stops a green A from reading as an all-clear on
// a page whose own coverage figure contradicts it.
const gradeTone = computed(() => {
  const tone = GRADE_TONE[props.grade] ?? 'warn'
  if (tone !== 'pass') return tone
  return isPartialCoverage.value || isGradeUnresolved.value ? 'warn' : tone
})
const formattedCoverage = computed(() => `${Math.round(props.coverage_pct)}%`)
const formattedRecall = computed(() => `${Math.round(props.recall_estimate * 100)}%`)
const formattedFloor = computed(() => `${Math.round(props.recallFloor * 100)}%`)

// PRD FR-1.8.4 / UX-2 — "a run whose recall estimate falls below a
// configurable floor (default 80%) is labeled low-confidence map on the
// score surface itself."
const isLowConfidence = computed(() => props.recall_estimate < props.recallFloor)

const hasBlocked = computed(() => typeof props.blockedCount === 'number' && props.blockedCount > 0)
const hasUnreached = computed(() => typeof props.unreachedCount === 'number' && props.unreachedCount > 0)
const hasGaps = computed(() => hasBlocked.value || hasUnreached.value)

// Any one of the three being present is enough to show the row — a project
// with e.g. only removals and no adds still needs "Removed 2" visible, not
// the whole row hidden because addedCount/editedCount were never passed.
const hasEditCounts = computed(
  () =>
    typeof props.addedCount === 'number' ||
    typeof props.editedCount === 'number' ||
    typeof props.removedCount === 'number',
)

// PRD §6.3 renders the interval inline with the score — "74 ±6, grade C".
// Trailing zeros are trimmed so a 5.95 half-width reads "±5.95" and a whole
// number reads "±6" rather than "±6.00".
const formattedInterval = computed(() =>
  props.score_interval ? `±${Number(props.score_interval.half_width_points.toFixed(2))}` : '',
)

// More than one band in the range means the interval reaches across a grade
// boundary, so the headline letter is not something the measurement settles.
const gradeRange = computed(() => props.score_interval?.grade_range ?? [])
const isGradeUnresolved = computed(() => gradeRange.value.length > 1)
const formattedGradeRange = computed(() =>
  isGradeUnresolved.value ? `${gradeRange.value[gradeRange.value.length - 1]}–${gradeRange.value[0]}` : '',
)

// A grade the run's own repeat-run variance cannot settle is not a pass,
// whatever the letter — the same reasoning that downgrades a green A over
// partial coverage.
const surfaceLabel = computed(() => {
  const base = `Product score ${roundedScore.value}${
    formattedInterval.value ? ` plus or minus ${props.score_interval?.half_width_points}` : ''
  } out of 100, grade ${props.grade}`
  return isGradeUnresolved.value ? `${base}, which may be any of ${gradeRange.value.join(', ')}` : base
})

function onFixListClick() {
  emit('fix-list')
}
</script>

<template>
  <section
    v-if="isRenderable"
    class="score-surface"
    :class="{ 'score-surface--low-confidence': isLowConfidence }"
    :aria-label="surfaceLabel"
  >
    <div class="score-surface__header">
      <div class="score-surface__identity">
        <span class="score-surface__score">{{ roundedScore }}</span>
        <span v-if="formattedInterval" class="score-surface__interval" :title="score_interval?.basis">{{
          formattedInterval
        }}</span>
        <AppBadge :tone="gradeTone" hide-dot class="score-surface__grade">{{ grade }}</AppBadge>
        <AppBadge
          v-if="isGradeUnresolved"
          tone="warn"
          hide-dot
          class="score-surface__grade-range-badge"
          :title="score_interval?.basis"
        >
          could be {{ formattedGradeRange }}
        </AppBadge>
        <AppBadge v-if="isPartialCoverage" tone="warn" hide-dot class="score-surface__partial-coverage-badge">
          partial coverage
        </AppBadge>
        <AppBadge v-if="isLowConfidence" tone="warn" hide-dot class="score-surface__low-confidence-badge">
          low-confidence map
        </AppBadge>
        <AppBadge v-if="is_baseline" tone="neutral" hide-dot class="score-surface__baseline-badge">
          baseline
        </AppBadge>
      </div>

      <dl class="score-surface__metrics">
        <div class="score-surface__metric">
          <dt>Coverage</dt>
          <dd>{{ formattedCoverage }}</dd>
        </div>
        <div class="score-surface__metric">
          <dt>Recall</dt>
          <dd>{{ formattedRecall }}</dd>
        </div>
        <div class="score-surface__metric score-surface__metric--strategy">
          <dt>Strategy</dt>
          <dd>
            <code>{{ strategy_id }}</code>
          </dd>
        </div>
      </dl>

      <AppButton
        variant="secondary"
        class="score-surface__fix-list"
        aria-label="Open fix list"
        @click="onFixListClick"
      >
        Fix list<span v-if="typeof findingsCount === 'number'" class="score-surface__fix-list-count">
          ({{ findingsCount }})</span
        >
      </AppButton>
    </div>

    <p v-if="isPartialCoverage" class="score-surface__partial-coverage-note">
      This grade describes the {{ formattedCoverage }} of mapped capabilities this run actually scored —
      <strong>not the product as a whole</strong>. The rest were never exercised, so they neither helped nor
      hurt the number above. See Coverage gaps for what stopped them and how to unblock it.
    </p>

    <p v-if="isLowConfidence" class="score-surface__low-confidence-note">
      Recall estimate is below the {{ formattedFloor }} floor — treat this as a
      <strong>low-confidence map</strong>: independent discovery could not confirm the comprehension agent
      found most of the product's surface, so Coverage above may describe less of the product than it appears
      to.
    </p>

    <p v-if="is_baseline" class="score-surface__baseline-note">
      This is the project's first scored run — a <strong>baseline, not a verdict</strong>. There is no prior
      score to compare against yet, so treat the numbers above as a reference point rather than a pass or fail
      judgment.
    </p>

    <footer v-if="hasGaps" class="score-surface__gaps" aria-label="Coverage gaps">
      <span class="score-surface__gaps-label">Coverage gaps</span>
      <AppBadge v-if="hasBlocked" tone="blocked" hide-dot>{{ blockedCount }} blocked</AppBadge>
      <!-- "not reached" and not "unreached": the badge sits beside a coverage
           percentage and a grade, and has to be readable as the thing that
           limits both. -->
      <AppBadge v-if="hasUnreached" tone="blocked" hide-dot>{{ unreachedCount }} not reached</AppBadge>
    </footer>

    <!-- FR-1.6 — edit counts render on the score surface itself, not only
         in a report-page-only "Score integrity" card, so every screen that
         mounts ScoreSurface (dashboard included) carries them. -->
    <footer v-if="hasEditCounts" class="score-surface__edits" aria-label="Capability edits">
      <span class="score-surface__edits-label">Capability edits</span>
      <AppBadge v-if="typeof addedCount === 'number'" tone="neutral">Added {{ addedCount }}</AppBadge>
      <AppBadge v-if="typeof editedCount === 'number'" tone="neutral">Edited {{ editedCount }}</AppBadge>
      <AppBadge v-if="typeof removedCount === 'number'" tone="neutral">Removed {{ removedCount }}</AppBadge>
    </footer>
  </section>
</template>

<style scoped>
.score-surface {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
}

.score-surface--low-confidence {
  border-color: var(--color-warn);
}

.score-surface__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-4);
}

/* At and above the "lg" breakpoint (docs/PRD §UX-2, matches
 * --breakpoint-lg in styles/tokens.css — custom properties can't be read
 * inside @media, see that file's Breakpoints section) the whole header sits
 * in one unwrapped row: score, grade, coverage, recall, strategy and the
 * Fix list control all visible without scrolling (AC2). Below it, rows wrap
 * rather than clipping or scrolling. */
@media (min-width: 1024px) {
  .score-surface__header {
    flex-wrap: nowrap;
  }
}

.score-surface__identity {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: none;
}

/* The score is the entire output of a run — the number the whole product
 * exists to produce. It used to render at --text-xl (24px), the same size as
 * a section heading, so on the report it carried no more weight than the word
 * "Capabilities" further down the page. --text-2xl (32px) in the display face,
 * set tight and tabular, makes it read as a readout rather than as another
 * heading. Not --text-display (56px): this surface also appears inline in the
 * dashboard's run rows, where 56px would break the row band. */
.score-surface__score {
  font-family: var(--font-display);
  font-size: var(--text-2xl);
  font-weight: var(--weight-bold);
  line-height: var(--leading-flush);
  letter-spacing: var(--tracking-display);
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

/* Sized down and de-emphasised against the score it qualifies: the interval
   has to be read with the number, not instead of it. */
.score-surface__interval {
  font-size: var(--text-md);
  font-weight: var(--weight-medium);
  line-height: var(--leading-flush);
  color: var(--color-text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.score-surface__grade {
  font-size: var(--text-sm);
}

.score-surface__low-confidence-badge {
  white-space: nowrap;
}

.score-surface__baseline-badge {
  white-space: nowrap;
}

.score-surface__metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-5);
  margin: 0;
  flex: 1 1 auto;
  min-width: 0;
}

.score-surface__metric {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.score-surface__metric dt {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.score-surface__metric dd {
  margin: 0;
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

.score-surface__metric--strategy dd code {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}

.score-surface__fix-list {
  flex: none;
  margin-left: auto;
  white-space: nowrap;
}

.score-surface__fix-list-count {
  font-variant-numeric: tabular-nums;
}

.score-surface__partial-coverage-note,
.score-surface__low-confidence-note {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-warn-text);
}

.score-surface__baseline-note {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
}

.score-surface__gaps {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: var(--border-hairline);
}

.score-surface__gaps-label {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.score-surface__edits {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: var(--border-hairline);
}

.score-surface__edits-label {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
</style>
