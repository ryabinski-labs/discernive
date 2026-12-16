package scoring_test

// What voiding a run does, and — more importantly — what it refuses to do.
//
// The case that produced this: a production run against example-app reported 0 ·
// F with six critical findings, because the run's own browser could not
// decrypt the identity it had been handed and every capability recorded the
// target crashing. Every individual number was computed correctly. The report
// was still a false statement about somebody's product.
//
// Voiding withdraws the verdict without unmaking the run. The tests below fix
// both halves of that: the score stops being publishable, and everything a
// person would need to audit the decision stays exactly where it was.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// scoredRun is a run that measured something and earned a real score — the
// only interesting starting point, because voiding a run that scored nothing
// proves nothing about voiding.
func scoredRun() scoring.Input {
	caps := []models.Capability{
		testCapability("web:chat:view-list", models.CriticalityCritical),
		testCapability("web:chat:send", models.CriticalityHigh),
	}
	dims := []models.DimensionResult{
		testDimensionResult("web:chat:view-list", models.DimensionFunctional, models.ConfidenceTested),
		testDimensionResult("web:chat:send", models.DimensionFunctional, models.ConfidenceTested),
	}
	return scoring.Input{Capabilities: caps, DimensionResults: dims}
}

const voidReason = "The run's browser could not decrypt the identity it was handed, so every capability recorded the target crashing."

func TestScore_AVoidedRunPublishesNoProductScore(t *testing.T) {
	in := scoredRun()
	scored, err := scoring.Score(in)
	require.NoError(t, err)
	require.NotNil(t, scored.ProductScore, "fixture must score before voiding, or this test proves nothing")

	in.Voided = &scoring.Voided{At: "2026-08-27T09:00:00Z", Reason: voidReason}
	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.Nil(t, report.ProductScore)
	require.Empty(t, report.ProductGrade)
}

func TestScore_AVoidedRunWithheldReasonIsTheVoidReason(t *testing.T) {
	in := scoredRun()
	in.Voided = &scoring.Voided{At: "2026-08-27T09:00:00Z", Reason: voidReason}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	// Routed through the reason every renderer already reads, so a voided run
	// needs no consumer to have learned a second rule.
	require.Equal(t, voidReason, report.ScoreWithheldReason)
	require.Equal(t, voidReason, report.Voided.Reason)
	require.Equal(t, "2026-08-27T09:00:00Z", report.Voided.At)
}

func TestScore_AVoidedRunCarriesNoIntervalOrGradeToCentreOnNothing(t *testing.T) {
	in := scoredRun()
	in.Voided = &scoring.Voided{At: "2026-08-27T09:00:00Z", Reason: voidReason}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	// "±5.95" around a score that was never published is a claim about the
	// precision of nothing.
	require.Nil(t, report.ProductScoreInterval)
	require.False(t, report.GradeHeldByHysteresis)
}

func TestScore_AVoidedRunIsNotARegressionFromTheLastOne(t *testing.T) {
	in := scoredRun()
	previous := 88.0
	in.PreviousProductScore = &previous
	in.Voided = &scoring.Voided{At: "2026-08-27T09:00:00Z", Reason: voidReason}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	// A withdrawn measurement did not make the product worse. Publishing a
	// delta here would put a red arrow on a dashboard for a run nobody trusts.
	require.Nil(t, report.ScoreDelta)
}

func TestScore_AVoidedRunKeepsEverythingNeededToAuditTheDecision(t *testing.T) {
	in := scoredRun()
	in.Findings = []models.Finding{testFinding("web:chat:view-list", models.DimensionFunctional, models.SeverityCritical)}
	in.Voided = &scoring.Voided{At: "2026-08-27T09:00:00Z", Reason: voidReason}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	// Voiding is a judgement, and a judgement whose evidence disappears with
	// it cannot be checked. Coverage, capabilities and findings all describe
	// what the run *did*, which is still true and is exactly what someone
	// diagnosing the apparatus needs.
	require.NotEmpty(t, report.Capabilities)
	require.NotZero(t, report.CoveragePercent)
	findings := 0
	for _, capability := range report.Capabilities {
		for _, dimension := range capability.Dimensions {
			findings += dimension.FindingCount
		}
	}
	require.NotZero(t, findings)
}

func TestScore_AnUnvoidedRunIsUnchanged(t *testing.T) {
	in := scoredRun()

	report, err := scoring.Score(in)
	require.NoError(t, err)

	// The guard against the failure that would matter most: a nil check
	// written the wrong way round withholds every score in the product.
	require.Nil(t, report.Voided)
	require.NotNil(t, report.ProductScore)
	require.Empty(t, report.ScoreWithheldReason)
}

func TestScore_VoidingOutranksAScoreThatWasAlreadyWithheld(t *testing.T) {
	// A run that measured nothing AND was voided must say why it was voided:
	// that is the more specific and more useful fact, and the generic
	// "nothing was measured" text would hide it.
	in := scoring.Input{
		Capabilities:     []models.Capability{testCapability("web:chat:view-list", models.CriticalityHigh)},
		DimensionResults: []models.DimensionResult{testBlockedDimensionResult("web:chat:view-list", models.DimensionFunctional, "browser_unavailable")},
		Voided:           &scoring.Voided{At: "2026-08-27T09:00:00Z", Reason: voidReason},
	}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.Nil(t, report.ProductScore)
	require.Equal(t, voidReason, report.ScoreWithheldReason)
}
