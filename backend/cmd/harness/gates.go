package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// unmeasuredValue is the one and only value this command ever prints or
// writes for a gate it has not measured. It is never replaced with a
// number, a PASS marker, or a FAIL marker anywhere in this package — see
// this task's acceptance criteria and gatesUnmeasuredReason below.
const unmeasuredValue = "UNMEASURED"

// gatesUnmeasuredReason is quoted verbatim in docs/m0-gates.md and in this
// command's stdout output. Do not reword it — it is asserted verbatim by
// gates_test.go and by this task's acceptance criteria.
const gatesUnmeasuredReason = `no live SDK capture was performed; every committed fixture is capture:"synthetic" and computing these gates over synthetic fixtures is circular.`

// gateDefinition is the fixed, PRD-sourced identity of one M0 gate. Value
// is never part of this table — it is computed (today: always
// unmeasuredValue) separately, so the requirement/target text can never
// accidentally be mistaken for a result.
type gateDefinition struct {
	ID          string
	Requirement string
	Target      string
}

// recallTargetPercent is NFR-15's own target, restated as a number so the
// per-capture table can mark a capture that falls under it. It must stay in
// step with the "≥85%" string in gateDefinitions below; both come from
// docs/PRD.md §11.
const recallTargetPercent = 85.0

// gateDefinitions is fixed by docs/PRD.md §11 (NFR-9, NFR-14, NFR-15,
// NFR-16) — this is not this command's list to edit without a PRD change.
var gateDefinitions = []gateDefinition{
	{
		ID:          "NFR-15",
		Requirement: "Comprehension recall (mapped capabilities ÷ independently-discovered surface, on the reference corpus)",
		Target:      "≥85%",
	},
	{
		ID:          "NFR-9",
		Requirement: "Score reproducibility (N≥5 repeat runs, same commit, Product Score spread max−min)",
		Target:      "≤5 points",
	},
	{
		ID:          "NFR-14",
		Requirement: "Finding-set stability (Jaccard similarity of finding fingerprints, N≥5 repeat runs)",
		Target:      "≥0.8",
	},
	{
		ID:          "NFR-16",
		Requirement: "Cost per Standard-scope run, on a representative (30+ capability) repo",
		Target:      "≤10% of list price",
	},
}

// GatesReport is the fully-rendered result of one `gates` invocation:
// what's in the fixture corpus today, and the value — a real computed
// number wherever enough capture:"live" data exists, unmeasuredValue
// everywhere else — of each of the four M0 gates. Text() is the single
// source of truth for both docs/m0-gates.md and stdout — see runGates in
// main.go — so the file and the CLI output can never say different things.
type GatesReport struct {
	corpus corpusStatus
	values map[string]string // gateDefinition.ID -> value; unmeasuredValue unless gate_compute.go computed a number

	// archetypeRecall is NFR-15's per-archetype detail (gate_compute.go):
	// always len(referenceArchetypes) long, same order as corpus.ByArchetype,
	// so Text() can zip the two into one table. A gate can print a
	// per-archetype number here even while values["NFR-15"] (the
	// corpus-level figure) stays unmeasuredValue — see BuildGatesReport.
	archetypeRecall []archetypeRecall

	// archetypeRepro is NFR-9/NFR-14/NFR-16's per-archetype detail: one
	// entry per reference archetype, in referenceArchetypes order, exactly
	// like archetypeRecall — every gate this report can compute at all
	// reports per-archetype detail the same way, not just NFR-15.
	archetypeRepro []archetypeReproDetail

	// anyLiveFixture is true the moment any fixture anywhere in the corpus
	// carries capture:"live", regardless of whether that fixture was usable
	// for any gate. Text() uses it to choose between gatesUnmeasuredReason
	// (accurate only when the corpus is 100% synthetic) and a reason that
	// stays honest once a live fixture exists but still isn't enough for a
	// given gate.
	anyLiveFixture bool

	// corpusRecallComputed/corpusRecallMapped/corpusRecallMisses/
	// corpusRecallPercent are NFR-15's corpus-level total (every reference
	// archetype's Mapped/Misses summed) — informational only. The Gates
	// table's own NFR-15 row is per-archetype (values["NFR-15"], built from
	// formatNFR15Cell); this total is what the "Reference corpus" section
	// and "What the first published numbers got wrong" section reference
	// when comparing against the single 71.79% this repository published
	// before alias matching existed.
	corpusRecallComputed bool
	corpusRecallMapped   int
	corpusRecallMisses   int
	corpusRecallPercent  float64

	// webRunCapabilityCounts is how many capabilities each live target-web
	// comprehension capture reported, one entry per repeat run, sorted
	// ascending — feeds the NFR-9 note (acceptance criterion 7: NFR-9 stays
	// a measured gate, but the doc names how much of its target-web spread
	// traces to different runs enumerating a different number of
	// capabilities, not to the scoring arithmetic itself).
	webRunCapabilityCounts []webRunCapabilityCount

	// enumerationSpread is the NFR-9 note's target-web split, generalised to
	// every fixture family and every surface — SC-M08-b's oracle, "the count is
	// reported per surface", minus the mobile corpus it has no input for yet.
	enumerationSpread []familyEnumerationSpread
}

// familyEnumerationSpread is one fixture family's capability enumeration across
// its live comprehension captures, split by surface.
type familyEnumerationSpread struct {
	Family    string
	Captures  int
	BySurface []scoring.SurfaceEnumeration
}

// webRunCapabilityCount is one live target-web comprehension capture's
// enumeration, split by surface.
//
// The split is the whole point, and the total alone actively misleads. Read
// as totals the five captures look like a spread — 15/15/26/26/27, a range to
// be narrowed. Split by surface they are two clusters with nothing between
// them: the web count barely moves (11–13) while the api count is either 2 or
// 14–15, because a run either lists an HTTP endpoint sitting behind a web form
// as its own capability or treats it as that form's implementation detail. The
// two api capabilities that survive in the low runs are exactly the two with
// no web counterpart. See docs/adr/0032-a-capability-is-one-feature-on-one-surface.md.
type webRunCapabilityCount struct {
	Total int
	API   int
}

