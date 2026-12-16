package scoring_test

// AC4: scoring the same finding set with the input slices shuffled 100
// times yields byte-identical Reports. math/rand is used here only to
// generate the shuffle permutations for the test itself — internal/scoring
// production code never imports it (see
// TestScore_PackageImportsNoBannedPackages in score_test.go).

import (
	"encoding/json"
	"math/rand"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// complexShuffleInput exercises every kind of slice Score reads: multiple
// capabilities of every criticality, multiple dimensions per capability,
// every confidence value, a soft-removed capability, a fully-blocked
// capability, and comprehension misses.
func complexShuffleInput() scoring.Input {
	previous := 71.5
	return scoring.Input{
		GeneratedAtUnix: 1700000042,
		RunMode:         models.RunModeReplay,
		Capabilities: []models.Capability{
			testCapability("web:auth:sign-in", models.CriticalityCritical),
			testCapability("web:billing:pay-invoice", models.CriticalityCritical),
			testCapability("web:dashboard:view", models.CriticalityHigh),
			testCapability("cli:export:csv", models.CriticalityMedium),
			testCapability("api:webhooks:register", models.CriticalityLow),
			testSoftRemovedCapability("web:auth:legacy-sign-in", models.CriticalityMedium, "superseded"),
			testCapability("web:reports:nightly", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:auth:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:auth:sign-in", models.DimensionReliability, models.ConfidenceTested),
			testDimensionResult("web:billing:pay-invoice", models.DimensionFunctional, models.ConfidencePartial),
			testDimensionResult("web:billing:pay-invoice", models.DimensionReliability, models.ConfidenceInferred),
			testDimensionResult("web:dashboard:view", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("cli:export:csv", models.DimensionFunctional, models.ConfidenceInferred),
			testBlockedDimensionResult("api:webhooks:register", models.DimensionFunctional, "no test tenant available"),
			testDimensionResult("web:auth:legacy-sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:reports:nightly", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:reports:nightly", models.DimensionReliability, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			testFinding("web:auth:sign-in", models.DimensionFunctional, models.SeverityLow),
			testFinding("web:billing:pay-invoice", models.DimensionFunctional, models.SeverityHigh),
			testFinding("web:billing:pay-invoice", models.DimensionFunctional, models.SeverityHigh),
			testFinding("web:billing:pay-invoice", models.DimensionReliability, models.SeverityMedium),
			testFinding("cli:export:csv", models.DimensionFunctional, models.SeverityCritical),
			testFinding("web:reports:nightly", models.DimensionFunctional, models.SeverityMedium),
			testFinding("web:reports:nightly", models.DimensionReliability, models.SeverityLow),
		},
		ComprehensionMisses:  []string{"api:webhooks:list", "cli:export:hidden-flag", "web:reports:weekly"},
		PreviousProductScore: &previous,
	}
}

func shuffledCopy(in scoring.Input, rng *rand.Rand) scoring.Input {
	out := in

	out.Capabilities = append([]models.Capability(nil), in.Capabilities...)
	rng.Shuffle(len(out.Capabilities), func(i, j int) {
		out.Capabilities[i], out.Capabilities[j] = out.Capabilities[j], out.Capabilities[i]
	})

	out.DimensionResults = append([]models.DimensionResult(nil), in.DimensionResults...)
	rng.Shuffle(len(out.DimensionResults), func(i, j int) {
		out.DimensionResults[i], out.DimensionResults[j] = out.DimensionResults[j], out.DimensionResults[i]
	})

	out.Findings = append([]models.Finding(nil), in.Findings...)
	rng.Shuffle(len(out.Findings), func(i, j int) {
		out.Findings[i], out.Findings[j] = out.Findings[j], out.Findings[i]
	})

	out.ComprehensionMisses = append([]string(nil), in.ComprehensionMisses...)
	rng.Shuffle(len(out.ComprehensionMisses), func(i, j int) {
		out.ComprehensionMisses[i], out.ComprehensionMisses[j] = out.ComprehensionMisses[j], out.ComprehensionMisses[i]
	})

	return out
}

func TestScore_ShuffleInvariance(t *testing.T) {
	base := complexShuffleInput()

	want, err := scoring.Score(base)
	require.NoError(t, err)
	wantJSON, err := json.Marshal(want)
	require.NoError(t, err)
	require.NotEmpty(t, wantJSON)

	rng := rand.New(rand.NewSource(1))
	for i := 0; i < 100; i++ {
		shuffled := shuffledCopy(base, rng)

		got, err := scoring.Score(shuffled)
		require.NoError(t, err, "iteration %d", i)

		gotJSON, err := json.Marshal(got)
		require.NoError(t, err)

		require.Equal(t, string(wantJSON), string(gotJSON), "iteration %d produced a different Report after shuffling input slices", i)
	}
}
