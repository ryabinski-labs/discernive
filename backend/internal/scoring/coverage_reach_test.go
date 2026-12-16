package scoring_test

// What a documentation score is, and is not, allowed to certify.
//
// Every test here is written against one production run: example-app, 79 mapped
// capabilities, of which the runner could physically reach 6. Forty-nine were
// Android and the runner has no device; twenty-one were API calls behind an
// origin-bound signing key the platform cannot hold; three needed a toolchain
// that was not installed. The run reported Coverage 8%, listed 73 coverage
// gaps, and said so on its face.
//
// Then D4 shipped. D4 is the only producer with no surface filter — it lists
// every capability and reads the repository — so on the next run those same 73
// capabilities would each have come back `documentation: tested`, truthfully.
// Every one of them would have gained a weighted denominator, stopped being
// blocked, entered Coverage's numerator and left the gap list. The identical
// run, reaching the identical six capabilities, would have published something
// close to full coverage, no coverage gaps, and a product grade computed from
// the quality of the README.
//
// That is the report saying a run tested a product it never opened. These
// tests are the shape of that report, frozen.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// exampleAppShaped builds the run above in miniature: one capability the run
// reached, three it did not, and a documentation result for all four.
func exampleAppShaped(reachedConfidence models.Confidence) scoring.Input {
	caps := []models.Capability{
		testCapability("web:chat:view-list", models.CriticalityHigh),
		testCapability("mobile:chat:send-message", models.CriticalityHigh),
		testCapability("api:mailbox:claim-prekey", models.CriticalityHigh),
		testCapability("cli:export:archive", models.CriticalityHigh),
	}
	results := []models.DimensionResult{
		testDimensionResult("web:chat:view-list", models.DimensionFunctional, reachedConfidence),
	}
	for _, c := range caps {
		results = append(results, testDimensionResult(c.CapabilityKey, models.DimensionDocumentation, models.ConfidenceTested))
	}
	// What actually stopped each unreached capability, in the run's own words.
	results = append(results,
		testBlockedDimensionResult("mobile:chat:send-message", models.DimensionFunctional,
			"mobile_unavailable: the android app could not be built, so it was never installed on a device"),
		testBlockedDimensionResult("api:mailbox:claim-prekey", models.DimensionFunctional,
			"identity_out_of_reach: this capability is reached at https://mbx.example.dev, where the platform cannot prove the identity"),
		testBlockedDimensionResult("cli:export:archive", models.DimensionFunctional,
			"CLI binary and Go toolchain missing from test environment"),
	)
	return scoring.Input{Capabilities: caps, DimensionResults: results}
}

func capabilityByKey(t *testing.T, r scoring.Report, key string) scoring.CapabilityReport {
	t.Helper()
	for _, cr := range r.Capabilities {
		if cr.CapabilityKey == key {
			return cr
		}
	}
	t.Fatalf("capability %q not in report", key)
	return scoring.CapabilityReport{}
}

func gapByKey(t *testing.T, r scoring.Report, key string) scoring.CoverageGap {
	t.Helper()
	for _, g := range r.CoverageGaps {
		if g.CapabilityKey == key {
			return g
		}
	}
	t.Fatalf("capability %q is not in the coverage gaps; gaps were %+v", key, r.CoverageGaps)
	return scoring.CoverageGap{}
}

// The headline number. One of four capabilities was reached, so Coverage is
// 25% — not 100% because all four have a documentation score.
func TestScore_DocumentationAloneDoesNotCoverACapability(t *testing.T) {
	r, err := scoring.Score(exampleAppShaped(models.ConfidenceTested))
	require.NoError(t, err)

	require.InDelta(t, 25.0, r.CoveragePercent, 0.001)
	require.Equal(t, 4, r.Methodology.Coverage.Denominator, "blocked and unreached capabilities stay in the denominator")
	require.Equal(t, 1, r.Methodology.Coverage.Numerator)

	require.Equal(t, scoring.CapabilityStatusTested, capabilityByKey(t, r, "web:chat:view-list").Status)
	for _, key := range []string{"mobile:chat:send-message", "api:mailbox:claim-prekey", "cli:export:archive"} {
		require.Equalf(t, scoring.CapabilityStatusUnreached, capabilityByKey(t, r, key).Status,
			"%s was only ever read about, never reached", key)
	}
}

// The half that matters more than the percentage: what stopped each capability
// has to survive the fact that something else about it scored. A gap list that
// empties itself the moment D4 succeeds is worse than a wrong number, because
// a wrong number invites a question and an empty list does not.
func TestScore_DocumentationAloneKeepsTheCapabilityInCoverageGapsWithItsRealReason(t *testing.T) {
	r, err := scoring.Score(exampleAppShaped(models.ConfidenceTested))
	require.NoError(t, err)

	require.Len(t, r.CoverageGaps, 3)

	mobile := gapByKey(t, r, "mobile:chat:send-message")
	require.Equal(t, scoring.CapabilityStatusUnreached, mobile.Status)
	require.Contains(t, mobile.Reason, "the android app could not be built",
		"the gap must quote what stopped the run, not the documentation result that scored")

	require.Contains(t, gapByKey(t, r, "api:mailbox:claim-prekey").Reason, "cannot prove the identity")
	require.Contains(t, gapByKey(t, r, "cli:export:archive").Reason, "Go toolchain missing")
}

