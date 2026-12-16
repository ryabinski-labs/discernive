package main

// This file is the fixture-to-gate wiring that BuildGatesReport (gates.go)
// was missing: it reads recorded fixtures under runner/fixtures plus
// samples/ground-truth/*.json and calls the already-unit-tested formulas in
// backend/internal/scoring/gates.go. Every honesty rule gates.go's package
// doc already states still applies here, unconditionally:
//
//   - A capture:"synthetic" fixture is never even opened past meta.json —
//     scanLiveCaptures returns immediately for any meta.json whose capture
//     field isn't exactly "live", so no synthetic fixture's content can ever
//     reach a gate formula, directly or by accident.
//   - Corpus-level recall (NFR-15's headline number) is withheld until all
//     three reference archetypes have a live comprehension capture — see
//     computeRecallByArchetype and BuildGatesReport.
//   - No gate here ever renders a status marker (PASS/FAIL/borderline/at
//     risk) — every value computed in this file is a plain number, rendered
//     by gates.go's Text() exactly like the unmeasuredValue string it
//     replaces.
//
// Conventions this file introduces (nothing else in the repository reads or
// writes these today — they exist solely so this measurement can exist once
// live fixtures do):
//
//   - Every payload below is read from the fixture pair's handoff.json —
//     what the pipeline produced from that recording — when one exists, and
//     only otherwise from the raw messages.ndjson stream. A fixture records
//     what the model said; the hand-off is what the product returned, and
//     between them sits the runner's comprehension reconciliation. See
//     docs/adr/0019-gates-score-the-pipeline-handoff.md and
//     loadPipelineHandoff.
//   - Recall (NFR-15) reads any capture:"live" fixture, anywhere under
//     runner/fixtures/, whose meta.json project is "samples/<archetype>" and
//     whose hand-off (or, failing that, whose messages.ndjson's last "result"
//     message) carries a Capability Map — the comprehension phase's real
//     output shape. The archetype's
//     "independently-discovered surface" is samples/ground-truth/<archetype>
//     .json's hand-authored capability_key set (PRD §13's reference corpus);
//     mapped/misses is that set intersected against what the live fixture
//     actually recorded.
//   - Reproducibility (NFR-9, NFR-14) and cost (NFR-16) read repeat-run
//     fixtures: capture:"live" fixtures sharing one project whose
//     structured_output is shaped like a testing-phase result (a "findings"
//     key). At least minRepeatRuns of them, for the same project, are
//     required before any of the three gates renders a number — short of
//     that, N is too small to call this reproducibility, not just noisy.
//   - NFR-16's target is a percentage of the run's list price, and PRD §11
//     says that absolute price is itself "set in M0" — it does not exist in
//     this repository yet. This file never invents one: it looks for
//     runner/fixtures/pricing.json (see loadListPriceUsd) and, absent that
//     file, reports NFR-16 as unmeasuredValue even when live cost data
//     exists — a computed percentage of a price nobody has decided yet would
//     not be a measurement.

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// minRepeatRuns is PRD §11's N≥5 for NFR-9/NFR-14 ("same commit, N≥5 repeat
// runs"). Fewer than this many live testing-phase fixtures for the same
// project is not enough to call reproducibility measured, so NFR-9, NFR-14
// and NFR-16 all stay unmeasuredValue short of it — see selectRepeatRunGroup.
const minRepeatRuns = 5

// liveComprehensionCapture is one live fixture's comprehension-phase output:
// which project it was recorded against, which repeat run it belongs to
// (RunKey), and the Capability Map it reported — both as the full
// []models.Capability (what scoring.Score needs as ITS OWN Capabilities
// input, see computeReproducibility) and as a bare key set (what
// computeRecallByArchetype needs against ground truth).
type liveComprehensionCapture struct {
	Project string
	// Family is the fixture this capture is a repeat run of — see
	// fixtureFamilyFor. Distinct from Project: two fixture families can be
	// recorded against the same target and are still not repeats of one
	// another.
	Family         string
	RunKey         string
	CapabilityKeys map[string]bool
	Capabilities   []models.Capability
}

// liveTestingRun is one live fixture's testing-phase output: which project
// and repeat run (RunKey) it was recorded against, what it cost, and the
// dimension results/findings it produced — everything scoring.Score and the
// Jaccard/cost formulas need once it's paired with its own comprehension
// capture's Capabilities (see pairTestingRuns) rather than ground truth.
type liveTestingRun struct {
	Project          string
	Family           string
	RunKey           string
	CostUsd          float64
	DimensionResults []models.DimensionResult
	Findings         []models.Finding
}

// runKeyFor derives the RunKey that pairs a comprehension fixture with its
// sibling testing fixture from the same repeat run: the directory that
// directly contains both phase directories. Real fixtures follow
// <fixturesDir>/pipeline/<archetype>/{comprehension,testing}/meta.json for
// the first run and .../<archetype>/run-N/{comprehension,testing}/meta.json
// for repeats (docs/adr/0011-record-drives-the-real-pipeline.md,
// fixture-project.ts's resolveProjectReplayFixtures) — in both cases the
// grandparent directory of a phase's meta.json is that run's own directory,
// shared by exactly the comprehension and testing fixtures recorded
// together. metaPath is meta.json's own path (not its containing phase
// directory).
func runKeyFor(metaPath string) string {
	return filepath.Dir(filepath.Dir(metaPath))
}

