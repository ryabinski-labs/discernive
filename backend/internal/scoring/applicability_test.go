package scoring_test

// The (dimension x surface) applicability matrix, and the one thing it is
// actually for: a run must be able to say "there was nothing here to measure"
// without that being indistinguishable from "we failed to measure it", and a
// producer must not be able to say the first when the second is true.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

func apiCapability(key string, criticality models.Criticality) models.Capability {
	c := testCapability(key, criticality)
	c.Surface = models.SurfaceAPI
	return c
}

func notApplicableResult(capKey string, dim models.Dimension, reason string) models.DimensionResult {
	dr := testDimensionResult(capKey, dim, models.ConfidenceNotApplicable)
	dr.BlockedReason = reason
	return dr
}

// TestEveryDimensionSurfacePairIsClassified is the guard applicabilityOf's doc
// comment promises. It fails the moment either enum grows a member the switch
// does not name, which is the only way a new surface can inherit an answer
// nobody chose.
func TestEveryDimensionSurfacePairIsClassified(t *testing.T) {
	dimensions := []models.Dimension{
		models.DimensionFunctional,
		models.DimensionReliability,
		models.DimensionUsability,
		models.DimensionDocumentation,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity,
	}
	surfaces := []models.Surface{
		models.SurfaceWeb,
		models.SurfaceAPI,
		models.SurfaceCLI,
		models.SurfaceMobile,
		models.SurfaceBackground,
	}
	for _, d := range dimensions {
		for _, s := range surfaces {
			require.True(t, scoring.IsClassified(d, s),
				"dimension %q on surface %q has no entry in the applicability matrix — "+
					"add one deliberately rather than letting it default", d, s)
		}
	}
}

// The two dimensions that genuinely cannot exist off a rendered surface, and
// the five that can exist everywhere even where nothing measures them today.
func TestApplicabilityMatrix(t *testing.T) {
	t.Run("visual applies only where something renders", func(t *testing.T) {
		require.True(t, scoring.IsApplicable(models.DimensionVisual, models.SurfaceWeb))
		require.True(t, scoring.IsApplicable(models.DimensionVisual, models.SurfaceMobile))
		require.False(t, scoring.IsApplicable(models.DimensionVisual, models.SurfaceAPI))
		require.False(t, scoring.IsApplicable(models.DimensionVisual, models.SurfaceCLI))
		require.False(t, scoring.IsApplicable(models.DimensionVisual, models.SurfaceBackground))
	})

	t.Run("usability applies wherever a person operates something", func(t *testing.T) {
		require.True(t, scoring.IsApplicable(models.DimensionUsability, models.SurfaceWeb))
		require.True(t, scoring.IsApplicable(models.DimensionUsability, models.SurfaceMobile))
		// A CLI has help text, flag names and error messages. Nothing in this
		// platform measures them yet, which is a gap and must keep reading as
		// one.
		require.True(t, scoring.IsApplicable(models.DimensionUsability, models.SurfaceCLI))
		require.False(t, scoring.IsApplicable(models.DimensionUsability, models.SurfaceAPI))
		require.False(t, scoring.IsApplicable(models.DimensionUsability, models.SurfaceBackground))
	})

	// The convenient lie this test exists to prevent. Performance and security
	// are unmeasured on most surfaces, and calling them inapplicable there
	// would erase four fifths of the platform's real remaining work from its
	// own coverage number.
	t.Run("performance and security apply everywhere", func(t *testing.T) {
		for _, s := range []models.Surface{
			models.SurfaceWeb, models.SurfaceAPI, models.SurfaceCLI,
			models.SurfaceMobile, models.SurfaceBackground,
		} {
			require.True(t, scoring.IsApplicable(models.DimensionPerformance, s), "performance on %s", s)
			require.True(t, scoring.IsApplicable(models.DimensionSecurity, s), "security on %s", s)
			require.True(t, scoring.IsApplicable(models.DimensionFunctional, s), "functional on %s", s)
			require.True(t, scoring.IsApplicable(models.DimensionReliability, s), "reliability on %s", s)
			require.True(t, scoring.IsApplicable(models.DimensionDocumentation, s), "documentation on %s", s)
		}
	})
}