// With no blocked result to quote — the producers returned nothing at all for
// the reaching dimensions — the gap still has to say something true.
func TestScore_UnreachedCapabilityWithNoBlockedReasonStillExplainsItself(t *testing.T) {
	r, err := scoring.Score(scoring.Input{
		Capabilities: []models.Capability{testCapability("mobile:chat:send-message", models.CriticalityHigh)},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("mobile:chat:send-message", models.DimensionDocumentation, models.ConfidenceTested),
		},
	})
	require.NoError(t, err)

	gap := gapByKey(t, r, "mobile:chat:send-message")
	require.Contains(t, gap.Reason, "read from the repository")
	require.Contains(t, gap.Reason, "nothing in this run exercised the capability itself")
}

// A perfect README must not lift a product whose one reached capability is
// broken. The three unreached capabilities each score 100 on documentation;
// the one reached capability has a critical finding and scores 0. The product
// score is 0.
func TestScore_DocumentationAloneIsOutOfTheProductScore(t *testing.T) {
	in := exampleAppShaped(models.ConfidenceTested)
	in.Findings = []models.Finding{
		testFinding("web:chat:view-list", models.DimensionFunctional, models.SeverityCritical),
	}

	r, err := scoring.Score(in)
	require.NoError(t, err)

	// Asserted against the reached capability's own score rather than a
	// literal, because that score is not 0: this capability has a
	// documentation dimension too, and a dimension with no findings anchors at
	// 5. That anchor is a separate problem and this test must not quietly
	// depend on either its presence or its removal.
	reached := capabilityByKey(t, r, "web:chat:view-list")
	require.NotNil(t, reached.Score)
	require.InDelta(t, *reached.Score, productScore(t, r), 0.001,
		"the product score is the score of the only capability the run reached")

	// The number this replaces. Averaging the three unreached capabilities in
	// at 100 apiece produced 83.33 — a B — for a run that opened one page.
	require.Less(t, productScore(t, r), 50.0,
		"three documentation scores of 100 must not average away the one capability the run actually opened")
	require.Equal(t, scoring.GradeF, r.ProductGrade)
}

// ADR 0025 is not this change's to revisit. An `inferred` functional result is
// a claim about the capability with no artifact behind it: it scores at reduced
// weight and it does not cover. It must keep both of those properties, and in
// particular must NOT become "unreached" — the run did address it.
func TestScore_InferredOnAReachingDimensionStillScoresAndStillDoesNotCover(t *testing.T) {
	r, err := scoring.Score(exampleAppShaped(models.ConfidenceInferred))
	require.NoError(t, err)

	reached := capabilityByKey(t, r, "web:chat:view-list")
	require.Equal(t, scoring.CapabilityStatusPartial, reached.Status,
		"inferred is addressed-but-unverified, which is Partial — not Unreached")
	require.NotNil(t, reached.Score, "ADR 0025: inferred still scores")

	require.InDelta(t, 0.0, r.CoveragePercent, 0.001, "inferred covers nothing, before or after this change")
	require.NotNil(t, r.ProductScore, "the inferred capability keeps ProductScore from being withheld")

	for _, g := range r.CoverageGaps {
		require.NotEqual(t, "web:chat:view-list", g.CapabilityKey,
			"an inferred capability was addressed, so it is not a coverage gap")
	}
}

// Functional is not special. Any dimension that has to reach the product earns
// coverage — otherwise D3/D5/D6 would silently stop counting the moment D1 was
// blocked, which is exactly the case they were built for.
func TestScore_AnyReachingDimensionEarnsCoverage(t *testing.T) {
	for _, dim := range []models.Dimension{
		models.DimensionReliability,
		models.DimensionUsability,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity,
	} {
		t.Run(string(dim), func(t *testing.T) {
			r, err := scoring.Score(scoring.Input{
				Capabilities: []models.Capability{testCapability("web:chat:view-list", models.CriticalityHigh)},
				DimensionResults: []models.DimensionResult{
					testBlockedDimensionResult("web:chat:view-list", models.DimensionFunctional, "the batch never ran"),
					testDimensionResult("web:chat:view-list", models.DimensionDocumentation, models.ConfidenceTested),
					testDimensionResult("web:chat:view-list", dim, models.ConfidenceTested),
				},
			})
			require.NoError(t, err)
			require.InDelta(t, 100.0, r.CoveragePercent, 0.001)
			require.NotEqual(t, scoring.CapabilityStatusUnreached, capabilityByKey(t, r, "web:chat:view-list").Status)
			require.Empty(t, r.CoverageGaps)
		})
	}
}

