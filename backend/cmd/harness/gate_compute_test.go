package main

// This file is this task's acceptance criteria 1-5: it feeds BuildGatesReport
// temp corpora of recorded fixtures (plus hand-authored ground truth) and
// asserts the four M0 gates render real numbers computed by
// backend/internal/scoring's formulas wherever there's enough capture:"live"
// data, and the literal string UNMEASURED everywhere else — including over a
// capture:"synthetic" corpus carrying the exact same payload shapes.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/stretchr/testify/require"
)

func gcTestCapability(key string) models.Capability {
	return models.Capability{
		CapabilityKey:      key,
		Name:               key,
		Surface:            models.SurfaceAPI,
		Criticality:        models.CriticalityMedium,
		IntendedBehavior:   "does the thing it says on the tin",
		AcceptanceCriteria: []string{"the thing happens"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}
}

func gcTestDimensionResult(capKey string, dim models.Dimension) models.DimensionResult {
	return models.DimensionResult{
		CapabilityKey: capKey,
		Dimension:     dim,
		Confidence:    models.ConfidenceTested,
		Rationale:     "evaluated against acceptance criteria",
	}
}

func gcTestFinding(capKey string, dim models.Dimension, sev models.Severity) models.Finding {
	return models.Finding{
		CapabilityKey:    capKey,
		Dimension:        dim,
		FindingType:      "test-finding",
		Severity:         sev,
		Title:            "a defect",
		UserImpact:       "a real user is affected",
		Location:         models.Location{Kind: models.LocationKindEndpoint, Value: "GET /" + capKey},
		ExpectedBehavior: "expected behavior",
		ObservedBehavior: "observed behavior",
		Evidence: []models.EvidenceItem{
			{Kind: models.EvidenceKindLog, Ref: "evidence/1.log"},
		},
		Recommendation: models.Recommendation{Summary: "fix the thing", Location: capKey},
		Source:         models.FindingSourceReproduced,
		Confidence:     models.ConfidenceTested,
	}
}

func gcWriteJSON(t *testing.T, path string, v any) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	raw, err := json.MarshalIndent(v, "", "  ")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, raw, 0o644))
}

// gcWriteFixture writes a minimal but real fixture: meta.json (with the
// given capture provenance and cost) and a one-line messages.ndjson whose
// sole "result" message carries structuredOutput.
func gcWriteFixture(t *testing.T, dir, fixtureID, project, capture string, costUsd float64, structuredOutput any) {
	t.Helper()
	require.NoError(t, os.MkdirAll(dir, 0o755))

	meta := fixtureMeta{FixtureID: fixtureID, Project: project, Capture: capture, CostUsd: costUsd}
	metaJSON := fmt.Sprintf(`{
  "fixture_version": 1,
  "fixture_id": %q,
  "project": %q,
  "run_id": %q,
  "model": "claude-opus-4-6-20261101",
  "bundle_version": "1.0.0",
  "options_hash": "deadbeef",
  "cost_usd": %v,
  "message_count": 1,
  "started_at": "2026-01-01T00:00:00.000Z",
  "completed_at": "2026-01-01T00:00:01.000Z",
  "capture": %q
}`, meta.FixtureID, meta.Project, fixtureID+"-run", costUsd, meta.Capture)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "meta.json"), []byte(metaJSON), 0o644))

	payload, err := json.Marshal(structuredOutput)
	require.NoError(t, err)
	line := fmt.Sprintf(`{"type":"result","structured_output":%s}`, string(payload))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "messages.ndjson"), []byte(line+"\n"), 0o644))
}

func gcWriteGroundTruth(t *testing.T, root, archetype string, caps []models.Capability) {
	t.Helper()
	gcWriteJSON(t, filepath.Join(root, "samples", "ground-truth", archetype+".json"),
		models.CapabilityMap{ProductSummary: archetype, Capabilities: caps})
}

// gcLiveCorpus builds a full corpus (3 archetypes' comprehension captures +
// a 5-run repeat-run group for target-api's testing phase + pricing.json)
// under a temp root, at the given capture provenance for every fixture, and
// returns the root plus everything a test needs to independently compute
// each gate's expected value via backend/internal/scoring directly.
type gcLiveCorpusResult struct {
	Root          string
	CapA, CapB    models.Capability
	DimResults    []models.DimensionResult
	FindingsByRun [][]models.Finding
	Costs         []float64
	ListPriceUsd  float64
	TargetAPICaps []models.Capability
	TargetWebMiss int
	TargetWebMap  int
	TargetAPIMap  int
	TargetAPIMiss int
	TargetCLIMap  int
	TargetCLIMiss int
}