// BuildGatesReport scans the fixture corpus under repoRoot/runner/fixtures
// and decides each gate's value. It never computes a gate number from a
// fixture whose capture is "synthetic" — gate_compute.go's scanLiveCaptures
// never even opens one past meta.json. Where enough capture:"live" data
// exists, it calls internal/scoring/gates.go's formulas (via
// gate_compute.go) and reports a real number; everywhere else — which today
// means everywhere, since no fixture in this repository is capture:"live" —
// the gate stays unmeasuredValue.
func BuildGatesReport(repoRoot string) (GatesReport, error) {
	fixturesDir := filepath.Join(repoRoot, "runner", "fixtures")
	corpus, err := scanCorpus(fixturesDir)
	if err != nil {
		return GatesReport{}, fmt.Errorf("scanning fixture corpus: %w", err)
	}

	anyLiveFixture := false
	for _, f := range corpus.AllFixtures {
		if f.Capture == "live" {
			anyLiveFixture = true
			break
		}
	}

	live, err := scanLiveCaptures(fixturesDir)
	if err != nil {
		return GatesReport{}, fmt.Errorf("scanning live captures: %w", err)
	}

	archetypeRecall, err := computeRecallByArchetype(repoRoot, live)
	if err != nil {
		return GatesReport{}, fmt.Errorf("computing recall by archetype: %w", err)
	}

	values := make(map[string]string, len(gateDefinitions))
	for _, g := range gateDefinitions {
		values[g.ID] = unmeasuredValue
	}

	// NFR-15: recall is only ever printed once every reference archetype has
	// a computed per-archetype figure — a recall computed from fewer
	// archetypes does not generalise to the corpus (see Text()'s
	// archetype-coverage explanation, which states this to the reader too).
	// The Gates-table cell itself is per-archetype (formatNFR15Cell,
	// task (d)/acceptance criterion 5), not the single corpus-wide
	// percentage this repository published before — corpusRecallPercent
	// below is kept only for the informational corpus-level total the
	// "Reference corpus" section and "What the first published numbers got
	// wrong" section still report alongside it.
	allArchetypesComputed := len(archetypeRecall) == len(referenceArchetypes)
	mappedSum, missesSum := 0, 0
	var nfr15Cells []string
	for _, r := range archetypeRecall {
		if !r.Computed {
			allArchetypesComputed = false
			continue
		}
		mappedSum += r.Mapped
		missesSum += r.Misses
		nfr15Cells = append(nfr15Cells, formatNFR15Cell(r.Archetype, r.Mapped, r.Misses, r.Percent))
	}
	if allArchetypesComputed {
		values["NFR-15"] = joinArchetypeCells(nfr15Cells)
	}

	// Family-scoped for the same reason NFR-9 is (see fixtureFamilyFor): the
	// note this feeds says "the same product, read by the same model on the
	// same commit", and a capture from another fixture family is read by
	// another model. Including one turned the spread into 14/15/17/17/17/26,
	// where the 26 is a different runtime rather than the instability the
	// sentence is about.
	var webRunCapabilityCounts []webRunCapabilityCount
	for _, c := range live.Comprehension {
		if c.Project == "samples/target-web" && c.Family == "target-web" {
			apiCount := 0
			for _, cap := range c.Capabilities {
				if cap.Surface == models.SurfaceAPI {
					apiCount++
				}
			}
			webRunCapabilityCounts = append(webRunCapabilityCounts, webRunCapabilityCount{
				Total: len(c.Capabilities),
				API:   apiCount,
			})
		}
	}
	sort.Slice(webRunCapabilityCounts, func(i, j int) bool {
		if webRunCapabilityCounts[i].Total != webRunCapabilityCounts[j].Total {
			return webRunCapabilityCounts[i].Total < webRunCapabilityCounts[j].Total
		}
		return webRunCapabilityCounts[i].API < webRunCapabilityCounts[j].API
	})

	// The same split, for every fixture family rather than target-web alone.
	// The note above tells one archetype's story in prose; this measures all of
	// them, which is what turns "enumeration spread is a rule, not noise" from
	// an observation about one corpus into something a future archetype — a
	// mobile one, per SC-M08-b — is measured against on arrival.
	//
	// Family-scoped for the reason the note above gives: a capture from another
	// fixture family was read by another model, and folding it in measures the
	// runtime rather than the instability.
	enumerationByFamily := map[string][]map[string]int{}
	for _, c := range live.Comprehension {
		counts := map[string]int{}
		for _, capability := range c.Capabilities {
			counts[string(capability.Surface)]++
		}
		enumerationByFamily[c.Family] = append(enumerationByFamily[c.Family], counts)
	}
	enumerationSpread := make([]familyEnumerationSpread, 0, len(enumerationByFamily))
	for family, captures := range enumerationByFamily {
		enumerationSpread = append(enumerationSpread, familyEnumerationSpread{
			Family:    family,
			Captures:  len(captures),
			BySurface: scoring.EnumerationSpreadBySurface(captures),
		})
	}
	sort.Slice(enumerationSpread, func(i, j int) bool { return enumerationSpread[i].Family < enumerationSpread[j].Family })

	report := GatesReport{
		corpus:                 corpus,
		values:                 values,
		archetypeRecall:        archetypeRecall,
		anyLiveFixture:         anyLiveFixture,
		corpusRecallComputed:   allArchetypesComputed,
		corpusRecallMapped:     mappedSum,
		corpusRecallMisses:     missesSum,
		corpusRecallPercent:    scoring.RecallPercent(mappedSum, missesSum),
		webRunCapabilityCounts: webRunCapabilityCounts,
		enumerationSpread:      enumerationSpread,
	}

	// groundTruthCapabilityCountByArchetype reuses archetypeRecall's
	// mapped+misses (== len(ground truth capabilities)) instead of a second
	// samples/ground-truth/<archetype>.json read — that count is exactly
	// what formatNFR16Cell's representativeness caveat needs, whether or not
	// this archetype's reproducibility gates end up computed.
	groundTruthCapabilityCountByArchetype := make(map[string]int, len(archetypeRecall))
	// resolverByArchetype is task (b)'s identity resolver — capability_key
	// and every alias, both mapped to that capability's own canonical
	// capability_key — built once per archetype straight from
	// archetypeRecall[i].Rows (already loaded via loadGroundTruthCapabilities
	// above) rather than re-reading samples/ground-truth/<archetype>.json a
	// second time.
	resolverByArchetype := make(map[string]map[string]string, len(archetypeRecall))
	// defectResolverByArchetype resolves a finding to the planted defect it
	// describes, so five repeat runs that named one defect five different
	// ways in free-text finding_type count as one finding rather than five
	// — see docs/adr/0021-nfr14-measures-defect-identity.md. Unlike the
	// capability resolver this one cannot be built from archetypeRecall's
	// Rows (they carry capabilities only), so it re-reads the ground-truth
	// file; that is three small reads per report, not a hot path.
	defectResolverByArchetype := make(map[string]*defectResolver, len(archetypeRecall))
	// The pre-#218 table, rebuilt in full and carried alongside so NFR-14 can
	// publish both figures. See identity.go's buildAliasOnlyResolver.
	aliasOnlyResolverByArchetype := make(map[string]map[defectIdentity]string, len(archetypeRecall))
	plantedDefectCountByArchetype := make(map[string]int, len(archetypeRecall))
	for _, r := range archetypeRecall {
		if r.Computed {
			groundTruthCapabilityCountByArchetype[r.Archetype] = r.Mapped + r.Misses
			capabilityResolver := buildIdentityResolverFromRows(r.Rows)
			resolverByArchetype[r.Archetype] = capabilityResolver

			plantedDefects, defectsErr := loadGroundTruthPlantedDefects(repoRoot, r.Archetype)
			if defectsErr != nil {
				return GatesReport{}, fmt.Errorf("loading planted defects: %w", defectsErr)
			}
			plantedDefectCountByArchetype[r.Archetype] = len(plantedDefects)
			defectResolver, resolverErr := buildDefectResolver(capabilityResolver, plantedDefects)
			if resolverErr != nil {
				return GatesReport{}, fmt.Errorf("building %s defect resolver: %w", r.Archetype, resolverErr)
			}
			defectResolverByArchetype[r.Archetype] = defectResolver
			aliasOnlyResolverByArchetype[r.Archetype] = buildAliasOnlyResolver(capabilityResolver, plantedDefects)
		}
	}

	pricing, pricingOK, err := loadPricing(repoRoot)
	if err != nil {
		return GatesReport{}, fmt.Errorf("loading pricing: %w", err)
	}

	groups := selectRepeatRunGroups(live)
	computedByFamily := make(map[string]repeatRunGroup, len(groups))
	for _, g := range groups {
		computedByFamily[g.Family] = g
	}

	archetypeRepro := make([]archetypeReproDetail, 0, len(measuredFamilies))
	var nfr9Cells, nfr14Cells, nfr16Cells []string
	for _, m := range measuredFamilies {
		family, archetype := m.Family, m.Archetype
		detail := archetypeReproDetail{
			Archetype:                  family,
			LiveTestingCount:           liveTestingCountForFamily(live, family, archetype),
			PairedCount:                len(pairTestingRuns(live, family, archetype)),
			GroundTruthCapabilityCount: groundTruthCapabilityCountByArchetype[archetype],
			PlantedDefectCount:         plantedDefectCountByArchetype[archetype],
			OtherFamilies:              otherLiveFamilies(live, archetype),
		}

		if group, ok := computedByFamily[family]; ok {
			repro, reproErr := computeReproducibility(group, resolverByArchetype[archetype], defectResolverByArchetype[archetype], aliasOnlyResolverByArchetype[archetype])
			if reproErr != nil {
				return GatesReport{}, fmt.Errorf("computing reproducibility gates: %w", reproErr)
			}
			detail.Computed = true
			detail.Result = repro
			archetypeRepro = append(archetypeRepro, detail)

			// Labelled by family, not archetype: a re-recorded corpus
			// generation is a different set of runs and has to read as
			// one in the published table, not as a silent replacement
			// for the figures beside it.
			nfr9Cells = append(nfr9Cells, formatNFR9Cell(family, len(group.Runs), repro.SpreadByStrategy))
			nfr14Cells = append(nfr14Cells, formatNFR14Cell(family, len(group.Runs), repro.JaccardNormalized, repro.JaccardRaw))
			if pricingOK {
				nfr16Cells = append(nfr16Cells, formatNFR16Cell(family, len(group.Runs), detail.GroundTruthCapabilityCount, repro.MedianCostUsd, pricing))
			}
			continue
		}

		archetypeRepro = append(archetypeRepro, detail)
	}
	report.archetypeRepro = archetypeRepro

	if len(nfr9Cells) > 0 {
		values["NFR-9"] = joinArchetypeCells(nfr9Cells)
	}
	if len(nfr14Cells) > 0 {
		values["NFR-14"] = joinArchetypeCells(nfr14Cells)
	}
	if len(nfr16Cells) > 0 {
		values["NFR-16"] = joinArchetypeCells(nfr16Cells)
	}

	return report, nil
}

