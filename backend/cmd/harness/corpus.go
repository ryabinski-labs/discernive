package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// fixtureMeta mirrors the subset of runner/src/record/fixture-schema.ts's
// FixtureMeta this package needs: which project a fixture was recorded
// against, its capture provenance, and (only ever read for a capture:"live"
// fixture — see gate_compute.go's scanLiveCaptures) what it cost. This is
// Go's read of the same committed JSON shape — it deliberately does not
// import or duplicate the runner's TypeScript type, and it ignores every
// other FixtureMeta field (options_hash, timestamps, ...) because this
// package must never treat a synthetic fixture's numbers as measurements
// (see gates.go). CostUsd is the one FixtureMeta field this package does
// use, and only for NFR-16's cost gates, and only where Capture == "live".
type fixtureMeta struct {
	FixtureID string  `json:"fixture_id"`
	Project   string  `json:"project"`
	Capture   string  `json:"capture"`
	CostUsd   float64 `json:"cost_usd"`
}

// normalizeFixtureProject collapses a fixture's meta.json "project" field
// to the "samples/<archetype>" form referenceArchetypes matching compares
// against, regardless of the working directory `make record`/`runner run`
// was invoked from. A fixture recorded with the runner's cwd inside
// runner/ writes "../samples/<archetype>" (one level up from runner/);
// one recorded from the repository root writes "samples/<archetype>" —
// both name the exact same target. Without this, every live fixture this
// repository actually has for target-api/target-cli (recorded from
// runner/, per docs/m0-capture-log.md) would silently fail every archetype
// match in this package and be treated as if it didn't exist — not an
// UNMEASURED gate, a wrong one. Only leading "../" segments are stripped;
// an unrelated project string is returned unchanged and simply won't match
// any reference archetype, exactly as before.
func normalizeFixtureProject(project string) string {
	for strings.HasPrefix(project, "../") {
		project = strings.TrimPrefix(project, "../")
	}
	return project
}

// referenceArchetypes is the M0 reference corpus (docs/PRD.md §13): the
// three repo archetypes samples/ground-truth/*.json hand-builds ground
// truth for. Order here is the order every archetype table in this
// package renders in.
var referenceArchetypes = []string{"target-web", "target-api", "target-cli"}

// measuredFamily binds one fixture family — the `--fixture` id its repeat
// runs sit under, per fixtureFamilyFor — to the reference archetype whose
// ground truth scores it.
//
// The two were the same string until a corpus was re-recorded. NFR-9/NFR-14
// group by family, because a separate recording is not a repeat run of an
// earlier one (fixtureFamilyFor says what folding those together did to the
// published spread). Ground truth is per archetype, because a re-recording
// of samples/target-api is still samples/target-api and is scored against
// the same planted defects. Binding them here keeps a corpus generation
// measurable on its own without either copying a ground-truth file or
// silently merging two recordings.
type measuredFamily struct {
	Family    string
	Archetype string
}

// measuredFamilies is every fixture family NFR-9/NFR-14/NFR-16 are computed
// over, each as its own repeat-run group, in render order.
//
// A live family absent from this list is not silently dropped: it is
// reported by otherLiveFamilies against its archetype, so a recording that
// cost real money and is deliberately not measured stays visible in the
// same document as the gates.
// The -post-rule families are the second generation, recorded after ADR
// 0032's capability rule and the derived ground truth of ADR 0033 landed.
// The first generation stays measured beside them rather than being
// replaced: the point of re-recording was to find out whether the rule
// moved NFR-9/NFR-14/NFR-15, and a table that shows only the newer numbers
// cannot answer that. Both generations carry their own rows.
var measuredFamilies = []measuredFamily{
	{Family: "target-web", Archetype: "target-web"},
	{Family: "target-api", Archetype: "target-api"},
	{Family: "target-cli", Archetype: "target-cli"},
	{Family: "target-web-post-rule", Archetype: "target-web"},
	{Family: "target-api-post-rule", Archetype: "target-api"},
	{Family: "target-cli-post-rule", Archetype: "target-cli"},
}

// isMeasuredFamily reports whether family is measured as its own repeat-run
// group, so otherLiveFamilies can exclude it from an archetype's
// "recorded but not measured" list rather than reporting it as excluded
// while it carries its own row.
func isMeasuredFamily(family string) bool {
	for _, m := range measuredFamilies {
		if m.Family == family {
			return true
		}
	}
	return false
}

// archetypeCoverage is one reference archetype's fixture inventory: how
// many fixtures under runner/fixtures/ were recorded against it
// (project == "samples/<archetype>"), and how many of those are
// capture:"live".
type archetypeCoverage struct {
	Archetype    string
	FixtureCount int
	LiveCount    int
}

// corpusStatus is this run's full read of runner/fixtures/: every meta.json
// found, and a per-reference-archetype rollup of what's there.
type corpusStatus struct {
	AllFixtures []fixtureMeta
	ByArchetype []archetypeCoverage
}

// liveArchetypeCount returns how many of the 3 reference archetypes have
// at least one capture:"live" fixture.
func (c corpusStatus) liveArchetypeCount() int {
	n := 0
	for _, a := range c.ByArchetype {
		if a.LiveCount > 0 {
			n++
		}
	}
	return n
}

// scanCorpus walks fixturesDir for every meta.json, parses it, and rolls
// the result up per reference archetype. It never reads messages.ndjson —
// only the provenance-carrying meta.json — because provenance is all this
// command needs to decide whether it may compute anything.
func scanCorpus(fixturesDir string) (corpusStatus, error) {
	var status corpusStatus

	err := filepath.WalkDir(fixturesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || filepath.Base(path) != "meta.json" {
			return nil
		}
		// #nosec G304 G122 -- path comes from WalkDir over this repository's
		// own committed runner/fixtures/ directory, never attacker-controlled
		// input; there is no concurrent writer to this checked-out tree for
		// G122's symlink-TOCTOU concern to apply to.
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return fmt.Errorf("reading %s: %w", path, readErr)
		}
		var m fixtureMeta
		if unmarshalErr := json.Unmarshal(raw, &m); unmarshalErr != nil {
			return fmt.Errorf("parsing %s: %w", path, unmarshalErr)
		}
		m.Project = normalizeFixtureProject(m.Project)
		status.AllFixtures = append(status.AllFixtures, m)
		return nil
	})
	if err != nil {
		return corpusStatus{}, err
	}

	for _, archetype := range referenceArchetypes {
		want := "samples/" + archetype
		cov := archetypeCoverage{Archetype: archetype}
		for _, f := range status.AllFixtures {
			if f.Project == want {
				cov.FixtureCount++
				if f.Capture == "live" {
					cov.LiveCount++
				}
			}
		}
		status.ByArchetype = append(status.ByArchetype, cov)
	}

	return status, nil
}

// repoRoot locates the repository root independent of the caller's working
// directory, the same way backend/internal/skills/skills.go's
// repoSkillsDir does: walk up from this source file's own location via
// runtime.Caller, so `cd backend && go run ./cmd/harness` (the Makefile's
// invocation) and `go test ./...` from anywhere both resolve the same
// directory.
func repoRoot() (string, error) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		return "", errors.New("harness: could not determine source file location")
	}
	// thisFile: <repo-root>/backend/cmd/harness/corpus.go
	dir := filepath.Dir(thisFile)
	return filepath.Join(dir, "..", "..", ".."), nil
}
