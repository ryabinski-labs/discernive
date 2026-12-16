package scoring_test

// TestScore_StrategyComparisonGoldenTable is this task's AC3: the same
// finding set, scored under all three registered strategies, with the
// resulting product scores recorded in a committed table (
// testdata/strategy_comparison.golden.json). Regenerate deliberately with:
//
//	go test ./internal/scoring/... -run TestScore_StrategyComparisonGoldenTable -update
import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// strategyComparisonInput is one capability with a single low-severity
// finding, chosen so its step@1/hysteresis@1 anchor score (4/5, PRD §6.2)
// lands its CapabilityScore/ProductScore exactly on the B/C grade boundary
// (80) — this is what lets the table below also demonstrate
// hysteresis@1's band-holding behavior, not just continuous@1's differing
// arithmetic. PreviousProductScore (78) is two points inside the prior
// run's C band, within HysteresisMarginPoints of this run's raw 80.
func strategyComparisonInput() scoring.Input {
	previous := 78.0
	return scoring.Input{
		GeneratedAtUnix: 1700000200,
		Capabilities: []models.Capability{
			testCapability("web:checkout:apply-coupon", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:apply-coupon", models.DimensionFunctional, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			testFinding("web:checkout:apply-coupon", models.DimensionFunctional, models.SeverityLow),
		},
		PreviousProductScore: &previous,
	}
}

// strategyComparisonRow is the table's per-strategy row — deliberately just
// the fields a reader comparing strategies cares about, not a full Report.
type strategyComparisonRow struct {
	StrategyID            scoring.StrategyID `json:"strategy_id"`
	ProductScore          float64            `json:"product_score"`
	ProductGrade          scoring.Grade      `json:"product_grade"`
	GradeHeldByHysteresis bool               `json:"grade_held_by_hysteresis"`
}

func TestScore_StrategyComparisonGoldenTable(t *testing.T) {
	base := strategyComparisonInput()

	rows := make([]strategyComparisonRow, 0, len(scoring.RegisteredStrategyIDs()))
	for _, id := range scoring.RegisteredStrategyIDs() {
		in := base
		in.Strategy = id
		r, err := scoring.Score(in)
		require.NoError(t, err)
		require.Equal(t, id, r.ScoringStrategy)

		rows = append(rows, strategyComparisonRow{
			StrategyID:            r.ScoringStrategy,
			ProductScore:          productScore(t, r),
			ProductGrade:          r.ProductGrade,
			GradeHeldByHysteresis: r.GradeHeldByHysteresis,
		})
	}

	// The point of this table: three strategies, three different outcomes
	// on the identical finding set.
	require.Len(t, rows, 3)
	require.NotEqual(t, rows[0].ProductScore, rows[1].ProductScore,
		"step@1 and continuous@1 must score the same findings differently — that is the entire premise of a continuous penalty function")
	require.Equal(t, rows[0].ProductScore, rows[2].ProductScore,
		"hysteresis@1 preserves the step@1 anchors verbatim, so its raw ProductScore matches step@1's exactly")
	require.NotEqual(t, rows[0].ProductGrade, rows[2].ProductGrade,
		"but hysteresis@1's reported ProductGrade differs from step@1's — this run's raw score crossed a band within the margin, so hysteresis@1 held the prior run's band")
	require.True(t, rows[2].GradeHeldByHysteresis)
	require.False(t, rows[0].GradeHeldByHysteresis)
	require.False(t, rows[1].GradeHeldByHysteresis)

	gotJSON, err := json.MarshalIndent(rows, "", "  ")
	require.NoError(t, err)
	gotJSON = append(gotJSON, '\n')

	path := filepath.Join("testdata", "strategy_comparison.golden.json")
	if *updateGolden {
		require.NoError(t, os.WriteFile(path, gotJSON, 0o644)) //nolint:gosec // fixed test-fixture path under testdata/
	}

	want, err := os.ReadFile(path) //nolint:gosec // fixed test-fixture path under testdata/
	require.NoError(t, err, "golden file %s missing — run `go test ./internal/scoring/... -run TestScore_StrategyComparisonGoldenTable -update`", path)
	require.Equal(t, string(want), string(gotJSON), "strategy comparison table drifted — inspect the diff and, if it's expected, regenerate with -update")
}