// captureSummary renders one clause per reference archetype naming how many
// live repeat runs its Gates-table numbers were computed from (acceptance
// criterion: the document states, per archetype, the number of live repeat
// runs the numbers were computed from) — PairedCount when it differs from
// LiveTestingCount, so a future partial-pairing failure shows up here
// instead of silently vanishing into one N.
func (r GatesReport) captureSummary() string {
	parts := make([]string, 0, len(r.archetypeRepro))
	for _, d := range r.archetypeRepro {
		switch {
		case d.LiveTestingCount == 0:
			parts = append(parts, fmt.Sprintf("%s: no live capture", d.Archetype))
		case d.PairedCount == d.LiveTestingCount:
			parts = append(parts, fmt.Sprintf("%s: %d live repeat runs", d.Archetype, d.PairedCount))
		default:
			parts = append(parts, fmt.Sprintf("%s: %d live testing-phase repeat runs (%d paired with their own comprehension capture)", d.Archetype, d.LiveTestingCount, d.PairedCount))
		}
		// Named here rather than left out, so a reader can see that live data
		// exists for this target which the gates above deliberately did not
		// use, and why. See otherLiveFamilies.
		for _, other := range d.OtherFamilies {
			noun, verb := "live captures", "are not repeat runs"
			if other.Count == 1 {
				noun, verb = "live capture", "is not a repeat run"
			}
			parts = append(parts, fmt.Sprintf(
				"fixture %s: %d %s against the same target, which %s of %s and so not folded into its NFR-9/NFR-14/NFR-16 figures",
				other.Family, other.Count, noun, verb, d.Archetype))
		}
	}
	return strings.Join(parts, "; ")
}

// archetypeRecallFor finds archetype's own archetypeRecall entry, or nil if
// this report never computed one for it (no live comprehension capture at
// all) — used by Text()'s "What the first published numbers got wrong"
// section to render target-web's ground-truth-key-vs-recorded-key table
// without assuming a fixed slice index.
func archetypeRecallFor(recalls []archetypeRecall, archetype string) *archetypeRecall {
	for i := range recalls {
		if recalls[i].Archetype == archetype {
			return &recalls[i]
		}
	}
	return nil
}

// AllMeasured reports whether every gate has a non-UNMEASURED value. It is
// always false today; --strict uses it to fail loudly instead of
// pretending offline UNMEASURED output is success.
func (r GatesReport) AllMeasured() bool {
	for _, g := range gateDefinitions {
		if r.values[g.ID] == unmeasuredValue {
			return false
		}
	}
	return true
}

// WriteDoc writes Text() to <repoRoot>/docs/m0-gates.md.
func (r GatesReport) WriteDoc(repoRoot string) error {
	path := filepath.Join(repoRoot, "docs", "m0-gates.md")
	// #nosec G306 -- docs/m0-gates.md is a checked-in Markdown report, not a
	// secret; 0644 matches every other generated doc in this repository.
	return os.WriteFile(path, []byte(r.Text()), 0o644)
}