// fixtureFamilyFor names the fixture whose repeat runs this capture belongs
// to: the directory directly under <fixturesDir>/pipeline/, which is the
// `--fixture` id `make record` was invoked with.
//
// This exists because "recorded against the same project" turned out to be a
// weaker statement than "is a repeat run of the same thing", and NFR-9/NFR-14
// need the second one. `runner/fixtures/pipeline/target-web-gemini/` is
// recorded against `samples/target-web` — the same product, the same commit —
// but by a different runtime, in a separate recording, months apart. Folded in
// by project alone it became a sixth "repeat run" of target-web and moved the
// published score spread from 12.85–14.20 to 16.30–16.94, a number that then
// described the difference between two model providers while still being
// labelled reproducibility. The gate did not get worse; it stopped measuring
// what its own row says it measures.
//
// A fixture id is the right boundary because it is exactly what an operator
// chooses when they decide "this is another run of that" (`run-N` siblings
// under one id) versus "this is a different recording" (a new id).
//
// Falls back to the archetype implied by the project for the legacy
// `fixtures/{comprehension,testing}/<name>` layout, which has no per-fixture
// directory to read — preserving the previous behaviour for any fixture
// recorded before the pipeline convention landed.
func fixtureFamilyFor(metaPath, project string) string {
	parts := strings.Split(filepath.ToSlash(metaPath), "/")
	// Scanned from the end, so a checkout that itself lives under a directory
	// called "pipeline" cannot shadow the fixtures one.
	for i := len(parts) - 2; i >= 0; i-- {
		if parts[i] == "pipeline" {
			return parts[i+1]
		}
	}
	return strings.TrimPrefix(project, "samples/")
}

// liveCaptures is every capture:"live" fixture found under runner/fixtures/,
// split by which phase its structured_output shape identifies it as.
type liveCaptures struct {
	Comprehension []liveComprehensionCapture
	Testing       []liveTestingRun
}

// testingStructuredOutput is the shape a testing-phase result message's
// structured_output carries — dimension_results and findings, the two
// things scoring.Score needs alongside a Capability Map. Named (rather than
// anonymous) so gate_compute_test.go can build fixtures against the exact
// shape scanLiveCaptures parses.
type testingStructuredOutput struct {
	DimensionResults []models.DimensionResult `json:"dimension_results"`
	Findings         []models.Finding         `json:"findings"`
}

// pipelineHandoff is the subset of a fixture pair's handoff.json this
// command scores — the hand-off a replayed run of that pair produces,
// written by runner/scripts/generate-handoffs.ts.
//
// It exists because a fixture's messages.ndjson records what the *model*
// said, which is not what the *product* returns. Between them sits the
// runner's comprehension reconciliation, which repairs a final Capability
// Map against the run's own CAPABILITY_FOUND checkpoints — and it is not a
// marginal repair: one recorded target-web run serialised 1 capability out
// of the 15 it had discovered and checkpointed. Scoring the raw stream
// measured the model's unrepaired answer while the product shipped the
// repaired one, and on that recording the two disagreed so badly that this
// command could not score the pair at all: the testing phase's
// dimension_results referenced capabilities the raw map did not contain.
//
// See docs/adr/0019-gates-score-the-pipeline-handoff.md.
type pipelineHandoff struct {
	CapabilityMap    models.CapabilityMap     `json:"capability_map"`
	DimensionResults []models.DimensionResult `json:"dimension_results"`
	Findings         []models.Finding         `json:"findings"`
}

// loadPipelineHandoff reads the handoff.json beside a fixture pair, given
// the path to one half's meta.json (<pair>/<phase>/meta.json). A missing
// file is not an error: fixtures recorded under the legacy single-phase
// layout have no pair directory, and those fall back to the raw stream.
func loadPipelineHandoff(metaPath string) (*pipelineHandoff, error) {
	path := filepath.Join(filepath.Dir(filepath.Dir(metaPath)), "handoff.json")
	// #nosec G304 -- path is derived from a WalkDir over this repository's
	// own committed runner/fixtures/ tree, never attacker-controlled.
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("reading %s: %w", path, err)
	}
	var handoff pipelineHandoff
	if err := json.Unmarshal(raw, &handoff); err != nil {
		return nil, fmt.Errorf("parsing %s: %w", path, err)
	}
	return &handoff, nil
}

