package scoring_test

// ScenariosRun on the report (issue #174, part 2).
//
// Confidence tells a reader how much a dimension counted; it does not tell
// them how much was actually done. "tested" reads identically whether the
// runner exercised one scenario or twelve, and after #174 — where a run that
// exercised nothing at all reported every dimension as tested — that gap is
// exactly what a reader needs closed. The number the runner already reports
// on dimension_result.schema.json now reaches the report instead of stopping
// at the database.

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

func withScenarios(dr models.DimensionResult, n int) models.DimensionResult {
	dr.ScenariosRun = &n
	return dr
}

func TestScore_CarriesScenariosRunOntoTheDimensionScore(t *testing.T) {
	in := scoring.Input{
		Capabilities: []models.Capability{testCapability("web:checkout:pay", models.CriticalityCritical)},
		DimensionResults: []models.DimensionResult{
			withScenarios(testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested), 7),
		},
	}

	report, err := scoring.Score(in)
	require.NoError(t, err)
	require.Len(t, report.Capabilities, 1)
	require.Len(t, report.Capabilities[0].Dimensions, 1)
	require.NotNil(t, report.Capabilities[0].Dimensions[0].ScenariosRun)
	require.Equal(t, 7, *report.Capabilities[0].Dimensions[0].ScenariosRun)
}

// An explicit 0 ("attempted, ran nothing") and an absent field ("the runner
// never said") are different facts. Flattening either into the other prints a
// number the run did not report — the failure mode #174 is about.
func TestScore_DistinguishesZeroScenariosFromUnreported(t *testing.T) {
	in := scoring.Input{
		Capabilities: []models.Capability{
			testCapability("web:a:one", models.CriticalityHigh),
			testCapability("web:b:two", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			withScenarios(testDimensionResult("web:a:one", models.DimensionFunctional, models.ConfidenceInferred), 0),
			testDimensionResult("web:b:two", models.DimensionFunctional, models.ConfidenceInferred),
		},
	}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	byKey := map[string]scoring.DimensionScore{}
	for _, capa := range report.Capabilities {
		byKey[capa.CapabilityKey] = capa.Dimensions[0]
	}

	require.NotNil(t, byKey["web:a:one"].ScenariosRun)
	require.Equal(t, 0, *byKey["web:a:one"].ScenariosRun)
	require.Nil(t, byKey["web:b:two"].ScenariosRun)

	// And the distinction survives serialisation: an explicit 0 is present in
	// the JSON, an unreported one is omitted rather than defaulted to 0.
	encoded, err := json.Marshal(report.Capabilities)
	require.NoError(t, err)
	require.Contains(t, string(encoded), `"scenarios_run":0`)
	require.Equal(t, 1, strings.Count(string(encoded), `"scenarios_run"`))
}

// Score is documented as a pure function of its Input (hard invariant 1). A
// Report that aliased its Input's pointer would let a caller change a report
// it had already been handed.
func TestScore_DoesNotAliasTheInputScenariosPointer(t *testing.T) {
	n := 4
	in := scoring.Input{
		Capabilities: []models.Capability{testCapability("web:checkout:pay", models.CriticalityCritical)},
		DimensionResults: []models.DimensionResult{
			{
				CapabilityKey: "web:checkout:pay",
				Dimension:     models.DimensionFunctional,
				Confidence:    models.ConfidenceTested,
				Rationale:     "evaluated against acceptance criteria",
				ScenariosRun:  &n,
			},
		},
	}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	n = 99
	require.Equal(t, 4, *report.Capabilities[0].Dimensions[0].ScenariosRun)
}
