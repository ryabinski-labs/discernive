package reports_test

// SC-M00-g (tdd/mobile-app-surface.tdd.yaml, REQ-M00 / FR-M0, P0) — a mobile
// capability the run could not reach has to survive the whole read path as a
// coverage gap carrying the reason that stopped it, and has to contribute
// nothing to ProductScore.
//
// Why this is a separate test from the ones in internal/scoring, which already
// prove the rule on a web capability: those call scoring.Score directly with
// an in-memory Input. Everything between the runner and that call is what this
// covers — PutCapabilityDimensions and back, the surface stored on the
// capability, and scoring/applicability.go's rewrite pass, which reads that
// surface and is the one thing on this path that treats mobile differently
// from web. That pass rewrites a blocked result to `not_applicable` for any
// (dimension, surface) pair it rules inapplicable, and `not_applicable` is
// unscored and deliberately NOT a coverage gap — so a dimension ruled
// inapplicable on mobile is one this capability stops reporting as unreached.
// All seven are measurable on mobile today, and the per-dimension assertion
// below is what says so out loud: it fails on the first pair that changes,
// rather than only once the last one does and the gap disappears.
//
// The shape is the example-app run's: a repository with a web surface the runner
// reached and an Android surface it could not, blocked with the reason
// runner/src/phases/testing.ts writes when nothing could install, launch or
// drive an app.

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// mobileUnavailable is the reason string testing.ts composes verbatim, kept
// here in the form a report would actually carry rather than a paraphrase —
// the assertion below is that this text reaches the reader, so a stand-in
// would be testing that a string round-trips rather than that the reason does.
const mobileUnavailable = "mobile_unavailable: no app was reached on a device for this batch " +
	"(no mobile runtime was configured for this run)."