// A run that reached nothing has no product score. This is the example-app case
// with its one web capability removed, and it is the outcome the platform
// should have published rather than either the F it did publish or the A a
// documentation-only average would have produced.
func TestScore_EveryCapabilityUnreachedWithholdsTheScore(t *testing.T) {
	in := exampleAppShaped(models.ConfidenceTested)
	in.Capabilities = in.Capabilities[1:]
	kept := make([]models.DimensionResult, 0, len(in.DimensionResults))
	for _, dr := range in.DimensionResults {
		if dr.CapabilityKey != "web:chat:view-list" {
			kept = append(kept, dr)
		}
	}
	in.DimensionResults = kept

	r, err := scoring.Score(in)
	require.NoError(t, err)

	require.Nil(t, r.ProductScore, "nothing was reached, so there is nothing to grade")
	require.Empty(t, r.ProductGrade)
	require.InDelta(t, 0.0, r.CoveragePercent, 0.001)
	require.Contains(t, r.ScoreWithheldReason, "No capability in scope was reached")
	require.Contains(t, r.ScoreWithheldReason, "Documentation was assessed for 3 of them",
		"the reason has to explain why the report is nonetheless full of numbers")
	require.Len(t, r.CoverageGaps, 3)
}

// The documentation rollup is the one place an unreached capability still
// belongs. "How well is this product documented" is a question the run can
// answer for a capability it never opened, and dropping these would make D4
// report a sample size that quietly excluded most of the map.
func TestScore_UnreachedCapabilitiesStillCountInTheDocumentationRollup(t *testing.T) {
	r, err := scoring.Score(exampleAppShaped(models.ConfidenceTested))
	require.NoError(t, err)

	var documentation *scoring.DimensionRollup
	for i := range r.DimensionRollups {
		if r.DimensionRollups[i].Dimension == models.DimensionDocumentation {
			documentation = &r.DimensionRollups[i]
		}
	}
	require.NotNil(t, documentation, "documentation was scored for every capability")
	require.Equal(t, 4, documentation.SampleSize,
		"all four documentation results are real measurements of a real dimension")
}

// The methodology section is the one place whose job is to disclose what the
// report does not support. A run that documented 73 capabilities and reached
// none of them must say so there, or the coverage number and the dimension
// rollups are the only evidence and both read as ordinary measurements.
func TestScore_UnreachedCapabilitiesAreDisclosedAsALimitation(t *testing.T) {
	r, err := scoring.Score(exampleAppShaped(models.ConfidenceTested))
	require.NoError(t, err)

	var found *scoring.Limitation
	for i := range r.Methodology.Limitations {
		if r.Methodology.Limitations[i].ID == "capabilities_unreached" {
			found = &r.Methodology.Limitations[i]
		}
	}
	require.NotNil(t, found, "limitations were %+v", r.Methodology.Limitations)
	require.Contains(t, found.Title, "3 capability/capabilities were documented but never reached")
	require.Contains(t, found.Detail, "the run did not exercise them, render them, load them or probe them")
	require.Contains(t, found.Detail, "describing the repository, not the running product")
}

// The corollary: a run that reached everything must not carry the limitation.
// A disclosure that fires on every report is one a reader learns to skip.
func TestScore_NoUnreachedLimitationWhenEveryCapabilityWasReached(t *testing.T) {
	r, err := scoring.Score(scoring.Input{
		Capabilities: []models.Capability{testCapability("web:chat:view-list", models.CriticalityHigh)},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:chat:view-list", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:chat:view-list", models.DimensionDocumentation, models.ConfidenceTested),
		},
	})
	require.NoError(t, err)
	for _, l := range r.Methodology.Limitations {
		require.NotEqual(t, "capabilities_unreached", l.ID)
	}
}

// Hard invariant 6, applied to the status that exists to uphold it. A
// documentation-only capability with no findings computes to 100 — an A — and
// that number must not travel on the capability. The dimension keeps it; the
// capability does not.
func TestScore_UnreachedCapabilityCarriesNoScoreOrGrade(t *testing.T) {
	r, err := scoring.Score(exampleAppShaped(models.ConfidenceTested))
	require.NoError(t, err)

	mobile := capabilityByKey(t, r, "mobile:chat:send-message")
	require.Equal(t, scoring.CapabilityStatusUnreached, mobile.Status)
	require.Nil(t, mobile.Score, "an unreached capability must never read as passing")
	require.Empty(t, mobile.Grade)

	// The measurement itself is not lost — it is on the dimension, where a
	// dimension's result belongs.
	var documentation *scoring.DimensionScore
	for i := range mobile.Dimensions {
		if mobile.Dimensions[i].Dimension == models.DimensionDocumentation {
			documentation = &mobile.Dimensions[i]
		}
	}
	require.NotNil(t, documentation)
	require.Equal(t, models.ConfidenceTested, documentation.Confidence)
	require.InDelta(t, 5.0, documentation.Score, 0.001)
}

// The wire contract. "unreached" ships to the frontend and into stored reports,
// so the string itself is part of the API.
func TestScore_UnreachedStatusSerialisesAsUnreached(t *testing.T) {
	require.Equal(t, "unreached", string(scoring.CapabilityStatusUnreached))
}