// The escape hatch closing. A producer that would rather not measure something
// it can measure gets its label taken away and the gap reported.
func TestNotApplicableOnAMeasurablePairIsRewrittenToBlocked(t *testing.T) {
	caps := []models.Capability{apiCapability("api:orders:list", models.CriticalityHigh)}
	results := []models.DimensionResult{
		notApplicableResult("api:orders:list", models.DimensionPerformance, "browser probe only"),
	}

	normalized, rewritten := scoring.NormalizeApplicability(results, caps)

	require.Equal(t, models.ConfidenceBlocked, normalized[0].Confidence,
		"performance is measurable on an API; claiming otherwise must not stand")
	require.Contains(t, normalized[0].BlockedReason, "claimed not_applicable")
	require.Contains(t, normalized[0].BlockedReason, "browser probe only",
		"the producer's own account of what stopped it is the only one there is — keep it")

	require.Len(t, rewritten, 1)
	require.Equal(t, models.ConfidenceNotApplicable, rewritten[0].From)
	require.Equal(t, models.ConfidenceBlocked, rewritten[0].To)
	require.Equal(t, models.SurfaceAPI, rewritten[0].Surface)
}

// The correction in the other direction, which is what makes the fix land on
// runs whose prompts have not caught up — including every run already in the
// database when its report is regenerated.
func TestBlockedOnAnInapplicablePairIsRewrittenToNotApplicable(t *testing.T) {
	caps := []models.Capability{apiCapability("api:orders:list", models.CriticalityHigh)}
	results := []models.DimensionResult{
		testBlockedDimensionResult("api:orders:list", models.DimensionVisual, "api"),
		testBlockedDimensionResult("api:orders:list", models.DimensionUsability, "Not a web surface (api)"),
	}

	normalized, rewritten := scoring.NormalizeApplicability(results, caps)

	for _, dr := range normalized {
		require.Equal(t, models.ConfidenceNotApplicable, dr.Confidence, "%s", dr.Dimension)
		require.Contains(t, dr.BlockedReason, "not_applicable:")
		require.Contains(t, dr.BlockedReason, "not a gap in the run",
			"a reader must be told which of the two kinds of silence this is")
	}
	// "api" was the producer's entire reason on one of these. Replacing it is
	// the point: the sentence a reader sees should not depend on which model
	// wrote the result.
	require.NotContains(t, normalized[0].BlockedReason, "Not a web surface (api)")
	require.Len(t, rewritten, 2)
}

func TestNormalizeApplicabilityDoesNotMutateItsInput(t *testing.T) {
	caps := []models.Capability{apiCapability("api:orders:list", models.CriticalityHigh)}
	results := []models.DimensionResult{
		testBlockedDimensionResult("api:orders:list", models.DimensionVisual, "api"),
	}

	scoring.NormalizeApplicability(results, caps)

	require.Equal(t, models.ConfidenceBlocked, results[0].Confidence,
		"Score is a pure function of its Input; a normalizer that edits the caller's slice ends that")
	require.Equal(t, "api", results[0].BlockedReason)
}

// A capability on a surface nobody has classified is left entirely alone, so a
// new surface under-reports visibly rather than excusing itself silently.
func TestUnknownSurfaceIsNeverRewritten(t *testing.T) {
	capa := testCapability("gizmo:orders:list", models.CriticalityHigh)
	capa.Surface = models.Surface("holographic")
	results := []models.DimensionResult{
		notApplicableResult("gizmo:orders:list", models.DimensionVisual, "no hologram renderer"),
	}

	normalized, rewritten := scoring.NormalizeApplicability(results, []models.Capability{capa})

	require.Equal(t, models.ConfidenceNotApplicable, normalized[0].Confidence)
	require.Empty(t, rewritten)
}

