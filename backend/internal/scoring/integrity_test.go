package scoring_test

// This file covers the FR-6.6 Score Integrity acceptance criteria that
// shipped with a structural implementation (types.go/score.go) but no
// dedicated test:
//
//   AC1: Report.ScoreIntegrity is a non-pointer required field, and every
//        serialised Report carrying product_score also carries
//        coverage_percent, recall_estimate_percent and score_integrity.
//   AC2: recall_estimate below the floor sets low_confidence_map true; at
//        or above it, false — exercised at the exact boundary, not just
//        comfortably above/below it.
//   AC3: blocked/excluded capabilities appear in
//        score_integrity.coverage_gaps with a machine-readable Status and
//        never carry a Score, so they can never be confused with a passing
//        capability.
//   AC4: the block carries the skills bundle version (proven end-to-end
//        against the real skills/bundle.json via internal/skills.Load, not
//        a fake) and the strategy id, and a golden fixture pins the full
//        shape — populated edits, a degraded budget, and a non-default
//        skills/runner/model version, none of which any existing golden
//        fixture exercises.
import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/ryabinski-labs/discernive/backend/internal/skills"
)

// --- AC1 -------------------------------------------------------------

func TestScoreIntegrity_FieldIsNonPointerAndAlwaysSerialised(t *testing.T) {
	field, ok := reflect.TypeOf(scoring.Report{}).FieldByName("ScoreIntegrity")
	require.True(t, ok, "Report must declare a ScoreIntegrity field")
	require.NotEqual(t, reflect.Pointer, field.Type.Kind(), "ScoreIntegrity must be a value, not a pointer — a pointer field can be nil and drop the block from a marshalled Report")
	require.NotContains(t, field.Tag.Get("json"), "omitempty", "score_integrity must not carry omitempty — that would let a Report serialise without it")
}

func TestScoreIntegrity_MarshalledReportAlwaysCarriesCoverageRecallAndIntegrity(t *testing.T) {
	scenarios := map[string]scoring.Input{
		"no_findings":           noFindingsInput(),
		"all_critical_findings": allCriticalFindingsInput(),
		"mixed_severities":      mixedSeveritiesInput(),
		"all_blocked":           allBlockedInput(),
		"soft_removed":          softRemovedInput(),
	}

	for name, in := range scenarios {
		t.Run(name, func(t *testing.T) {
			report, err := scoring.Score(in)
			require.NoError(t, err)

			raw, err := json.Marshal(report)
			require.NoError(t, err)

			var decoded map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(raw, &decoded))

			_, hasProductScore := decoded["product_score"]
			require.True(t, hasProductScore, "every serialised Report must carry product_score")

			for _, key := range []string{"coverage_percent", "recall_estimate_percent", "score_integrity"} {
				_, ok := decoded[key]
				require.Truef(t, ok, "product_score is present, so %q must be present too", key)
			}

			var integrity map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(decoded["score_integrity"], &integrity),
				"score_integrity must serialise as a JSON object, never null")

			for _, key := range []string{
				"coverage_percent", "recall_estimate_percent", "recall_floor_percent",
				"low_confidence_map", "coverage_gaps", "capability_edits",
				"skills_bundle_version", "scoring_strategy_id", "budget",
			} {
				_, ok := integrity[key]
				require.Truef(t, ok, "score_integrity.%s must always be present", key)
			}
		})
	}
}

// --- AC2 -------------------------------------------------------------

// recallInput builds an Input whose RecallEstimatePercent is exactly
// mapped/(mapped+misses)*100, so callers can hit the recall floor from
// either side with exact arithmetic instead of an approximate value.
func recallInput(mappedCount, missCount int) scoring.Input {
	caps := make([]models.Capability, 0, mappedCount)
	results := make([]models.DimensionResult, 0, mappedCount)
	for i := 0; i < mappedCount; i++ {
		key := "web:cap:" + string(rune('a'+i))
		caps = append(caps, testCapability(key, models.CriticalityMedium))
		results = append(results, testDimensionResult(key, models.DimensionFunctional, models.ConfidenceTested))
	}
	misses := make([]string, 0, missCount)
	for i := 0; i < missCount; i++ {
		misses = append(misses, "unmapped:entry:"+string(rune('a'+i)))
	}
	return scoring.Input{
		GeneratedAtUnix:     1700000000,
		Capabilities:        caps,
		DimensionResults:    results,
		ComprehensionMisses: misses,
	}
}

