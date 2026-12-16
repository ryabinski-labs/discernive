package scoring_test

// FR-3.3 "unreproducible is not a bug": a Finding whose Source is
// FindingSourceUnconfirmed must never move any DimensionResult's score or
// the ProductScore, and must never appear in any dimension's scored finding
// list — it is reported only in the dedicated Report.UnconfirmedFindings
// section, the same way a blocked capability is reported only as a
// CoverageGap (docs/CONVENTIONS.md hard invariant 6's sibling rule).

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

func baseUnconfirmedInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
		},
	}
}

func TestScore_UnconfirmedFindingsExcludedFromScoring(t *testing.T) {
	cases := []struct {
		name            string
		extraFinding    *models.Finding
		wantFindingCnt  int
		wantUnconfirmed int
	}{
		{
			name:            "no extra finding (baseline)",
			extraFinding:    nil,
			wantFindingCnt:  0,
			wantUnconfirmed: 0,
		},
		{
			name: "extra finding with source unconfirmed leaves scoring untouched",
			extraFinding: func() *models.Finding {
				f := testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityCritical)
				f.Source = models.FindingSourceUnconfirmed
				return &f
			}(),
			wantFindingCnt:  0,
			wantUnconfirmed: 1,
		},
	}

	var baselineReport scoring.Report
	for i, tc := range cases {
		in := baseUnconfirmedInput()
		if tc.extraFinding != nil {
			in.Findings = append(in.Findings, *tc.extraFinding)
		}

		got, err := scoring.Score(in)
		require.NoError(t, err)

		require.Equal(t, tc.wantUnconfirmed, got.UnconfirmedFindings.Count)
		require.Len(t, got.UnconfirmedFindings.Findings, tc.wantUnconfirmed)

		require.Len(t, got.Capabilities, 1)
		cr := got.Capabilities[0]
		require.Len(t, cr.Dimensions, 1)
		require.Equal(t, tc.wantFindingCnt, cr.Dimensions[0].FindingCount)

		// None of the report's per-dimension scored-finding accounting
		// (FindingCount) or the aggregate scores is allowed to see the
		// unconfirmed finding.
		if i == 0 {
			baselineReport = got
			continue
		}
		require.InDelta(t, productScore(t, baselineReport), productScore(t, got), 0.0001)
		require.NotNil(t, cr.Score)
		require.NotNil(t, baselineReport.Capabilities[0].Score)
		require.InDelta(t, *baselineReport.Capabilities[0].Score, *cr.Score, 0.0001)
		require.Equal(t, baselineReport.Capabilities[0].Dimensions[0].Score, cr.Dimensions[0].Score)
		require.Equal(t, len(baselineReport.DimensionRollups), len(got.DimensionRollups))
		for di := range got.DimensionRollups {
			require.InDelta(t, baselineReport.DimensionRollups[di].Score, got.DimensionRollups[di].Score, 0.0001)
		}
	}
}

// TestScore_ReproducedFindingLowersScoreButUnconfirmedDoesNot is the
// contrasting half of the AC4 table: the exact same finding, differing only
// in Source, must lower every score when reproduced and change nothing when
// unconfirmed.
func TestScore_ReproducedFindingLowersScoreButUnconfirmedDoesNot(t *testing.T) {
	build := func(source models.FindingSource) scoring.Report {
		in := baseUnconfirmedInput()
		f := testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityCritical)
		f.Source = source
		in.Findings = append(in.Findings, f)

		got, err := scoring.Score(in)
		require.NoError(t, err)
		return got
	}

	clean, err := scoring.Score(baseUnconfirmedInput())
	require.NoError(t, err)

	unconfirmed := build(models.FindingSourceUnconfirmed)
	reproduced := build(models.FindingSourceReproduced)

	// Unconfirmed: identical to the finding-free baseline.
	require.InDelta(t, productScore(t, clean), productScore(t, unconfirmed), 0.0001)
	require.Equal(t, clean.Capabilities[0].Dimensions[0].Score, unconfirmed.Capabilities[0].Dimensions[0].Score)
	require.Equal(t, 0, unconfirmed.Capabilities[0].Dimensions[0].FindingCount)
	require.Equal(t, 1, unconfirmed.UnconfirmedFindings.Count)

	// Reproduced: a critical finding drives the anchor score to 0, so it
	// must differ from both the clean baseline and the unconfirmed variant.
	require.Less(t, productScore(t, reproduced), productScore(t, clean))
	require.Less(t, productScore(t, reproduced), productScore(t, unconfirmed))
	require.Equal(t, 1, reproduced.Capabilities[0].Dimensions[0].FindingCount)
	require.Equal(t, 0, reproduced.UnconfirmedFindings.Count)
}

// TestScore_UnconfirmedFindingNeverInAnyDimensionsScoredList walks every
// dimension of every capability in a report that mixes reproduced and
// unconfirmed findings on the same (capability, dimension) pair, and asserts
// the unconfirmed finding's fingerprint (title) never counts toward any
// dimension's FindingCount.
func TestScore_UnconfirmedFindingNeverInAnyDimensionsScoredList(t *testing.T) {
	in := baseUnconfirmedInput()

	reproducedFinding := testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityLow)
	reproducedFinding.Title = "reproduced defect"

	unconfirmedFinding := testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityCritical)
	unconfirmedFinding.Title = "unconfirmed defect"
	unconfirmedFinding.Source = models.FindingSourceUnconfirmed

	in.Findings = []models.Finding{reproducedFinding, unconfirmedFinding}

	got, err := scoring.Score(in)
	require.NoError(t, err)

	require.Equal(t, 1, got.UnconfirmedFindings.Count)
	require.Equal(t, "unconfirmed defect", got.UnconfirmedFindings.Findings[0].Title)

	for _, cr := range got.Capabilities {
		for _, ds := range cr.Dimensions {
			// Only the reproduced finding counted — if the unconfirmed
			// critical finding had counted, the anchor score would be 0
			// instead of the low-severity anchor (4).
			require.Equal(t, 1, ds.FindingCount)
			require.Equal(t, 4.0, ds.Score)
		}
	}
}