// scanLiveCaptures walks fixturesDir for every meta.json and, for exactly
// the ones whose capture is "live", reads the fixture's messages.ndjson and
// classifies its final result message's structured_output as a
// comprehension or testing payload. A capture:"synthetic" (or any other
// non-"live") fixture's messages.ndjson is never opened at all — see this
// file's package doc.
func scanLiveCaptures(fixturesDir string) (liveCaptures, error) {
	var out liveCaptures

	err := filepath.WalkDir(fixturesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || filepath.Base(path) != "meta.json" {
			return nil
		}
		// #nosec G304 G122 -- path comes from WalkDir over this repository's
		// own committed runner/fixtures/ directory; see corpus.go's
		// identical justification.
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return fmt.Errorf("reading %s: %w", path, readErr)
		}
		var m fixtureMeta
		if unmarshalErr := json.Unmarshal(raw, &m); unmarshalErr != nil {
			return fmt.Errorf("parsing %s: %w", path, unmarshalErr)
		}
		m.Project = normalizeFixtureProject(m.Project)
		if m.Capture != "live" {
			return nil
		}

		runKey := runKeyFor(path)
		family := fixtureFamilyFor(path, m.Project)

		// Prefer the pipeline's own hand-off over the raw model stream.
		// Which half of the pair this meta.json belongs to is read from the
		// directory name rather than by sniffing an output shape: the
		// hand-off carries both phases' payloads, so shape cannot
		// distinguish them.
		handoff, handoffErr := loadPipelineHandoff(path)
		if handoffErr != nil {
			return handoffErr
		}
		if handoff != nil {
			switch filepath.Base(filepath.Dir(path)) {
			case "comprehension":
				keys := make(map[string]bool, len(handoff.CapabilityMap.Capabilities))
				for _, c := range handoff.CapabilityMap.Capabilities {
					keys[c.CapabilityKey] = true
				}
				out.Comprehension = append(out.Comprehension, liveComprehensionCapture{
					Project:        m.Project,
					Family:         family,
					RunKey:         runKey,
					CapabilityKeys: keys,
					Capabilities:   handoff.CapabilityMap.Capabilities,
				})
			case "testing":
				out.Testing = append(out.Testing, liveTestingRun{
					Project:          m.Project,
					Family:           family,
					RunKey:           runKey,
					CostUsd:          m.CostUsd,
					DimensionResults: handoff.DimensionResults,
					Findings:         handoff.Findings,
				})
			}
			return nil
		}

		msgPath := filepath.Join(filepath.Dir(path), "messages.ndjson")
		structuredOutput, ok, msgErr := lastResultStructuredOutput(msgPath)
		if msgErr != nil {
			return fmt.Errorf("reading %s: %w", msgPath, msgErr)
		}
		if !ok {
			return nil
		}

		isComprehension, isTesting := classifyStructuredOutput(structuredOutput)
		switch {
		case isComprehension:
			var payload models.CapabilityMap
			if err := json.Unmarshal(structuredOutput, &payload); err != nil {
				return fmt.Errorf("parsing comprehension structured_output in %s: %w", msgPath, err)
			}
			keys := make(map[string]bool, len(payload.Capabilities))
			for _, c := range payload.Capabilities {
				keys[c.CapabilityKey] = true
			}
			out.Comprehension = append(out.Comprehension, liveComprehensionCapture{
				Project:        m.Project,
				Family:         family,
				RunKey:         runKey,
				CapabilityKeys: keys,
				Capabilities:   payload.Capabilities,
			})
		case isTesting:
			var payload testingStructuredOutput
			if err := json.Unmarshal(structuredOutput, &payload); err != nil {
				return fmt.Errorf("parsing testing structured_output in %s: %w", msgPath, err)
			}
			out.Testing = append(out.Testing, liveTestingRun{
				Project:          m.Project,
				Family:           family,
				RunKey:           runKey,
				CostUsd:          m.CostUsd,
				DimensionResults: payload.DimensionResults,
				Findings:         payload.Findings,
			})
		}
		return nil
	})
	if err != nil {
		return liveCaptures{}, err
	}
	return out, nil
}

// lastResultStructuredOutput scans an SDKMessage ndjson stream for the last
// line whose type is "result" and whose structured_output is present and
// non-null, returning its raw JSON. Runner output crosses the boundary only
// through outputFormat: json_schema (docs/CONVENTIONS.md hard invariant 2),
// so a result message's structured_output is the one place a phase's real
// answer lives — this never parses prose out of an assistant message.
// Missing messages.ndjson is not an error: it just means this fixture has
// nothing usable, the same as any other under-populated live fixture.
func lastResultStructuredOutput(path string) (json.RawMessage, bool, error) {
	// #nosec G304 -- path is this repo's own fixture tree, joined from a
	// WalkDir-discovered directory, never attacker-controlled input.
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	defer func() { _ = f.Close() }()

	var last json.RawMessage
	found := false
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var msg struct {
			Type             string          `json:"type"`
			StructuredOutput json.RawMessage `json:"structured_output"`
		}
		// A line that isn't a valid {"type": ...} object (or isn't a
		// "result" message) simply isn't a candidate — this is a scan over
		// a heterogeneous SDKMessage stream, not a strict-schema parse.
		if jsonErr := json.Unmarshal(line, &msg); jsonErr != nil {
			continue
		}
		if msg.Type == "result" && len(msg.StructuredOutput) > 0 && string(msg.StructuredOutput) != "null" {
			last = msg.StructuredOutput
			found = true
		}
	}
	if scanErr := scanner.Err(); scanErr != nil {
		return nil, false, scanErr
	}
	return last, found, nil
}

// classifyStructuredOutput distinguishes a comprehension-phase payload (has
// a top-level "capabilities" key — the Capability Map shape) from a
// testing-phase payload (has a top-level "findings" key), by shape rather
// than by fixture path — see this file's package doc. A payload matching
// neither shape is simply not usable for any gate and is dropped by the
// caller.
func classifyStructuredOutput(raw json.RawMessage) (isComprehension, isTesting bool) {
	var generic map[string]json.RawMessage
	if err := json.Unmarshal(raw, &generic); err != nil {
		return false, false
	}
	_, isComprehension = generic["capabilities"]
	_, isTesting = generic["findings"]
	return isComprehension, isTesting
}

// archetypeRecall is one reference archetype's NFR-15 measurement: whether a
// live comprehension capture exists for it at all (Computed), and if so, the
// mapped/misses counts and percentage RecallPercent computed from them.
// Mapped/Misses count a ground-truth capability once it (or any of its
// aliases — see identity.go's capabilityIsMapped) appears anywhere in the
// live union; MissingCapabilityKeys names, individually, every capability
// that still doesn't (never just a count — see docs/m0-gates.md's "What the
// first published numbers got wrong").
type archetypeRecall struct {
	Archetype             string
	Computed              bool
	Mapped                int
	Misses                int
	Percent               float64
	MissingCapabilityKeys []string
	Rows                  []capabilityIdentityRow
	// PerCapture is the same recall computed against each live capture on
	// its own, in corpus order. Percent above is recall against the UNION of
	// every capture, which is the number NFR-15's row publishes and is not
	// the number a customer gets: a customer gets one run. On this corpus the
	// union reports 100% while individual captures range from 50%, because a
	// capability any one capture missed was found by some other capture.
	// Carried so gates.go can publish the spread beside the union rather than
	// letting the union stand in for it.
	PerCapture []captureRecall
}