func TestLowConfidenceMap_ExactlyAtRecallFloorIsFalse(t *testing.T) {
	// mapped=4, misses=1 -> recall = 4/5*100 = 80.0, exactly
	// scoring.DefaultRecallFloorPercent. "At or above" the floor must be
	// false — a naive `<=` comparison would wrongly flip this to true.
	in := recallInput(4, 1)
	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.InDelta(t, scoring.DefaultRecallFloorPercent, report.RecallEstimatePercent, 1e-9)
	require.False(t, report.LowConfidenceMap, "recall exactly at the floor must not be flagged low-confidence")
	require.False(t, report.ScoreIntegrity.LowConfidenceMap, "score_integrity must agree with the top-level field")
}

func TestLowConfidenceMap_JustBelowRecallFloorIsTrue(t *testing.T) {
	// mapped=79, misses=21 -> recall = 79/100*100 = 79.0, one point below
	// the 80.0 floor.
	in := recallInput(79, 21)
	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.InDelta(t, 79.0, report.RecallEstimatePercent, 1e-9)
	require.Less(t, report.RecallEstimatePercent, scoring.DefaultRecallFloorPercent)
	require.True(t, report.LowConfidenceMap, "recall below the floor must be flagged low-confidence")
	require.True(t, report.ScoreIntegrity.LowConfidenceMap, "score_integrity must agree with the top-level field")
}

func TestLowConfidenceMap_AboveRecallFloorIsFalse(t *testing.T) {
	// mapped=9, misses=1 -> recall = 90.0, comfortably above the floor.
	in := recallInput(9, 1)
	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.Greater(t, report.RecallEstimatePercent, scoring.DefaultRecallFloorPercent)
	require.False(t, report.LowConfidenceMap)
	require.False(t, report.ScoreIntegrity.LowConfidenceMap)
}

// --- AC3 -------------------------------------------------------------

func mixedBlockedAndPassingInput() scoring.Input {
	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityHigh),
			testCapability("web:billing:webhooks", models.CriticalityCritical),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testBlockedDimensionResult("web:billing:webhooks", models.DimensionFunctional, "bring-up failed: missing webhook secret"),
		},
	}
}

func TestScoreIntegrity_BlockedCapabilitiesOnlyInCoverageGapsNeverInPassingList(t *testing.T) {
	in := mixedBlockedAndPassingInput()
	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.Len(t, report.ScoreIntegrity.CoverageGaps, 1)
	gap := report.ScoreIntegrity.CoverageGaps[0]
	require.Equal(t, "web:billing:webhooks", gap.CapabilityKey)
	require.Equal(t, scoring.CapabilityStatusBlocked, gap.Status, "Status is the machine-readable classification a consumer can switch on")
	require.NotEmpty(t, gap.Reason, "Reason carries the accompanying human-readable text")
	require.Contains(t, gap.Reason, "webhook secret")

	// The blocked capability must never show up carrying a score anywhere
	// in Report.Capabilities — the "passing list" a consumer would read to
	// find capabilities that actually contributed to ProductScore.
	var sawBlocked, sawPassing bool
	for _, cr := range report.Capabilities {
		if cr.CapabilityKey == "web:billing:webhooks" {
			sawBlocked = true
			require.Equal(t, scoring.CapabilityStatusBlocked, cr.Status)
			require.Nil(t, cr.Score, "a blocked capability must never carry a score, in Capabilities or anywhere else")
			require.Empty(t, cr.Grade)
		}
		if cr.CapabilityKey == "web:login:sign-in" {
			sawPassing = true
			require.NotNil(t, cr.Score, "the passing capability must carry a score")
		}
	}
	require.True(t, sawBlocked)
	require.True(t, sawPassing)

	// And the inverse: the passing capability must be absent from
	// coverage_gaps.
	for _, gap := range report.ScoreIntegrity.CoverageGaps {
		require.NotEqual(t, "web:login:sign-in", gap.CapabilityKey, "a passing capability must never appear in coverage_gaps")
	}
}

// --- AC4 -------------------------------------------------------------

