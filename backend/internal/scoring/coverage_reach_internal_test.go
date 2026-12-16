package scoring

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// TestEveryDimensionIsClassified is the guard classifyDimensionReach's doc
// comment promises, and it is the reason that function returns two booleans
// instead of one.
//
// The risk it covers is not that somebody writes the wrong answer — a wrong
// answer is visible in review. It is that somebody adds D7's successor to
// canonicalDimensions, never touches this file, and the default arm answers
// "reaches nothing" forever. Coverage would then under-report a dimension that
// runs against the live product, and nothing would say so: the number would
// simply be lower than the truth, which is the one kind of wrong this package
// does not otherwise shout about.
func TestEveryDimensionIsClassified(t *testing.T) {
	for _, d := range canonicalDimensions() {
		_, classified := classifyDimensionReach(d)
		require.Truef(t, classified,
			"dimension %q is not named in classifyDimensionReach, so it silently earns no coverage. "+
				"Add it to the switch: does measuring it require reaching the capability itself, "+
				"or can it be measured from the repository the way documentation can?", d)
	}
}

// TestDocumentationIsTheOnlyDimensionThatDoesNotReach pins the asymmetry the
// whole change rests on. If a second repository-only dimension ever arrives,
// this test is where the reader finds out that the singular phrasing in
// CapabilityStatusUnreached's doc comment has gone stale.
func TestDocumentationIsTheOnlyDimensionThatDoesNotReach(t *testing.T) {
	var notReaching []models.Dimension
	for _, d := range canonicalDimensions() {
		if reaches, _ := classifyDimensionReach(d); !reaches {
			notReaching = append(notReaching, d)
		}
	}
	require.Equal(t, []models.Dimension{models.DimensionDocumentation}, notReaching)
}

// TestUnclassifiedDimensionEarnsNoCoverage proves the default arm fails safe
// rather than merely existing. A dimension outside the canonical set — which
// is what a partially-landed enum change looks like — must not be able to put
// a capability into Coverage's numerator.
func TestUnclassifiedDimensionEarnsNoCoverage(t *testing.T) {
	dimScores := []DimensionScore{{
		Dimension:  models.Dimension("accessibility"),
		Confidence: models.ConfidenceTested,
	}}
	require.False(t, reachesTheCapability(models.Dimension("accessibility")))
	require.False(t, reachedOnItsOwnSurface(dimScores))
	require.False(t, scoredOnAReachingDimension(dimScores))
}