// The end-to-end claim, and the reason any of this was worth doing: an API
// capability measured on every dimension it actually has must read as tested —
// not partial, for want of a screenshot nobody could ever have taken.
func TestNotApplicableDoesNotDowngradeAFullyTestedCapability(t *testing.T) {
	key := "api:orders:list"
	caps := []models.Capability{apiCapability(key, models.CriticalityHigh)}

	results := []models.DimensionResult{
		testDimensionResult(key, models.DimensionFunctional, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionReliability, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionDocumentation, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionPerformance, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionSecurity, models.ConfidenceTested),
		notApplicableResult(key, models.DimensionUsability, "no human interface"),
		notApplicableResult(key, models.DimensionVisual, "nothing renders"),
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:  1700000000,
		Capabilities:     caps,
		DimensionResults: results,
		RunMode:          models.RunModeLive,
	})
	require.NoError(t, err)

	require.Len(t, report.Capabilities, 1)
	require.Equal(t, scoring.CapabilityStatusTested, report.Capabilities[0].Status,
		"every dimension this capability has was tested; the two that do not exist are not evidence against it")
	require.Equal(t, 100.0, report.ScoreIntegrity.CoveragePercent)
	require.Empty(t, report.ScoreIntegrity.CoverageGaps,
		"nothing was missed here, so nothing belongs in the gaps")

	byDim := map[models.Dimension]models.Confidence{}
	for _, ds := range report.Capabilities[0].Dimensions {
		byDim[ds.Dimension] = ds.Confidence
	}
	require.Equal(t, models.ConfidenceNotApplicable, byDim[models.DimensionVisual])

	// The two inapplicable dimensions contribute nothing to their product-wide
	// rollups, rather than a zero that would drag D3 and D5 down across every
	// API-heavy product.
	for _, r := range report.DimensionRollups {
		if r.Dimension == models.DimensionVisual || r.Dimension == models.DimensionUsability {
			require.Zero(t, r.SampleSize, "%s must have no sample from a surface it cannot exist on", r.Dimension)
		}
	}
}

// The other half, and the half that keeps the first honest. A dimension this
// platform simply cannot see yet is measurable, so it stays blocked, stays a
// coverage gap, and still costs the capability its `tested` status. The fix
// removes a category error; it does not buy coverage.
func TestAGenuineGapSurvivesBesideAnInapplicableOne(t *testing.T) {
	key := "api:orders:list"
	caps := []models.Capability{apiCapability(key, models.CriticalityHigh)}

	results := []models.DimensionResult{
		testDimensionResult(key, models.DimensionFunctional, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionReliability, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionDocumentation, models.ConfidenceTested),
		testDimensionResult(key, models.DimensionSecurity, models.ConfidenceTested),
		notApplicableResult(key, models.DimensionUsability, "no human interface"),
		notApplicableResult(key, models.DimensionVisual, "nothing renders"),
		// An API's latency is entirely measurable; our probe drives a browser.
		testBlockedDimensionResult(key, models.DimensionPerformance, "the performance probe drives a browser"),
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:  1700000000,
		Capabilities:     caps,
		DimensionResults: results,
		RunMode:          models.RunModeLive,
	})
	require.NoError(t, err)

	require.Equal(t, scoring.CapabilityStatusPartial, report.Capabilities[0].Status,
		"one dimension went unmeasured that could have been measured — that is a partial assessment")

	byDim := map[models.Dimension]models.Confidence{}
	for _, ds := range report.Capabilities[0].Dimensions {
		byDim[ds.Dimension] = ds.Confidence
	}
	require.Equal(t, models.ConfidenceBlocked, byDim[models.DimensionPerformance],
		"performance is measurable here and was not measured — that stays a gap")
}

