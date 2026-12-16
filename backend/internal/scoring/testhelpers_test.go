package scoring_test

// Fixture builders shared by every test file in this package. Kept in one
// place so a Finding/Capability/DimensionResult that satisfies the wire
// schema's required fields (PRD Appendix A/B/C) is built identically
// everywhere, and a scenario only has to state what actually varies.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// productScore dereferences a Report's score for the many tests that expect one
// to exist, failing with the withheld reason rather than panicking when it does
// not. Report.ProductScore became *float64 when "no capability scored" stopped
// publishing 0 · F — see docs/adr/0030-*.md.
func productScore(t *testing.T, r scoring.Report) float64 {
	t.Helper()
	require.NotNil(t, r.ProductScore, "expected a scored report; score was withheld: %s", r.ScoreWithheldReason)
	return *r.ProductScore
}

func testCapability(key string, criticality models.Criticality) models.Capability {
	return models.Capability{
		CapabilityKey:      key,
		Name:               key,
		Surface:            models.SurfaceWeb,
		Criticality:        criticality,
		IntendedBehavior:   "does the thing it says on the tin",
		AcceptanceCriteria: []string{"the thing happens"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}
}

func testSoftRemovedCapability(key string, criticality models.Criticality, reason string) models.Capability {
	c := testCapability(key, criticality)
	c.Provenance = models.ProvenanceUserRemoved
	c.ProvenanceActor = "user_42"
	c.ExclusionReason = reason
	return c
}

func testDimensionResult(capKey string, dim models.Dimension, confidence models.Confidence) models.DimensionResult {
	return models.DimensionResult{
		CapabilityKey: capKey,
		Dimension:     dim,
		Confidence:    confidence,
		Rationale:     "evaluated against acceptance criteria",
	}
}

func testBlockedDimensionResult(capKey string, dim models.Dimension, reason string) models.DimensionResult {
	dr := testDimensionResult(capKey, dim, models.ConfidenceBlocked)
	dr.BlockedReason = reason
	return dr
}

func testFinding(capKey string, dim models.Dimension, sev models.Severity) models.Finding {
	return models.Finding{
		CapabilityKey:    capKey,
		Dimension:        dim,
		FindingType:      "test-finding",
		Severity:         sev,
		Title:            "a defect",
		UserImpact:       "a real user is affected",
		Location:         models.Location{Kind: models.LocationKindRoute, Value: "/" + capKey},
		ExpectedBehavior: "expected behavior",
		ObservedBehavior: "observed behavior",
		Evidence: []models.EvidenceItem{
			{Kind: models.EvidenceKindLog, Ref: "evidence/1.log"},
		},
		Recommendation: models.Recommendation{
			Summary:  "fix the thing",
			Location: "/" + capKey,
		},
		Source:     models.FindingSourceReproduced,
		Confidence: models.ConfidenceTested,
	}
}
