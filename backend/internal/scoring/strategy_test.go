package scoring_test

// Registry-level tests for this task's ACs:
//   AC1 — all three strategies are registered and selectable by id; an
//         unrecognised id returns apperr.ErrInvalidInput without panicking.
//   AC2 — Report.scoring_strategy serialises as exactly one of the three ids
//         (also exercised inline by every other test in this package, since
//         every Report it produces carries the field).
//   AC4 — hysteresis@1 with no prior score produces the identical Report to
//         step@1.
//   AC5 — each strategy is pure: identical output over 50 repeated calls
//         with the same input.
//
// AC3 (the golden strategy-comparison table) lives in
// strategy_comparison_test.go.

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// withStrategy returns a copy of in with Strategy set to id — every test
// below builds on the shared fixture builders in testhelpers_test.go rather
// than hand-rolling Input literals.
func withStrategy(in scoring.Input, id scoring.StrategyID) scoring.Input {
	out := in
	out.Strategy = id
	return out
}

// -----------------------------------------------------------------------
// AC1 — registration and selection.
// -----------------------------------------------------------------------

func TestStrategyRegistry_AllThreeRegisteredAndSelectable(t *testing.T) {
	want := []scoring.StrategyID{scoring.StrategyStepV1, scoring.StrategyContinuousV1, scoring.StrategyHysteresisV1}
	require.Equal(t, want, scoring.RegisteredStrategyIDs())

	for _, id := range want {
		t.Run(string(id), func(t *testing.T) {
			strategy, err := scoring.Lookup(id)
			require.NoError(t, err)
			require.NotNil(t, strategy)
			require.Equal(t, id, strategy.ID())

			// Selectable end-to-end through Score(Input), not just through
			// the registry lookup in isolation.
			r, err := scoring.Score(withStrategy(mixedSeveritiesInput(), id))
			require.NoError(t, err)
			require.Equal(t, id, r.ScoringStrategy)
		})
	}
}