// The defect a live probe of an all-API product surfaced, after ADR 0050 had
// already landed: coverage was right and the methodology block was still
// wrong. `dimensions_not_evaluated` listed usability, visual AND performance
// together and put 35% in `unevaluated_weight_percent` — telling a reader that
// 35% of the grade went unmeasured when only performance's 10% ever could have
// been. The same conflation ADR 0050 removed from coverage, one level up, in
// the disclosure that exists to explain the score.
func TestMethodologySeparatesInapplicableDimensionsFromUnmeasuredOnes(t *testing.T) {
	caps := []models.Capability{
		apiCapability("api:orders:list", models.CriticalityHigh),
		apiCapability("api:orders:create", models.CriticalityHigh),
	}
	results := []models.DimensionResult{}
	for _, key := range []string{"api:orders:list", "api:orders:create"} {
		results = append(results,
			testDimensionResult(key, models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult(key, models.DimensionReliability, models.ConfidenceTested),
			testDimensionResult(key, models.DimensionDocumentation, models.ConfidenceTested),
			testDimensionResult(key, models.DimensionSecurity, models.ConfidenceTested),
			testBlockedDimensionResult(key, models.DimensionUsability, "Not a web surface (api)"),
			testBlockedDimensionResult(key, models.DimensionVisual, "api"),
			// The real gap: an API has a latency and our probe drives a browser.
			testBlockedDimensionResult(key, models.DimensionPerformance, "the performance probe drives a browser"),
		)
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:  1700000000,
		Capabilities:     caps,
		DimensionResults: results,
		RunMode:          models.RunModeLive,
	})
	require.NoError(t, err)
	m := report.Methodology

	names := func(entries []scoring.MethodologyDimension) []models.Dimension {
		out := make([]models.Dimension, 0, len(entries))
		for _, e := range entries {
			out = append(out, e.Dimension)
		}
		return out
	}

	require.ElementsMatch(t,
		[]models.Dimension{models.DimensionUsability, models.DimensionVisual},
		names(m.DimensionsNotApplicable),
		"neither exists for a product that is entirely an HTTP API")
	require.Equal(t, []models.Dimension{models.DimensionPerformance}, names(m.DimensionsNotEvaluated),
		"performance is measurable here and was not measured — that is the only real gap")

	// The number the report leads with. 10, not 35.
	require.Equal(t, 10.0, m.UnevaluatedWeightPercent,
		"only the weight this run actually owed and did not deliver")
	require.Equal(t, 25.0, m.NotApplicableWeightPercent,
		"carried separately rather than dropped, so the three lists still account for the whole profile")

	// All seven still named — the invariant this file's MarshalJSON enforces.
	require.Len(t, append(append(names(m.DimensionsEvaluated), names(m.DimensionsNotEvaluated)...), names(m.DimensionsNotApplicable)...), 7)

	byID := map[string]scoring.Limitation{}
	for _, l := range m.Limitations {
		byID[l.ID] = l
	}
	require.Contains(t, byID["dimensions_not_evaluated"].Title, "1 of 7",
		"one dimension was owed and missed, not three")
	require.Contains(t, byID["dimensions_not_applicable"].Title, "2 of 7")
	require.Contains(t, byID["dimensions_not_applicable"].Detail, "no re-run produces a result for it")
}

// The circularity guard. Applicability is derived from the capability map's
// surfaces, never from what the run produced — otherwise a producer that
// simply emitted nothing would redefine what the product owed, which is the
// failure the whole idea exists to prevent.
func TestOneApplicableCapabilityKeepsADimensionOwed(t *testing.T) {
	cliCapa := testCapability("cli:admin:seed", models.CriticalityLow)
	cliCapa.Surface = models.SurfaceCLI

	applicable := scoring.ApplicableDimensions([]models.Capability{
		apiCapability("api:orders:list", models.CriticalityHigh),
		cliCapa,
	})

	// A CLI has help text, flag names and error messages. Nothing measured
	// them, and that stays a gap rather than becoming an excuse.
	require.True(t, applicable[models.DimensionUsability],
		"one CLI capability keeps D3 owed for the whole product")
	// Nothing in this map renders, so D5 genuinely cannot exist anywhere.
	require.False(t, applicable[models.DimensionVisual])
	require.True(t, applicable[models.DimensionPerformance])
	require.True(t, applicable[models.DimensionSecurity])
}