func gcBuildCorpus(t *testing.T, capture string) gcLiveCorpusResult {
	t.Helper()
	root := t.TempDir()
	fixturesDir := filepath.Join(root, "runner", "fixtures")

	capA := gcTestCapability("api:orders:list")
	capB := gcTestCapability("api:orders:create")
	capW1 := gcTestCapability("web:home:view")
	capW2 := gcTestCapability("web:cart:view")
	capC1 := gcTestCapability("cli:build:run")
	capC2 := gcTestCapability("cli:test:run")

	gcWriteGroundTruth(t, root, "target-api", []models.Capability{capA, capB})
	gcWriteGroundTruth(t, root, "target-web", []models.Capability{capW1, capW2})
	gcWriteGroundTruth(t, root, "target-cli", []models.Capability{capC1, capC2})

	// target-web/target-cli: comprehension-only captures at the real run-1
	// convention (<fixturesDir>/pipeline/<archetype>/comprehension) — no
	// paired testing fixture, so they never enter a repeat-run group, but
	// they still feed NFR-15's per-archetype recall. target-web misses
	// capW2 — proves mapped/misses arithmetic, not just the all-mapped
	// case; target-cli maps everything.
	gcWriteFixture(t, filepath.Join(fixturesDir, "pipeline", "target-web", "comprehension"), "target-web-comp", "samples/target-web", capture, 0.05,
		models.CapabilityMap{Capabilities: []models.Capability{capW1}})
	gcWriteFixture(t, filepath.Join(fixturesDir, "pipeline", "target-cli", "comprehension"), "target-cli-comp", "samples/target-cli", capture, 0.05,
		models.CapabilityMap{Capabilities: []models.Capability{capC1, capC2}})

	dimResults := []models.DimensionResult{
		gcTestDimensionResult(capA.CapabilityKey, models.DimensionFunctional),
		gcTestDimensionResult(capB.CapabilityKey, models.DimensionFunctional),
	}
	findingsByRun := [][]models.Finding{
		{gcTestFinding(capA.CapabilityKey, models.DimensionFunctional, models.SeverityHigh)},
		{gcTestFinding(capA.CapabilityKey, models.DimensionFunctional, models.SeverityHigh), gcTestFinding(capB.CapabilityKey, models.DimensionFunctional, models.SeverityLow)},
		{gcTestFinding(capA.CapabilityKey, models.DimensionFunctional, models.SeverityHigh)},
		{gcTestFinding(capA.CapabilityKey, models.DimensionFunctional, models.SeverityHigh), gcTestFinding(capB.CapabilityKey, models.DimensionFunctional, models.SeverityLow)},
		{gcTestFinding(capA.CapabilityKey, models.DimensionFunctional, models.SeverityHigh)},
	}
	costs := []float64{1.00, 2.00, 3.00, 4.00, 5.00}

	// target-api: 5 paired comprehension+testing repeat runs, laid out at
	// the real <fixturesDir>/pipeline/target-api/{comprehension,testing}
	// (run 1) and .../target-api/run-N/{comprehension,testing} (runs 2-5)
	// convention fixture-project.ts's resolveProjectReplayFixtures reads
	// and runKeyFor pairs on (the directory directly containing both phase
	// directories) — exactly how a real capture is laid out, so this
	// corpus actually exercises gate_compute.go's own-capability-map
	// pairing instead of a synthetic shape that happens to carry the right
	// JSON. Every run's own comprehension capture reports {capA, capB} —
	// the same set its findings/dimension_results below reference — never
	// ground truth.
	for i, findings := range findingsByRun {
		runDir := filepath.Join(fixturesDir, "pipeline", "target-api")
		if i > 0 {
			runDir = filepath.Join(runDir, fmt.Sprintf("run-%d", i+1))
		}
		gcWriteFixture(t, filepath.Join(runDir, "comprehension"), fmt.Sprintf("target-api-run-%d-comp", i+1), "samples/target-api", capture, 0.05,
			models.CapabilityMap{Capabilities: []models.Capability{capA, capB}})
		gcWriteFixture(t, filepath.Join(runDir, "testing"), fmt.Sprintf("target-api-run-%d", i+1), "samples/target-api", capture, costs[i],
			testingStructuredOutput{DimensionResults: dimResults, Findings: findings})
	}

	listPrice := 50.0
	gcWriteJSON(t, filepath.Join(fixturesDir, "pricing.json"), pricingFile{StandardScopeListPriceUsd: listPrice})

	return gcLiveCorpusResult{
		Root:          root,
		CapA:          capA,
		CapB:          capB,
		DimResults:    dimResults,
		FindingsByRun: findingsByRun,
		Costs:         costs,
		ListPriceUsd:  listPrice,
		TargetAPICaps: []models.Capability{capA, capB},
		TargetWebMap:  1,
		TargetWebMiss: 1,
		TargetAPIMap:  2,
		TargetAPIMiss: 0,
		TargetCLIMap:  2,
		TargetCLIMiss: 0,
	}
}

// gcAssertNoStatusMarkers is acceptance criterion 4, checked inline against
// every scenario this file builds: the rendered document must never contain
// "borderline", "at risk", "PASS" or "FAIL", literally, in any casing —
// gates.go's fixed policy sentence used to say a gate is not "borderline" or
// "at risk" as a descriptive aside, but that still put the banned substrings
// in the document under every input, so it was reworded (see gates.go's
// "This table never marks a gate as good or bad..." paragraph) rather than
// carved out here. See also gate_compute_ac4_test.go's dedicated regression
// test for this exact criterion.
func gcAssertNoStatusMarkers(t *testing.T, text string) {
	t.Helper()
	upper := strings.ToUpper(text)
	require.NotContains(t, upper, "BORDERLINE")
	require.NotContains(t, upper, "AT RISK")
	require.NotContains(t, upper, "PASS")
	require.NotContains(t, upper, "FAIL")
}