func TestStrategyRegistry_UnknownIDReturnsInvalidInputWithoutPanicking(t *testing.T) {
	require.NotPanics(t, func() {
		strategy, err := scoring.Lookup(scoring.StrategyID("majority-vote@1"))
		require.Nil(t, strategy)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	require.NotPanics(t, func() {
		_, err := scoring.Score(withStrategy(mixedSeveritiesInput(), scoring.StrategyID("majority-vote@1")))
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	// The empty id is not itself a registered id — Score resolves it to
	// DefaultStrategy before calling Lookup, but Lookup("") on its own must
	// still report ErrInvalidInput rather than silently matching something.
	require.NotPanics(t, func() {
		strategy, err := scoring.Lookup(scoring.StrategyID(""))
		require.Nil(t, strategy)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})
}

func TestStrategyRegistry_EmptyStrategyDefaultsToStep(t *testing.T) {
	explicit, err := scoring.Score(withStrategy(mixedSeveritiesInput(), scoring.StrategyStepV1))
	require.NoError(t, err)

	implicit, err := scoring.Score(mixedSeveritiesInput()) // Strategy left zero-valued
	require.NoError(t, err)

	require.Equal(t, scoring.StrategyStepV1, implicit.ScoringStrategy)
	require.Equal(t, explicit, implicit)
}

// -----------------------------------------------------------------------
// AC2 — the wire value is exactly one of the three closed ids.
// -----------------------------------------------------------------------

func TestReport_ScoringStrategySerialisesAsExactlyOneOfTheThreeIDs(t *testing.T) {
	for _, id := range scoring.RegisteredStrategyIDs() {
		r, err := scoring.Score(withStrategy(mixedSeveritiesInput(), id))
		require.NoError(t, err)

		b, err := json.Marshal(r)
		require.NoError(t, err)

		var wire map[string]any
		require.NoError(t, json.Unmarshal(b, &wire))

		got, ok := wire["scoring_strategy"].(string)
		require.True(t, ok, "scoring_strategy must serialise as a JSON string")
		require.Contains(t, []string{"step@1", "continuous@1", "hysteresis@1"}, got)
		require.Equal(t, string(id), got)
	}
}

// -----------------------------------------------------------------------
// AC4 — hysteresis@1 with no prior score matches step@1 exactly, apart from
// the strategy stamp itself.
// -----------------------------------------------------------------------

func TestHysteresis_NoPriorScoreProducesIdenticalReportToStep(t *testing.T) {
	base := complexShuffleInput()
	base.PreviousProductScore = nil // this test is specifically the no-prior-score case

	stepReport, err := scoring.Score(withStrategy(base, scoring.StrategyStepV1))
	require.NoError(t, err)

	hysteresisReport, err := scoring.Score(withStrategy(base, scoring.StrategyHysteresisV1))
	require.NoError(t, err)

	require.Equal(t, scoring.StrategyStepV1, stepReport.ScoringStrategy)
	require.Equal(t, scoring.StrategyHysteresisV1, hysteresisReport.ScoringStrategy)
	require.False(t, hysteresisReport.GradeHeldByHysteresis, "nothing to hold against — there is no prior score")

	// The scoring_strategy stamp is the one field the two Reports must
	// legitimately disagree on (it appears twice — once at the top level,
	// once again inside the FR-6.6 Score Integrity block); normalise both
	// and require everything else — every capability, dimension, coverage
	// gap, rollup and score — to be byte-for-byte identical.
	hysteresisReport.ScoringStrategy = stepReport.ScoringStrategy
	hysteresisReport.ScoreIntegrity.ScoringStrategy = stepReport.ScoreIntegrity.ScoringStrategy
	require.Equal(t, stepReport, hysteresisReport)
}

// hysteresisScenarioInput is small and deterministic enough to reason about
// by hand: one capability, one low-severity finding on Functional. Under
// step@1/hysteresis@1's shared anchor table that dimension scores 4/5 and
// (at D1's default 30% weight against nothing else scored) the capability
// and product score are both 80 — a B, exactly on the B/C boundary.
func hysteresisScenarioInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000100,
		Capabilities: []models.Capability{
			testCapability("web:checkout:apply-coupon", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:apply-coupon", models.DimensionFunctional, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			testFinding("web:checkout:apply-coupon", models.DimensionFunctional, models.SeverityLow),
		},
	}
}

func TestHysteresis_HoldsBandWithinMargin(t *testing.T) {
	base := hysteresisScenarioInput()

	raw, err := scoring.Score(withStrategy(base, scoring.StrategyStepV1))
	require.NoError(t, err)
	require.InDelta(t, 80.0, productScore(t, raw), 0.001)
	require.Equal(t, scoring.GradeB, raw.ProductGrade)

	// A prior run just inside the C band, within HysteresisMarginPoints of
	// this run's raw score: not enough margin to report the C->B crossing.
	previous := 80.0 - (scoring.HysteresisMarginPoints - 1)
	withPrev := base
	withPrev.PreviousProductScore = &previous

	held, err := scoring.Score(withStrategy(withPrev, scoring.StrategyHysteresisV1))
	require.NoError(t, err)
	require.InDelta(t, 80.0, productScore(t, held), 0.001, "the raw arithmetic is never altered, only the reported band")
	require.Equal(t, scoring.GradeC, held.ProductGrade, "held at the prior run's band — not enough margin to report the C->B crossing")
	require.True(t, held.GradeHeldByHysteresis)

	// step@1 never gates on the prior score at all.
	stepWithPrev, err := scoring.Score(withStrategy(withPrev, scoring.StrategyStepV1))
	require.NoError(t, err)
	require.Equal(t, scoring.GradeB, stepWithPrev.ProductGrade)
	require.False(t, stepWithPrev.GradeHeldByHysteresis)

	// A prior run far enough away crosses immediately.
	farPrevious := 80.0 - (scoring.HysteresisMarginPoints + 1)
	withFarPrev := base
	withFarPrev.PreviousProductScore = &farPrevious

	crossed, err := scoring.Score(withStrategy(withFarPrev, scoring.StrategyHysteresisV1))
	require.NoError(t, err)
	require.Equal(t, scoring.GradeB, crossed.ProductGrade)
	require.False(t, crossed.GradeHeldByHysteresis)
}

// -----------------------------------------------------------------------
// AC5 — purity: identical output over 50 repeated calls, per strategy.
// -----------------------------------------------------------------------

func TestStrategyRegistry_EachStrategyIsPureOver50RepeatedCalls(t *testing.T) {
	for _, id := range scoring.RegisteredStrategyIDs() {
		t.Run(string(id), func(t *testing.T) {
			in := withStrategy(complexShuffleInput(), id)

			want, err := scoring.Score(in)
			require.NoError(t, err)
			wantJSON, err := json.Marshal(want)
			require.NoError(t, err)

			for i := 0; i < 50; i++ {
				got, err := scoring.Score(in)
				require.NoError(t, err, "call %d", i)
				gotJSON, err := json.Marshal(got)
				require.NoError(t, err)
				require.Equal(t, string(wantJSON), string(gotJSON), "call %d diverged from call 0 for strategy %s", i, id)
			}
		})
	}
}
