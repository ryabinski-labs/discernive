package scoring

import (
	"math"
	"strconv"
)

// PRD §6.3's point-estimate-vs-interval rule, implemented.
//
// "A score is published as a bare number only if M0 demonstrates that it
// deserves to be one. If measured run-to-run variance (NFR-9) cannot be
// brought inside ±5 points by the §6.2 remedies, the platform publishes a
// confidence interval — '74 ±6, grade C' — rather than a point estimate. […]
// The decision is made on M0 data, not in advance."
//
// M0 data is in, and it says no. docs/m0-verdict.md returned NO-GO on
// reproducibility: NFR-9's measured Product Score spread exceeds its 5-point
// target on two of three archetypes under every scoring strategy. So the
// fallback is owed, and this file is where it is taken.
//
// This is not a scoring change. ProductScore is the same number it was; what
// changes is that it stops being published as though it had no known variance.
// R11 — "score presented as more objective than it is" — is the risk this
// closes, and a bare point estimate on a gate that returned no-go is exactly
// what that risk describes.

// NFR9TargetSpreadPoints is NFR-9's own target from docs/PRD.md §11: the
// max−min Product Score spread across N≥5 repeat runs of the same commit must
// be at most this many points. It is also the threshold this file uses to
// decide whether an interval is owed at all — a strategy whose measured spread
// falls to or below it has earned the bare number PRD §6.3 makes conditional.
const NFR9TargetSpreadPoints = 5.0

// measuredSpreadByStrategy is the worst measured NFR-9 spread across the M0
// reference corpus, per scoring strategy, copied from docs/m0-gates.md — which
// is generated from committed fixtures by `make gates`, not hand-maintained.
//
//	step@1        target-web 11.89 · target-api 4.07 · target-cli 11.17  → 11.89
//	continuous@1  target-web  5.74 · target-api 2.20 · target-cli 10.71  → 10.71
//	hysteresis@1  target-web 11.89 · target-api 4.07 · target-cli 11.17  → 11.89
//
// These constants are the one thing in this file that can silently go stale, so
// they are not trusted to stay right on their own: the gates harness recomputes
// each strategy's worst spread from the same fixtures and fails if it disagrees
// (TestScoreIntervalMatchesMeasuredSpread, backend/cmd/harness). Update them by
// re-running `make gates` and reading the NFR-9 row — never by hand to make a
// test pass.
var measuredSpreadByStrategy = map[StrategyID]float64{
	StrategyStepV1:       11.89,
	StrategyContinuousV1: 10.71,
	StrategyHysteresisV1: 11.89,
}

// ScoreInterval is the ± half-width a Product Score must be published with,
// and the evidence for it. It is deliberately not just a float: a number
// rendered as "±5.95" with no way to ask where 5.95 came from is the same
// unearned authority the interval exists to remove.
type ScoreInterval struct {
	// HalfWidthPoints is the ± value, in score points.
	HalfWidthPoints float64 `json:"half_width_points"`

	// MeasuredSpreadPoints is the NFR-9 spread this half-width was derived
	// from — the worst max−min across the M0 reference corpus for this
	// strategy.
	MeasuredSpreadPoints float64 `json:"measured_spread_points"`

	// Basis names the measurement in words, for a report or a tooltip that
	// must explain the interval to someone who has not read the PRD.
	Basis string `json:"basis"`

	// GradeRange is the set of letter grades this interval spans around the
	// score it was attached to, lowest first. One element means the interval
	// does not cross a grade boundary and the headline grade is resolved by the
	// measurement; two or more means it is not, and a report showing only the
	// midpoint's letter is claiming a grade its own variance does not support.
	//
	// It lives on the interval rather than beside it because it has no meaning
	// without one: with no interval there is no range, only the score's own
	// grade.
	GradeRange []Grade `json:"grade_range"`
}

// ScoreIntervalFor returns the interval a Product Score computed under
// strategy must be published with, or nil if that strategy's measured spread
// is inside NFR-9's target and the bare number has been earned.
//
// The half-width is half the measured spread, rounded UP to two decimals. Up,
// not to-nearest: an interval that understates known variance is worse than one
// that overstates it, because the whole point is to stop claiming more
// precision than the measurement supports.
//
// An unknown strategy returns nil rather than guessing a width. StrategyID is a
// closed set (RegisteredStrategyIDs), so this is unreachable through any
// supported path; if it ever is reached, a missing interval is caught by
// Score's own validation, whereas an invented one would not be.
func ScoreIntervalFor(strategy StrategyID, score float64) *ScoreInterval {
	spread, known := measuredSpreadByStrategy[strategy]
	if !known || spread <= NFR9TargetSpreadPoints {
		return nil
	}
	interval := &ScoreInterval{
		HalfWidthPoints:      math.Ceil(spread/2*100) / 100,
		MeasuredSpreadPoints: spread,
		Basis: "NFR-9 measured a " + formatPoints(spread) + "-point Product Score spread across " +
			"5 repeat runs of the same commit on the M0 reference corpus, against a target of 5. " +
			"Until that spread comes inside target, PRD §6.3 publishes the range rather than a " +
			"point estimate.",
	}
	interval.GradeRange = GradeRange(score, interval)
	return interval
}

// formatPoints renders a spread the way docs/m0-gates.md does — two decimals,
// no trailing zeros beyond them — so the Basis string quotes the same figure a
// reader will find in that file.
func formatPoints(v float64) string {
	return strconv.FormatFloat(v, 'f', 2, 64)
}

// GradeRange is the set of letter grades a score's interval spans, lowest
// first. A single-element result means the interval does not reach a grade
// boundary and the letter is resolved by the measurement; two or more means it
// is not, and a report that prints only the midpoint's letter is asserting
// something its own variance does not support.
func GradeRange(score float64, interval *ScoreInterval) []Grade {
	if interval == nil {
		return []Grade{letterGrade(score)}
	}
	low := letterGrade(clampScore(score - interval.HalfWidthPoints))
	high := letterGrade(clampScore(score + interval.HalfWidthPoints))
	if low == high {
		return []Grade{low}
	}
	// Grades are ordered F < D < C < B < A; collect every band between the
	// endpoints so a wide interval reports the middle bands too, not just its
	// two ends.
	ordered := []Grade{GradeF, GradeD, GradeC, GradeB, GradeA}
	out := make([]Grade, 0, len(ordered))
	collecting := false
	for _, g := range ordered {
		if g == low {
			collecting = true
		}
		if collecting {
			out = append(out, g)
		}
		if g == high {
			break
		}
	}
	return out
}

// clampScore holds an interval endpoint inside the published 0-100 range. A
// score of 3 with a ±5.95 interval has a lower bound of 0, not −2.95: the scale
// has an end, and reporting past it would render a bound that cannot occur.
func clampScore(v float64) float64 {
	return math.Min(100, math.Max(0, v))
}
