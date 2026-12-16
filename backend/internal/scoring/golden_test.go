package scoring_test

// TestScoreGoldenReports is the AC1 table: one scenario per required case
// (no findings, all-critical findings, mixed severities, all-blocked, and a
// soft-removed capability), each carrying both inline behavioral assertions
// and a byte-for-byte comparison against a committed golden Report under
// testdata/. Regenerate the golden files deliberately with:
//
//	go test ./internal/scoring/... -run TestScoreGoldenReports -update
import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

var updateGolden = flag.Bool("update", false, "update golden files in testdata/ instead of comparing against them")

func noFindingsInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		RunMode:         models.RunModeLive,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityHigh),
			testCapability("web:billing:view-invoice", models.CriticalityMedium),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:login:sign-in", models.DimensionReliability, models.ConfidenceTested),
			testDimensionResult("web:billing:view-invoice", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:billing:view-invoice", models.DimensionReliability, models.ConfidenceTested),
		},
	}
}

func allCriticalFindingsInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		RunMode:         models.RunModeLive,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityCritical),
			testCapability("web:billing:view-invoice", models.CriticalityHigh),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:login:sign-in", models.DimensionReliability, models.ConfidenceTested),
			testDimensionResult("web:billing:view-invoice", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:billing:view-invoice", models.DimensionReliability, models.ConfidenceTested),
		},
		Findings: []models.Finding{
			testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityCritical),
			testFinding("web:login:sign-in", models.DimensionReliability, models.SeverityCritical),
			testFinding("web:billing:view-invoice", models.DimensionFunctional, models.SeverityCritical),
			testFinding("web:billing:view-invoice", models.DimensionReliability, models.SeverityCritical),
		},
	}
}

func mixedSeveritiesInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		RunMode:         models.RunModeLive,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityCritical),
			testCapability("cli:export:csv", models.CriticalityLow),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:login:sign-in", models.DimensionReliability, models.ConfidenceTested),
			testDimensionResult("cli:export:csv", models.DimensionFunctional, models.ConfidenceInferred),
		},
		Findings: []models.Finding{
			testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityMedium),
			testFinding("web:login:sign-in", models.DimensionReliability, models.SeverityHigh),
			testFinding("cli:export:csv", models.DimensionFunctional, models.SeverityLow),
		},
		ComprehensionMisses: []string{"cli:export:hidden-flag"},
	}
}

func allBlockedInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		RunMode:         models.RunModeLive,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityCritical),
			testCapability("web:billing:view-invoice", models.CriticalityMedium),
		},
		DimensionResults: []models.DimensionResult{
			testBlockedDimensionResult("web:login:sign-in", models.DimensionFunctional, "bring-up failed: missing SMTP credentials"),
			testBlockedDimensionResult("web:billing:view-invoice", models.DimensionFunctional, "bring-up failed: missing SMTP credentials"),
		},
	}
}

func softRemovedInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		RunMode:         models.RunModeLive,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityHigh),
			testSoftRemovedCapability("web:login:legacy-sign-in", models.CriticalityMedium, "superseded by web:login:sign-in, kept for history only"),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:login:sign-in", models.DimensionReliability, models.ConfidenceTested),
			// The soft-removed capability still carries a result from before
			// it was excluded — proving exclusion overrides regardless of
			// what was measured.
			testDimensionResult("web:login:legacy-sign-in", models.DimensionFunctional, models.ConfidenceTested),
		},
	}
}