// Text renders the full report — this is written verbatim to
// docs/m0-gates.md and printed verbatim to stdout (runGates in main.go), so
// there is exactly one place either can drift from the other: here.
func (r GatesReport) Text() string {
	var b strings.Builder

	b.WriteString("# M0 Gates — Reproducibility Harness\n\n")
	b.WriteString("Generated by `backend/cmd/harness` (`make gates`). Every run of this command " +
		"is fully offline: it reads only files already committed to this repository, never calls " +
		"a model, never reads a model credential (`GEMINI_API_KEY`), and never makes a network " +
		"call.\n\n")

	if !r.anyLiveFixture {
		b.WriteString("## What turns UNMEASURED into a number — and why it is not just a funded key away\n\n")
		b.WriteString("An earlier version of this section said a funded `ANTHROPIC_API_KEY` plus `make record` " +
			"at N≥5 was all that stood between this table and real numbers. That was wrong three times over " +
			"when it was written; the first two are fixed now, the third already was:\n\n")
		b.WriteString("- ~~**`make record` cannot be invoked as documented.**~~ — fixed. `Makefile`'s " +
			"`record` target now requires and forwards `PROJECT=`/`FIXTURE=` (and an optional `RUN_ID=`), " +
			"and `record-command.ts` drives `runComprehensionPhase`/`runTestingPhase` — the same phase " +
			"functions `pipeline.ts`'s `runPipeline` dispatches, called directly rather than through it — " +
			"each bound to its real `structuredOutputSchema`, instead of firing one generic prompt and " +
			"discarding the response. `make record PROJECT=<path> FIXTURE=<id>` now reaches the real SDK " +
			"call path — the only ways it stops short are a missing `ANTHROPIC_API_KEY` or an error from " +
			"the live call itself — instead of exiting on a usage error before it starts. See " +
			"`docs/adr/0011-record-drives-the-real-pipeline.md`.\n")
		b.WriteString("- ~~**The two fixture-path conventions disagree.**~~ — fixed. `record-command.ts` " +
			"now writes to the same convention `fixture-project.ts`'s `resolveProjectReplayFixtures` " +
			"prefers, `<fixturesDir>/pipeline/<fixture>/{comprehension,testing}/` — a fixture `make record` " +
			"writes today is immediately discoverable by `runner run --replay`. The old top-level " +
			"`fixtures/{comprehension,testing}/<name>` layout is kept only as a read-only fallback for " +
			"fixtures recorded before this landed.\n")
		b.WriteString("- **The fixture-to-gate computation now exists, and still has nothing to compute " +
			"from.** `backend/cmd/harness/gate_compute.go` calls `internal/scoring/gates.go`'s formulas " +
			"(`RecallPercent`, `ScoreSpread`, `MeanPairwiseJaccard`, `MedianCostUsd`/`CostPercentOfListPrice`) " +
			"against any `capture:\"live\"` fixture `BuildGatesReport` finds, per scoring strategy where the " +
			"formula depends on one. It never opens a `capture:\"synthetic\"` fixture's `messages.ndjson` at " +
			"all. That closes the gap the two now-fixed reasons above used to leave open — but this " +
			"repository's fixture corpus is 100% `capture:\"synthetic\"` today, so it hands this computation " +
			"zero live input, and every gate below still reads " + unmeasuredValue + ".\n\n")
		b.WriteString("So a live number no longer needs more build work — only live spend, run correctly:\n\n")
		b.WriteString("1. ~~Wrap `recordQuery` around the actual `runner run` pipeline (comprehension → " +
			"testing, with each phase's real `structuredOutputSchema`) instead of a single generic prompt~~ " +
			"— done: see `docs/adr/0011-record-drives-the-real-pipeline.md` and the first bullet above.\n")
		b.WriteString("2. ~~Reconcile the fixture-path convention `record-command.ts` writes against the " +
			"one `fixture-project.ts` (and the harness) reads~~ — done: see the second bullet above.\n")
		b.WriteString("3. ~~Add the fixture-to-gate computation in `backend/cmd/harness`~~ — done: see " +
			"`gate_compute.go` and the third bullet above.\n")
		b.WriteString("4. A funded `GEMINI_API_KEY`, the samples profile up " +
			"(`docker compose -f docker-compose.samples.yml --profile samples up -d`), and `make record` " +
			"run against `samples/target-web`, `samples/target-api` and `samples/target-cli` at N≥5 repeat " +
			"runs each, to produce `capture:\"live\"` fixtures with real transcripts and a real " +
			"`total_cost_usd`.\n\n")
		b.WriteString("Every gate below reads **" + unmeasuredValue + "**, and stays there until step 4 " +
			"above is done. Steps 1-3 are done — `make record` reaches the real SDK call path and writes a " +
			"fixture the replayer can actually discover — but no live fixture has actually been recorded " +
			"yet, so every gate is still computed from zero `capture:\"live\"` input.\n\n")

		b.WriteString("## What this run actually delivers\n\n")
		b.WriteString("**This run delivers a demonstrable M1 vertical slice, not the four M0 gate numbers.** " +
			"The M0 gates (NFR-9, NFR-14, NFR-15, NFR-16 — docs/PRD.md §11, §13) require live, repeated " +
			"model runs against the reference corpus; this repository's current state has zero live " +
			"captures, so none of the four can be honestly reported as a number yet. Read this document " +
			"as a statement of what has *not* been measured, alongside the M1 slice that has actually " +
			"been built.\n\n")
	} else {
		b.WriteString("## How these numbers were measured\n\n")
		b.WriteString("Three build blockers used to stand between this table and real numbers — `make record` " +
			"was a usage error before it ever reached the SDK, its fixture-path convention disagreed with " +
			"the one the replayer and this harness read, and (found only once live data existed to expose " +
			"it) `backend/cmd/harness/gate_compute.go` scored a live run's findings against " +
			"`samples/ground-truth/<archetype>.json` as if ground truth were an allowlist rather than a " +
			"recall reference — rejecting any run whose model correctly discovered a real capability ground " +
			"truth's author didn't know about. All three are fixed now: `make record` drives the real " +
			"`runComprehensionPhase`/`runTestingPhase` pipeline (`docs/adr/0011-record-drives-the-real-pipeline.md`), " +
			"writes to the same `<fixturesDir>/pipeline/<archetype>/{comprehension,testing}/` convention " +
			"`fixture-project.ts` reads, and every repeat run in the Gates table below is scored against " +
			"*its own* live comprehension capture's capability map (paired by shared run directory, not by " +
			"run count or ground truth) — ground truth is used only for NFR-15's recall ratio, exactly as " +
			"PRD §11 defines it.\n\n")
		b.WriteString("Live capture then happened: " + r.captureSummary() + " — full spend accounting is in " +
			"`docs/m0-capture-log.md`.\n\n")

		b.WriteString("## What this run actually delivers\n\n")
		if r.AllMeasured() {
			b.WriteString("**Every M0 gate below is a computed number from live capture data; none reads " +
				unmeasuredValue + ".** See the Gates table below and the reference corpus table for exactly " +
				"which live fixtures produced each figure. A computed number is not the same claim as meeting " +
				"its target — see each gate's own value for whether it does.\n\n")
		} else {
			b.WriteString("**Most, but not every, M0 gate below is a computed number from live capture data.** " +
				"Live capture happened for " + r.captureSummary() + ", which is enough for some but not all " +
				"of NFR-9/NFR-14/NFR-15/NFR-16 — see the Gates table below for exactly which gates computed " +
				"and the reference corpus / reproducibility tables for exactly what each still-" +
				unmeasuredValue + " gate is short of.\n\n")
		}
	}

	b.WriteString("## Gates\n\n")
	b.WriteString("| Gate | Requirement | Target | Value |\n")
	b.WriteString("|---|---|---|---|\n")
	for _, g := range gateDefinitions {
		_, _ = fmt.Fprintf(&b, "| %s | %s | %s | %s |\n", g.ID, g.Requirement, g.Target, r.values[g.ID])
	}
	if !r.AllMeasured() {
		if r.anyLiveFixture {
			b.WriteString("\n**Why " + unmeasuredValue + " for the gate(s) above still reading it:** at " +
				"least one `capture:\"live\"` fixture exists in this corpus, but not enough live data " +
				"exists yet for that specific gate's formula — see the reference corpus table and the " +
				"reproducibility detail below for exactly what live data this run found and what each " +
				"gate still needs. No gate here is ever computed from a `capture:\"synthetic\"` fixture.\n\n")
		} else {
			b.WriteString("\n**Why " + unmeasuredValue + ":** " + gatesUnmeasuredReason + "\n\n")
		}
	}
	b.WriteString("This table never marks a gate as good or bad, and never renders a computed number in " +
		"place of " + unmeasuredValue + " — a gate that has not been measured is not rated good, bad, or " +
		"anywhere in between, it is unknown, and this command refuses to publish a number, or any status " +
		"marker, that would suggest otherwise.\n\n")

	if len(r.webRunCapabilityCounts) > 0 {
		totals := make([]string, len(r.webRunCapabilityCounts))
		apis := make([]string, len(r.webRunCapabilityCounts))
		webs := make([]string, len(r.webRunCapabilityCounts))
		for i, c := range r.webRunCapabilityCounts {
			totals[i] = strconv.Itoa(c.Total)
			apis[i] = strconv.Itoa(c.API)
			webs[i] = strconv.Itoa(c.Total - c.API)
		}
		_, _ = fmt.Fprintf(&b,
			"**NFR-9 note:** target-web's %d live comprehension captures enumerated %s capabilities "+
				"(low to high) — the same product, read by the same model on the same commit. Read as "+
				"totals that looks like a spread to be narrowed. Split by surface it is not a spread at "+
				"all: api %s against web %s, in the same order. The web count barely moves; the api count "+
				"is bimodal, and the two api capabilities that survive in the low runs are exactly the two "+
				"with no web counterpart (a health probe and a dev-only outbox reader). What varies is one "+
				"unstated modelling rule — whether an HTTP endpoint sitting behind a web form is its own "+
				"capability or that form's implementation detail — and it moves the total by about eleven. "+
				"Some of NFR-9's target-web Product Score spread above traces to that, not to the scoring "+
				"arithmetic in `backend/internal/scoring` being unstable; see \"What the first published "+
				"numbers got wrong\" below for the identity-matching fix the same instability motivated for "+
				"NFR-15/NFR-14. The rule is now stated in `runner/src/prompts/system/product-manager.md` "+
				"(`docs/adr/0032-a-capability-is-one-feature-on-one-surface.md`), but every capture counted "+
				"above predates it. Four captures recorded after it, under the separate fixture id "+
				"`target-web-surface-rule` so they cannot move the figures above, enumerated api 15/15/15/15 "+
				"and totalled 28/28/28/28 — spread 0, against the 15/15/26/26/27 counted here (ADR 0032, "+
				"\"Confirmed\"). That is comprehension only, on one archetype, and NFR-9 scores the full "+
				"pipeline: a capability count that stops moving is a necessary condition for this gate, not "+
				"a measurement of it. This note names a real, still-open source of spread; it is not a claim "+
				"that NFR-9 has been remeasured or explained away.\n\n",
			len(r.webRunCapabilityCounts), strings.Join(totals, "/"),
			strings.Join(apis, "/"), strings.Join(webs, "/"),
		)
	}

	b.WriteString("**NFR-14 note:** the normalized figure resolves each finding to the planted defect it " +
		"describes, so five repeat runs that named one defect five ways (`panic-on-empty`, " +
		"`create-note-500-empty`, `unhandled-empty-input`, …) count as one finding rather than five. " +
		"Resolution is **structural**: a finding is resolved to the planted defect sitting on the " +
		"ground-truth capability it names, read straight off `samples/ground-truth/<archetype>.json`'s " +
		"`planted_defects`, with nothing any run authored involved in the key. The capability is " +
		"surface-stripped first: a capability is one feature on one surface (ADR 0032), but a defect in a " +
		"shared handler is one defect reachable from several, and ground truth lists it once (ADR 0033).\n\n" +
		"This replaces a `finding_type` alias table populated from the very runs being scored — the last " +
		"observed-from-the-numerator table in the measurement path after ADR 0033 removed the capability " +
		"one. Its collapse was measured, not suspected: it resolved 7/4/7/5/6 of target-web's 7 planted " +
		"defects on the five runs it was built from, and 0/0/1/2/1 on five later runs against the same " +
		"commit with the same defects. It had no predictive power off its own generation. The section " +
		"below publishes both figures side by side. See #218 and " +
		"`docs/adr/0056-a-defect-is-identified-by-its-capability.md`.\n\n" +
		"**The dimension is deliberately not part of the key.** Ground truth's dimension for a defect is a " +
		"taxonomy judgment and the runner is entitled to a different one — target-cli's ignored `--sort` " +
		"flag is `documentation` in ground truth (the docs promise a behaviour the code lacks) and " +
		"`functional` in every run that found it (the flag does not work). Both readings are defensible, " +
		"and keying identity on the pair made this gate measure agreement about the taxonomy rather than " +
		"about the product: it cost target-cli three of its four resolutions in every run of both corpus " +
		"generations. It separated nothing in exchange — the one capability carrying two planted defects " +
		"carries both on the same dimension.\n\n" +
		"Three properties bound what the change can do, each with a test rather than a claim. **The two " +
		"schemes never disagree:** wherever both resolve a finding they resolve it to the same defect, " +
		"in every case across the committed corpus — the structural key is not a different opinion about " +
		"what a run found, it is the same opinion reaching the findings the table could not see " +
		"(`TestStructuralResolutionNeverContradictsTheAliasTable`). **Each planted defect is claimed by " +
		"at most one finding:** resolution is computed per run, so a run that reports the planted defect " +
		"AND a genuinely different problem on the same capability is credited with one, not two, and the " +
		"second finding keeps its own identity instead of being absorbed " +
		"(`TestResolveRunDefects_EachPlantedDefectIsClaimedOnce`). **A finding that resolves to nothing " +
		"keeps its (capability, dimension, location) identity**, which under-merges rather than " +
		"over-merges, so the figure understates agreement rather than inventing it.\n\n" +
		"What the observed alias table still does, stated exactly: on a capability carrying one planted " +
		"defect it can only decide WHICH of several findings is that defect, never whether the defect " +
		"was found — strip every alias from ground truth and target-api's and target-cli's resolved " +
		"counts do not move. On a capability carrying two it is the only thing that CAN resolve them, " +
		"because the capability no longer determines the defect; there the circularity is real and " +
		"bounded to two defects on one capability in one archetype (target-web's `notes:create-note`), " +
		"and a finding naming neither resolves to neither rather than being guessed at. " +
		"`TestAliasesCreateResolutionsOnlyWhereACapabilityIsAmbiguous` holds that boundary. Before #218 " +
		"the table was load-bearing for every defect in every archetype.\n\n" +
		"The raw, identity-sensitive figure beside it is unchanged and still reflects no normalization " +
		"at all. See `docs/adr/0021-nfr14-measures-defect-identity.md`.\n\n")

	for _, d := range r.archetypeRepro {
		if !d.Computed || d.PlantedDefectCount == 0 || len(d.Result.PlantedDefectsFoundByRun) == 0 {
			continue
		}
		found := d.Result.PlantedDefectsFoundByRun
		spread := false
		for _, n := range found[1:] {
			if n != found[0] {
				spread = true
				break
			}
		}
		if !spread {
			continue
		}
		counts := make([]string, len(found))
		for i, n := range found {
			counts[i] = strconv.Itoa(n)
		}
		_, _ = fmt.Fprintf(&b,
			"**NFR-14 note (%s):** under structural resolution this archetype's %d repeat runs resolved %s "+
				"of its %d planted defects respectively — a different set of real defects each time, on the "+
				"same commit. Reported here rather than left implicit in a single number, so a reader is not "+
				"told a detection problem is a measurement one.\n\n"+
				"This note used to add that no identity scheme could close the gap. That was wrong, and #218 "+
				"is what showed it: the sequence it was written about was produced by the resolution scheme, "+
				"not by the runner. Read the spread that remains here as detection, but read it against the "+
				"side-by-side below rather than on its own — a sequence measured under one identity scheme is "+
				"not evidence about the product until the scheme has been checked.\n\n",
			d.Archetype, len(found), strings.Join(counts, "/"), d.PlantedDefectCount)
	}

	writeResolutionComparisonSection(&b, r.archetypeRepro)
	writeSurfaceStabilitySection(&b, r.archetypeRepro)
	writeEnumerationSpreadSection(&b, r.enumerationSpread)

	_, _ = fmt.Fprintf(&b,
		"**NFR-16 note:** every NFR-16 figure above (and in \"Reproducibility repeat-run group\" below) "+
			"divides a real measured median cost by `runner/fixtures/pricing.json`'s "+
			"`standard_scope_list_price_usd`, which that file marks `\"provisional\": true` — it was set by "+
			"the product manager directly from M0's own live-capture cost measurements, not decided as a "+
			"price. docs/PRD.md's OQ-1 (\"Pricing model: per-run, per-repo/month, or seats?\") is explicitly "+
			"out of scope for M0 and remains open, decided at M5. So while the percentage above is computed "+
			"correctly from real numbers, the gate it is meant to answer — cost against a *decided* list "+
			"price — is not yet measurable: the number is real, the denominator underneath it is not yet a "+
			"decision.\n\n")

	b.WriteString("## What the first published numbers got wrong\n\n")
	b.WriteString("The first version of this document computed NFR-15 and NFR-14 by comparing a live " +
		"comprehension capture's `capability_key` against `samples/ground-truth/<archetype>.json`'s " +
		"`capability_key` — and a finding's `capability_key`/`location.value` for NFR-14 — by exact string " +
		"equality, with no allowance for the same real capability being named differently, or split/combined " +
		"differently, by a different repeat run. That published a single corpus-wide NFR-15 recall percentage " +
		"in the low seventies, and an NFR-14 Jaccard of 0.00 for both target-web and target-api. Neither " +
		"number was bad arithmetic — `backend/internal/scoring/gates.go`'s formulas computed exactly what " +
		"they were given — the input was the identity artifact: this repository's own target-web fixtures " +
		"recorded the same log-out capability as `web:auth:logout` in two repeat runs and as " +
		"`web:POST /api/auth/logout:account-logout` in a third, and exact-string matching counted that as two " +
		"(or three) different capabilities instead of one.\n\n")
	b.WriteString("The fix (`backend/cmd/harness/identity.go`) is an explicit, reviewable, committed list, " +
		"never a fuzzy or case-folding match: every capability in `samples/ground-truth/*.json` now carries " +
		"an `aliases` array. Those arrays were first populated from keys actually recorded in this " +
		"repository's own committed `runner/fixtures/pipeline/*/comprehension/messages.ndjson` — which is " +
		"the weakness ADR 0033 names, a denominator taught to accept whatever the numerator said — and are " +
		"now generated instead by `scripts/ground-truth/derive-target-*.py` from each product's own route " +
		"table, command table and help text, over ADR 0032's canonical verb table. No capture is read. " +
		"Each script has a `--check` mode that exits non-zero on any drift between the committed file " +
		"and its derivation, so a hand-added alias cannot survive review unexplained. " +
		"`computeRecallByArchetype` counts a ground-truth capability as mapped when a live capture recorded " +
		"its `capability_key` OR any of its aliases, verbatim. NFR-14 gained a second, " +
		"identity-normalized fingerprint (`normalizedFindingFingerprint`) alongside the original, unchanged " +
		"one (`findingFingerprint`, still byte-for-byte the same algorithm as " +
		"`internal/repository.Fingerprint` — this task never touches product scoring) — both are now " +
		"published side by side in the Gates table above, labelled \"normalized\" and " +
		"\"raw (identity-sensitive)\".\n\n")

	b.WriteString("**capability_key schema constraint:** the alias table above documents that this " +
		"repository's own committed target-web repeat runs recorded the same real capability under " +
		"unstable spellings — `web:auth:logout`, `web:notes:create` vs. `web:notes:create-note`, and " +
		"`web:POST /api/auth/logout:account-logout` (an HTTP method and path used as the key itself). The " +
		"alias list above works around that instability at measurement time; it is not merely a measurement " +
		"artifact — `runner/src/schemas/capability_map.schema.json`'s `capability_key` pattern is now " +
		"tightened so the comprehension phase's `outputFormat: { type: 'json_schema' }` call rejects a key " +
		"carrying an HTTP method, a path with whitespace, or mixed case at the schema layer, going forward.\n\n")

	if webRow := archetypeRecallFor(r.archetypeRecall, "target-web"); webRow != nil && webRow.Computed {
		b.WriteString("**target-web ground-truth key vs. recorded key** — every `samples/ground-truth/" +
			"target-web.json` capability, the `aliases` committed for it, and which exact key a live " +
			"comprehension capture actually recorded across this repository's 5 committed target-web repeat " +
			"runs (its own `capability_key`, one of its aliases, or neither — a genuine miss):\n\n")
		b.WriteString("| Ground-truth capability_key | Aliases | Matched by |\n")
		b.WriteString("|---|---|---|\n")
		for _, row := range webRow.Rows {
			aliasesCell := "—"
			if len(row.Aliases) > 0 {
				quoted := make([]string, len(row.Aliases))
				for i, a := range row.Aliases {
					quoted[i] = "`" + a + "`"
				}
				aliasesCell = strings.Join(quoted, ", ")
			}
			matchedCell := "**none — genuine miss**"
			if row.MatchedBy != "" {
				matchedCell = "`" + row.MatchedBy + "`"
			}
			_, _ = fmt.Fprintf(&b, "| `%s` | %s | %s |\n", row.CapabilityKey, aliasesCell, matchedCell)
		}
		b.WriteString("\n")
	}

	b.WriteString("### NFR-15 per-capture recall (the union is not what a customer gets)\n\n")
	b.WriteString("The NFR-15 row above divides mapped capabilities by ground truth across the **union** of " +
		"every live comprehension capture for an archetype: a capability one capture missed counts as mapped " +
		"if any other capture found it. A customer gets one run, not a union, so the same corpus is " +
		"recomputed here one capture at a time against the same ground truth. Where these two numbers " +
		"disagree, the per-capture column is the one that describes a delivered report.\n\n")
	b.WriteString("| Archetype | Capture | Enumerated | Mapped | Recall | vs 85% target |\n")
	b.WriteString("|---|---|---|---|---|---|\n")
	below := 0
	total := 0
	for _, ar := range r.archetypeRecall {
		if !ar.Computed {
			continue
		}
		for _, pc := range ar.PerCapture {
			total++
			// The gap is rendered as a signed number of percentage points
			// rather than a word, for the same reason the gate table renders
			// values and not statuses: a reader should see the distance, and
			// decide.
			gap := fmt.Sprintf("+%.2f pts", pc.Percent-recallTargetPercent)
			if pc.Percent < recallTargetPercent {
				below++
				gap = fmt.Sprintf("**%.2f pts**", pc.Percent-recallTargetPercent)
			}
			_, _ = fmt.Fprintf(&b, "| %s | `%s` | %d | %d | %.2f%% | %s |\n",
				ar.Archetype, pc.Label, pc.Enumerated, pc.Mapped, pc.Percent, gap)
		}
	}
	_, _ = fmt.Fprintf(&b, "\n%d of %d live comprehension captures land under NFR-15's own 85%% target "+
		"when measured on their own, against a union figure of 100%% on every archetype above.\n\n",
		below, total)

	var genuineMisses []string
	for _, ar := range r.archetypeRecall {
		if !ar.Computed {
			continue
		}
		for _, k := range ar.MissingCapabilityKeys {
			genuineMisses = append(genuineMisses, fmt.Sprintf("%s: `%s`", ar.Archetype, k))
		}
	}
	if len(genuineMisses) == 0 {
		b.WriteString("After alias matching, every computed reference archetype maps every ground-truth " +
			"capability it has a live comprehension capture for — zero genuine misses remain in this corpus " +
			"today.\n\n")
	} else {
		b.WriteString("After alias matching, the following ground-truth capabilities are still genuine " +
			"misses — no live comprehension capture, under any committed spelling, ever recorded them (named " +
			"individually, not as a count, because each is a specific gap a future run should close):\n\n")
		for _, m := range genuineMisses {
			_, _ = fmt.Fprintf(&b, "- %s\n", m)
		}
		b.WriteString("\n")
	}

	b.WriteString("## Reference corpus & archetype coverage (informational — not a gate)\n\n")
	b.WriteString("The M0 reference corpus is the 3 repo archetypes docs/PRD.md §13 asks for: " +
		"`target-web`, `target-api`, `target-cli` (hand-built ground truth: `samples/ground-truth/*.json`). " +
		"Fixtures recorded under `runner/fixtures/` today, by archetype (full spend accounting for every " +
		"live one: `docs/m0-capture-log.md`):\n\n")
	b.WriteString("| Archetype | Fixtures recorded | Live captures | Synthetic | Recall |\n")
	b.WriteString("|---|---|---|---|---|\n")
	computedArchetypes := 0
	for i, a := range r.corpus.ByArchetype {
		recallCell := unmeasuredValue
		if i < len(r.archetypeRecall) && r.archetypeRecall[i].Computed {
			computedArchetypes++
			recallCell = fmt.Sprintf("%.2f%% (%d/%d mapped)", r.archetypeRecall[i].Percent, r.archetypeRecall[i].Mapped, r.archetypeRecall[i].Mapped+r.archetypeRecall[i].Misses)
		}
		_, _ = fmt.Fprintf(&b, "| %s | %d | %d | %d | %s |\n", a.Archetype, a.FixtureCount, a.LiveCount, a.FixtureCount-a.LiveCount, recallCell)
	}
	switch {
	case computedArchetypes == 0:
		_, _ = fmt.Fprintf(&b,
			"\n%d of %d reference archetypes have a live capture. Every fixture recorded so far is "+
				"`capture:\"synthetic\"` (hand-authored, to exercise code paths ahead of live recording — see "+
				"`runner/src/record/fixture-schema.ts`), so no per-archetype or corpus-level recall figure is "+
				"computed from them. Once at least one archetype has a live capture, corpus-level recall is "+
				"still withheld until all %d are — a recall figure computed from 1 of %d archetypes does not "+
				"generalise to the corpus, and this command does not publish one that would read as if it did.\n\n",
			r.corpus.liveArchetypeCount(), len(referenceArchetypes), len(referenceArchetypes), len(referenceArchetypes),
		)
	case computedArchetypes < len(referenceArchetypes):
		_, _ = fmt.Fprintf(&b,
			"\n%d of %d reference archetypes have a live comprehension capture with a computed Recall "+
				"figure above (mapped ÷ samples/ground-truth/<archetype>.json's independently-authored "+
				"capability set). Corpus-level recall (the Gates table's NFR-15 row) is still withheld "+
				"until all %d are — a recall figure computed from %d of %d archetypes does not generalise "+
				"to the corpus, and this command does not publish one that would read as if it did.\n\n",
			computedArchetypes, len(referenceArchetypes), len(referenceArchetypes), computedArchetypes, len(referenceArchetypes),
		)
	default: // computedArchetypes == len(referenceArchetypes)
		_, _ = fmt.Fprintf(&b,
			"\nAll %d of %d reference archetypes have a live comprehension capture with a computed Recall "+
				"figure above (mapped ÷ samples/ground-truth/<archetype>.json's independently-authored, "+
				"alias-aware capability set — see \"What the first published numbers got wrong\" below for "+
				"what \"alias-aware\" fixes). Corpus-level recall is therefore no longer withheld: the Gates "+
				"table's NFR-15 row above reports each archetype's own figure, and the corpus-wide total "+
				"across all %d archetypes is %d mapped ÷ %d total = %.2f%%, not a placeholder.\n\n",
			computedArchetypes, len(referenceArchetypes), len(referenceArchetypes),
			r.corpusRecallMapped, r.corpusRecallMapped+r.corpusRecallMisses, r.corpusRecallPercent,
		)
	}

	b.WriteString("## Reproducibility repeat-run group (informational — feeds NFR-9/NFR-14/NFR-16)\n\n")
	_, _ = fmt.Fprintf(&b,
		"Each reference archetype is its own repeat-run group — `minRepeatRuns` is %d, read from "+
			"PRD §11's \"N≥5 repeat runs, same commit\" — and NFR-9/NFR-14/NFR-16 are computed "+
			"independently per archetype from live testing-phase fixtures paired with their own live "+
			"comprehension capture (never ground truth; see \"How these numbers were measured\" above):\n\n",
		minRepeatRuns,
	)
	b.WriteString("| Archetype | Live testing fixtures | Paired with own comprehension capture | NFR-9/14/16 |\n")
	b.WriteString("|---|---|---|---|\n")
	anyReproComputed := false
	for _, d := range r.archetypeRepro {
		status := fmt.Sprintf("%s (%d/%d paired live repeat runs; need ≥%d)", unmeasuredValue, d.PairedCount, d.LiveTestingCount, minRepeatRuns)
		if d.Computed {
			anyReproComputed = true
			status = fmt.Sprintf("computed (N=%d) — see Gates table above", d.PairedCount)
		}
		_, _ = fmt.Fprintf(&b, "| %s | %d | %d | %s |\n", d.Archetype, d.LiveTestingCount, d.PairedCount, status)
	}
	b.WriteString("\n")
	if anyReproComputed {
		if r.values["NFR-16"] == unmeasuredValue {
			b.WriteString("NFR-9 and NFR-14 above are computed per archetype, but NFR-16 could not be for " +
				"any of them: `runner/fixtures/pricing.json` does not exist, and PRD §11 NFR-16 notes the " +
				"run's list price is itself \"set in M0\" — not a number this command invents.\n\n")
		}
	} else {
		b.WriteString("No reference archetype has " + fmt.Sprint(minRepeatRuns) + " or more `capture:\"live\"` " +
			"testing-phase fixtures paired with their own comprehension capture yet, so NFR-9, NFR-14 and " +
			"NFR-16 all stay " + unmeasuredValue + " — see `backend/cmd/harness/gate_compute.go`'s " +
			"`selectRepeatRunGroups` for exactly what a future recording needs to satisfy this.\n\n")
	}

	b.WriteString("## Arithmetic vs. measurement\n\n")
	b.WriteString("The formulas these four gates use — recall %, score spread, finding-set " +
		"Jaccard, cost as % of list price — are implemented in `backend/internal/scoring/gates.go` and " +
		"called from `backend/cmd/harness/gate_compute.go` against real fixture data wherever enough of " +
		"it is `capture:\"live\"`. `TestGatesArithmetic_KnownSyntheticValues` " +
		"(`backend/internal/scoring/gates_arithmetic_test.go`) separately proves those formulas are " +
		"correct against hand-authored inputs with known expected outputs — it is an arithmetic test, not " +
		"a measurement, and asserts nothing about any real repo or run on its own. This command never " +
		"calls those functions against a `capture:\"synthetic\"` fixture's data, because doing so would be " +
		"exactly the circularity this document exists to refuse.\n\n")

	b.WriteString("---\n")
	b.WriteString("_Generated by `go run ./cmd/harness gates` (`--strict` exits non-zero while any gate " +
		"reads " + unmeasuredValue + "). Re-run any time; this file is fully derived from committed " +
		"repository state._\n")

	return b.String()
}