// captureRecall is one live comprehension capture's own recall against the
// full ground-truth surface — what that single run would have scored.
//
// Label is the capture's repo-relative name ("target-web", "target-web/run-3"),
// not liveComprehensionCapture.RunKey. RunKey is an absolute filesystem path:
// correct as an internal pairing key, and unusable in docs/m0-gates.md, which
// is committed and must read the same on every machine.
type captureRecall struct {
	Label      string
	Enumerated int
	Mapped     int
	Percent    float64
}

// captureLabelFor renders a capture's repo-relative name from its fixture
// family and its absolute RunKey directory. A repeat run's directory is
// "run-N" and becomes "<family>/run-N"; the first run's directory is the
// family directory itself and stays "<family>".
func captureLabelFor(family, runKey string) string {
	if base := filepath.Base(runKey); base != family && strings.HasPrefix(base, "run-") {
		return family + "/" + base
	}
	return family
}

// computeRecallByArchetype computes archetypeRecall for every reference
// archetype, in referenceArchetypes order. An archetype with no live
// comprehension capture is left Computed=false — its recall is not zero, it
// is unknown, and the caller must render it as such (unmeasuredValue), never
// as 0%. Matching is alias-aware (identity.go's matchGroundTruth): a
// ground-truth capability is mapped when the live union recorded its
// capability_key OR any of its samples/ground-truth/<archetype>.json
// "aliases" entries, verbatim — never by lowercasing, substring, or fuzzy
// comparison — and each recorded key is claimed by at most one capability, so
// one discovery can never be counted as two.
func computeRecallByArchetype(repoRoot string, live liveCaptures) ([]archetypeRecall, error) {
	recordedByProject := make(map[string]map[string]bool, len(live.Comprehension))
	capturesByProject := make(map[string][]liveComprehensionCapture, len(live.Comprehension))
	for _, c := range live.Comprehension {
		keys := recordedByProject[c.Project]
		if keys == nil {
			keys = make(map[string]bool, len(c.CapabilityKeys))
			recordedByProject[c.Project] = keys
		}
		for k := range c.CapabilityKeys {
			keys[k] = true
		}
		capturesByProject[c.Project] = append(capturesByProject[c.Project], c)
	}

	results := make([]archetypeRecall, 0, len(referenceArchetypes))
	for _, archetype := range referenceArchetypes {
		recorded, ok := recordedByProject["samples/"+archetype]
		if !ok {
			results = append(results, archetypeRecall{Archetype: archetype})
			continue
		}

		gtCaps, err := loadGroundTruthCapabilities(repoRoot, archetype)
		if err != nil {
			return nil, err
		}
		rows := matchGroundTruth(recorded, gtCaps)
		mapped, misses := 0, 0
		var missingKeys []string
		for _, row := range rows {
			if row.MatchedBy != "" {
				mapped++
				continue
			}
			misses++
			missingKeys = append(missingKeys, row.CapabilityKey)
		}
		var perCapture []captureRecall
		for _, c := range capturesByProject["samples/"+archetype] {
			hit := 0
			for _, row := range matchGroundTruth(c.CapabilityKeys, gtCaps) {
				if row.MatchedBy != "" {
					hit++
				}
			}
			perCapture = append(perCapture, captureRecall{
				Label:      captureLabelFor(c.Family, c.RunKey),
				Enumerated: len(c.CapabilityKeys),
				Mapped:     hit,
				Percent:    scoring.RecallPercent(hit, len(gtCaps)-hit),
			})
		}

		results = append(results, archetypeRecall{
			Archetype:             archetype,
			Computed:              true,
			Mapped:                mapped,
			Misses:                misses,
			Percent:               scoring.RecallPercent(mapped, misses),
			MissingCapabilityKeys: missingKeys,
			Rows:                  rows,
			PerCapture:            perCapture,
		})
	}
	return results, nil
}

// pairedTestingRun is one live testing-phase repeat run matched with its
// OWN live comprehension capture's Capability Map — never ground truth.
// Ground truth (samples/ground-truth/<archetype>.json) is the
// independently-authored reference surface NFR-15's recall is measured
// against; it is not, and must never be used as, an allowlist of the
// capabilities a live run is permitted to have discovered. A live model run
// can correctly discover a real capability ground truth doesn't list (this
// repository's target-web corpus did: "api:dev:outbox", a dev-only email
// outbox route ground truth's author simply didn't know about) — scoring
// that run against ground truth's capability set then makes
// scoring.Score's own input validation correctly reject it as "a dimension
// result references an unknown capability_key", which is not a bug in
// scoring.Score, it is scoring.Score correctly catching an internally
// inconsistent Input. The fix is this type: score the run against the
// capability map it actually produced.
type pairedTestingRun struct {
	RunKey           string
	CostUsd          float64
	DimensionResults []models.DimensionResult
	Findings         []models.Finding
	Capabilities     []models.Capability
}

// pairTestingRuns matches every live testing-phase fixture belonging to the
// archetype's own fixture family with the live comprehension capture sharing
// its RunKey (see runKeyFor) — the two phases of the same repeat run. A
// testing run with no same-RunKey comprehension capture is dropped, not
// scored against ground truth or any other run's map: without its own
// capability map there is nothing honest to score it against, and silently
// substituting one is exactly the bug this function exists to rule out.
//
// Family, not just Project: a fixture recorded against the same target under
// a different id is a different recording, not a repeat run of this one — see
// fixtureFamilyFor for what folding the two together did to NFR-9.
func pairTestingRuns(live liveCaptures, family, archetype string) []pairedTestingRun {
	project := "samples/" + archetype
	capsByRunKey := make(map[string][]models.Capability, len(live.Comprehension))
	for _, c := range live.Comprehension {
		if c.Project == project && c.Family == family {
			capsByRunKey[c.RunKey] = c.Capabilities
		}
	}

	out := make([]pairedTestingRun, 0, len(live.Testing))
	for _, r := range live.Testing {
		if r.Project != project || r.Family != family {
			continue
		}
		caps, ok := capsByRunKey[r.RunKey]
		if !ok {
			continue
		}
		out = append(out, pairedTestingRun{
			RunKey:           r.RunKey,
			CostUsd:          r.CostUsd,
			DimensionResults: r.DimensionResults,
			Findings:         r.Findings,
			Capabilities:     caps,
		})
	}
	return out
}