// TestBuildGatesReport_LiveFixturesProduceComputedGateValues is acceptance
// criteria 1, 4 and 5: a full capture:"live" corpus plus ground truth makes
// all four gates render real numbers matching backend/internal/scoring's
// formulas directly, NFR-9 broken out per scoring strategy, and the
// rendered document still carries no status marker anywhere.
func TestBuildGatesReport_LiveFixturesProduceComputedGateValues(t *testing.T) {
	c := gcBuildCorpus(t, "live")

	report, err := BuildGatesReport(c.Root)
	require.NoError(t, err)
	require.True(t, report.AllMeasured(), "every gate must be a computed number over this fully-live corpus")

	// NFR-15: per-archetype alias-matched recall cell (formatNFR15Cell),
	// joined in referenceArchetypes order — no aliases are written by
	// gcWriteGroundTruth, so this is exact-capability_key matching, same
	// arithmetic as before this task, just rendered per archetype instead
	// of as one corpus-wide percentage.
	wantNFR15 := joinArchetypeCells([]string{
		formatNFR15Cell("target-web", c.TargetWebMap, c.TargetWebMiss, scoring.RecallPercent(c.TargetWebMap, c.TargetWebMiss)),
		formatNFR15Cell("target-api", c.TargetAPIMap, c.TargetAPIMiss, scoring.RecallPercent(c.TargetAPIMap, c.TargetAPIMiss)),
		formatNFR15Cell("target-cli", c.TargetCLIMap, c.TargetCLIMiss, scoring.RecallPercent(c.TargetCLIMap, c.TargetCLIMiss)),
	})
	require.Equal(t, wantNFR15, report.values["NFR-15"])

	// NFR-9: Product Score spread, independently computed per strategy.
	for _, strategyID := range scoring.RegisteredStrategyIDs() {
		scores := make([]float64, len(c.FindingsByRun))
		for i, findings := range c.FindingsByRun {
			rep, scoreErr := scoring.Score(scoring.Input{
				Capabilities:     c.TargetAPICaps,
				DimensionResults: c.DimResults,
				Findings:         findings,
				Strategy:         strategyID,
			})
			require.NoError(t, scoreErr)
			require.NotNil(t, rep.ProductScore, "this fixture scores; a withheld score would mean the case no longer exercises NFR-9")
			scores[i] = *rep.ProductScore
		}
		wantSpread := scoring.ScoreSpread(scores)
		require.Contains(t, report.values["NFR-9"], fmt.Sprintf("%s: %.2f", strategyID, wantSpread),
			"NFR-9 must report strategy %s's own spread, not a single strategy-agnostic number", strategyID)
	}

	// NFR-14: mean pairwise Jaccard of finding fingerprints, both raw
	// (findingFingerprint, unchanged) and identity-normalized
	// (normalizedFindingFingerprint, resolved against target-api's own
	// ground-truth capability/alias table) — same algorithms gate_compute.go
	// uses, called here independently of BuildGatesReport's internals. Only
	// target-api has a qualifying repeat-run group in this corpus (target-
	// web/target-cli have comprehension-only captures), so its cell is the
	// entire value, formatted the same way gate_compute.go's own
	// formatNFR14Cell does.
	gtCaps, err := loadGroundTruthCapabilities(c.Root, "target-api")
	require.NoError(t, err)
	resolver := buildIdentityResolver(gtCaps)

	gtDefects, err := loadGroundTruthPlantedDefects(c.Root, "target-api")
	require.NoError(t, err)
	defectResolver, err := buildDefectResolver(resolver, gtDefects)
	require.NoError(t, err)

	rawSets := make([][]string, len(c.FindingsByRun))
	normalizedSets := make([][]string, len(c.FindingsByRun))
	for i, findings := range c.FindingsByRun {
		rawFps := make([]string, 0, len(findings))
		normalizedFps := make([]string, 0, len(findings))
		assigned := resolveRunDefects(defectResolver, resolver, findings)
		for fi, f := range findings {
			rawFps = append(rawFps, findingFingerprint(f))
			normalizedFps = append(normalizedFps, normalizedFindingFingerprint(resolver, assigned[fi], f))
		}
		rawSets[i] = rawFps
		normalizedSets[i] = normalizedFps
	}
	wantJaccardRaw := scoring.MeanPairwiseJaccard(rawSets)
	wantJaccardNormalized := scoring.MeanPairwiseJaccard(normalizedSets)
	require.Equal(t, formatNFR14Cell("target-api", len(c.FindingsByRun), wantJaccardNormalized, wantJaccardRaw), report.values["NFR-14"])

	// NFR-16: median cost and percent of list price, via the same
	// formatNFR16Cell BuildGatesReport calls — 2 is target-api's ground
	// truth capability count (capA, capB), and gcBuildCorpus's
	// pricing.json is not provisional.
	wantMedian := scoring.MedianCostUsd(c.Costs)
	wantPricing := pricingFile{StandardScopeListPriceUsd: c.ListPriceUsd}
	require.Equal(t, formatNFR16Cell("target-api", len(c.Costs), 2, wantMedian, wantPricing), report.values["NFR-16"])

	gcAssertNoStatusMarkers(t, report.Text())
}

