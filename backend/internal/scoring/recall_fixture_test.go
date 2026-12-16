package scoring_test

// This file closes the loop on FR-1.8/AC4 (docs/PRD.md §6.4.1): it proves
// backend/internal/scoring recomputes the recall ratio end-to-end from a
// fixture shaped exactly like runner/src/phases/recall.ts's real output
// (`{enumerated, mapped, misses[{identifier,source,evidence}],
// degraded_sources, ran_at, elapsed_ms}` — see
// runner/src/phases/recall/types.ts's RecallPhaseResult), rather than only
// against the pre-existing bare []string ComprehensionMisses fixtures
// elsewhere in this package's test suite.
//
// Explicit scope note (this task's AC4): Input.ComprehensionMisses and
// Report.ComprehensionMisses remain []string here — this test extracts
// each fixture miss's `identifier` field into that []string, which is
// sufficient to prove the *arithmetic* (mapped/(mapped+misses) — hard
// invariant 1, Go-only scoring) is correctly driven by the runner's
// enumerated/mapped counts and that the runner payload itself carries no
// precomputed ratio. Threading the miss's `source`/`evidence` fields
// through Input/Report as first-class struct fields (rather than a bare
// identifier string) is intentionally NOT done in this change — that is a
// wire-contract change to an already-shipped, separately-owned struct
// (backend/internal/scoring/types.go, with its own golden-file fixtures
// under testdata/) and is left to a follow-up task rather than bundled
// into runner-recall-estimation.

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/stretchr/testify/require"
)

// round2Local mirrors backend/internal/scoring's unexported round2 exactly
// (round-half-away-from-zero to 2 decimal places) — duplicated here rather
// than exported from the package solely for this external test, since this
// is standard `%.2f`-equivalent rounding, not scoring-specific arithmetic.
func round2Local(v float64) float64 {
	return math.Round(v*100) / 100
}

type recallPhaseResultFixture struct {
	Enumerated int `json:"enumerated"`
	Mapped     int `json:"mapped"`
	Misses     []struct {
		Identifier string `json:"identifier"`
		Source     string `json:"source"`
		Evidence   string `json:"evidence"`
	} `json:"misses"`
	DegradedSources []struct {
		Source string `json:"source"`
		Reason string `json:"reason"`
	} `json:"degraded_sources"`
	RanAt     string `json:"ran_at"`
	ElapsedMs int    `json:"elapsed_ms"`
}

func loadRecallPhaseResultFixture(t *testing.T) (recallPhaseResultFixture, []byte) {
	t.Helper()
	raw, err := os.ReadFile("testdata/recall_phase_result.fixture.json")
	require.NoError(t, err)
	var fixture recallPhaseResultFixture
	require.NoError(t, json.Unmarshal(raw, &fixture))
	return fixture, raw
}

// TestRecallRecomputedFromRunnerShapedFixture is this task's AC4: the Go
// side recomputes the recall ratio from exactly the runner's
// enumerated/mapped counts (never trusting a precomputed ratio, because
// there isn't one to trust — see the next test), against a fixture whose
// shape is the runner's real {enumerated, mapped, misses[]} output, not a
// synthetic []string.
func TestRecallRecomputedFromRunnerShapedFixture(t *testing.T) {
	fixture, _ := loadRecallPhaseResultFixture(t)
	require.Equal(t, fixture.Mapped+len(fixture.Misses), fixture.Enumerated,
		"fixture invariant: enumerated must equal mapped + len(misses), same as recall.ts's RecallPhaseResult guarantees")

	capabilities := make([]models.Capability, fixture.Mapped)
	for i := range capabilities {
		capabilities[i] = testCapability(fmt.Sprintf("web:/fixture-%d:cap-%d", i, i), models.CriticalityMedium)
	}

	misses := make([]string, len(fixture.Misses))
	for i, m := range fixture.Misses {
		misses[i] = m.Identifier
	}

	in := scoring.Input{
		Capabilities:        capabilities,
		ComprehensionMisses: misses,
	}
	report, err := scoring.Score(in)
	require.NoError(t, err)

	wantRecall := round2Local(float64(fixture.Mapped) / float64(fixture.Mapped+len(fixture.Misses)) * 100)
	require.Equal(t, wantRecall, report.RecallEstimatePercent,
		"Score() must recompute recall from Input.Capabilities (mapped) and Input.ComprehensionMisses — the same two counts the runner's {enumerated, mapped, misses[]} payload carries — never a precomputed ratio")
	require.Len(t, report.ComprehensionMisses, len(fixture.Misses))
	for _, m := range fixture.Misses {
		require.Contains(t, report.ComprehensionMisses, m.Identifier)
	}
}