func TestScoreGoldenReports(t *testing.T) {
	cases := []struct {
		name  string
		input scoring.Input
		check func(t *testing.T, r scoring.Report)
	}{
		{
			name:  "no_findings",
			input: noFindingsInput(),
			check: func(t *testing.T, r scoring.Report) {
				require.InDelta(t, 100.0, productScore(t, r), 0.001)
				require.Equal(t, scoring.GradeA, r.ProductGrade)
				require.InDelta(t, 100.0, r.CoveragePercent, 0.001)
				require.InDelta(t, 100.0, r.RecallEstimatePercent, 0.001)
				require.False(t, r.LowConfidenceMap)
				require.True(t, r.IsBaseline)
				require.Empty(t, r.CoverageGaps)
				for _, cr := range r.Capabilities {
					require.Equal(t, scoring.CapabilityStatusTested, cr.Status)
					require.NotNil(t, cr.Score)
					require.InDelta(t, 100.0, *cr.Score, 0.001)
					for _, ds := range cr.Dimensions {
						require.Equal(t, 5.0, ds.Score)
					}
				}
			},
		},
		{
			name:  "all_critical_findings",
			input: allCriticalFindingsInput(),
			check: func(t *testing.T, r scoring.Report) {
				// A real zero, and the distinction the withheld case exists to
				// preserve: here every capability *was* exercised and every one
				// carried a critical finding, so 0 · F is a measured verdict
				// about the product. Contrast `all_blocked`, where nothing was
				// measured and there is no verdict to give.
				require.InDelta(t, 0.0, productScore(t, r), 0.001)
				require.Equal(t, scoring.GradeF, r.ProductGrade)
				// Every capability was still directly exercised — a
				// terrible score is not the same thing as untested.
				require.InDelta(t, 100.0, r.CoveragePercent, 0.001)
				require.Empty(t, r.CoverageGaps)
				for _, cr := range r.Capabilities {
					require.Equal(t, scoring.CapabilityStatusTested, cr.Status)
					require.NotNil(t, cr.Score)
					require.InDelta(t, 0.0, *cr.Score, 0.001)
					for _, ds := range cr.Dimensions {
						require.Equal(t, 0.0, ds.Score)
					}
				}
			},
		},
		{
			name:  "mixed_severities",
			input: mixedSeveritiesInput(),
			check: func(t *testing.T, r scoring.Report) {
				require.Less(t, productScore(t, r), 100.0)
				require.Greater(t, productScore(t, r), 0.0)
				// `cli:export:csv`'s only dimension is `inferred`, so it is no
				// longer covered ground: PRD §6.4 defines Coverage's numerator
				// as tested+partial, and ADR 0025 introduced `inferred` for a
				// claim with no artifact behind it. Counting it here is how a
				// run that captured nothing reported 100% coverage. Of two
				// mapped capabilities, one is genuinely tested.
				require.InDelta(t, 50.0, r.CoveragePercent, 0.001)
				require.InDelta(t, 66.67, r.RecallEstimatePercent, 0.01)
				require.True(t, r.LowConfidenceMap, "recall 66.67%% is below the 80%% default floor")

				var login, cli scoring.CapabilityReport
				for _, cr := range r.Capabilities {
					switch cr.CapabilityKey {
					case "web:login:sign-in":
						login = cr
					case "cli:export:csv":
						cli = cr
					}
				}
				require.Equal(t, scoring.CapabilityStatusTested, login.Status) // both its dims are confidence=tested
				require.Equal(t, scoring.CapabilityStatusPartial, cli.Status)  // its only dim is confidence=inferred
			},
		},
		{
			name:  "all_blocked",
			input: allBlockedInput(),
			check: func(t *testing.T, r scoring.Report) {
				// This assertion's own message said it before the type could
				// express it: blocked contributes *nothing*, "not a zero
				// score". It nonetheless asserted 0.0, because ProductScore was
				// a bare float64 and a zero denominator left it at its zero
				// value — which `letterGrade` then published as **F**. A run
				// blocked from every capability graded the customer's product
				// a failure. Hard invariant 6 says blocked never reads as
				// passing; it must not read as failing either.
				//
				// The capability level already had this right — see
				// `require.Nil(t, cr.Score)` below. This is the product level
				// agreeing with it.
				require.Nil(t, r.ProductScore, "a run that scored no capability has no product score")
				require.Empty(t, r.ProductGrade, "and no grade — F is a verdict about a product, not about a run that never reached one")
				require.NotEmpty(t, r.ScoreWithheldReason)
				require.Contains(t, r.ScoreWithheldReason, "blocked")
				require.InDelta(t, 0.0, r.CoveragePercent, 0.001)
				require.InDelta(t, 100.0, r.RecallEstimatePercent, 0.001, "recall is a comprehension measure, unaffected by bring-up blocking")
				require.Len(t, r.CoverageGaps, 2)
				for _, cr := range r.Capabilities {
					require.Equal(t, scoring.CapabilityStatusBlocked, cr.Status)
					require.Nil(t, cr.Score, "a blocked capability must never carry a score")
					require.Empty(t, cr.Grade)
				}
				for _, gap := range r.CoverageGaps {
					require.Equal(t, scoring.CapabilityStatusBlocked, gap.Status)
					require.Contains(t, gap.Reason, "SMTP")
				}
			},
		},
		{
			name:  "soft_removed",
			input: softRemovedInput(),
			check: func(t *testing.T, r scoring.Report) {
				require.InDelta(t, 100.0, productScore(t, r), 0.001, "the soft-removed capability must not drag the score down or up")
				require.InDelta(t, 100.0, r.CoveragePercent, 0.001, "excluded from the coverage denominator entirely")
				require.InDelta(t, 100.0, r.RecallEstimatePercent, 0.001, "still counted as mapped for recall — it was discovered")
				require.Len(t, r.CoverageGaps, 1)
				require.Equal(t, "web:login:legacy-sign-in", r.CoverageGaps[0].CapabilityKey)
				require.Equal(t, scoring.CapabilityStatusExcluded, r.CoverageGaps[0].Status)
				require.Contains(t, r.CoverageGaps[0].Reason, "superseded")

				for _, cr := range r.Capabilities {
					if cr.CapabilityKey == "web:login:legacy-sign-in" {
						require.Equal(t, scoring.CapabilityStatusExcluded, cr.Status)
						require.Nil(t, cr.Score, "an excluded capability must never carry a score")
					}
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := scoring.Score(tc.input)
			require.NoError(t, err)

			tc.check(t, got)

			gotJSON, err := json.MarshalIndent(got, "", "  ")
			require.NoError(t, err)
			gotJSON = append(gotJSON, '\n')

			path := filepath.Join("testdata", tc.name+".golden.json")
			if *updateGolden {
				require.NoError(t, os.WriteFile(path, gotJSON, 0o644)) //nolint:gosec // fixed test-fixture path under testdata/
			}

			want, err := os.ReadFile(path) //nolint:gosec // fixed test-fixture path under testdata/
			require.NoError(t, err, "golden file %s missing — run `go test ./internal/scoring/... -run TestScoreGoldenReports -update`", path)
			require.Equal(t, string(want), string(gotJSON), "golden report drifted — inspect the diff and, if it's expected, regenerate with -update")
		})
	}
}