// TestBuildGatesReport_SyntheticFixturesStillUnmeasured is acceptance
// criterion 2: the identical corpus, byte-for-byte, except every meta.json
// says capture:"synthetic" — every gate must still read UNMEASURED, proving
// the wiring gates on capture provenance and not merely on payload shape.
func TestBuildGatesReport_SyntheticFixturesStillUnmeasured(t *testing.T) {
	c := gcBuildCorpus(t, "synthetic")

	report, err := BuildGatesReport(c.Root)
	require.NoError(t, err)

	require.Len(t, gateDefinitions, 4)
	for _, g := range gateDefinitions {
		require.Equal(t, unmeasuredValue, report.values[g.ID], "gate %s must stay unmeasured over an all-synthetic corpus even with a full, realistic payload", g.ID)
	}
	require.False(t, report.AllMeasured())
	gcAssertNoStatusMarkers(t, report.Text())
}

// TestBuildGatesReport_OneArchetypeLiveRecallPrintedCorpusWithheld is
// acceptance criterion 3: a live comprehension capture for exactly one
// reference archetype (target-api) prints that archetype's own recall
// figure while NFR-15's corpus-level value stays UNMEASURED, with the
// existing "withheld until all three" explanation still present.
func TestBuildGatesReport_OneArchetypeLiveRecallPrintedCorpusWithheld(t *testing.T) {
	root := t.TempDir()
	fixturesDir := filepath.Join(root, "runner", "fixtures")

	capA := gcTestCapability("api:orders:list")
	capB := gcTestCapability("api:orders:create")
	capExtra := gcTestCapability("api:orders:cancel")
	gcWriteGroundTruth(t, root, "target-api", []models.Capability{capA, capB, capExtra})

	gcWriteFixture(t, filepath.Join(fixturesDir, "live-comprehension", "target-api"), "target-api-comp", "samples/target-api", "live", 0.05,
		models.CapabilityMap{Capabilities: []models.Capability{capA, capB}})

	report, err := BuildGatesReport(root)
	require.NoError(t, err)

	require.Equal(t, unmeasuredValue, report.values["NFR-15"], "corpus-level recall must stay withheld with only 1 of 3 archetypes live")
	require.False(t, report.AllMeasured())

	var apiRecall *archetypeRecall
	for i := range report.archetypeRecall {
		if report.archetypeRecall[i].Archetype == "target-api" {
			apiRecall = &report.archetypeRecall[i]
		}
	}
	require.NotNil(t, apiRecall)
	require.True(t, apiRecall.Computed, "target-api's own recall must be computed from its live comprehension capture")
	wantPercent := scoring.RecallPercent(2, 1)
	require.Equal(t, wantPercent, apiRecall.Percent)
	require.Equal(t, 2, apiRecall.Mapped)
	require.Equal(t, 1, apiRecall.Misses)

	text := report.Text()
	require.Contains(t, text, fmt.Sprintf("%.2f%%", wantPercent), "the per-archetype recall figure must be printed in the rendered report")
	require.Contains(t, text, "still withheld until all 3 are", "the existing corpus-level withholding explanation must still appear")
	require.Contains(t, text, "1 of 3 reference archetypes have a live comprehension capture")
	gcAssertNoStatusMarkers(t, text)
}

