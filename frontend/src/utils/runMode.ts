// score-integrity-run-mode (FR-6.6) — the single definition of "this run
// disclosed a run mode a human can trust a score against." A real Report
// always carries score_integrity.run_mode ('live' or 'replay' —
// backend/internal/scoring/types.go's ScoreIntegrity.MarshalJSON refuses to
// serialise anything else), but every screen that renders a score treats a
// partial/malformed payload defensively rather than assuming the backend
// guarantee holds. ReportPage.vue and DashboardPage.vue both gate every
// score-bearing element (ScoreSurface, dimension rollups, per-capability
// score cells) on this same check (CONVENTIONS.md invariant 7 / PRD
// UX-2, UX-8) — a run with an absent or unrecognised run_mode must never
// show a score on either screen, and both show the same withheld-score
// explanation (ScoreWithheldNotice.vue) in its place.
export type KnownRunMode = 'live' | 'replay'

export function isValidRunMode(runMode: string | undefined | null): runMode is KnownRunMode {
  return runMode === 'live' || runMode === 'replay'
}

// Single source of copy for ScoreWithheldNotice.vue — kept here rather than
// inlined in the component so a test (or a future caller composing its own
// notice) can assert against the exact sentence without importing the SFC.
export const SCORE_WITHHELD_REASON =
  "This run's disclosed run mode is missing or unrecognised, so its score, coverage % and recall estimate are withheld until it's confirmed whether a live model call was made or a fixture was replayed."

// The second way a score can be absent, and the reason it needs its own
// helper rather than another `v-if` per call site: the backend now withholds
// ProductScore itself when no capability scored, sending `product_score: null`
// with a `score_withheld_reason` (see
// docs/adr/0030-a-score-nothing-measured-is-withheld-not-zero.md). Before that
// a zero denominator published `0 · F` — a verdict that the product is bad,
// from a run that never reached it. A screen must render neither a number nor
// a grade in that case, exactly as it already does for an unrecognised run
// mode, and both paths land on the same ScoreWithheldNotice.
export function scoreIsWithheld(
  runMode: string | undefined | null,
  productScore: number | null | undefined,
): boolean {
  return !isValidRunMode(runMode) || productScore === null || productScore === undefined
}