// liveTestingCountForArchetype counts every live testing-phase fixture
// recorded against "samples/"+archetype, regardless of whether it could be
// paired with its own comprehension capture — informational only, so the
// doc can distinguish "5 live testing fixtures, all 5 paired" from a future
// "5 live testing fixtures, only 3 paired" without that gap ever silently
// shrinking N with no explanation.
func liveTestingCountForFamily(live liveCaptures, family, archetype string) int {
	project := "samples/" + archetype
	n := 0
	for _, r := range live.Testing {
		if r.Project == project && r.Family == family {
			n++
		}
	}
	return n
}

// otherLiveFamilies counts the live testing-phase captures recorded against
// this archetype's target under a *different* fixture id, in fixture-id
// order.
//
// Reported rather than merely excluded. A capture that exists, cost real
// money, and is deliberately kept out of a gate's arithmetic has to be
// visible in the same document as the gate — otherwise the exclusion is
// indistinguishable from the capture never having been recorded, which is
// the failure mode where a corpus quietly shrinks and every number still
// looks clean.
func otherLiveFamilies(live liveCaptures, archetype string) []familyCaptureCount {
	project := "samples/" + archetype
	counts := make(map[string]int)
	for _, r := range live.Testing {
		if r.Project == project && !isMeasuredFamily(r.Family) {
			counts[r.Family]++
		}
	}
	families := make([]string, 0, len(counts))
	for family := range counts {
		families = append(families, family)
	}
	sort.Strings(families)

	out := make([]familyCaptureCount, 0, len(families))
	for _, family := range families {
		out = append(out, familyCaptureCount{Family: family, Count: counts[family]})
	}
	return out
}

// familyCaptureCount is one excluded fixture family and how many live
// testing-phase captures it holds — see otherLiveFamilies.
type familyCaptureCount struct {
	Family string
	Count  int
}

// repeatRunGroup is one reference archetype's set of paired live repeat
// runs selected to measure NFR-9/NFR-14/NFR-16 — "N≥5 repeat runs, same
// commit" read literally as "N≥5 live testing fixtures, each paired with
// its own live comprehension capture, recorded against the same project".
type repeatRunGroup struct {
	// Family is the fixture id its runs sit under, and the identity this
	// group is reported by. Archetype is the ground truth they score
	// against — the two differ for a re-recorded corpus generation
	// (measuredFamilies).
	Family    string
	Archetype string
	Runs      []pairedTestingRun
}

// selectRepeatRunGroups returns one repeatRunGroup for every measured
// fixture family (in measuredFamilies order) that has at least minRepeatRuns
// paired live repeat runs — every qualifying archetype, not just the first,
// because this repository's live capture task measured N≥5 against all
// three (docs/m0-capture-log.md) and each earns its own NFR-9/NFR-14/NFR-16
// figures, reported per archetype the same way NFR-15 already is. An
// archetype short of minRepeatRuns paired runs is simply absent from the
// returned slice — BuildGatesReport renders that shortfall as UNMEASURED
// with the actual paired count, not a number computed from too few runs to
// mean what "reproducibility" claims.
func selectRepeatRunGroups(live liveCaptures) []repeatRunGroup {
	groups := make([]repeatRunGroup, 0, len(measuredFamilies))
	for _, m := range measuredFamilies {
		runs := pairTestingRuns(live, m.Family, m.Archetype)
		if len(runs) >= minRepeatRuns {
			groups = append(groups, repeatRunGroup{Family: m.Family, Archetype: m.Archetype, Runs: runs})
		}
	}
	return groups
}

// archetypeReproDetail is NFR-9/NFR-14/NFR-16's per-archetype detail for one
// reference archetype: how many live testing fixtures exist for it at all,
// how many of those could actually be paired with their own live
// comprehension capture (see pairTestingRuns), and — once PairedCount
// reaches minRepeatRuns — the computed reproducibilityResult itself.
// GroundTruthCapabilityCount feeds formatNFR16Cell's representativeness
// caveat regardless of whether Computed is true, so the doc can name the
// corpus size even for an archetype whose reproducibility gates are still
// unmeasured.
type archetypeReproDetail struct {
	Archetype                  string
	LiveTestingCount           int
	PairedCount                int
	GroundTruthCapabilityCount int
	// PlantedDefectCount is how many defects samples/ground-truth/
	// <archetype>.json plants — the denominator NFR-14's note reads
	// Result.PlantedDefectsFoundByRun against.
	PlantedDefectCount int
	Computed           bool
	Result             reproducibilityResult
	// OtherFamilies is every live testing capture recorded against this
	// archetype's target under a different fixture id — excluded from the
	// figures above and named anyway (see otherLiveFamilies).
	OtherFamilies []familyCaptureCount
}

// pricingFile is runner/fixtures/pricing.json's shape — see this file's
// package doc for why NFR-16's percent-of-list-price figure depends on it
// existing at all. Provisional marks a price that is a stand-in set ahead
// of OQ-1's real pricing decision (docs/PRD.md's decisions table) — when
// true, every NFR-16 figure computed from it must say so inline, not in a
// footnote a reader can miss (see formatNFR16Cell).
type pricingFile struct {
	StandardScopeListPriceUsd float64 `json:"standard_scope_list_price_usd"`
	Provisional               bool    `json:"provisional"`
}

