package main

import (
	"math"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/stretchr/testify/require"
)

// TestScoreIntervalMatchesMeasuredSpread is the anti-drift guard
// internal/scoring/interval.go's doc comment promises.
//
// That file hard-codes the worst measured NFR-9 spread per scoring strategy,
// because internal/scoring is pure arithmetic — no I/O, no fixtures, no clock —
// and so cannot read the corpus those numbers come from. A hard-coded
// measurement is a measurement with an expiry date nobody can see: the corpus
// grows, `make gates` republishes a different NFR-9 row, and the interval the
// product prints goes on describing a spread that is no longer the one on
// record. Every published score would then carry a ± derived from a
// measurement that no longer exists.
//
// So this test recomputes each strategy's worst spread from the same committed
// fixtures docs/m0-gates.md is generated from, and requires the constants to
// agree. It fails on exactly two events, and both are ones a human must look
// at: the corpus changed, or someone edited the constants by hand. The fix for
// the first is to re-run `make gates`, read the NFR-9 row, and copy the new
// worst spread across. The fix for the second is to stop.
func TestScoreIntervalMatchesMeasuredSpread(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)

	report, err := BuildGatesReport(root)
	require.NoError(t, err)

	worst := map[scoring.StrategyID]float64{}
	for _, detail := range report.archetypeRepro {
		if !detail.Computed {
			continue
		}
		for strategy, spread := range detail.Result.SpreadByStrategy {
			if spread > worst[strategy] {
				worst[strategy] = spread
			}
		}
	}
	require.NotEmpty(t, worst, "no strategy had a computed spread — this test would pass vacuously")

	for _, strategy := range scoring.RegisteredStrategyIDs() {
		measured, ok := worst[strategy]
		if !ok {
			continue
		}
		t.Run(string(strategy), func(t *testing.T) {
			interval := scoring.ScoreIntervalFor(strategy, 50)

			if measured <= scoring.NFR9TargetSpreadPoints {
				require.Nil(t, interval,
					"%s now measures a %.2f-point spread, inside NFR-9's %.0f-point target: PRD §6.3's "+
						"condition for publishing a bare number is met, and interval.go should stop "+
						"returning an interval for it",
					strategy, measured, scoring.NFR9TargetSpreadPoints)
				return
			}

			require.NotNil(t, interval,
				"%s measures a %.2f-point spread, outside NFR-9's %.0f-point target, so PRD §6.3 owes "+
					"an interval", strategy, measured, scoring.NFR9TargetSpreadPoints)
			require.Equal(t, measured, interval.MeasuredSpreadPoints,
				"interval.go's recorded spread for %s has drifted from what the committed corpus "+
					"measures — re-run `make gates` and copy the NFR-9 row across", strategy)
			require.Equal(t, math.Ceil(measured/2*100)/100, interval.HalfWidthPoints,
				"half-width must be half the measured spread, rounded up")
		})
	}
}