// nfr14Threshold is NFR-14's bar, held in one place so a per-surface distance
// can never drift from the corpus-wide figure it is measured against.
const nfr14Threshold = 0.8

// writeSurfaceStabilitySection renders NFR-14 split by the surface each
// finding was found on (#259).
//
// The overall figure is an average over every surface a run touched, and
// averages hide precisely what this gate exists to catch. A product with a
// stable web surface and an unstable one elsewhere publishes a healthy
// number: the instability is real, it is concentrated, and the figure says
// nothing about where — so the response ("the harness is fine") is wrong in
// the one place it matters. #245's mobile work is the first surface with a
// genuinely different stability profile and RM4 predicted it, but this is not
// mobile-specific: a CLI surface whose subprocess timing varies, or an API
// surface behind a flaky dependency, has the same blind spot.
//
// Both figures are published. The overall one stays, because it is what
// NFR-14 is written against; the split is what makes it actionable. So is the
// denominator: a surface with two findings has a Jaccard that means very
// little, and a reader given a bare ratio cannot tell that from a surface with
// forty.
//
// Like every other figure in this document, a surface's distance from the
// target is reported and no surface is marked good or bad — see the Gates
// table's own paragraph on why, and gcAssertNoStatusMarkers, which enforces
// it. What to *do* about an unstable surface is #254's question for mobile and
// a separate one for every other surface; this only makes the answer
// measurable.
// writeResolutionComparisonSection publishes NFR-14 under both defect-resolution
// schemes side by side — #218's condition for changing what the gate means.
//
// A gate whose definition changes and whose number moves in the same commit is
// unreadable: a reader cannot tell an improvement in the product from a change
// in the ruler. This table separates them by holding the corpus fixed and
// varying only the scheme. It is temporary by design — retire it once one
// corpus generation has been recorded and published under the new scheme, and
// say so in the ADR when you do.
func writeResolutionComparisonSection(b *strings.Builder, repro []archetypeReproDetail) {
	rows := make([]archetypeReproDetail, 0, len(repro))
	for _, d := range repro {
		if d.Computed && len(d.Result.PlantedDefectsFoundByRun) > 0 {
			rows = append(rows, d)
		}
	}
	if len(rows) == 0 {
		return
	}
	b.WriteString("### NFR-14 under both resolution schemes\n\n")
	b.WriteString("Published side by side while the change lands, so the movement in the figures above is " +
		"attributable. Same corpus, same runs, same Jaccard formula, same location normalization — the " +
		"only difference is how a finding is resolved to a planted defect. **Structural** is the current " +
		"scheme (the ground-truth capability the finding names). **Alias table** is the previous one " +
		"(exact `finding_type` match against spellings copied out of the runs being scored).\n\n")
	b.WriteString("`Planted defects found` is the column to read first. The Jaccard figures move by " +
		"tenths; this one is where the difference is legible, because it says how many of the defects a " +
		"run actually found each scheme could see.\n\n")
	b.WriteString("| Fixture family | Jaccard: structural | Jaccard: alias table | Planted found: structural | Planted found: alias table |\n")
	b.WriteString("|---|---|---|---|---|\n")
	for _, d := range rows {
		_, _ = fmt.Fprintf(b, "| %s | %.2f | %.2f | %s of %d | %s of %d |\n",
			d.Archetype, d.Result.JaccardNormalized, d.Result.JaccardNormalizedPrevious,
			joinCounts(d.Result.PlantedDefectsFoundByRun), d.PlantedDefectCount,
			joinCounts(d.Result.PlantedDefectsFoundByRunPrevious), d.PlantedDefectCount)
	}
	b.WriteString("\n")
}

