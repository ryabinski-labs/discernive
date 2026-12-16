package scoring_test

// The drift guard between the two readers of the applicability table.
//
// runner/src/schemas/applicability.json is what producer prompts are built
// from; the switch in scoring/applicability.go is what the score is computed
// from. If the runner's copy ever says a dimension is inapplicable where the
// scorer says it is measurable, every producer gets exactly the escape hatch
// the scorer's normalisation exists to close — and the only symptom would be
// a coverage number quietly going up.
//
// So this test compares them cell by cell, both directions, and fails on any
// dimension or surface either side has and the other does not.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

const applicabilityTablePath = "../../../runner/src/schemas/applicability.json"

type applicabilityTable struct {
	Surfaces   []string `json:"surfaces"`
	Dimensions map[string]struct {
		NotApplicableOn []string `json:"not_applicable_on"`
		Why             string   `json:"why"`
	} `json:"dimensions"`
}

func loadApplicabilityTable(t *testing.T) applicabilityTable {
	t.Helper()
	raw, err := os.ReadFile(filepath.Clean(applicabilityTablePath))
	require.NoError(t, err, "the runner's applicability table is the shared source of truth and must exist")
	var table applicabilityTable
	require.NoError(t, json.Unmarshal(raw, &table))
	return table
}

func TestApplicabilityTableMatchesTheGoMatrix(t *testing.T) {
	table := loadApplicabilityTable(t)

	// Both enums, entire. A dimension or surface missing from either side is a
	// cell nobody decided, which is the failure this pairing prevents.
	goDimensions := []models.Dimension{
		models.DimensionFunctional,
		models.DimensionReliability,
		models.DimensionUsability,
		models.DimensionDocumentation,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity,
	}
	goSurfaces := []models.Surface{
		models.SurfaceWeb,
		models.SurfaceAPI,
		models.SurfaceCLI,
		models.SurfaceMobile,
		models.SurfaceBackground,
	}

	require.Len(t, table.Dimensions, len(goDimensions),
		"applicability.json names a different number of dimensions than models.Dimension has")
	require.Len(t, table.Surfaces, len(goSurfaces),
		"applicability.json names a different number of surfaces than models.Surface has")

	surfacesInFile := map[string]bool{}
	for _, s := range table.Surfaces {
		surfacesInFile[s] = true
	}
	for _, s := range goSurfaces {
		require.True(t, surfacesInFile[string(s)], "surface %q is missing from applicability.json", s)
	}

	for _, d := range goDimensions {
		entry, ok := table.Dimensions[string(d)]
		require.True(t, ok, "dimension %q is missing from applicability.json", d)
		require.NotEmpty(t, entry.Why,
			"dimension %q has no `why` — the reason a dimension does or does not apply is the part a reader needs", d)

		inapplicable := map[string]bool{}
		for _, s := range entry.NotApplicableOn {
			require.True(t, surfacesInFile[s],
				"dimension %q is marked not_applicable_on %q, which is not a surface", d, s)
			inapplicable[s] = true
		}

		for _, s := range goSurfaces {
			require.Equal(t, !inapplicable[string(s)], scoring.IsApplicable(d, s),
				"applicability.json and scoring/applicability.go disagree about %s on %s — "+
					"the runner builds prompts from the file and the score is computed from the switch, "+
					"so a disagreement is an escape hatch", d, s)
		}
	}
}