// TestScoreIntegrity_SkillsBundleVersionFlowsFromRealBundle proves the
// SkillsBundleVersion plumbing end to end against the actual, checked-in
// skills/bundle.json — not a fake or an in-memory stub — the same way a
// caller is documented to wire it (internal/skills.Load().Version()).
func TestScoreIntegrity_SkillsBundleVersionFlowsFromRealBundle(t *testing.T) {
	bundle, err := skills.Load()
	require.NoError(t, err)
	require.NotEmpty(t, bundle.Version())

	in := noFindingsInput()
	in.SkillsBundleVersion = bundle.Version()

	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.Equal(t, bundle.Version(), report.ScoreIntegrity.SkillsBundleVersion)
}

// TestScoreIntegrity_SkillsBundleVersionNeverEmptyViaSKILLSDIR proves the
// resolution path a containerized API actually uses: SKILLS_DIR pointed at
// the real, checked-in skills/ directory (exactly what the backend
// Dockerfile does for /app/skills), not the source-relative fallback that
// only exists on disk for `go test`. The demo regression this task fixes
// was a report whose skills_bundle_version was silently empty because
// internal/skills.Load() had no way to find skills/ inside a compiled
// binary; this test fails the same way that regression did if
// resolveSkillsDir ever stops honoring SKILLS_DIR.
func TestScoreIntegrity_SkillsBundleVersionNeverEmptyViaSKILLSDIR(t *testing.T) {
	repoSkillsDir, err := filepath.Abs(filepath.Join("..", "..", "..", "skills"))
	require.NoError(t, err)
	t.Setenv("SKILLS_DIR", repoSkillsDir)

	bundle, err := skills.Load()
	require.NoError(t, err)
	require.NotEmpty(t, bundle.Version())

	raw, err := os.ReadFile(filepath.Join(repoSkillsDir, "bundle.json"))
	require.NoError(t, err)
	var manifest struct {
		BundleVersion string `json:"bundle_version"`
	}
	require.NoError(t, json.Unmarshal(raw, &manifest))
	require.NotEmpty(t, manifest.BundleVersion)
	require.Equal(t, manifest.BundleVersion, bundle.Version(), "SKILLS_DIR resolution must load the same bundle_version as skills/bundle.json on disk")

	in := noFindingsInput()
	in.SkillsBundleVersion = bundle.Version()

	report, err := scoring.Score(in)
	require.NoError(t, err)

	require.NotEmpty(t, report.ScoreIntegrity.SkillsBundleVersion, "a report's skills_bundle_version must never be empty when SKILLS_DIR resolves a real bundle")
	require.Equal(t, manifest.BundleVersion, report.ScoreIntegrity.SkillsBundleVersion)
}

// fullIntegrityShapeInput exercises every field of ScoreIntegrity with a
// populated, non-zero value at once: added/edited/removed capability
// edits, a blocked capability, a low-confidence recall estimate, a
// degraded budget, and non-empty skills/runner/model versions. None of the
// pre-existing golden fixtures (no_findings, all_critical_findings,
// mixed_severities, all_blocked, soft_removed) exercise more than one or
// two of these at a time, and none of them ever populate
// skills_bundle_version/runner_version/model_version or a non-"unset"
// budget status.
func fullIntegrityShapeInput() scoring.Input {
	added := testCapability("web:reports:export", models.CriticalityMedium)
	added.Provenance = models.ProvenanceUserAdded
	added.ProvenanceActor = "user_7"

	edited := testCapability("web:settings:theme", models.CriticalityLow)
	edited.Provenance = models.ProvenanceUserEdited
	edited.ProvenanceActor = "user_3"

	removed := testSoftRemovedCapability("web:legacy:sso", models.CriticalityMedium, "superseded by SAML SSO")

	return scoring.Input{
		GeneratedAtUnix: 1700000000,
		Capabilities: []models.Capability{
			testCapability("web:login:sign-in", models.CriticalityHigh),
			added,
			edited,
			removed,
			testCapability("web:billing:webhooks", models.CriticalityCritical),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:login:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:reports:export", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:settings:theme", models.DimensionFunctional, models.ConfidenceTested),
			testBlockedDimensionResult("web:billing:webhooks", models.DimensionFunctional, "bring-up failed: missing webhook secret"),
		},
		Findings: []models.Finding{
			testFinding("web:reports:export", models.DimensionFunctional, models.SeverityMedium),
		},
		// mapped=5, misses=2 -> recall = 5/7*100 = 71.43, below the 80
		// default floor: low_confidence_map must be true in this fixture.
		ComprehensionMisses: []string{"web:reports:scheduled-export", "web:admin:audit-log"},
		SkillsBundleVersion: "2024.03.1-pinned-for-golden-fixture",
		RunnerVersion:       "runner@1.4.0",
		ModelVersion:        "claude-test-model@1",
		RunMode:             models.RunModeLive,
		// 104 / 100 = 1.04 >= BudgetDegradeThreshold (1.0) -> degraded.
		// Deliberately *over* the ceiling rather than merely at it: the
		// runner now defaults to finishing the assessment and reporting the
		// overrun (runner/src/budget.ts), so a run that exceeds its budget
		// while blocking nothing is the case this status has to describe
		// correctly.
		BudgetMaxUsd:   100,
		BudgetSpentUsd: 104,
	}
}