// putCapabilityOnSurface is putCapability with the surface as an argument.
// The shared helper hardcodes api, and the surface is the input this whole
// test is about.
func (s *testStack) putCapabilityOnSurface(t *testing.T, projectID, key string, surface models.Surface) {
	t.Helper()
	require.NoError(t, s.capRepo.Put(context.Background(), projectID, models.Capability{
		CapabilityKey:      key,
		Name:               key,
		Surface:            surface,
		Criticality:        models.CriticalityHigh,
		IntendedBehavior:   "does the thing",
		AcceptanceCriteria: []string{"it works"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}))
}

// blockedOnEveryDimension is what the runner emits for a capability on a
// surface it never reached: one blocked result per dimension, each carrying
// the same reason. Not a subset — a capability left with even one scored
// dimension is a different case (CapabilityStatusUnreached), and the case
// under test here is the one where the weighted denominator is zero.
func blockedOnEveryDimension(capKey, reason string) []models.DimensionResult {
	dims := []models.Dimension{
		models.DimensionFunctional,
		models.DimensionReliability,
		models.DimensionUsability,
		models.DimensionDocumentation,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity,
	}
	results := make([]models.DimensionResult, 0, len(dims))
	for _, dim := range dims {
		results = append(results, models.DimensionResult{
			CapabilityKey: capKey,
			Dimension:     dim,
			Confidence:    models.ConfidenceBlocked,
			Rationale:     "the app was never on a device",
			BlockedReason: reason,
		})
	}
	return results
}

func gapFor(t *testing.T, report scoring.Report, key string) scoring.CoverageGap {
	t.Helper()
	for _, gap := range report.CoverageGaps {
		if gap.CapabilityKey == key {
			return gap
		}
	}
	t.Fatalf("%q is not among the report's coverage gaps; gaps were %+v", key, report.CoverageGaps)
	return scoring.CoverageGap{}
}

func capabilityFor(t *testing.T, report scoring.Report, key string) scoring.CapabilityReport {
	t.Helper()
	for _, capa := range report.Capabilities {
		if capa.CapabilityKey == key {
			return capa
		}
	}
	t.Fatalf("%q is not in the report's capability list", key)
	return scoring.CapabilityReport{}
}

// Two, not one, so the assertion is about every blocked mobile capability
// rather than about whichever one the gap list happens to start with.
var mobileKeys = []string{"mobile:chat:send-message", "mobile:chat:view-thread"}

// seedMobileBlockedRun builds the run described at the top of the file and
// returns the report it produces. `withMobile` false seeds the same run with
// the mobile capabilities left out entirely, which is the comparison that
// makes "contributes nothing to ProductScore" a measurement rather than an
// assertion about an unexported denominator.
func seedMobileBlockedRun(t *testing.T, withMobile bool) scoring.Report {
	t.Helper()
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy:     "step@1",
		SkillBundleVer:      "bundle-fixture",
		ComprehensionMisses: []string{},
	})

	// The web capability carries a real finding on purpose. Left clean it
	// scores 100, and 100 is also what a blocked capability wrongly admitted
	// to ProductScore would most plausibly contribute — so the comparison
	// below would hold under the very defect it exists to catch. A sample
	// sitting at the ceiling cannot confirm anything about the ceiling.
	const webKey = "web:chat:view-list"
	stack.putCapabilityOnSurface(t, projectID, webKey, models.SurfaceWeb)
	webFinding := "fp-web-" + randHex(t)
	stack.putFinding(t, projectID, webFinding, webKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putDimensionResults(t, runID, projectID, webKey, []models.DimensionResult{
		{CapabilityKey: webKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised the list", FindingFingerprints: []string{webFinding}},
		{CapabilityKey: webKey, Dimension: models.DimensionReliability, Confidence: models.ConfidenceTested, Rationale: "no errors observed"},
	})

	if withMobile {
		for _, key := range mobileKeys {
			stack.putCapabilityOnSurface(t, projectID, key, models.SurfaceMobile)
			stack.putDimensionResults(t, runID, projectID, key, blockedOnEveryDimension(key, mobileUnavailable))
		}
	}

	report, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.NoError(t, err)
	return report
}

func TestBuildReport_BlockedMobileCapabilitiesRenderAsCoverageGaps(t *testing.T) {
	report := seedMobileBlockedRun(t, true)

	for _, key := range mobileKeys {
		gap := gapFor(t, report, key)
		require.Equal(t, scoring.CapabilityStatusBlocked, gap.Status,
			"%s reached no device, so it is blocked — not excluded, and not merely unreached", key)
		require.Contains(t, gap.Reason, "mobile_unavailable",
			"the gap has to name the code a caller can switch on")
		require.Contains(t, gap.Reason, "no app was reached on a device",
			"and the sentence the runner wrote, so a reader learns what stopped it rather than only that something did")

		capa := capabilityFor(t, report, key)
		require.Equal(t, scoring.CapabilityStatusBlocked, capa.Status)
		require.Nil(t, capa.Score, "hard invariant 6: an unreached capability never reads as passing")
		require.Empty(t, capa.Grade)

		require.Len(t, capa.Dimensions, 7)
		for _, dim := range capa.Dimensions {
			require.Equalf(t, models.ConfidenceBlocked, dim.Confidence,
				"%s/%s came back %q: applicability.go now rules this pair inapplicable on mobile, "+
					"which takes it out of the coverage gap rather than into it — a dimension the run "+
					"could not reach reported as one it was never owed",
				key, dim.Dimension, dim.Confidence)
		}
	}

	// The other half of the same rule, and the reason both are asserted in one
	// test: a gap list that lost the web capability would also satisfy every
	// line above.
	require.Equal(t, scoring.CapabilityStatusTested, capabilityFor(t, report, "web:chat:view-list").Status)
}

func TestBuildReport_BlockedMobileCapabilitiesContributeNothingToProductScore(t *testing.T) {
	withMobile := seedMobileBlockedRun(t, true)
	withoutMobile := seedMobileBlockedRun(t, false)

	require.NotNil(t, withMobile.ProductScore)
	require.NotNil(t, withoutMobile.ProductScore)
	require.InDelta(t, *withoutMobile.ProductScore, *withMobile.ProductScore, 0.001,
		"two blocked mobile capabilities must move ProductScore exactly as much as not mapping them at all: not at all")
	require.Less(t, *withMobile.ProductScore, 100.0,
		"the fixture's one scored capability has to sit below the ceiling, or the equality above holds "+
			"even when a blocked capability is admitted to ProductScore at 100")

	// Coverage is the number that must move, and downward — the mobile
	// capabilities are in the map and in the denominator, and the run reached
	// one of three. Asserting this here is what stops the rule above from
	// being satisfied by dropping blocked capabilities from the report
	// entirely, which would publish a run that tested a third of a product as
	// one that tested all of it.
	require.Less(t, withMobile.CoveragePercent, withoutMobile.CoveragePercent,
		"a mapped capability the run could not reach lowers coverage; it does not vanish from it")
	require.Equal(t, 1+len(mobileKeys), withMobile.Methodology.Coverage.Denominator)
	require.Equal(t, 1, withMobile.Methodology.Coverage.Numerator)
}
