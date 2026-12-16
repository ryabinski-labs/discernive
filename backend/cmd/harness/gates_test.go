package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func writeFixtureMeta(t *testing.T, dir, id, project, capture string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(dir, 0o755))
	content := `{
  "fixture_version": 1,
  "fixture_id": "` + id + `",
  "project": "` + project + `",
  "run_id": "` + id + `-run",
  "model": "claude-opus-4-6-20261101",
  "bundle_version": "1.0.0",
  "options_hash": "deadbeef",
  "cost_usd": 0.01,
  "message_count": 1,
  "started_at": "2026-01-01T00:00:00.000Z",
  "completed_at": "2026-01-01T00:00:01.000Z",
  "capture": "` + capture + `"
}`
	require.NoError(t, os.WriteFile(filepath.Join(dir, "meta.json"), []byte(content), 0o644))
}

// gateRowValue extracts the last (Value) cell of the markdown table row
// starting with "| <gateID> |" so tests assert on the actual gate value,
// not merely that the substring UNMEASURED occurs somewhere in the file.
func gateRowValue(t *testing.T, text, gateID string) string {
	t.Helper()
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(line, "| "+gateID+" |") {
			continue
		}
		cells := strings.Split(line, "|")
		require.True(t, len(cells) >= 2, "malformed table row: %q", line)
		return strings.TrimSpace(cells[len(cells)-2])
	}
	t.Fatalf("no table row found for gate %s in:\n%s", gateID, text)
	return ""
}

func TestBuildGatesReport_AllFourGatesUnmeasuredOverSyntheticCorpus(t *testing.T) {
	root := t.TempDir()
	fixturesDir := filepath.Join(root, "runner", "fixtures")
	writeFixtureMeta(t, filepath.Join(fixturesDir, "testing", "target-api"), "target-api", "samples/target-api", "synthetic")
	writeFixtureMeta(t, filepath.Join(fixturesDir, "example-run"), "example-run", "samples/target-cli", "synthetic")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)

	require.Len(t, gateDefinitions, 4, "this task's acceptance criteria name exactly four gates")
	for _, g := range gateDefinitions {
		require.Equal(t, unmeasuredValue, report.values[g.ID], "gate %s must be unmeasured over an all-synthetic corpus", g.ID)
	}
	require.False(t, report.AllMeasured())
}

func TestBuildGatesReport_StillUnmeasuredEvenWithALiveFixturePresent(t *testing.T) {
	// This is deliberate, not an oversight: this command has no
	// capability-map/ground-truth comparison pipeline or N>=5 repeat-run
	// aggregation wired up yet (see gates.go's BuildGatesReport doc
	// comment), so even a single capture:"live" fixture must not flip a
	// gate to a computed number. The archetype-coverage table is allowed
	// to notice it (see the next test); the gate value must not.
	root := t.TempDir()
	fixturesDir := filepath.Join(root, "runner", "fixtures")
	writeFixtureMeta(t, filepath.Join(fixturesDir, "live", "target-api"), "live-target-api", "samples/target-api", "live")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	for _, g := range gateDefinitions {
		require.Equal(t, unmeasuredValue, report.values[g.ID])
	}
}

func TestGatesReport_ArchetypeCoverageReflectsCorpus(t *testing.T) {
	root := t.TempDir()
	fixturesDir := filepath.Join(root, "runner", "fixtures")
	writeFixtureMeta(t, filepath.Join(fixturesDir, "testing", "target-api"), "target-api", "samples/target-api", "synthetic")
	writeFixtureMeta(t, filepath.Join(fixturesDir, "pipeline", "target-api"), "pipeline-target-api", "samples/target-api", "synthetic")
	writeFixtureMeta(t, filepath.Join(fixturesDir, "example-run"), "example-run", "samples/target-cli", "synthetic")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)

	byArchetype := map[string]archetypeCoverage{}
	for _, a := range report.corpus.ByArchetype {
		byArchetype[a.Archetype] = a
	}
	require.Equal(t, 2, byArchetype["target-api"].FixtureCount)
	require.Equal(t, 0, byArchetype["target-api"].LiveCount)
	require.Equal(t, 1, byArchetype["target-cli"].FixtureCount)
	require.Equal(t, 0, byArchetype["target-web"].FixtureCount)
	require.Equal(t, 0, report.corpus.liveArchetypeCount())
}