func TestAnEmptyOrFullyRemovedMapExcusesNothing(t *testing.T) {
	t.Run("empty", func(t *testing.T) {
		applicable := scoring.ApplicableDimensions(nil)
		for _, d := range []models.Dimension{models.DimensionVisual, models.DimensionUsability} {
			require.True(t, applicable[d], "a run that mapped nothing has excused nothing")
		}
	})

	// The all-removed map, which the mixed case below does NOT cover and which
	// seeding from `len(capabilities) == 0` got exactly backwards: every
	// dimension came back inapplicable, and Methodology published "7 of 7
	// dimensions do not exist for this product" beside a ScoreWithheldReason
	// correctly saying the user had excluded everything from scope.
	t.Run("every capability removed", func(t *testing.T) {
		applicable := scoring.ApplicableDimensions([]models.Capability{
			testSoftRemovedCapability("web:home:view", models.CriticalityLow, "out of scope"),
			testSoftRemovedCapability("api:orders:list", models.CriticalityLow, "out of scope"),
		})
		for _, d := range []models.Dimension{
			models.DimensionFunctional, models.DimensionReliability, models.DimensionUsability,
			models.DimensionDocumentation, models.DimensionVisual, models.DimensionPerformance,
			models.DimensionSecurity,
		} {
			require.True(t, applicable[d],
				"%s exists for this product; the user excluded it from scope, which is a different fact", d)
		}
	})

	// A capability the user removed cannot make a dimension applicable: it is
	// not being scored, so a dimension that exists only on its surface has
	// nothing left to measure.
	t.Run("only removed capabilities", func(t *testing.T) {
		removed := testSoftRemovedCapability("web:home:view", models.CriticalityLow, "out of scope")
		applicable := scoring.ApplicableDimensions([]models.Capability{
			apiCapability("api:orders:list", models.CriticalityHigh),
			removed,
		})
		require.False(t, applicable[models.DimensionVisual],
			"the only rendering surface was removed from scope")
	})
}

// A capability whose every dimension result is not_applicable.
//
// It reported status blocked with the reason "all attempted dimensions
// blocked" — a sentence that is false twice: nothing was attempted and
// nothing was blocked. Reachable without anyone writing not_applicable by
// hand, because the phases backfill `blocked` rows for capabilities a
// producer returned nothing for and NormalizeApplicability rewrites the
// D3/D5 ones on an API surface.
func TestACapabilityWithOnlyInapplicableResultsIsNotDescribedAsBlocked(t *testing.T) {
	key := "api:orders:list"
	caps := []models.Capability{apiCapability(key, models.CriticalityHigh)}

	// Written as the runner writes them — backfilled `blocked` rows that the
	// matrix then reclassifies — so this exercises the path a real run takes.
	results := []models.DimensionResult{
		testBlockedDimensionResult(key, models.DimensionUsability, "not_assessed: the usability assessment produced no result for this capability."),
		testBlockedDimensionResult(key, models.DimensionVisual, "not_assessed: the visual assessment produced no result for this capability."),
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:  1700000000,
		Capabilities:     caps,
		DimensionResults: results,
		RunMode:          models.RunModeLive,
	})
	require.NoError(t, err)

	require.Len(t, report.ScoreIntegrity.CoverageGaps, 1)
	reason := report.ScoreIntegrity.CoverageGaps[0].Reason
	require.NotContains(t, reason, "all attempted dimensions blocked",
		"nothing was attempted and nothing was blocked")
	require.Contains(t, reason, "cannot exist on its surface")
	require.Contains(t, reason, "gap in the run",
		"the remedy is nothing like unblocking something, and the sentence has to say so")

	// Still a gap, and still unscored — the correction is to the explanation,
	// not to the outcome. A capability nothing measured must never read as
	// passing (hard invariant 6).
	require.Equal(t, scoring.CapabilityStatusBlocked, report.Capabilities[0].Status)
	require.Nil(t, report.Capabilities[0].Score)
	require.Nil(t, report.ProductScore)
}

// The mixed case must keep quoting the real blocker: a capability with one
// genuinely blocked dimension beside two inapplicable ones is explained by the
// blocker, not by the inapplicability.
func TestAMixedCapabilityQuotesWhatActuallyBlockedIt(t *testing.T) {
	key := "api:orders:list"
	caps := []models.Capability{apiCapability(key, models.CriticalityHigh)}
	results := []models.DimensionResult{
		testBlockedDimensionResult(key, models.DimensionUsability, "not a web surface"),
		testBlockedDimensionResult(key, models.DimensionVisual, "not a web surface"),
		testBlockedDimensionResult(key, models.DimensionFunctional, "credentials: no session for this endpoint"),
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:  1700000000,
		Capabilities:     caps,
		DimensionResults: results,
		RunMode:          models.RunModeLive,
	})
	require.NoError(t, err)

	require.Len(t, report.ScoreIntegrity.CoverageGaps, 1)
	require.Equal(t, "credentials: no session for this endpoint", report.ScoreIntegrity.CoverageGaps[0].Reason)
}