// loadPricing reads runner/fixtures/pricing.json. Its absence is not an
// error — ok is simply false, and the caller must render NFR-16 as
// unmeasuredValue rather than compute a percentage of a price that was
// never supplied.
func loadPricing(repoRoot string) (p pricingFile, ok bool, err error) {
	path := filepath.Join(repoRoot, "runner", "fixtures", "pricing.json")
	raw, readErr := os.ReadFile(path) // #nosec G304 -- fixed, repo-relative path
	if readErr != nil {
		if errors.Is(readErr, os.ErrNotExist) {
			return pricingFile{}, false, nil
		}
		return pricingFile{}, false, fmt.Errorf("reading %s: %w", path, readErr)
	}
	if unmarshalErr := json.Unmarshal(raw, &p); unmarshalErr != nil {
		return pricingFile{}, false, fmt.Errorf("parsing %s: %w", path, unmarshalErr)
	}
	if p.StandardScopeListPriceUsd <= 0 {
		return pricingFile{}, false, nil
	}
	return p, true, nil
}

// findingFingerprint mirrors internal/repository.Fingerprint's algorithm
// exactly (stable identity hash of capability, dimension, defect shape and
// location — never a runner-assigned id). It is duplicated here, deliberately
// small and dependency-free, rather than importing internal/repository (and
// with it internal/db's DynamoDB client) into this fully-offline command —
// see no_live_capture_test.go's forbidden-imports guarantee for why this
// package keeps its dependency footprint minimal.
// unattributedSurface labels a finding whose capability_key resolved to no
// capability in the run's own map. Named rather than left as the empty string
// so it could only ever read as a row in the published table, never as a blank
// one — the reader has to be able to tell "no surface" from "a surface with no
// name".
const unattributedSurface = "(unattributed)"

func findingFingerprint(f models.Finding) string {
	h := sha256.New()
	for _, part := range []string{f.CapabilityKey, string(f.Dimension), f.FindingType, string(f.Location.Kind), f.Location.Value} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:24]
}

// reproducibilityResult is the full NFR-9/NFR-14/NFR-16 measurement for one
// repeatRunGroup.
type reproducibilityResult struct {
	Computed bool

	// SpreadByStrategy is NFR-9, computed independently under every
	// registered scoring strategy — see this file's package doc and
	// gates.go's Text() for why: ProductScore is a function of which
	// Strategy scored it, so "the" spread is only meaningful per strategy.
	SpreadByStrategy map[scoring.StrategyID]float64

	// JaccardRaw and JaccardNormalized are both NFR-14, published side by
	// side per task (b) rather than the single number this repository
	// published before: JaccardRaw is the mean pairwise Jaccard of
	// findingFingerprint's raw fingerprints (capability_key exactly as each
	// run recorded it, dimension, finding_type, location.kind,
	// location.value — same algorithm as internal/repository.Fingerprint,
	// unchanged by this task). JaccardNormalized is the same formula
	// (scoring.MeanPairwiseJaccard is identity-agnostic — it just compares
	// string sets) over normalizedFindingFingerprint's fingerprints instead:
	// each finding's capability_key resolved to its ground-truth identity
	// and its location stripped of a ":<line>" suffix/trailing
	// parenthetical (identity.go). Unlike ProductScore, neither depends on
	// which scoring Strategy scored the run, so each is a single value, not
	// one per strategy.
	JaccardRaw        float64
	JaccardNormalized float64

	// JaccardNormalizedPrevious is JaccardNormalized computed under the
	// resolution scheme this repository published before #218 — exact
	// (capability, finding_type) match against ground truth's committed alias
	// table, a table populated from the very runs being scored. It is
	// published beside the new figure, not instead of it, because #218 asked
	// for exactly that: a change to what a gate MEANS must be visible in the
	// document rather than arriving as a number that silently moved.
	//
	// Both are computed from the same committed corpus in the same pass, so
	// the pair is a controlled comparison of the two schemes and of nothing
	// else. Retire this once one corpus generation has been published under
	// both.
	JaccardNormalizedPrevious float64

	// JaccardNormalizedBySurface is #259: the same normalized figure computed
	// per surface, plus the denominator each ratio rests on. The overall number
	// is an average over every surface a run touched, and averages hide exactly
	// what this measurement exists to catch — a product with a stable web
	// surface and an unstable one elsewhere reports a healthy overall Jaccard
	// while the instability is real, concentrated, and invisible.
	//
	// Split on the normalized figure only, deliberately. The raw one is
	// identity-sensitive and already near zero corpus-wide (0.00–0.03), so
	// splitting it would publish six ways of saying "the capability_key moved"
	// and nothing about stability. ADR 0021 is why the normalized figure is the
	// one NFR-14 is read against.
	//
	// The surface comes from the run's OWN capability map, not from ground
	// truth: this is a measurement of what the runner did, and a finding whose
	// capability_key matches nothing the run mapped is reported under
	// unattributedSurface rather than dropped or assigned to a real surface.
	JaccardNormalizedBySurface []scoring.SurfaceStability

	// PlantedDefectsFoundByRun is how many DISTINCT planted defects each
	// repeat run resolved to, in run order. It exists to keep NFR-14's note
	// honest about which of the two things a low figure means. A run set that
	// finds the same defects every time and only names them differently shows
	// a flat sequence here while JaccardNormalized is low — a measurement
	// problem. A sequence that moves (this corpus's target-web goes 4/7/5/6/7
	// against 7 planted defects) is the runner genuinely finding a different
	// set each time, which the note must not let the number hide.
	//
	// This comment used to add that such a sequence is something "no identity
	// scheme can normalize away", and the note rendered from it said so to
	// readers. #218 disproved that: target-cli-post-rule's 1/2/0/1/0 was the
	// resolution scheme, not the runner, and reads 4/4/4/4/4 once a finding is
	// resolved by the capability it names. A sequence here is evidence about
	// the product only once the scheme producing it has been checked, which is
	// what PlantedDefectsFoundByRunPrevious is for.
	PlantedDefectsFoundByRun []int

	// PlantedDefectsFoundByRunPrevious is PlantedDefectsFoundByRun under the
	// pre-#218 scheme. It is the more important half of the side-by-side: the
	// Jaccard figures move by tenths, but this sequence is where the alias
	// table's collapse is legible. target-cli-post-rule reads 1/2/0/1/0 here
	// and 4/4/4/4/4 beside it — and the note this document used to publish
	// told a reader that the first sequence was the runner detecting a
	// different set of defects each time, which it was not. Under the second
	// the note does not fire at all, because there is no spread to report.
	PlantedDefectsFoundByRunPrevious []int

	MedianCostUsd float64
}