func TestGatesReport_TextShowsExactlyUnmeasuredPerGateAndNoStatusMarkers(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	text := report.Text()

	for _, g := range gateDefinitions {
		require.Equal(t, unmeasuredValue, gateRowValue(t, text, g.ID), "gate %s value cell", g.ID)
	}

	require.Contains(t, text, gatesUnmeasuredReason, "docs/m0-gates.md must quote the UNMEASURED reason verbatim")

	upper := strings.ToUpper(text)
	require.NotContains(t, upper, "PASS", "no PASS marker anywhere in the rendered report")
	require.NotContains(t, upper, "FAIL", "no FAIL marker anywhere in the rendered report")
}

func TestGatesReport_HeaderStatesWhatAHumanMustSupply(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	text := report.Text()

	require.Contains(t, text, "GEMINI_API_KEY")
	require.Contains(t, text, "docker-compose.samples.yml")
	require.Contains(t, text, "--profile samples")
	require.Contains(t, text, "make record")
	require.Contains(t, text, "samples/target-web")
	require.Contains(t, text, "samples/target-api")
	require.Contains(t, text, "samples/target-cli")
	require.Contains(t, text, "N≥5", "header must state N>=5 repeats per target")
}

// TestGatesReport_HeaderDoesNotOversimplifyTheRecipe proves the header
// still doesn't claim a funded key alone turns UNMEASURED into a number:
// build gaps 1 and 2 (make record's usage-error wall, and the disagreeing
// fixture-path conventions) are fixed now and the header must say so, but
// it must also keep saying plainly that no live fixture has actually been
// recorded yet — funding a key is necessary, not sufficient, until an
// actual N≥5 recording pass happens. See docs-readme-adrs's task notes for
// the investigation this corrects, and the follow-up task that reconciled
// this header with the fixes it used to describe as still open.
func TestGatesReport_HeaderDoesNotOversimplifyTheRecipe(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	text := report.Text()

	require.Contains(t, text, "record-command.ts", "must name the file that used to make `make record` a usage error")
	require.Contains(t, text, "fixture-project.ts", "must name the file whose path convention record-command.ts now matches")
	require.Contains(t, text, "0011-record-drives-the-real-pipeline", "must point at the ADR documenting the fix")
	require.Contains(t, text, "not just a funded key away", "header must not read as if a funded key alone would work")
	require.Contains(t, text, "no live fixture has actually been recorded yet", "must state plainly that recording still has to happen, not just funding")
}

func TestGatesReport_HeaderStatesM1SliceNotM0Numbers(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	text := report.Text()

	require.Contains(t, text, "M1 vertical slice")
	require.Contains(t, text, "not the four M0 gate numbers")
}

func TestGatesReport_WriteDocWritesFile(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	require.NoError(t, report.WriteDoc(root))

	got, err := os.ReadFile(filepath.Join(root, "docs", "m0-gates.md"))
	require.NoError(t, err)
	require.Equal(t, report.Text(), string(got))
}

// TestRunGates_ExitsZeroOffline and TestRunGates_StrictExitsNonZeroWhileUnmeasured
// used to call runGates against this repository's own real fixture corpus —
// which broke the moment this repo actually got live capture data and every
// gate started computing a real number (exactly the outcome this package
// exists to produce). --strict's exit-code contract ("fails while any gate
// is UNMEASURED, succeeds once every gate is measured") is tested here
// instead against corpora built specifically to be in one state or the
// other, via runGatesForRoot — deterministic regardless of what this
// repository's own corpus happens to contain today or in the future. See
// TestDocsM0GatesMdMatchesGeneratedText (below) for the test that does
// intentionally exercise the real repository.
func TestRunGates_ExitsZeroOffline(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	var stdout, stderr bytes.Buffer
	code := runGatesForRoot(root, false, &stdout, &stderr)
	require.Equal(t, 0, code, "stderr: %s", stderr.String())
	require.Contains(t, stdout.String(), unmeasuredValue)
	require.Contains(t, stdout.String(), gatesUnmeasuredReason)
	require.Empty(t, stderr.String())
}

func TestRunGates_StrictExitsNonZeroWhileUnmeasured(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

	var stdout, stderr bytes.Buffer
	code := runGatesForRoot(root, true, &stdout, &stderr)
	require.Equal(t, 1, code)
	require.Contains(t, stdout.String(), unmeasuredValue, "the report is still printed even when --strict fails the run")
	require.NotEmpty(t, stderr.String())
}