func TestScoreIntegrity_FullShapeGolden(t *testing.T) {
	in := fullIntegrityShapeInput()
	report, err := scoring.Score(in)
	require.NoError(t, err)

	// Inline assertions on the shape this fixture exists to pin, so a
	// golden-file diff is never the only thing standing between a
	// regression and a green build.
	require.True(t, report.ScoreIntegrity.LowConfidenceMap)
	require.Equal(t, "2024.03.1-pinned-for-golden-fixture", report.ScoreIntegrity.SkillsBundleVersion)
	require.Equal(t, "runner@1.4.0", report.ScoreIntegrity.RunnerVersion)
	require.Equal(t, "claude-test-model@1", report.ScoreIntegrity.ModelVersion)
	require.Equal(t, scoring.BudgetStatusDegraded, report.ScoreIntegrity.Budget.Status)
	require.Equal(t, 1, report.ScoreIntegrity.CapabilityEdits.Added)
	require.Equal(t, 1, report.ScoreIntegrity.CapabilityEdits.Edited)
	require.Equal(t, 1, report.ScoreIntegrity.CapabilityEdits.Removed)
	require.Len(t, report.ScoreIntegrity.CapabilityEdits.Detail, 3)
	require.Len(t, report.ScoreIntegrity.CoverageGaps, 2, "one blocked (web:billing:webhooks) plus one excluded (web:legacy:sso)")
	require.Equal(t, scoring.StrategyID("step@1"), report.ScoreIntegrity.ScoringStrategy)

	gotJSON, err := json.MarshalIndent(report, "", "  ")
	require.NoError(t, err)
	gotJSON = append(gotJSON, '\n')

	path := filepath.Join("testdata", "full_integrity_shape.golden.json")
	if *updateGolden {
		require.NoError(t, os.WriteFile(path, gotJSON, 0o644)) //nolint:gosec // fixed test-fixture path under testdata/
	}

	want, err := os.ReadFile(path) //nolint:gosec // fixed test-fixture path under testdata/
	require.NoError(t, err, "golden file %s missing — run `go test ./internal/scoring/... -run TestScoreIntegrity_FullShapeGolden -update`", path)
	require.Equal(t, string(want), string(gotJSON), "golden report drifted — inspect the diff and, if it's expected, regenerate with -update")
}

// TestScoreIntegrity_BudgetStatusTracksTheWholeCeiling pins the threshold at
// the ceiling itself rather than at 80% of it.
//
// The old 0.8 threshold stamped "Budget degraded" on any run that spent four
// fifths of its budget, which is a completely ordinary outcome and degrades
// nothing. It mirrored the runner governor's matching 80% stop, and both
// moved together to 1.0 (runner/src/budget.ts): a run that has spent 80% of
// its ceiling has lost no coverage and has nothing to disclose.
func TestScoreIntegrity_BudgetStatusTracksTheWholeCeiling(t *testing.T) {
	for _, tc := range []struct {
		name  string
		max   float64
		spent float64
		want  scoring.BudgetStatus
	}{
		{"no ceiling configured", 0, 12, scoring.BudgetStatusUnset},
		{"comfortably inside", 100, 40, scoring.BudgetStatusOK},
		{"at the old 80% line, which is no longer a line", 100, 80, scoring.BudgetStatusOK},
		{"just short of the ceiling", 100, 99.99, scoring.BudgetStatusOK},
		{"exactly at the ceiling", 100, 100, scoring.BudgetStatusDegraded},
		{"over the ceiling, having finished the assessment", 100, 118, scoring.BudgetStatusDegraded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := noFindingsInput()
			in.BudgetMaxUsd = tc.max
			in.BudgetSpentUsd = tc.spent

			report, err := scoring.Score(in)
			require.NoError(t, err)
			require.Equal(t, tc.want, report.ScoreIntegrity.Budget.Status)
		})
	}
}