// computeReproducibility scores every run in group under every registered
// strategy — each run against its OWN paired comprehension capability map
// (pairedTestingRun.Capabilities), never ground truth — and computes NFR-9's
// spread per strategy and NFR-14's mean pairwise Jaccard (both raw and
// identity-normalized — see reproducibilityResult) over the runs'
// finding-fingerprint sets. resolver (identity.go's buildIdentityResolver,
// built from this archetype's own samples/ground-truth/<archetype>.json
// capability_key/aliases) is only ever used for the normalized figure — the
// raw one is untouched by this task, on purpose (constraint (c): this task
// never changes what findingFingerprint/internal/repository.Fingerprint
// measure). NFR-16's percent-of-list-price figure is left to the caller
// (BuildGatesReport/formatNFR16Cell): it needs pricing.json's Provisional
// flag and the archetype's ground-truth capability count for the
// representativeness caveat, neither of which this purely-per-run
// computation needs to know about.
func computeReproducibility(group repeatRunGroup, resolver map[string]string, defects *defectResolver, aliasOnly map[defectIdentity]string) (reproducibilityResult, error) {
	spreadByStrategy := make(map[scoring.StrategyID]float64, len(scoring.RegisteredStrategyIDs()))
	for _, strategyID := range scoring.RegisteredStrategyIDs() {
		scores := make([]float64, 0, len(group.Runs))
		for i, run := range group.Runs {
			report, scoreErr := scoring.Score(scoring.Input{
				Capabilities:     run.Capabilities,
				DimensionResults: run.DimensionResults,
				Findings:         run.Findings,
				Strategy:         strategyID,
			})
			if scoreErr != nil {
				return reproducibilityResult{}, fmt.Errorf("scoring %s repeat run %d (%s) under %s: %w", group.Archetype, i, run.RunKey, strategyID, scoreErr)
			}
			// A run that measured nothing has no score, and folding its absence
			// in as 0.0 would report a ~100-point NFR-9 spread caused entirely
			// by the placeholder. Omitted from the spread instead; if that
			// leaves fewer than the two runs a spread needs, ScoreSpread's own
			// zero-length handling applies and the gate reads as unmeasured
			// rather than as a perfect or catastrophic result.
			if report.ProductScore == nil {
				continue
			}
			scores = append(scores, *report.ProductScore)
		}
		spreadByStrategy[strategyID] = scoring.ScoreSpread(scores)
	}

	costs := make([]float64, len(group.Runs))
	findingSetsRaw := make([][]string, len(group.Runs))
	findingSetsNormalized := make([][]string, len(group.Runs))
	findingSetsPrevious := make([][]string, len(group.Runs))
	findingSetsBySurface := make([]map[string][]string, len(group.Runs))
	plantedFound := make([]int, len(group.Runs))
	plantedFoundPrevious := make([]int, len(group.Runs))
	for i, run := range group.Runs {
		costs[i] = run.CostUsd
		// Seeded from the capability map, so a surface the run had in scope and
		// found nothing on is present with an empty set — which is a real
		// agreement — while a surface it never reached is absent, which is not.
		// MeanPairwiseJaccardBySurface turns entirely on that distinction.
		surfaceOf := make(map[string]string, len(run.Capabilities))
		bySurface := make(map[string][]string, 4)
		for _, c := range run.Capabilities {
			surfaceOf[c.CapabilityKey] = string(c.Surface)
			if _, seeded := bySurface[string(c.Surface)]; !seeded {
				bySurface[string(c.Surface)] = []string{}
			}
		}
		fpsRaw := make([]string, 0, len(run.Findings))
		fpsNormalized := make([]string, 0, len(run.Findings))
		fpsPrevious := make([]string, 0, len(run.Findings))
		// Distinct, not a running tally: two findings resolving to one
		// planted defect are one defect found, which is the same thing the
		// Jaccard sets count.
		planted := make(map[string]bool, len(run.Findings))
		plantedPrevious := make(map[string]bool, len(run.Findings))
		// Resolved for the run as a whole, not per finding: each planted defect
		// is claimed by at most one finding. See identity.go's resolveRunDefects.
		assigned := resolveRunDefects(defects, resolver, run.Findings)
		for fi, f := range run.Findings {
			fpsRaw = append(fpsRaw, findingFingerprint(f))
			normalized := normalizedFindingFingerprint(resolver, assigned[fi], f)
			fpsNormalized = append(fpsNormalized, normalized)
			fpsPrevious = append(fpsPrevious, aliasOnlyFindingFingerprint(resolver, aliasOnly, f))
			// Every finding here is attributable, because scoring.Score above
			// rejects a run whose finding names a capability its own map does
			// not contain — so computeReproducibility has already returned an
			// error by this point. This branch is the guard for the day that
			// stops being true: without it an unattributable finding would land
			// under the empty-string surface and publish as a blank row, which
			// is worse than either dropping it or naming it. The coupling is
			// pinned by TestComputeReproducibility_ScoringRejectsAnUnattributableFinding.
			surface, mapped := surfaceOf[f.CapabilityKey]
			if !mapped {
				surface = unattributedSurface
			}
			bySurface[surface] = append(bySurface[surface], normalized)
			if assigned[fi] != "" {
				planted[assigned[fi]] = true
			}
			if key, ok := resolveDefectByAliasOnly(aliasOnly, resolveIdentity(resolver, f.CapabilityKey), f); ok {
				plantedPrevious[key] = true
			}
		}
		findingSetsRaw[i] = fpsRaw
		findingSetsNormalized[i] = fpsNormalized
		findingSetsPrevious[i] = fpsPrevious
		findingSetsBySurface[i] = bySurface
		plantedFound[i] = len(planted)
		plantedFoundPrevious[i] = len(plantedPrevious)
	}

	return reproducibilityResult{
		Computed:                         true,
		SpreadByStrategy:                 spreadByStrategy,
		JaccardRaw:                       scoring.MeanPairwiseJaccard(findingSetsRaw),
		JaccardNormalized:                scoring.MeanPairwiseJaccard(findingSetsNormalized),
		JaccardNormalizedPrevious:        scoring.MeanPairwiseJaccard(findingSetsPrevious),
		JaccardNormalizedBySurface:       scoring.MeanPairwiseJaccardBySurface(findingSetsBySurface),
		PlantedDefectsFoundByRun:         plantedFound,
		PlantedDefectsFoundByRunPrevious: plantedFoundPrevious,
		MedianCostUsd:                    scoring.MedianCostUsd(costs),
	}, nil
}

