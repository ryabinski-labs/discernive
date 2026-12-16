package scoring

import (
	"encoding/json"
	"fmt"
	"sort"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// FR-6.5's Methodology & Limitations section, computed rather than written.
//
// The platform already retained every fact this section is made of —
// dimension rollups, coverage, recall, finding provenance, run mode, the
// score interval — and rendered none of them as a statement about what the
// run did not do. That asymmetry is R11 exactly: a reader who sees two
// dimensions scored and five silently absent reads the report as a whole
// product assessment, because nothing on its face says otherwise. Absence
// rendering as completeness is the failure mode this file exists to remove.
//
// Three properties are deliberate, and each has structural teeth rather than
// a convention:
//
//   - It is derived, never authored. Every field below is a function of the
//     same ScoreInput the score is, so a report cannot carry a methodology
//     that disagrees with its own numbers.
//   - It names all seven dimensions across DimensionsEvaluated,
//     DimensionsNotEvaluated and DimensionsNotApplicable, always. MarshalJSON
//     refuses to serialise a Methodology that does not, so "five were not
//     evaluated" cannot decay into an omission the way DimensionRollups
//     already does.
//   - It is a non-pointer, required field on Report, and GET
//     /runs/{id}/report.json is byte-identical to GET /runs/{id}/report, so
//     there is no export path that drops it (docs/CONVENTIONS.md hard
//     invariant 7).
type Methodology struct {
	// DimensionsEvaluated, DimensionsNotEvaluated and DimensionsNotApplicable
	// partition the seven dimensions. A dimension is evaluated when at least
	// one capability scored it with a scoring confidence — the same test
	// DimensionRollups uses, so the two can never disagree about which of the
	// seven this run actually measured.
	//
	// All three are always present and never omitempty: an empty
	// dimensions_evaluated is the most important thing a report can say, and
	// a consumer must not have to distinguish "the key is missing" from "the
	// run measured nothing".
	DimensionsEvaluated    []MethodologyDimension `json:"dimensions_evaluated"`
	DimensionsNotEvaluated []MethodologyDimension `json:"dimensions_not_evaluated"`

	// DimensionsNotApplicable is the third answer, and it exists because two
	// of them were being given as one.
	//
	// A dimension lands here when it could not exist for ANY capability in
	// scope — D5 on a product that is entirely an HTTP API renders nothing,
	// anywhere, ever. Filed as "not evaluated" it read as a hole in the run,
	// and its weight was counted in UnevaluatedWeightPercent as grade the
	// report had failed to earn. On an all-API product that is D3's 15% plus
	// D5's 10%: a reader told 35% of the weighting went unevaluated when only
	// D6's 10% ever could have been.
	//
	// That is precisely the conflation `not_applicable` removed from coverage
	// (ADR 0050), reappearing one level up in the disclosure that is supposed
	// to explain the score. See scoring/applicability.go for the matrix, and
	// note the same discipline: a dimension is only inapplicable when it is
	// inapplicable to EVERY capability in scope. One CLI capability in an
	// otherwise-API product puts D3 back in DimensionsNotEvaluated, where it
	// belongs, because there was something real to measure and this run did
	// not measure it.
	DimensionsNotApplicable []MethodologyDimension `json:"dimensions_not_applicable"`

	// UnevaluatedWeightPercent is the share of the weighting profile carried
	// by the dimensions in DimensionsNotEvaluated, 0-100. This is what turns
	// "5 of 7 were not evaluated" into a claim about the score: five
	// dimensions at 5% each and five at 15% each are very different reports.
	//
	// Deliberately excludes DimensionsNotApplicable. Weight that cannot be
	// earned on this product is not weight this run failed to earn, and
	// counting it here overstates the hole in exactly the direction that
	// makes a correct report look incomplete. NotApplicableWeightPercent
	// carries it separately rather than dropping it, so the three still sum
	// to 100 and a reader can see where the profile went.
	UnevaluatedWeightPercent float64 `json:"unevaluated_weight_percent"`

	// NotApplicableWeightPercent is the share carried by DimensionsNotApplicable.
	NotApplicableWeightPercent float64 `json:"not_applicable_weight_percent"`

	// Coverage and Recall state their own arithmetic. They are separate
	// fields, not one "completeness" number, because they divide by
	// genuinely different denominators — capabilities for one, discovered
	// entry points for the other — and a reader who assumes they share one
	// is the reader §6.4.1 warns about.
	Coverage MeasurementBasis `json:"coverage"`
	Recall   MeasurementBasis `json:"recall"`

	// FindingProvenance is FR-6.5's "which findings are AI-simulated vs.
	// reproduced", as counts per source with the classification attached, so
	// a consumer never has to re-derive which sources are evidence-backed.
	// Sorted by source for determinism; sources with no findings are omitted
	// from the slice but the slice itself is always present.
	FindingProvenance []FindingProvenanceCount `json:"finding_provenance"`

	// Limitations is what this run cannot support, derived from the run
	// itself. Always present, and empty only when a run genuinely has none
	// of them — which no run in the M0 corpus does, since the score interval
	// alone is owed on every strategy.
	Limitations []Limitation `json:"limitations"`
}

// MethodologyDimension is one dimension and its weight, named rather than
// coded, so a Methodology section can be rendered by a consumer that does not
// carry the D1-D7 label table.
type MethodologyDimension struct {
	Dimension models.Dimension `json:"dimension"`

	// Label is the human name including its D-number, e.g. "D7 · Security".
	Label string `json:"label"`

	// WeightPercent is this dimension's share of the weighting profile the
	// Report was computed under, 0-100.
	WeightPercent float64 `json:"weight_percent"`

	// SampleSize is how many capabilities scored this dimension with a
	// scoring confidence — 0 for every entry in DimensionsNotEvaluated and
	// DimensionsNotApplicable alike, which is why a reader cannot tell those
	// two apart from this field and needs them in separate lists.
	SampleSize int `json:"sample_size"`
}

// MeasurementBasis is one percentage with its arithmetic shown: what was
// counted, out of what, and in words.
//
// The labels travel on the wire rather than living in the renderer because
// this block's whole purpose is that the exported JSON and the screen make
// the same claim. A denominator described one way on the report page and
// another way in report.json is the same defect as not describing it at all.
type MeasurementBasis struct {
	Percent     float64 `json:"percent"`
	Numerator   int     `json:"numerator"`
	Denominator int     `json:"denominator"`

	// NumeratorLabel and DenominatorLabel describe what each count is, in the
	// reader's language and without naming a Go field.
	NumeratorLabel   string `json:"numerator_label"`
	DenominatorLabel string `json:"denominator_label"`
}

// FindingProvenanceBasis classifies a finding source by what stands behind
// it. FR-6.5 requires the AI-simulated/reproduced split specifically, because
// a panel persona's reaction and a reproduced defect are not the same kind of
// claim and a findings list that renders them identically overstates both.
type FindingProvenanceBasis string

const (
	// ProvenanceBasisReproduced — the finding was observed and re-observed
	// against the running target; there is an artifact behind it.
	ProvenanceBasisReproduced FindingProvenanceBasis = "reproduced"

	// ProvenanceBasisSimulated — the finding is a model's simulated reaction
	// (a persona panel), not an observation. FR-4.4/R5: hypotheses, not
	// evidence.
	ProvenanceBasisSimulated FindingProvenanceBasis = "simulated"

	// ProvenanceBasisAnalysis — derived by inspecting the artifact (a
	// specialist skill, static analysis) rather than by exercising the
	// product. Stronger than a simulated reaction, weaker than a reproduction.
	ProvenanceBasisAnalysis FindingProvenanceBasis = "analysis"

	// ProvenanceBasisUnconfirmed — FR-3.3: never scored, reported separately.
	ProvenanceBasisUnconfirmed FindingProvenanceBasis = "unconfirmed"
)

// FindingProvenanceCount is one finding source, how many findings carried it,
// and what kind of claim it is.
type FindingProvenanceCount struct {
	Source models.FindingSource   `json:"source"`
	Basis  FindingProvenanceBasis `json:"basis"`
	Count  int                    `json:"count"`

	// ScoredInto is false for unconfirmed findings, which are excluded from
	// every dimension score (FR-3.3). Stated rather than implied: a reader
	// counting findings and expecting them to explain the score needs to know
	// which ones never touched it.
	ScoredInto bool `json:"scored_into"`
}

// Limitation is one thing this report does not support, in a form a renderer
// can show and a machine can filter.
type Limitation struct {
	// ID is a stable machine key (snake_case), so a consumer can suppress,
	// link or test one specific limitation without matching on prose.
	ID string `json:"id"`

	// Title is the limitation in one short line; Detail is the sentence or
	// two a reader needs to act on it.
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

// findingProvenanceBasis maps each source to what stands behind it. A source
// missing from this table is a compile-time-invisible gap, so
// methodologyFor falls back to ProvenanceBasisAnalysis and the switch in
// models.allFindingSources is the list to keep this in step with.
var findingProvenanceBasis = map[models.FindingSource]FindingProvenanceBasis{
	models.FindingSourceReproduced:       ProvenanceBasisReproduced,
	models.FindingSourceSimulatedPersona: ProvenanceBasisSimulated,
	models.FindingSourceSpecialist:       ProvenanceBasisAnalysis,
	models.FindingSourceStaticAnalysis:   ProvenanceBasisAnalysis,
	models.FindingSourceUnconfirmed:      ProvenanceBasisUnconfirmed,
}

// dimensionLabels mirrors frontend/src/utils/dimensions.ts. One name per
// thing: the report page, the findings list and this block must not print
// three different names for D2.
var dimensionLabels = map[models.Dimension]string{
	models.DimensionFunctional:    "D1 · Functional correctness",
	models.DimensionReliability:   "D2 · Reliability & error handling",
	models.DimensionUsability:     "D3 · Usability",
	models.DimensionDocumentation: "D4 · Documentation",
	models.DimensionVisual:        "D5 · Visual quality",
	models.DimensionPerformance:   "D6 · Performance",
	models.DimensionSecurity:      "D7 · Security",
}

// DimensionLabel is dimensionLabels with a fallback to the raw wire value, so
// a dimension added to models without a label here degrades to a readable
// string rather than an empty one.
func DimensionLabel(d models.Dimension) string {
	if label, ok := dimensionLabels[d]; ok {
		return label
	}
	return string(d)
}

// methodologyInput is the subset of Score's already-computed intermediates
// the Methodology needs. Passing it explicitly, rather than recomputing from
// Input, is what guarantees the section cannot disagree with the score above
// it: both read the same variables.
type methodologyInput struct {
	weights          map[models.Dimension]float64
	rollupSamples    map[models.Dimension]int
	coverageNum      int
	coverageDenom    int
	unreachedCount   int
	coveragePercent  float64
	recallNum        int
	recallDenom      int
	recallPercent    float64
	recallFloor      float64
	lowConfidenceMap bool
	// applicableDims[d] is false only when d cannot exist for a single
	// capability in scope. Computed by Score from the capability map's
	// surfaces via scoring/applicability.go — never from what the run
	// happened to produce, which is the circular test that would let a
	// producer's silence define what was applicable.
	applicableDims   map[models.Dimension]bool
	scorableFindings []models.Finding
	unconfirmed      []models.Finding
	scoreWithheld    string
	interval         *ScoreInterval
	runMode          models.RunMode
	modelVersion     string
	skillsBundle     string
	effectiveConfig  *EffectiveConfig
	budget           BudgetOutcome
}

// methodologyFor builds the FR-6.5 section from what Score already computed.
func methodologyFor(in methodologyInput) Methodology {
	evaluated := make([]MethodologyDimension, 0, len(canonicalDimensions()))
	unevaluated := make([]MethodologyDimension, 0, len(canonicalDimensions()))
	notApplicable := make([]MethodologyDimension, 0, len(canonicalDimensions()))
	unevaluatedWeight := 0.0
	notApplicableWeight := 0.0

	for _, d := range canonicalDimensions() {
		samples := in.rollupSamples[d]
		entry := MethodologyDimension{
			Dimension:     d,
			Label:         DimensionLabel(d),
			WeightPercent: round2(in.weights[d] * 100),
			SampleSize:    samples,
		}
		if samples > 0 {
			evaluated = append(evaluated, entry)
			continue
		}
		// Applicability is consulted only for a dimension that scored
		// nothing, and the map's absent entry means "applicable" — an
		// unclassified pair earns no excuse, the same safe direction
		// applicability.go takes.
		if applicable, known := in.applicableDims[d]; known && !applicable {
			notApplicable = append(notApplicable, entry)
			notApplicableWeight += in.weights[d]
			continue
		}
		unevaluated = append(unevaluated, entry)
		unevaluatedWeight += in.weights[d]
	}

	return Methodology{
		DimensionsEvaluated:        evaluated,
		DimensionsNotEvaluated:     unevaluated,
		DimensionsNotApplicable:    notApplicable,
		UnevaluatedWeightPercent:   round2(unevaluatedWeight * 100),
		NotApplicableWeightPercent: round2(notApplicableWeight * 100),
		Coverage: MeasurementBasis{
			Percent:     in.coveragePercent,
			Numerator:   in.coverageNum,
			Denominator: in.coverageDenom,
			// "Observed" and not "tested": ADR 0025's `inferred` confidence is
			// a claim with no artifact behind it, and counting it here is how a
			// run that captured nothing once reported 100% coverage.
			//
			// "the capability itself" and not "the capability" carries the
			// second rule: documentation is observed from the repository, so a
			// documentation result alone does not put a capability in this
			// numerator. Without that clause the label would be true of a
			// capability on a surface the run never entered, which is precisely
			// how the first version of this number could have read 100% for a
			// run that reached six capabilities out of seventy-nine.
			NumeratorLabel: "capabilities with at least one dimension result backed by something the run observed of the capability itself",
			// Blocked capabilities are in this denominator on purpose. Take
			// them out and a run that could exercise nothing divides 0 by 0
			// and reports full coverage of what it never reached.
			DenominatorLabel: "capabilities in the map that were in scope for scoring, including those the run could not reach",
		},
		Recall: MeasurementBasis{
			Percent:     in.recallPercent,
			Numerator:   in.recallNum,
			Denominator: in.recallDenom,
			// Not "capabilities in the map" — see ScoreInput.RecallMapped.
			// Dividing by the map lets every uncorroborated capability the
			// model asserted raise recall, so a map that invents surface
			// scores as though it found more of it.
			NumeratorLabel:   "entry points found by independent enumeration that the Capability Map also contained",
			DenominatorLabel: "entry points found by independent enumeration, whether or not the map contained them",
		},
		FindingProvenance: findingProvenanceCounts(in.scorableFindings, in.unconfirmed),
		Limitations:       limitationsFor(in),
	}
}

// findingProvenanceCounts tallies findings by source, in a deterministic
// order. A source nobody used is omitted rather than reported as zero: this
// section says what the run did, and "0 static-analysis findings" is noise in
// a list whose job is to make the simulated/reproduced split visible.
func findingProvenanceCounts(scorable, unconfirmed []models.Finding) []FindingProvenanceCount {
	counts := map[models.FindingSource]int{}
	for _, f := range scorable {
		counts[f.Source]++
	}
	unconfirmedCount := len(unconfirmed)

	out := make([]FindingProvenanceCount, 0, len(counts)+1)
	for source, count := range counts {
		basis, ok := findingProvenanceBasis[source]
		if !ok {
			basis = ProvenanceBasisAnalysis
		}
		out = append(out, FindingProvenanceCount{
			Source:     source,
			Basis:      basis,
			Count:      count,
			ScoredInto: true,
		})
	}
	if unconfirmedCount > 0 {
		out = append(out, FindingProvenanceCount{
			Source:     models.FindingSourceUnconfirmed,
			Basis:      ProvenanceBasisUnconfirmed,
			Count:      unconfirmedCount,
			ScoredInto: false,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Source < out[j].Source })
	return out
}

// limitationsFor derives what this report does not support. Order is fixed —
// most load-bearing first — rather than by severity of the run, so two
// reports from the same platform list their limits in the same order and a
// reader learns where to look.
func limitationsFor(in methodologyInput) []Limitation {
	out := make([]Limitation, 0, 8)

	if in.scoreWithheld != "" {
		out = append(out, Limitation{
			ID:     "score_withheld",
			Title:  "No Product Score was published for this run",
			Detail: "Nothing this run reached could be scored, so the score is withheld rather than estimated (ADR 0030). An untested capability is not a passing one, and a 0 here would be a verdict about a product this run never assessed.",
		})
	}

	// Placed directly under score_withheld and above everything else, because
	// on a run where it fires it is the largest single fact about the report
	// and every number below it has to be read through it. A run that reached
	// six of seventy-nine capabilities and read the documentation of the other
	// seventy-three otherwise publishes a coverage figure, a dimension rollup
	// and a set of capability rows with nothing anywhere saying that most of
	// the product was never opened.
	if in.unreachedCount > 0 {
		out = append(out, Limitation{
			ID:    "capabilities_unreached",
			Title: fmt.Sprintf("%d capability/capabilities were documented but never reached", in.unreachedCount),
			Detail: fmt.Sprintf(
				"Documentation was assessed for %d capability/capabilities from the repository, and nothing else about them was measured — "+
					"the run did not exercise them, render them, load them or probe them. They carry a documentation result and no score of "+
					"their own, they are outside Coverage and the Product Score, and each is listed under coverage gaps with what stopped it. "+
					"Read any dimension rollup that includes documentation as describing the repository, not the running product.",
				in.unreachedCount),
		})
	}

	if in.interval != nil {
		detail := fmt.Sprintf(
			"The Product Score is published as an interval of ±%.2f points, not a bare number: repeat runs of the same commit have measured a spread of %.2f points under this scoring strategy, against NFR-9's %.0f-point target.",
			in.interval.HalfWidthPoints, in.interval.MeasuredSpreadPoints, NFR9TargetSpreadPoints)
		if len(in.interval.GradeRange) > 1 {
			detail += " That interval spans more than one letter grade, so the headline grade is not resolved by the measurement — read the range, not the letter."
		}
		out = append(out, Limitation{
			ID:     "score_interval",
			Title:  "The score carries measured run-to-run variance",
			Detail: detail,
		})
	}

	// Counts only dimensions this run OWED and did not deliver. A dimension
	// that cannot exist for any capability in scope is disclosed too — see
	// the separate limitation below — but stating it here would tell a reader
	// that a correct report has a hole in it.
	notEvaluated := 0
	unevaluatedWeight := 0.0
	notApplicable := 0
	notApplicableWeight := 0.0
	for _, d := range canonicalDimensions() {
		if in.rollupSamples[d] != 0 {
			continue
		}
		if applicable, known := in.applicableDims[d]; known && !applicable {
			notApplicable++
			notApplicableWeight += in.weights[d]
			continue
		}
		notEvaluated++
		unevaluatedWeight += in.weights[d]
	}
	if notEvaluated > 0 {
		out = append(out, Limitation{
			ID: "dimensions_not_evaluated",
			Title: fmt.Sprintf("%d of %d dimensions were not evaluated",
				notEvaluated, len(canonicalDimensions())),
			Detail: fmt.Sprintf(
				"They are named individually above and carry %.0f%% of the weighting this score is defined against. This report is not a whole-product assessment; it is an assessment of the dimensions it names.",
				round2(unevaluatedWeight*100)),
		})
	}
	// Its own limitation, not a footnote to the one above, because the reader
	// action is opposite: nothing re-runs this into existence.
	if notApplicable > 0 {
		out = append(out, Limitation{
			ID: "dimensions_not_applicable",
			Title: fmt.Sprintf("%d of %d dimensions do not exist for this product",
				notApplicable, len(canonicalDimensions())),
			Detail: fmt.Sprintf(
				"Named individually above. They carry %.0f%% of the default weighting profile, and no capability in scope has a surface they could be measured on — an HTTP endpoint renders nothing to look at, a background job has no interface a person operates. This is not a gap in the run and no re-run produces a result for it. The score is a weighted average over the dimensions that do apply.",
				round2(notApplicableWeight*100)),
		})
	}

	if in.lowConfidenceMap {
		out = append(out, Limitation{
			ID:    "recall_below_floor",
			Title: "The Capability Map may be incomplete",
			Detail: fmt.Sprintf(
				"Independent enumeration matched %.2f%% of the entry points it found, below the %.0f%% floor. Coverage is a share of what the map contained, so an incomplete map inflates it — the missed entry points are named in Score integrity.",
				in.recallPercent, in.recallFloor),
		})
	}

	if simulated := countByBasis(in.scorableFindings, ProvenanceBasisSimulated); simulated > 0 {
		out = append(out, Limitation{
			ID:     "simulated_findings",
			Title:  fmt.Sprintf("%d finding(s) are simulated reactions, not reproduced defects", simulated),
			Detail: "Persona-panel findings are a model's hypotheses about how a user would react. They are not observations of the product failing, and they carry no artifact you can open.",
		})
	}

	if in.runMode == models.RunModeReplay {
		out = append(out, Limitation{
			ID:     "replay_run",
			Title:  "This run replayed a recorded fixture",
			Detail: "No model call was dispatched against the target. The result describes the fixture, and reproduces a past run rather than measuring the product as it is now.",
		})
	}

	if cfg := in.effectiveConfig; cfg != nil && cfg.CapabilitiesOutOfScope > 0 {
		preset := cfg.ScopePreset
		if preset == "" {
			preset = "the configured scope"
		}
		out = append(out, Limitation{
			ID:    "scope_limited",
			Title: fmt.Sprintf("%d capability/capabilities were out of scope", cfg.CapabilitiesOutOfScope),
			Detail: fmt.Sprintf(
				"%s selected %d of %d mapped capabilities. The rest were never attempted, and are reported as blocked rather than as passing.",
				preset, cfg.CapabilitiesSelected, cfg.CapabilitiesMapped),
		})
	}

	if in.budget.Status == BudgetStatusDegraded {
		out = append(out, Limitation{
			ID:    "budget_degraded",
			Title: "The run reached its budget ceiling",
			Detail: fmt.Sprintf(
				"$%.2f of a $%.2f ceiling was spent. Work stopped where the ceiling fell, not where the product ran out of surface, so the unmeasured remainder is an artifact of the budget.",
				in.budget.SpentUsd, in.budget.MaxUsd),
		})
	}

	// Stated last and unconditionally: it is true of every report this
	// platform has ever produced, and a section that only lists run-specific
	// caveats invites the reader to assume the platform itself has none.
	out = append(out, Limitation{
		ID:     "finding_set_stability",
		Title:  "Repeat runs do not return identical finding sets",
		Detail: "NFR-14 measures how much two runs of the same commit agree on which defects they found, and the M0 corpus has not reached its 0.8 target. A defect absent from this report is not evidence the defect is absent from the product.",
	})

	return out
}

func countByBasis(findings []models.Finding, basis FindingProvenanceBasis) int {
	n := 0
	for _, f := range findings {
		if findingProvenanceBasis[f.Source] == basis {
			n++
		}
	}
	return n
}

// methodologyWire is Methodology's field-for-field twin, used only by
// MarshalJSON to re-enter json.Marshal without recursing back into it.
type methodologyWire Methodology

// MarshalJSON refuses to serialise a Methodology that does not account for
// every dimension.
//
// This is the structural half of "the section names the five it did not
// evaluate". DimensionRollups omits unmeasured dimensions, which is correct
// for a rollup list and catastrophic for a disclosure: a renderer reading
// only that list shows two dimensions and says nothing about the other five,
// and a reader takes the report for a whole-product assessment. The partition
// below cannot silently lose a dimension — the moment anyone tries to render,
// export or log a Report whose Methodology does not cover all seven, it fails
// loudly instead of shipping a quieter, more flattering report.
func (m Methodology) MarshalJSON() ([]byte, error) {
	seen := map[models.Dimension]bool{}
	for _, d := range m.DimensionsEvaluated {
		seen[d.Dimension] = true
	}
	for _, d := range m.DimensionsNotEvaluated {
		if seen[d.Dimension] {
			return nil, fmt.Errorf("scoring: Methodology.MarshalJSON: dimension %q is both evaluated and not evaluated: %w", d.Dimension, apperr.ErrInvalidInput)
		}
		seen[d.Dimension] = true
	}
	for _, d := range m.DimensionsNotApplicable {
		if seen[d.Dimension] {
			return nil, fmt.Errorf("scoring: Methodology.MarshalJSON: dimension %q is in dimensions_not_applicable and also evaluated or not evaluated: %w", d.Dimension, apperr.ErrInvalidInput)
		}
		seen[d.Dimension] = true
	}
	for _, d := range canonicalDimensions() {
		if !seen[d] {
			return nil, fmt.Errorf("scoring: Methodology.MarshalJSON: dimension %q is in none of dimensions_evaluated, dimensions_not_evaluated or dimensions_not_applicable: %w", d, apperr.ErrInvalidInput)
		}
	}
	return json.Marshal(methodologyWire(m))
}