// TestBuildGatesReport_LiveRunCapabilityBeyondGroundTruthScoresSuccessfully
// is a regression test for this task's core fix. A live comprehension
// capture can correctly discover a real capability
// samples/ground-truth/<archetype>.json's author never knew about — this
// repository's own target-web capture actually did, finding
// "api:dev:outbox" (a dev-only email outbox route). Before the fix,
// computeReproducibility scored every repeat run's dimension_results/
// findings against GROUND TRUTH's capability set (treating it as an
// allowlist, not a recall reference), so a finding referencing that extra
// capability made scoring.Score correctly reject the Input as
// "references unknown capability_key" and BuildGatesReport returned an
// error for the whole archetype — one undocumented-but-real capability
// among five repeat runs took NFR-9/NFR-14/NFR-16 from computed to a hard
// failure. This test reproduces exactly that shape (ground truth lists 2
// capabilities; every one of minRepeatRuns live repeat runs' own
// comprehension capture reports a 3rd, undocumented one that its own
// findings reference) and asserts BuildGatesReport not only avoids
// erroring but actually computes real NFR-9/NFR-14 numbers for it.
func TestBuildGatesReport_LiveRunCapabilityBeyondGroundTruthScoresSuccessfully(t *testing.T) {
	root := t.TempDir()
	fixturesDir := filepath.Join(root, "runner", "fixtures")

	capA := gcTestCapability("api:orders:list")
	capB := gcTestCapability("api:orders:create")
	// capExtra is discovered live but absent from ground truth — the exact
	// "api:dev:outbox" shape: a real capability ground truth's author
	// didn't know about, not a made-up test artifact.
	capExtra := gcTestCapability("api:dev:outbox")

	gcWriteGroundTruth(t, root, "target-api", []models.Capability{capA, capB})

	dimResults := []models.DimensionResult{
		gcTestDimensionResult(capA.CapabilityKey, models.DimensionFunctional),
		gcTestDimensionResult(capExtra.CapabilityKey, models.DimensionFunctional),
	}
	findings := []models.Finding{
		gcTestFinding(capExtra.CapabilityKey, models.DimensionFunctional, models.SeverityHigh),
	}

	for i := 0; i < minRepeatRuns; i++ {
		runDir := filepath.Join(fixturesDir, "pipeline", "target-api")
		if i > 0 {
			runDir = filepath.Join(runDir, fmt.Sprintf("run-%d", i+1))
		}
		gcWriteFixture(t, filepath.Join(runDir, "comprehension"), fmt.Sprintf("target-api-run-%d-comp", i+1), "samples/target-api", "live", 0.05,
			models.CapabilityMap{Capabilities: []models.Capability{capA, capB, capExtra}})
		gcWriteFixture(t, filepath.Join(runDir, "testing"), fmt.Sprintf("target-api-run-%d", i+1), "samples/target-api", "live", 1.00,
			testingStructuredOutput{DimensionResults: dimResults, Findings: findings})
	}

	report, err := BuildGatesReport(root)
	require.NoError(t, err, "a live run's own discovered capability beyond ground truth must never make BuildGatesReport error out")

	var apiRepro *archetypeReproDetail
	for i := range report.archetypeRepro {
		if report.archetypeRepro[i].Archetype == "target-api" {
			apiRepro = &report.archetypeRepro[i]
		}
	}
	require.NotNil(t, apiRepro)
	require.True(t, apiRepro.Computed, "target-api's reproducibility gates must be computed even though its live runs discovered a capability absent from ground truth")
	require.Equal(t, minRepeatRuns, apiRepro.PairedCount)

	require.NotEqual(t, unmeasuredValue, report.values["NFR-9"])
	require.Contains(t, report.values["NFR-9"], "target-api")
	require.NotEqual(t, unmeasuredValue, report.values["NFR-14"])

	// Confirm this really is the bug this test guards against: scoring the
	// same DimensionResults/Findings against GROUND TRUTH's capability set
	// alone (the pre-fix behaviour) must still fail. If it didn't, this
	// test wouldn't be exercising the fix at all.
	_, groundTruthErr := scoring.Score(scoring.Input{
		Capabilities:     []models.Capability{capA, capB},
		DimensionResults: dimResults,
		Findings:         findings,
		Strategy:         scoring.DefaultStrategy,
	})
	require.Error(t, groundTruthErr, "scoring this run's own findings against ground truth alone must still fail — proves the fix pairs against the run's OWN capture, not a permissive ground truth")
}

// TestBuildGatesReport_SeparateFixtureFamilyIsNotARepeatRun is the
// regression for the defect a second runtime introduced: a fixture recorded
// against the same target under a *different* `--fixture` id was folded into
// that target's NFR-9/NFR-14/NFR-16 figures as though it were another repeat
// run of the first.
//
// It is not one. The real case was runner/fixtures/pipeline/target-web-gemini
// — the same product on the same commit, read by a different model provider,
// in a separate recording. Counting it moved the published Product Score
// spread from 12.85-14.20 to 16.30-16.94, at which point the number described
// the distance between two providers while its own row still called it
// reproducibility. The gate did not get worse; it stopped measuring the thing
// it names.
//
// The assertion is deliberately "unchanged": adding a whole extra family, with
// a capability map and findings chosen to move every one of the three figures
// if it were counted, must move none of them.
func TestBuildGatesReport_SeparateFixtureFamilyIsNotARepeatRun(t *testing.T) {
	baseline := gcBuildCorpus(t, "live")
	baselineReport, err := BuildGatesReport(baseline.Root)
	require.NoError(t, err)

	c := gcBuildCorpus(t, "live")
	fixturesDir := filepath.Join(c.Root, "runner", "fixtures")

	// A separate recording campaign against samples/target-api: its own
	// fixture id, its own run-N siblings, deliberately divergent content.
	otherFindings := [][]models.Finding{
		{gcTestFinding(c.CapB.CapabilityKey, models.DimensionFunctional, models.SeverityCritical)},
		{},
		{gcTestFinding(c.CapA.CapabilityKey, models.DimensionFunctional, models.SeverityLow)},
	}
	for i, findings := range otherFindings {
		runDir := filepath.Join(fixturesDir, "pipeline", "target-api-gemini")
		if i > 0 {
			runDir = filepath.Join(runDir, fmt.Sprintf("run-%d", i+1))
		}
		gcWriteFixture(t, filepath.Join(runDir, "comprehension"), fmt.Sprintf("target-api-gemini-run-%d-comp", i+1), "samples/target-api", "live", 0.05,
			models.CapabilityMap{Capabilities: []models.Capability{c.CapA}})
		gcWriteFixture(t, filepath.Join(runDir, "testing"), fmt.Sprintf("target-api-gemini-run-%d", i+1), "samples/target-api", "live", 99.00,
			testingStructuredOutput{DimensionResults: c.DimResults, Findings: findings})
	}

	report, err := BuildGatesReport(c.Root)
	require.NoError(t, err)

	for _, gate := range []string{"NFR-9", "NFR-14", "NFR-16"} {
		require.Equal(t, baselineReport.values[gate], report.values[gate],
			"%s must be computed over target-api's own repeat runs only — a different fixture family recorded against the same target is a different recording, not a sixth repeat run", gate)
	}

	// Excluded, and said out loud. A capture that cost real money and was
	// deliberately left out of a gate has to be visible in the same document
	// as the gate, or the exclusion is indistinguishable from the capture
	// never having been recorded.
	text := report.Text()
	require.Contains(t, text, "target-api-gemini",
		"the excluded fixture family must be named in the report, not silently dropped")
	require.Contains(t, text, "not folded into",
		"the report must say the excluded family was kept out of the figures, not merely mention it")
}