// formatNFR16Cell renders one archetype's NFR-16 figure: percentage
// immediately followed, in the same cell, by the corpus-size caveat and (if
// the price is provisional) the provisional-price qualifier — never a bare
// percentage (this task's acceptance criteria; docs/PRD.md §11 line 650
// scopes NFR-16 to a 30+ capability repo, and this corpus's archetypes are
// all well under that). groundTruthCapabilityCount is the archetype's own
// samples/ground-truth/<archetype>.json capability count — the
// independently-authored reference-corpus size PRD §13/§11 actually means
// by "capability repo", not the live run's own (possibly-incomplete)
// discovered count.
func formatNFR16Cell(archetype string, runCount, groundTruthCapabilityCount int, medianCostUsd float64, pricing pricingFile) string {
	percent := scoring.CostPercentOfListPrice(medianCostUsd, pricing.StandardScopeListPriceUsd)

	priceDesc := fmt.Sprintf("$%.2f list price", pricing.StandardScopeListPriceUsd)
	if pricing.Provisional {
		priceDesc = fmt.Sprintf("provisional $%.2f list price — PROVISIONAL LIST PRICE", pricing.StandardScopeListPriceUsd)
	}

	clause := ""
	if caveat, applies := scoring.NFR16RepresentativenessCaveat(groundTruthCapabilityCount); applies {
		clause = ", and " + caveat
	}

	return fmt.Sprintf("%s (N=%d): %.2f%% of %s%s (median $%.2f/run)", archetype, runCount, percent, priceDesc, clause, medianCostUsd)
}

// formatStrategySpread renders NFR-9's per-strategy values (acceptance
// criterion 5: strategy-dependent gates are reported per scoring strategy)
// as a single table cell, in scoring.RegisteredStrategyIDs' fixed order so
// output is deterministic.
func formatStrategySpread(spread map[scoring.StrategyID]float64) string {
	parts := make([]string, 0, len(scoring.RegisteredStrategyIDs()))
	for _, id := range scoring.RegisteredStrategyIDs() {
		parts = append(parts, fmt.Sprintf("%s: %.2f", id, spread[id]))
	}
	return strings.Join(parts, " · ")
}

// formatNFR9Cell renders one archetype's NFR-9 figure — its own repeat-run
// count plus formatStrategySpread's per-strategy breakdown — so a NFR-9
// value spanning more than one qualifying archetype still names, for every
// number in the cell, which archetype and how many repeat runs it came
// from.
func formatNFR9Cell(archetype string, runCount int, spread map[scoring.StrategyID]float64) string {
	return fmt.Sprintf("%s (N=%d): %s", archetype, runCount, formatStrategySpread(spread))
}

// formatNFR14Cell renders one archetype's NFR-14 figure as two explicitly
// labelled numbers (task (b)/(d): NFR-14 publishes both ways per archetype,
// never the single number this repository published before) — "normalized"
// first (identity.go's normalizedFindingFingerprint: ground-truth-resolved
// capability identity + dimension + line/parenthetical-stripped location)
// and "raw (identity-sensitive)" second (findingFingerprint, unchanged,
// exact-string capability_key/location.value).
func formatNFR14Cell(archetype string, runCount int, jaccardNormalized, jaccardRaw float64) string {
	return fmt.Sprintf("%s (N=%d): normalized: %.2f · raw (identity-sensitive): %.2f", archetype, runCount, jaccardNormalized, jaccardRaw)
}

// formatNFR15Cell renders one archetype's NFR-15 (alias-matched recall)
// figure as its own Gates-table cell — task (d)/acceptance criterion 5: the
// Gates table's NFR-15 row reports alias-matched recall per archetype, the
// same per-archetype-cell shape formatNFR9Cell/formatNFR14Cell/
// formatNFR16Cell already use, rather than a single corpus-wide percentage.
func formatNFR15Cell(archetype string, mapped, misses int, percent float64) string {
	return fmt.Sprintf("%s (N=%d): %.2f%% (%d/%d mapped)", archetype, mapped+misses, percent, mapped, mapped+misses)
}

// joinArchetypeCells joins one gate's per-archetype cell strings (each
// already self-describing: archetype name, N, and the figure) into the
// single Value-column cell every gate in the Gates table gets — semicolon-
// separated so per-strategy " · " separators inside each archetype's own
// substring stay unambiguous.
func joinArchetypeCells(cells []string) string {
	return strings.Join(cells, "; ")
}