// TestRunnerFixtureCarriesNoPrecomputedRatio is the other half of AC4: the
// runner-shaped fixture this file loads — the same shape recall.ts emits —
// has no key anywhere that looks like a precomputed ratio. Walks the
// decoded JSON structure's keys rather than substring-matching the raw
// bytes, because evidence text can legitimately contain "ratio" as a
// substring (e.g. "operationId" contains "ope-ratio-n") without it meaning
// anything — see runner/src/phases/recall.test.ts's identical check.
func TestRunnerFixtureCarriesNoPrecomputedRatio(t *testing.T) {
	_, raw := loadRecallPhaseResultFixture(t)
	var generic any
	require.NoError(t, json.Unmarshal(raw, &generic))

	var keys []string
	var walk func(v any)
	walk = func(v any) {
		switch value := v.(type) {
		case map[string]any:
			for k, sub := range value {
				keys = append(keys, strings.ToLower(k))
				walk(sub)
			}
		case []any:
			for _, sub := range value {
				walk(sub)
			}
		}
	}
	walk(generic)

	for _, k := range keys {
		require.NotContains(t, k, "recall", "runner payload must never carry a precomputed recall ratio field")
		require.NotEqual(t, "ratio", k)
		require.False(t, strings.Contains(k, "_ratio"), "key %q looks like a precomputed ratio field", k)
	}
}

// TestRecallUsesMatchedDiscoveriesNotCapabilityCount pins the numerator.
//
// Recall answers "what share of the independently-discovered surface did the
// Capability Map find". Its numerator is therefore the recall phase's own
// `mapped` — discoveries that matched — and never len(Capabilities), which
// counts every capability the comprehension agent asserted including those no
// independent source ever rediscovered.
//
// The two coincide only in the degenerate case, which is precisely the case
// TestRecallRecomputedFromRunnerShapedFixture above builds (it sizes
// capabilities to fixture.Mapped), so the substitution went unnoticed. This
// test separates them.
//
// The live numbers, from run dd0d91df (example-math, 2026-08-13): 95 entry points
// discovered, 52 matched, 43 missed, against a 73-capability map. True recall
// 54.74%; the report published 62.93% because it divided 73/(73+43). The bias
// is always upward and grows with every uncorroborated capability, so a map
// that invents surface is rewarded with a higher recall score — the opposite
// of what the metric exists to detect.
func TestRecallUsesMatchedDiscoveriesNotCapabilityCount(t *testing.T) {
	capabilities := make([]models.Capability, 73)
	for i := range capabilities {
		capabilities[i] = testCapability(fmt.Sprintf("web:/route-%d:cap-%d", i, i), models.CriticalityMedium)
	}
	misses := make([]string, 43)
	for i := range misses {
		misses[i] = fmt.Sprintf("GET /missed-%d", i)
	}
	matched := 52

	in := scoring.Input{
		Capabilities:        capabilities,
		ComprehensionMisses: misses,
		RecallMapped:        &matched,
	}
	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.Equal(t, round2Local(52.0/95.0*100), report.RecallEstimatePercent,
		"recall must divide matched discoveries by total discoveries, not capabilities by capabilities+misses")
	require.Equal(t, report.RecallEstimatePercent, report.ScoreIntegrity.RecallEstimatePercent,
		"the integrity block must not disagree with the headline figure")

	// The specific wrong answer, called out by value so a regression cannot
	// pass by landing on some other plausible-looking number.
	require.NotEqual(t, round2Local(73.0/116.0*100), report.RecallEstimatePercent,
		"73/(73+43) is the capability-count numerator this test exists to forbid")
}

// TestRecallFallsBackToCapabilityCountForPreFieldRuns keeps historical reports
// re-rendering as first published. A run recorded before recall_mapped existed
// has no matched count to divide by, and inventing one would silently restate
// a score a user has already seen and may have acted on.
func TestRecallFallsBackToCapabilityCountForPreFieldRuns(t *testing.T) {
	capabilities := make([]models.Capability, 4)
	for i := range capabilities {
		capabilities[i] = testCapability(fmt.Sprintf("web:/legacy-%d:cap-%d", i, i), models.CriticalityMedium)
	}

	report, err := scoring.Score(scoring.Input{
		Capabilities:        capabilities,
		ComprehensionMisses: []string{"GET /a", "GET /b"},
	})
	require.NoError(t, err)
	require.Equal(t, round2Local(4.0/6.0*100), report.RecallEstimatePercent)
}

// TestRecallMappedZeroIsReportedNotTreatedAsMissing distinguishes "the runner
// reported that nothing matched" from "the runner did not report". A run whose
// map matched none of the discovered surface has 0% recall, and must not be
// rescued into a passing-looking number by the legacy fallback — which is why
// the field is a pointer rather than an int.
func TestRecallMappedZeroIsReportedNotTreatedAsMissing(t *testing.T) {
	capabilities := []models.Capability{testCapability("web:/only:cap-0", models.CriticalityMedium)}
	none := 0

	report, err := scoring.Score(scoring.Input{
		Capabilities:        capabilities,
		ComprehensionMisses: []string{"GET /a", "GET /b", "GET /c"},
		RecallMapped:        &none,
	})
	require.NoError(t, err)
	require.Equal(t, 0.0, report.RecallEstimatePercent)
	require.True(t, report.LowConfidenceMap, "0% recall is below any sane floor and must flag the map as low-confidence")
}