// TestFixtureFamilyFor covers the path parsing the exclusion depends on,
// including the legacy layout that has no per-fixture directory to read.
func TestFixtureFamilyFor(t *testing.T) {
	for _, tc := range []struct {
		name    string
		path    string
		project string
		want    string
	}{
		{"run 1 of a family", "/repo/runner/fixtures/pipeline/target-web/comprehension/meta.json", "samples/target-web", "target-web"},
		{"a repeat run", "/repo/runner/fixtures/pipeline/target-web/run-4/testing/meta.json", "samples/target-web", "target-web"},
		{"a separate family on the same target", "/repo/runner/fixtures/pipeline/target-web-gemini/testing/meta.json", "samples/target-web", "target-web-gemini"},
		// No pipeline/ segment: the pre-ADR-0011 layout, which has no
		// fixture directory at all, keeps its previous project-derived
		// grouping rather than being dropped from the gates entirely.
		{"legacy layout falls back to the project", "/repo/runner/fixtures/comprehension/target-cli/meta.json", "samples/target-cli", "target-cli"},
		// A checkout that itself lives under a directory called "pipeline"
		// must not shadow the fixtures one.
		{"pipeline in the checkout path", "/home/ci/pipeline/repo/runner/fixtures/pipeline/target-api/testing/meta.json", "samples/target-api", "target-api"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, fixtureFamilyFor(tc.path, tc.project))
		})
	}
}

// ---------------------------------------------------------------------------
// handoff.json takes precedence over the raw model stream
// (docs/adr/0019-gates-score-the-pipeline-handoff.md)
// ---------------------------------------------------------------------------

// TestScanLiveCapturesPrefersPipelineHandoff pins the reason ADR-0019 exists:
// a fixture records what the model said, and the runner's comprehension
// reconciliation repairs that before the product returns it. This is not a
// marginal difference — the recording this test is modelled on serialised 1
// capability out of the 15 it had discovered and checkpointed, and scoring
// the raw stream made the harness reject the pair outright, because the
// testing phase's dimension_results named capabilities the raw map did not
// contain.
func TestScanLiveCapturesPrefersPipelineHandoff(t *testing.T) {
	root := t.TempDir()
	pair := filepath.Join(root, "runner", "fixtures", "pipeline", "target-api")

	// What the model serialised: one capability, having discovered two.
	truncated := models.CapabilityMap{
		ProductSummary: "target-api",
		Capabilities:   []models.Capability{gcTestCapability("api:orders:list-orders")},
	}
	gcWriteFixture(t, filepath.Join(pair, "comprehension"), "target-api", "samples/target-api", "live", 0.5, truncated)

	// What the testing phase actually ran against — the repaired map.
	testingOut := testingStructuredOutput{
		DimensionResults: []models.DimensionResult{
			gcTestDimensionResult("api:orders:list-orders", models.DimensionFunctional),
			gcTestDimensionResult("api:orders:create-order", models.DimensionFunctional),
		},
		Findings: []models.Finding{gcTestFinding("api:orders:create-order", models.DimensionFunctional, models.SeverityHigh)},
	}
	gcWriteFixture(t, filepath.Join(pair, "testing"), "target-api", "samples/target-api", "live", 0.25, testingOut)

	// The hand-off: what a replayed run of this pair produces.
	gcWriteJSON(t, filepath.Join(pair, "handoff.json"), pipelineHandoff{
		CapabilityMap: models.CapabilityMap{
			ProductSummary: "target-api",
			Capabilities: []models.Capability{
				gcTestCapability("api:orders:list-orders"),
				gcTestCapability("api:orders:create-order"),
			},
		},
		DimensionResults: testingOut.DimensionResults,
		Findings:         testingOut.Findings,
	})

	captures, err := scanLiveCaptures(filepath.Join(root, "runner", "fixtures"))
	require.NoError(t, err)

	require.Len(t, captures.Comprehension, 1)
	require.True(t, captures.Comprehension[0].CapabilityKeys["api:orders:create-order"],
		"the repaired capability must be scored; reading the raw stream would have lost it")
	require.Len(t, captures.Comprehension[0].Capabilities, 2)

	require.Len(t, captures.Testing, 1)
	require.Len(t, captures.Testing[0].Findings, 1)
	// Provenance still comes from meta.json, never from the hand-off: the
	// hand-off says what the run concluded, meta.json says what it was.
	require.InDelta(t, 0.25, captures.Testing[0].CostUsd, 1e-9)
}

// TestScanLiveCapturesFallsBackToStreamWithoutHandoff keeps the legacy
// single-phase fixtures scoreable: they have no pair directory, so there is
// nowhere for a handoff.json to sit.
func TestScanLiveCapturesFallsBackToStreamWithoutHandoff(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "runner", "fixtures", "comprehension", "api")
	gcWriteFixture(t, dir, "api", "samples/target-api", "live", 0.5, models.CapabilityMap{
		ProductSummary: "target-api",
		Capabilities:   []models.Capability{gcTestCapability("api:orders:list-orders")},
	})

	captures, err := scanLiveCaptures(filepath.Join(root, "runner", "fixtures"))
	require.NoError(t, err)
	require.Len(t, captures.Comprehension, 1)
	require.True(t, captures.Comprehension[0].CapabilityKeys["api:orders:list-orders"])
}

