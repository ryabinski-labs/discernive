package scoring_test

// Adversarial edge-case coverage for this task's acceptance criteria, added
// during QA review on top of the worker's strategy_test.go /
// strategy_comparison_test.go. These probe boundaries the existing tests
// state but do not directly exercise:
//
//   - AC1: strategy ids are matched exactly — no case-folding, trimming or
//     partial matching lets an unregistered spelling slip through.
//   - AC4/hysteresis semantics: the margin comparison is "|delta| >=
//     HysteresisMarginPoints", not ">" — a delta of exactly the margin must
//     cross, not hold. And a raw score that moves within the same
//     letter-grade band must never be reported as held, no matter how far it
//     moved, since there is no boundary crossing to gate in the first place.
//   - continuous@1's clamp: the penalty formula must floor at 0 and ceiling
//     at 5 (a dimension with many high-severity findings does not go
//     negative; a dimension with zero findings behaves identically to
//     step@1's "5" anchor).

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// -----------------------------------------------------------------------
// AC1 — id matching is exact, not case-insensitive or trimmed.
// -----------------------------------------------------------------------

func TestStrategyLookup_NearMissSpellingsAreRejected(t *testing.T) {
	for _, bad := range []scoring.StrategyID{
		"Step@1",     // wrong case
		"STEP@1",     // wrong case
		"step@1 ",    // trailing space
		" step@1",    // leading space
		"step@2",     // unregistered version
		"step",       // missing version
		"continuous", // missing version
	} {
		t.Run(string(bad), func(t *testing.T) {
			require.NotPanics(t, func() {
				strategy, err := scoring.Lookup(bad)
				require.Nil(t, strategy)
				require.ErrorIs(t, err, apperr.ErrInvalidInput)
			})
		})
	}
}

// -----------------------------------------------------------------------
// hysteresis@1 — exact-margin boundary and same-band-never-held.
// -----------------------------------------------------------------------

// TestHysteresis_ExactMarginCrossesBand asserts the ">= margin" (not
// "> margin") comparison: a prior score exactly HysteresisMarginPoints away
// from the raw score is enough margin to report the crossing, not hold it.
func TestHysteresis_ExactMarginCrossesBand(t *testing.T) {
	base := hysteresisScenarioInput() // raw ProductScore == 80.0 (grade B)

	previous := 80.0 - scoring.HysteresisMarginPoints // exactly at the margin
	withPrev := base
	withPrev.PreviousProductScore = &previous

	r, err := scoring.Score(withStrategy(withPrev, scoring.StrategyHysteresisV1))
	require.NoError(t, err)
	require.InDelta(t, 80.0, productScore(t, r), 0.001)
	require.Equal(t, scoring.GradeB, r.ProductGrade, "a delta exactly equal to the margin must cross, not hold")
	require.False(t, r.GradeHeldByHysteresis)
}

// TestHysteresis_SameBandNeverHeldRegardlessOfDistance asserts that Held is
// only ever set when a letter-grade boundary was actually crossed and
// suppressed — a prior score in the *same* band as the raw score is never
// reported as held, even though the numeric distance between them exceeds
// HysteresisMarginPoints.
func TestHysteresis_SameBandNeverHeldRegardlessOfDistance(t *testing.T) {
	base := hysteresisScenarioInput() // raw ProductScore == 80.0 (grade B)

	// 81 is also inside the B band (80-89.99) and far more than
	// HysteresisMarginPoints away in absolute score terms, but there is no
	// band boundary between 80 and 81, so nothing should ever be "held".
	previous := 89.9
	withPrev := base
	withPrev.PreviousProductScore = &previous

	r, err := scoring.Score(withStrategy(withPrev, scoring.StrategyHysteresisV1))
	require.NoError(t, err)
	require.Equal(t, scoring.GradeB, r.ProductGrade)
	require.False(t, r.GradeHeldByHysteresis, "raw and previous share a letter-grade band — nothing was gated")
}

// -----------------------------------------------------------------------
// continuous@1 — clamp bounds.
// -----------------------------------------------------------------------

func TestContinuousStrategy_PenaltyClampsAtZero(t *testing.T) {
	in := scoring.Input{
		GeneratedAtUnix: 1700000300,
		Capabilities: []models.Capability{
			testCapability("web:checkout:pay", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			// 4 high findings: penalty 4 * 1.5 = 6.0, which would drive the
			// unclamped score to 5 - 6 = -1. The reported score must floor
			// at 0, never go negative.
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityHigh),
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityHigh),
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityHigh),
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityHigh),
		},
	}

	r, err := scoring.Score(withStrategy(in, scoring.StrategyContinuousV1))
	require.NoError(t, err)
	require.Len(t, r.Capabilities[0].Dimensions, 1)
	require.Equal(t, 0.0, r.Capabilities[0].Dimensions[0].Score, "continuous@1 must never report a negative dimension score")
}

func TestContinuousStrategy_NoFindingsMatchesStepAnchorOfFive(t *testing.T) {
	in := scoring.Input{
		GeneratedAtUnix: 1700000301,
		Capabilities: []models.Capability{
			testCapability("web:checkout:pay", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested),
		},
	}

	stepReport, err := scoring.Score(withStrategy(in, scoring.StrategyStepV1))
	require.NoError(t, err)
	continuousReport, err := scoring.Score(withStrategy(in, scoring.StrategyContinuousV1))
	require.NoError(t, err)

	require.Equal(t, 5.0, stepReport.Capabilities[0].Dimensions[0].Score)
	require.Equal(t, 5.0, continuousReport.Capabilities[0].Dimensions[0].Score,
		"zero findings must score the ceiling under every strategy")
}

// TestContinuousStrategy_MixedSeverityPenaltyIsExact hand-verifies the
// documented formula (5 - sum of severity weights, clamped) against a
// mixed-severity finding set rather than trusting the implementation's own
// arithmetic.
func TestContinuousStrategy_MixedSeverityPenaltyIsExact(t *testing.T) {
	in := scoring.Input{
		GeneratedAtUnix: 1700000302,
		Capabilities: []models.Capability{
			testCapability("web:checkout:pay", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			// 2 medium (0.75 each) + 2 low (0.25 each) = 2.0 penalty.
			// 5 - 2.0 = 3.0.
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityMedium),
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityMedium),
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityLow),
			testFinding("web:checkout:pay", models.DimensionFunctional, models.SeverityLow),
		},
	}

	r, err := scoring.Score(withStrategy(in, scoring.StrategyContinuousV1))
	require.NoError(t, err)
	require.Equal(t, 3.0, r.Capabilities[0].Dimensions[0].Score)
}