// joinCounts renders a per-run count sequence as "7/7/6/6/3".
func joinCounts(counts []int) string {
	out := make([]string, len(counts))
	for i, n := range counts {
		out[i] = strconv.Itoa(n)
	}
	return strings.Join(out, "/")
}

func writeSurfaceStabilitySection(b *strings.Builder, details []archetypeReproDetail) {
	rendered := false
	for _, d := range details {
		if !d.Computed || len(d.Result.JaccardNormalizedBySurface) == 0 {
			continue
		}
		if !rendered {
			b.WriteString("### NFR-14 by surface\n\n")
			b.WriteString("Each archetype's normalized finding-set Jaccard, split by the `surface` of the " +
				"capability each finding names — the field ADR 0032 makes part of a capability's identity. " +
				"The corpus-wide figure in the Gates table above is an average across these, so a surface " +
				"far below the target can sit inside a number that reads as healthy.\n\n" +
				"**Read the denominator before the ratio.** `Findings per run` is what each figure rests " +
				"on: a surface with two findings has a Jaccard that means very little, and a reader given " +
				"a bare ratio cannot tell it from a surface with forty. `Measured by` is how many of the " +
				"archetype's repeat runs had that surface in scope at all — a surface fewer than two " +
				"reached has no pair to compare and is reported as not measurable rather than as a " +
				"figure. Every finding here is attributable to a surface, because scoring rejects a run " +
				"whose finding names a capability its own map does not contain, before it can reach " +
				"this table.\n\n")
			rendered = true
		}
		_, _ = fmt.Fprintf(b, "**%s** (overall normalized: %.2f)\n\n", d.Archetype, d.Result.JaccardNormalized)
		b.WriteString("| Surface | Jaccard (normalized) | vs ≥0.8 target | Measured by | Findings per run |\n")
		b.WriteString("|---|---|---|---|---|\n")
		for _, s := range d.Result.JaccardNormalizedBySurface {
			counts := make([]string, len(s.FindingsByRun))
			for i, n := range s.FindingsByRun {
				counts[i] = strconv.Itoa(n)
			}
			// A surface only one run reached has no pair to compare, so its
			// figure is not a stability measurement at all and must not be
			// rendered as a distance from a bar it was never measured against.
			distance := "not measurable"
			if s.MeasuredBy >= 2 {
				distance = fmt.Sprintf("%+.2f", s.Jaccard-nfr14Threshold)
			}
			_, _ = fmt.Fprintf(b, "| %s | %.2f | %s | %d of %d runs | %s |\n",
				s.Surface, s.Jaccard, distance, s.MeasuredBy, len(d.Result.PlantedDefectsFoundByRun), strings.Join(counts, "/"))
		}
		b.WriteString("\n")
	}
}