// TestBuildGatesReport_MeasuredFamilyScoresAgainstItsArchetype covers the
// case #187 needs: a corpus re-recorded under a new fixture id, measured as
// its own repeat-run group while still scored against the ground truth of
// the archetype it was recorded against.
//
// The two halves are easy to get backwards. Grouping by archetype would
// fold the new recording into the old one's figures — the bug
// fixtureFamilyFor exists to prevent. Resolving ground truth by family
// would look for samples/ground-truth/target-api-post-rule.json, which does
// not and should not exist: a re-recording of samples/target-api has the
// same planted defects as every other recording of it.
func TestBuildGatesReport_MeasuredFamilyScoresAgainstItsArchetype(t *testing.T) {
	baseline := gcBuildCorpus(t, "live")
	baselineReport, err := BuildGatesReport(baseline.Root)
	require.NoError(t, err)

	original := measuredFamilies
	measuredFamilies = append(append([]measuredFamily{}, original...),
		measuredFamily{Family: "target-api-post-rule", Archetype: "target-api"})
	t.Cleanup(func() { measuredFamilies = original })

	c := gcBuildCorpus(t, "live")
	fixturesDir := filepath.Join(c.Root, "runner", "fixtures")

	// Five repeat runs under the new id, deliberately unanimous so the new
	// group's spread and Jaccard cannot coincide with the baseline's.
	for i := 0; i < 5; i++ {
		runDir := filepath.Join(fixturesDir, "pipeline", "target-api-post-rule")
		if i > 0 {
			runDir = filepath.Join(runDir, fmt.Sprintf("run-%d", i+1))
		}
		gcWriteFixture(t, filepath.Join(runDir, "comprehension"), fmt.Sprintf("target-api-post-rule-run-%d-comp", i+1), "samples/target-api", "live", 0.05,
			models.CapabilityMap{Capabilities: []models.Capability{c.CapA, c.CapB}})
		gcWriteFixture(t, filepath.Join(runDir, "testing"), fmt.Sprintf("target-api-post-rule-run-%d", i+1), "samples/target-api", "live", 7.00,
			testingStructuredOutput{
				DimensionResults: c.DimResults,
				Findings:         []models.Finding{gcTestFinding(c.CapA.CapabilityKey, models.DimensionFunctional, models.SeverityHigh)},
			})
	}

	report, err := BuildGatesReport(c.Root)
	require.NoError(t, err)

	// Ground truth resolved by archetype: the group scores, rather than
	// erroring or going UNMEASURED for a missing target-api-post-rule.json.
	for _, gate := range []string{"NFR-9", "NFR-14", "NFR-16"} {
		require.NotEqual(t, baselineReport.values[gate], report.values[gate],
			"%s must gain the new family's own figures", gate)
		require.Contains(t, report.values[gate], "target-api-post-rule",
			"%s must name the new family, so its numbers are not read as target-api's", gate)
		require.Contains(t, report.values[gate], "target-api (N=5)",
			"%s must keep the original family's figures beside the new ones", gate)
	}

	// Grouped separately: an identical, unanimous corpus cannot have moved
	// the original family's spread.
	require.Contains(t, report.values["NFR-9"], strings.SplitN(baselineReport.values["NFR-9"], " · ", 2)[0],
		"target-api's own spread must be unchanged by a separate family's runs")

	// Measured, so not also reported as a family that was left out.
	require.NotContains(t, report.Text(), "target-api-post-rule` (not folded into",
		"a family that carries its own row must not also be listed as excluded")
}

// #259. The corpus-wide NFR-14 figure is an average over every surface a run
// touched, so a concentrated instability reads as a healthy number. These pin
// the split that makes it visible, and the two things that decide whether the
// split says anything true: the denominator, and what happens to a finding
// that names no capability the run mapped.
func TestBuildGatesReport_NFR14IsSplitBySurface(t *testing.T) {
	c := gcBuildCorpus(t, "live")

	report, err := BuildGatesReport(c.Root)
	require.NoError(t, err)

	text := report.Text()
	require.Contains(t, text, "### NFR-14 by surface")
	// The denominator, not just the ratio — a surface with two findings has a
	// Jaccard that means very little and the reader has to be able to see it.
	require.Contains(t, text, "Findings per run")
	require.Contains(t, text, "Measured by")
	// And the split is real data, not a heading over an empty table.
	var computed bool
	for _, d := range report.archetypeRepro {
		if !d.Computed {
			continue
		}
		computed = true
		require.NotEmpty(t, d.Result.JaccardNormalizedBySurface,
			"%s computed NFR-14 but published no per-surface split", d.Archetype)
		for _, s := range d.Result.JaccardNormalizedBySurface {
			require.Len(t, s.FindingsByRun, s.MeasuredBy,
				"%s/%s: one finding count per measuring run, or the denominator is a different number's", d.Archetype, s.Surface)
		}
	}
	require.True(t, computed, "no archetype computed NFR-14, so this asserts nothing")

	// The document never marks any figure good or bad, and a per-surface row is
	// not an exception — see gcAssertNoStatusMarkers's own comment.
	gcAssertNoStatusMarkers(t, text)
}

