# 0004 — Pluggable versioned scoring strategy registry

## Status
Accepted

## Context
PRD §6.2 names the step-function anchor table as a known defect ("maximally
sensitive exactly where model judgment is least stable") and proposes two
alternatives to evaluate on real M0 data: a continuous penalty function, and
hysteresis on band transitions. `backend/internal/scoring` needed all three
implemented behind one seam so the platform can compare them on the same
finding sets before committing to a default.

## Decision
- A closed `StrategyID` registry (`step@1` default, `continuous@1`,
  `hysteresis@1`) in `internal/scoring/strategy.go`. `Lookup` returns
  `apperr.ErrInvalidInput` for anything outside the three; there is no
  dynamic registration.
- A `Strategy` interface with exactly two pure methods: `DimensionScore`
  (replaces the old `anchorScore` call site) and `Band` (decides
  `ProductGrade` from the raw `ProductScore` and the prior run's score).
  Every other computation — `CapabilityScore`, coverage, recall, weighting —
  is shared across all three strategies unchanged.
- `continuous@1`'s severity weights (critical 5.0, high 1.5, medium 0.75,
  low 0.25) are chosen so a single critical finding alone still floors a
  dimension at 0, matching `step@1`'s anchor at n=1, while lower severities
  accumulate smoothly. These are a starting product opinion, not derived
  from data — expect them to move once M0 numbers exist.
- `hysteresis@1` reuses `Input.PreviousProductScore` (already present for
  `ScoreDelta`/`IsBaseline`) as its "prior score" rather than adding a
  per-dimension previous-score input. It therefore gates only the
  product-level `ProductGrade`, not individual dimension anchors — a
  narrower scope than the PRD's dimension-level framing, chosen because
  `Input` has no per-dimension history and inventing one was out of scope
  for this task. `HysteresisMarginPoints = 3.0` is likewise a starting
  value, not a derived one.
- `DimensionScore.Score` changed from `int` to `float64` so `continuous@1`'s
  fractional output is represented honestly. Verified this does not change
  any existing golden fixture's JSON text (Go's encoder renders a
  whole-valued `float64` identically to the `int` it replaced).
- `Report.ScoringStrategy` (`json:"scoring_strategy"`) is stamped on every
  Report. `Report.GradeHeldByHysteresis` surfaces when `hysteresis@1`
  suppressed a boundary-crossing grade change, so `ProductGrade` never
  silently disagrees with `letterGrade(ProductScore)` without an explicit
  signal why.

## Consequences
- `step@1` remains the default; every existing caller of `Score(Input)` that
  leaves `Input.Strategy` empty gets a byte-identical `Report` apart from
  the new `scoring_strategy` field.
- Choosing a strategy other than `step@1` per project is now purely a
  matter of setting `Input.Strategy` — no scoring-engine change needed to
  add a fourth strategy, only a new `Strategy` implementation and registry
  entry (still a closed list by design; nothing calls this dynamically from
  user input without validation).
- The continuous severity weights and hysteresis margin are best-guess
  constants pending the recall/NFR-9 data this run's M0 gates will produce.
  A later agent revisiting `docs/m0-gates.md` numbers should treat these as
  the first thing to re-tune, not treat their current values as settled.