// writeEnumerationSpreadSection renders how many capabilities each live
// comprehension capture enumerated, split by surface.
//
// The NFR-9 note above tells target-web's version of this in prose, because
// that is where it was found. This is the same measurement for every family,
// and it exists because the lesson generalises: a bimodal capability count is
// a specification gap, not sampling noise, and more repeat runs cannot narrow
// it. Read as totals, target-web's captures are a range; split by surface they
// are two clusters with nothing between them, separated by one unstated
// modelling rule about whether an endpoint behind a form is its own
// capability (ADR 0032).
//
// It is also SC-M08-b's oracle waiting for its input. That scenario asks for
// enumeration spread "reported per surface" over N≥5 repeat comprehension runs
// of a mobile fixture; the reporting half is here and applies to any family,
// and what is still missing is the mobile corpus itself.
func writeEnumerationSpreadSection(b *strings.Builder, families []familyEnumerationSpread) {
	if len(families) == 0 {
		return
	}
	b.WriteString("### Enumeration spread by surface (informational — feeds NFR-9)\n\n")
	b.WriteString("How many capabilities each live comprehension capture enumerated, per surface, for every " +
		"fixture family. A total is the number that hides an enumeration disagreement; the split is the one " +
		"that names it, and a surface whose count is bimodal is a specification gap that repeating the run " +
		"cannot narrow.\n\n" +
		"`Count per capture` is in capture order and is the denominator: a spread of 0 across one capture " +
		"is not stability. A surface a capture never listed counts as 0 there rather than as unmeasured — " +
		"comprehension enumerates the whole product, so omitting a surface is a finding about the capture, " +
		"not a gap in it.\n\n")
	b.WriteString("| Family | Captures | Surface | Spread (max−min) | Count per capture |\n")
	b.WriteString("|---|---|---|---|---|\n")
	for _, family := range families {
		for _, surface := range family.BySurface {
			counts := make([]string, len(surface.CountByRun))
			for i, n := range surface.CountByRun {
				counts[i] = strconv.Itoa(n)
			}
			_, _ = fmt.Fprintf(b, "| %s | %d | %s | %d | %s |\n",
				family.Family, family.Captures, surface.Surface, surface.Spread, strings.Join(counts, "/"))
		}
	}
	b.WriteString("\n")
}