// --- run_mode ----------------------------------------------------------
//
// This task: ScoreIntegrity carries whether a model actually ran.
// run_mode travels on the hand-off (runner/src/schemas/handoff.schema.json),
// is echoed unchanged onto Report.ScoreIntegrity.RunMode, and — unlike its
// RunnerVersion/ModelVersion siblings — a Report can never be JSON-marshalled
// while it is empty or outside the closed live/replay vocabulary.

// TestScoreIntegrity_RunModeEqualsHandoffValue asserts ScoreIntegrity.RunMode
// on a computed Report equals the value Input.RunMode was given — the same
// echo-through contract as SkillsBundleVersion/RunnerVersion/ModelVersion,
// exercised for both members of the closed vocabulary.
func TestScoreIntegrity_RunModeEqualsHandoffValue(t *testing.T) {
	for _, mode := range []models.RunMode{models.RunModeLive, models.RunModeReplay} {
		t.Run(string(mode), func(t *testing.T) {
			in := noFindingsInput()
			in.RunMode = mode

			report, err := scoring.Score(in)
			require.NoError(t, err)

			require.Equal(t, mode, report.ScoreIntegrity.RunMode,
				"ScoreIntegrity.RunMode must equal the value the hand-off (Input.RunMode) supplied")
		})
	}
}

// TestScoreIntegrity_RejectsRunModeOutsideClosedVocabulary proves Score
// itself refuses a garbage (but non-empty) run_mode — validate() catches it
// before a Report is even built, rather than letting it surface only much
// later as a MarshalJSON failure far from the bad input.
func TestScoreIntegrity_RejectsRunModeOutsideClosedVocabulary(t *testing.T) {
	in := noFindingsInput()
	in.RunMode = models.RunMode("dry_run")

	_, err := scoring.Score(in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.Contains(t, err.Error(), "run_mode")
}

// TestReport_NeverSerialisesWithEmptyRunMode is this task's AC3: "a product
// this strict about never showing a score without coverage and recall must
// not show one without saying whether a model ran." Score() itself still
// permits an empty Input.RunMode (mirroring RunnerVersion/ModelVersion, for
// a caller with no hand-off yet — e.g. runs/service.go's synthetic
// run_completed event, which still needs to store a ProductScore/
// CoveragePercent pair without ever rendering the Report as JSON) — but the
// moment that Report is marshalled, which is the only way a human ever
// actually sees it, it must fail loudly instead of silently shipping a
// score with no disclosure of whether a model ran.
func TestReport_NeverSerialisesWithEmptyRunMode(t *testing.T) {
	in := noFindingsInput()
	in.RunMode = "" // no hand-off supplied one — Score itself must not reject this.

	report, err := scoring.Score(in)
	require.NoError(t, err, "Score must still permit an empty run_mode, exactly like RunnerVersion/ModelVersion")
	require.Empty(t, report.ScoreIntegrity.RunMode)

	_, err = json.Marshal(report)
	require.Error(t, err, "a Report must never serialise while ScoreIntegrity.RunMode is empty")
	require.True(t, errors.Is(err, apperr.ErrInvalidInput))
	require.Contains(t, err.Error(), "run_mode")

	// The same guard fires for an out-of-vocabulary value smuggled onto a
	// hand-built ScoreIntegrity directly (bypassing Score() entirely) — the
	// structural guarantee does not depend on going through Score first.
	handBuilt := scoring.ScoreIntegrity{RunMode: models.RunMode("unknown")}
	_, err = json.Marshal(handBuilt)
	require.Error(t, err)
	require.True(t, errors.Is(err, apperr.ErrInvalidInput))
}