// The per-surface split has an `(unattributed)` bucket for a finding naming a
// capability the run never mapped, and today nothing can land in it: scoring
// rejects such a run outright, so computeReproducibility errors before the
// split runs. That coupling is invisible from either side, so it is pinned
// here — the bucket is a guard for the day it changes, not dead weight, and
// this is what would notice.
func TestComputeReproducibility_ScoringRejectsAnUnattributableFinding(t *testing.T) {
	mapped := gcTestCapability("api:notes:create")
	run := pairedTestingRun{
		Capabilities:     []models.Capability{mapped},
		DimensionResults: []models.DimensionResult{gcTestDimensionResult(mapped.CapabilityKey, models.DimensionFunctional)},
		Findings: []models.Finding{
			gcTestFinding(mapped.CapabilityKey, models.DimensionFunctional, models.SeverityLow),
			gcTestFinding("api:notes:delete", models.DimensionFunctional, models.SeverityLow),
		},
	}
	group := repeatRunGroup{
		Archetype: "target-api",
		Runs:      []pairedTestingRun{withKey(run, "run-1"), withKey(run, "run-2")},
	}

	_, err := computeReproducibility(group, nil, nil, nil)

	require.ErrorContains(t, err, "unknown capability_key",
		"if this stops erroring, the (unattributed) row in the per-surface split becomes reachable and needs its own test")
}

// A surface the run had in scope and found nothing on is an agreement; one it
// never reached is not. Collapsing the two would turn an unreached surface into
// a perfectly stable one, which is the absence-as-completeness failure this
// document exists to refuse.
func TestComputeReproducibility_ASurfaceWithNoFindingsIsStillMeasured(t *testing.T) {
	api := gcTestCapability("api:notes:create")
	web := gcTestCapability("web:notes:list")
	web.Surface = models.SurfaceWeb
	finding := gcTestFinding(api.CapabilityKey, models.DimensionFunctional, models.SeverityLow)
	dims := []models.DimensionResult{gcTestDimensionResult(api.CapabilityKey, models.DimensionFunctional)}

	group := repeatRunGroup{
		Archetype: "target-api",
		Runs: []pairedTestingRun{
			// This run mapped a web capability and found nothing on it.
			{
				RunKey:           "run-1",
				Capabilities:     []models.Capability{api, web},
				DimensionResults: append(dims, gcTestDimensionResult(web.CapabilityKey, models.DimensionFunctional)),
				Findings:         []models.Finding{finding},
			},
			// This one never reached web at all.
			{RunKey: "run-2", Capabilities: []models.Capability{api}, DimensionResults: dims, Findings: []models.Finding{finding}},
		},
	}

	result, err := computeReproducibility(group, nil, nil, nil)
	require.NoError(t, err)

	bySurface := gcBySurface(result)
	require.Equal(t, 2, bySurface[string(models.SurfaceAPI)].MeasuredBy, "both runs had api in scope")
	require.Equal(t, 1, bySurface[string(models.SurfaceWeb)].MeasuredBy,
		"only one run mapped a web capability; the other reached nothing there and must not read as agreeing")
	require.Equal(t, []int{0}, bySurface[string(models.SurfaceWeb)].FindingsByRun,
		"the run that did reach web found nothing there, which is a measurement, not an absence")
}

func withKey(run pairedTestingRun, key string) pairedTestingRun {
	run.RunKey = key
	return run
}

func gcBySurface(result reproducibilityResult) map[string]scoring.SurfaceStability {
	bySurface := make(map[string]scoring.SurfaceStability, len(result.JaccardNormalizedBySurface))
	for _, s := range result.JaccardNormalizedBySurface {
		bySurface[s.Surface] = s
	}
	return bySurface
}

// SC-M08-b's oracle, minus the mobile corpus it has no input for: enumeration
// counts reported per surface, for every fixture family rather than the one
// archetype whose story the NFR-9 note tells in prose.
func TestBuildGatesReport_EnumerationSpreadIsReportedPerSurface(t *testing.T) {
	c := gcBuildCorpus(t, "live")

	report, err := BuildGatesReport(c.Root)
	require.NoError(t, err)

	require.NotEmpty(t, report.enumerationSpread, "live comprehension captures exist but none was counted")
	for _, family := range report.enumerationSpread {
		require.NotEmpty(t, family.BySurface, "%s enumerated capabilities but reported no surface", family.Family)
		for _, surface := range family.BySurface {
			// The denominator travels with the ratio: a spread of 0 over one
			// capture is not stability, and this is what says which it was.
			require.Len(t, surface.CountByRun, family.Captures,
				"%s/%s: one count per capture, or the spread is over a different set than it claims",
				family.Family, surface.Surface)
			require.Equal(t, surface.Max-surface.Min, surface.Spread,
				"%s/%s: spread must be max−min", family.Family, surface.Surface)
		}
	}

	text := report.Text()
	require.Contains(t, text, "### Enumeration spread by surface")
	require.Contains(t, text, "Count per capture")
	gcAssertNoStatusMarkers(t, text)
}
