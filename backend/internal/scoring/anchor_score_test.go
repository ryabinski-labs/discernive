package scoring_test

// Adversarial QA addition: the package doc's §6.2 anchor table has six
// anchors (5/4/3/2/1/0). The existing golden/table-driven tests exercise
// "no findings" (5), "only low" (4), "one or more medium" (3), "exactly one
// high" (2, via mixed_severities) and "any critical" (0, via
// all_critical_findings), but none of the committed tests assert the
// remaining anchor — "two or more high findings" (1) — with a direct,
// literal check against the score it produces. This closes that gap so the
// full anchor table is proven, not just five of its six rows.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

func TestScore_AnchorTable_TwoOrMoreHighFindingsScoreOne(t *testing.T) {
	in := scoring.Input{
		Capabilities: []models.Capability{
			testCapability("web:orders:checkout", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:orders:checkout", models.DimensionFunctional, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			testFinding("web:orders:checkout", models.DimensionFunctional, models.SeverityHigh),
			testFinding("web:orders:checkout", models.DimensionFunctional, models.SeverityHigh),
		},
	}

	r, err := scoring.Score(in)
	require.NoError(t, err)
	require.Len(t, r.Capabilities, 1)
	require.Len(t, r.Capabilities[0].Dimensions, 1)
	require.Equal(t, 2, r.Capabilities[0].Dimensions[0].FindingCount)
	require.Equal(t, 1.0, r.Capabilities[0].Dimensions[0].Score,
		"two high-severity findings on the same dimension must anchor at 1, distinct from the single-high anchor of 2")

	// A third, low-severity finding on the same dimension must not move the
	// anchor: severity counting is a step function, not additive.
	in.Findings = append(in.Findings, testFinding("web:orders:checkout", models.DimensionFunctional, models.SeverityLow))
	r2, err := scoring.Score(in)
	require.NoError(t, err)
	require.Equal(t, 1.0, r2.Capabilities[0].Dimensions[0].Score)
	require.Equal(t, 3, r2.Capabilities[0].Dimensions[0].FindingCount)
}

// A single high-severity finding must anchor strictly above two-or-more: the
// §6.2 table's "exactly one" vs "two or more" distinction is a hard
// boundary, not a rounding artifact of averaging severities.
func TestScore_AnchorTable_OneHighFindingScoresHigherThanTwo(t *testing.T) {
	oneHigh := scoring.Input{
		Capabilities: []models.Capability{testCapability("web:orders:checkout", models.CriticalityHigh)},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:orders:checkout", models.DimensionFunctional, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			testFinding("web:orders:checkout", models.DimensionFunctional, models.SeverityHigh),
		},
	}
	twoHigh := oneHigh
	twoHigh.Findings = append([]models.Finding{}, oneHigh.Findings...)
	twoHigh.Findings = append(twoHigh.Findings, testFinding("web:orders:checkout", models.DimensionFunctional, models.SeverityHigh))

	r1, err := scoring.Score(oneHigh)
	require.NoError(t, err)
	r2, err := scoring.Score(twoHigh)
	require.NoError(t, err)

	require.Equal(t, 2.0, r1.Capabilities[0].Dimensions[0].Score)
	require.Equal(t, 1.0, r2.Capabilities[0].Dimensions[0].Score)
	require.Greater(t, r1.Capabilities[0].Dimensions[0].Score, r2.Capabilities[0].Dimensions[0].Score)
}