// TestRunGates_StrictExitsZeroOnceFullyMeasured is the other half of
// --strict's contract: once every gate is a real computed number (the
// fully-live corpus gcBuildCorpus builds — see
// TestBuildGatesReport_LiveFixturesProduceComputedGateValues), --strict
// must succeed rather than treat "measured but the number is bad" the same
// as "not measured at all". This is the scenario this repository's own
// corpus is actually in today (docs/m0-gates.md), captured here as a
// corpus this test controls so it can never regress silently.
func TestRunGates_StrictExitsZeroOnceFullyMeasured(t *testing.T) {
	c := gcBuildCorpus(t, "live")
	require.NoError(t, os.MkdirAll(filepath.Join(c.Root, "docs"), 0o755))

	var stdout, stderr bytes.Buffer
	code := runGatesForRoot(c.Root, true, &stdout, &stderr)
	require.Equal(t, 0, code, "stderr: %s", stderr.String())
	require.NotContains(t, stdout.String(), gatesUnmeasuredReason)
	require.Empty(t, stderr.String())
}

func TestRunMain_DefaultsToGatesWithNoArguments(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := runMain(nil, &stdout, &stderr)
	require.Equal(t, 0, code, "stderr: %s", stderr.String())
	require.Contains(t, stdout.String(), unmeasuredValue)
}

func TestRunMain_RejectsUnknownArguments(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := runMain([]string{"bogus"}, &stdout, &stderr)
	require.Equal(t, 2, code)
	require.Contains(t, stderr.String(), "bogus")
}

// TestNFR9Note_SplitsTargetWebEnumerationBySurface pins the finding behind
// docs/adr/0032: target-web's enumeration spread is not a spread, it is two
// clusters separated by one modelling decision, and the note has to say so
// with the numbers rather than assert it in prose.
//
// The note previously reported totals only (15/15/26/26/27) and explained
// them with an example — "one run's single view-and-update-profile entry vs.
// another run's two separate entries" — that the captures do not support.
// A total-only note cannot distinguish the real cause from that one, which is
// why the surface split is asserted here and not merely the sentence around
// it.
func TestNFR9Note_SplitsTargetWebEnumerationBySurface(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)

	report, err := BuildGatesReport(root)
	require.NoError(t, err)
	require.NotEmpty(t, report.webRunCapabilityCounts,
		"the committed corpus must still carry live target-web comprehension captures for this note to exist")

	// Every capture's api count comes from the capabilities' own `surface`
	// field, so this is the corpus speaking, not a number typed into a string.
	var low, high int
	for _, c := range report.webRunCapabilityCounts {
		require.Positive(t, c.Total)
		require.LessOrEqual(t, c.API, c.Total)
		switch {
		case c.API <= 2:
			low++
		case c.API >= 14:
			high++
		default:
			t.Fatalf("an api count of %d falls between the two clusters ADR 0032 describes; "+
				"if the corpus now has a middle, that ADR's diagnosis needs rechecking, not this test relaxing", c.API)
		}
	}
	require.Positive(t, low, "the low-api cluster is what makes this bimodal rather than a spread")
	require.Positive(t, high)

	text := report.Text()
	require.Contains(t, text, "**NFR-9 note:**")
	require.Contains(t, text, "Split by surface it is not a spread at all",
		"the note must state the split, not just the totals")
	require.Contains(t, text, "docs/adr/0032-a-capability-is-one-feature-on-one-surface.md")
	// The captures all predate the prompt rule; the note must not read as if
	// the fix has already been demonstrated on them.
	require.Contains(t, text, "every capture counted above predates it")
	require.NotContains(t, text, "view and update profile",
		"the superseded example named a cause the captures do not show")
}

// TestDocsM0GatesMdMatchesGeneratedText proves the checked-in
// docs/m0-gates.md is exactly what BuildGatesReport produces from the real
// repository's current fixture corpus — i.e. it is not hand-edited or
// stale relative to the generator that owns it.
func TestDocsM0GatesMdMatchesGeneratedText(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)

	report, err := BuildGatesReport(root)
	require.NoError(t, err)

	want := report.Text()
	got, err := os.ReadFile(filepath.Join(root, "docs", "m0-gates.md"))
	require.NoError(t, err, "docs/m0-gates.md must exist and be committed; run `make gates` to (re)generate it")
	require.Equal(t, want, string(got), "docs/m0-gates.md is stale relative to backend/cmd/harness — run `make gates` and commit the result")
}
