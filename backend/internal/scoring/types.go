package scoring

import (
	"encoding/json"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// Grade is a letter-grade rendering of a 0-100 score (PRD §6.3).
type Grade string

const (
	GradeA Grade = "A"
	GradeB Grade = "B"
	GradeC Grade = "C"
	GradeD Grade = "D"
	GradeF Grade = "F"
)

// letterGrade renders score (0-100) as a Grade using the GradeThreshold*
// constants.
func letterGrade(score float64) Grade {
	switch {
	case score >= GradeThresholdA:
		return GradeA
	case score >= GradeThresholdB:
		return GradeB
	case score >= GradeThresholdC:
		return GradeC
	case score >= GradeThresholdD:
		return GradeD
	default:
		return GradeF
	}
}

// CapabilityStatus is the rollup of a capability's DimensionResult
// confidences (PRD §6.4) plus its own provenance.
type CapabilityStatus string

const (
	// CapabilityStatusTested means every dimension that was scored for this
	// capability carried Confidence tested.
	CapabilityStatusTested CapabilityStatus = "tested"

	// CapabilityStatusPartial means at least one scored dimension carried a
	// non-tested confidence (partial, inferred, or a mix including
	// blocked alongside others that did score) — "some sub-flows
	// exercised, some blocked" (PRD §6.4).
	CapabilityStatusPartial CapabilityStatus = "partial"

	// CapabilityStatusBlocked means no dimension produced a usable score —
	// every DimensionResult submitted was Confidence blocked, or none was
	// submitted at all. A capability in this status is excluded from
	// Coverage's numerator, from ProductScore entirely, and is reported as
	// a CoverageGap. It never carries a Score or Grade, so it can never be
	// mistaken for a passing capability.
	CapabilityStatusBlocked CapabilityStatus = "blocked"

	// CapabilityStatusUnreached means the capability was scored, but only on
	// dimensions that never touched it. Today that is exactly one dimension:
	// documentation is assessed against the repository mounted for the run,
	// so a model can read a README for an Android capability on a runner that
	// has no device, no emulator and no JDK, and return a wholly truthful
	// `documentation: tested`.
	//
	// Before this status existed that single result was enough to make the
	// capability look reached. It gave the capability a weightedDenominator,
	// so it stopped being blocked; it satisfied observedAtLeastOnce, so it
	// entered Coverage's numerator; and it left CoverageGaps, so whatever had
	// actually stopped the run from reaching it disappeared from the report.
	// A run that reached six of seventy-nine capabilities would then publish
	// near-total coverage, no coverage gaps, and a product grade computed from
	// how good the README was — which is the same failure ADR 0025 found in
	// `inferred`, one level up, and far better disguised.
	//
	// So this status is the honest middle: the documentation score is real and
	// is kept, both on the capability and in the documentation rollup, because
	// it measured something. What it is not allowed to do is stand in for the
	// capability. Unreached capabilities are out of Coverage's numerator and
	// out of ProductScore entirely — exactly as blocked ones are — and they
	// stay in CoverageGaps carrying the reason that stopped them.
	CapabilityStatusUnreached CapabilityStatus = "unreached"

	// CapabilityStatusExcluded means the capability is soft-removed
	// (Provenance user_removed, PRD FR-1.6.1): retained and visible, but
	// excluded from Coverage, ProductScore and every dimension rollup, and
	// reported as a CoverageGap.
	CapabilityStatusExcluded CapabilityStatus = "excluded"
)

// Input is everything Score needs, and the only thing it reads. It carries
// no reference to a clock, a database, a filesystem, or a prior Report —
// every fact Score's arithmetic depends on is a field here.
type Input struct {
	// GeneratedAtUnix is the run's timestamp (Unix seconds, UTC), supplied
	// by the caller rather than read from a clock, and echoed onto
	// Report.GeneratedAtUnix unchanged. Zero is a valid value (an
	// unspecified/synthetic run) and is not treated specially.
	GeneratedAtUnix int64

	// Capabilities is the Capability Map this run scored against (PRD
	// Appendix A). Every CapabilityKey referenced by DimensionResults or
	// Findings must appear here exactly once.
	Capabilities []models.Capability

	// DimensionResults is one entry per (capability, dimension) pair that
	// was attempted this run (PRD Appendix C). A pair with no entry here is
	// simply not part of any average — it was never attempted, which is
	// different from being blocked. Score recomputes each entry's Score
	// field from Findings via the §6.2 anchor table rather than trusting
	// the model-authored value on the struct (see the package doc); only
	// CapabilityKey, Dimension, Confidence, BlockedReason and Rationale are
	// read from it.
	DimensionResults []models.DimensionResult

	// Findings is the full finding set (PRD Appendix B). Every finding's
	// (CapabilityKey, Dimension) pair must have a matching DimensionResult
	// — a finding with no corresponding result is a caller bug (there is no
	// confidence to score it under) and Score returns an error rather than
	// silently dropping it.
	Findings []models.Finding

	// DimensionWeights overrides the §6.1 default weighting profile
	// (DefaultDimensionWeights). Nil uses the default. If set, it must
	// contain only valid Dimension keys, non-negative weights, and sum to
	// 1.0 (within 1e-9) — PRD §6.1's "Weights are configurable per
	// project".
	DimensionWeights map[models.Dimension]float64

	// RecallFloorPercent overrides DefaultRecallFloorPercent (FR-1.8.4). A
	// zero value uses the default; otherwise it must be in [0, 100].
	RecallFloorPercent float64

	// ComprehensionMisses is the set of independently-discovered entry
	// points with no matching capability in the map (FR-1.8.3) — named
	// individually, not summarized, per FR-1.8.3's requirement that misses
	// are reported by name. Duplicates and empty strings are ignored.
	ComprehensionMisses []string

	// RecallMapped, if non-nil, is how many independently-discovered entry
	// points actually matched the Capability Map — the recall phase's own
	// `mapped` count (runner/src/phases/recall/types.ts), the true numerator
	// of PRD §6.4.1's Recall_est.
	//
	// Nil falls back to the capability count, which is what every run before
	// this field existed was scored under. That fallback is wrong, and is
	// kept only so historical reports re-render as they were first published
	// rather than silently restating their own numbers.
	//
	// The distinction is not academic. The capability count includes every
	// capability the comprehension agent asserted, including ones no
	// independent source ever rediscovered, so using it answers "what share
	// of (map + misses) is the map" rather than "what share of the discovered
	// surface did the map find". Run dd0d91df (2026-08-13) mapped 73
	// capabilities but only 52 of 95 discovered entry points matched: true
	// recall 54.7%, reported recall 62.93%. The error compounds in the worst
	// possible direction for a trust metric — every uncorroborated capability
	// the model adds raises the numerator, so a map that invents surface
	// scores as though it found more of it.
	RecallMapped *int

	// PreviousProductScore, if non-nil, is the immediately preceding run's
	// ProductScore. Score never fetches this itself (that would be I/O);
	// the caller supplies it so Report.IsBaseline and Report.ScoreDelta can
	// be computed without this package touching storage. Nil means this is
	// the project's first run — Report.IsBaseline is true and
	// Report.ScoreDelta is nil, matching UX-7's "first run is a baseline,
	// not a verdict" framing. It also doubles as the "prior score" input
	// StrategyHysteresisV1 gates a band change on — see strategy.go.
	// Voided, when non-nil, says this run has been disowned as a measurement
	// of the product: it finished and produced numbers, but the apparatus
	// rather than the target produced them. Score() withholds ProductScore and
	// ProductGrade for it exactly as it does for a run that measured nothing —
	// see the Voided type.
	Voided *Voided

	PreviousProductScore *float64

	// Strategy selects which registered Strategy (see strategy.go) computes
	// this Report — one of the closed StrategyIDs. Empty selects
	// DefaultStrategy (StrategyStepV1), so every Input built before
	// pluggable strategies existed keeps producing byte-identical Reports.
	// An id outside the closed set makes Score return apperr.ErrInvalidInput
	// without panicking.
	Strategy StrategyID

	// SkillsBundleVersion is the skills/bundle.json `bundle_version` this
	// run executed under. Score never reads that file itself (package doc:
	// no I/O) — the caller reads it once via internal/skills.Bundle.Version()
	// and passes the string through here. Echoed verbatim onto
	// Report.ScoreIntegrity.SkillsBundleVersion (FR-6.6).
	SkillsBundleVersion string

	// RunnerVersion and ModelVersion identify the runner build and the
	// model that executed this run — FR-6.5's "model/prompt version used",
	// restated on the FR-6.6 Score Integrity block so it travels with every
	// export. Supplied by the caller and echoed unchanged.
	RunnerVersion string
	ModelVersion  string

	// RunMode is FR-6.6's disclosure of whether this run actually
	// dispatched a live model call or replayed a recorded fixture — the
	// runner's own hand-off value (runner/src/pipeline.ts's
	// HandoffPayload.run_mode, computed from which concrete SdkClient
	// executed the run, never from config intent), echoed unchanged onto
	// Report.ScoreIntegrity.RunMode. Empty means no hand-off has supplied
	// one yet; Score permits that (mirroring RunnerVersion/ModelVersion's
	// own permissiveness) but a non-empty value outside the closed
	// live/replay vocabulary is rejected by validate, and a Report can
	// never be JSON-marshalled while this ends up empty or invalid on
	// ScoreIntegrity — see ScoreIntegrity.MarshalJSON.
	RunMode models.RunMode

	// BudgetMaxUsd is this run's maxBudgetUsd cost ceiling (FR-8.2). Zero
	// means no ceiling was configured for the run.
	BudgetMaxUsd float64

	// BudgetSpentUsd is what the run actually spent. Score derives
	// Report.ScoreIntegrity.Budget.Status from BudgetSpentUsd vs.
	// BudgetMaxUsd × BudgetDegradeThreshold alone — a pure comparison of two
	// caller-supplied numbers, not a reading of a live cost meter (that
	// would be I/O the package doc forbids).
	BudgetSpentUsd float64

	// EffectiveConfig is the configuration the run enforced, carried
	// through to ScoreIntegrity unchanged. Nil is a real state — a run
	// completed before the runner stamped it — not a zero-valued config.
	EffectiveConfig *EffectiveConfig
}

// BudgetStatus is the run-level outcome of FR-8.2's cost ceiling, derived
// purely from Input.BudgetMaxUsd/BudgetSpentUsd.
type BudgetStatus string

const (
	// BudgetStatusUnset means Input.BudgetMaxUsd was zero — no ceiling was
	// configured for this run, so spend cannot be judged against it.
	BudgetStatusUnset BudgetStatus = "unset"

	// BudgetStatusOK means the run spent below BudgetDegradeThreshold of
	// its ceiling.
	BudgetStatusOK BudgetStatus = "ok"

	// BudgetStatusDegraded means the run spent its whole ceiling
	// (BudgetDegradeThreshold is 1.0). Whether that cost the run any
	// coverage depends on the runner's budget enforcement mode: under
	// `stop` the untested remainder is marked blocked (budget) and named
	// individually in ScoreIntegrity.CoverageGaps via each BlockedReason;
	// under the default `continue` the run finished measuring and the
	// ceiling was simply exceeded, so nothing is blocked and this status
	// reports cost alone. Read the coverage gaps, not this field, to learn
	// whether coverage was lost.
	BudgetStatusDegraded BudgetStatus = "degraded"
)

// BudgetOutcome is the FR-6.6 Score Integrity block's budget disclosure.
type BudgetOutcome struct {
	MaxUsd   float64      `json:"max_usd"`
	SpentUsd float64      `json:"spent_usd"`
	Status   BudgetStatus `json:"status"`
}

// CapabilityEdit is one non-auto-provenance capability, named individually
// with the actor who touched it (FR-1.6.1/FR-1.6.2) — an aggregate count
// alone has no owner a reader could ask about.
type CapabilityEdit struct {
	CapabilityKey string            `json:"capability_key"`
	Provenance    models.Provenance `json:"provenance"`
	Actor         string            `json:"actor"`
}

// CapabilityEditCounts is FR-1.6.2's "every report renders the counts:
// user-added, user-edited, user-excluded" — plus Detail, which names each
// edit and its actor so the counts are never just a number without an
// owner.
type CapabilityEditCounts struct {
	Added   int `json:"added"`
	Edited  int `json:"edited"`
	Removed int `json:"removed"`

	// Detail is in the same CapabilityKey order as Report.Capabilities and
	// empty (not omitted) when there are no edits, so a JSON consumer never
	// has to special-case a missing key.
	Detail []CapabilityEdit `json:"detail"`
}

// ScoreIntegrity is the FR-6.6 Score Integrity block: every fact a reader
// needs in order to judge how much to trust ProductScore, gathered into one
// place so it is never separated from the score it describes. It
// deliberately duplicates CoveragePercent/RecallEstimatePercent/
// CoverageGaps rather than pointing at them, because FR-6.6 requires this
// block to travel "verbatim" on every export (PDF, JSON, shared link) — a
// renderer that shows only this block must still disclose everything, not
// send the reader hunting through the rest of the Report for the numbers
// this block claims to summarize.
//
// CoverageGaps' Status field (CapabilityStatusBlocked,
// CapabilityStatusUnreached or CapabilityStatusExcluded) is the
// machine-readable classification of why a capability is here; Reason is the
// accompanying human-readable text. A consumer that needs "was this blocked,
// unreached or user-excluded" never has to parse Reason to find out.
//
// Three values, not two: a renderer that branches on "blocked, else excluded"
// labels an unreached capability as something the customer chose to remove.
type ScoreIntegrity struct {
	CoveragePercent       float64  `json:"coverage_percent"`
	RecallEstimatePercent float64  `json:"recall_estimate_percent"`
	RecallFloorPercent    float64  `json:"recall_floor_percent"`
	LowConfidenceMap      bool     `json:"low_confidence_map"`
	ComprehensionMisses   []string `json:"comprehension_misses"`

	// CoverageGaps lists every blocked, unreached or excluded capability
	// with a machine-readable Status and a Reason — never merged into, or
	// confusable with, a list of passing capabilities (AC3).
	CoverageGaps []CoverageGap `json:"coverage_gaps"`

	// ApplicabilityRewrites is every producer-authored confidence that
	// scoring/applicability.go overruled — a not_applicable claimed for a
	// dimension that is measurable on the capability's surface, or a blocked
	// that was really an inapplicable dimension all along.
	//
	// It belongs in this block, beside the numbers it protects, and not in a
	// log. A run whose producers systematically excuse themselves from a
	// dimension is a run whose coverage number is being quietly inflated,
	// and the correction alone would leave the report clean with nothing
	// anywhere to say that anything had needed fixing. Never nil — empty
	// (not omitted) when every producer and the matrix agreed, so a consumer
	// never has to special-case a missing key.
	ApplicabilityRewrites []RewrittenApplicability `json:"applicability_rewrites"`

	CapabilityEdits CapabilityEditCounts `json:"capability_edits"`

	SkillsBundleVersion string     `json:"skills_bundle_version"`
	ScoringStrategy     StrategyID `json:"scoring_strategy_id"`
	RunnerVersion       string     `json:"runner_version"`
	ModelVersion        string     `json:"model_version"`

	// RunMode is whether this run actually dispatched a live model call or
	// replayed a recorded fixture — see Input.RunMode's doc comment. It is
	// deliberately NOT tagged omitempty: an empty/invalid value must fail
	// to serialise (see MarshalJSON below) rather than silently vanish
	// from the wire, which would look identical to a real "replay" or
	// "live" value being dropped by an encoder bug.
	RunMode models.RunMode `json:"run_mode"`

	Budget BudgetOutcome `json:"budget"`

	// EffectiveConfig is the configuration the run actually enforced —
	// which scope preset, which ceilings, and how many of the mapped
	// capabilities that preset selected. A report without it cannot answer
	// "was this a Quick pass or a full assessment?", and a reader who
	// assumes the latter about the former overstates the coverage.
	//
	// Read from the run record, never from the project: a project's preset
	// and budget are editable at any time, and re-deriving them here would
	// let an edit rewrite what a finished run says it did. Nil for runs
	// completed before the runner began stamping it, which is a real state
	// with a real meaning — "not recorded" — and must not be rendered as
	// zeroes.
	EffectiveConfig *EffectiveConfig `json:"effective_config,omitempty"`
}

// EffectiveConfig mirrors runner/src/scope.ts's EffectiveConfig: what the
// run was told to do and what that instruction selected.
type EffectiveConfig struct {
	ScopePreset            string  `json:"scope_preset,omitempty"`
	MaxBudgetUsd           float64 `json:"max_budget_usd,omitempty"`
	MaxTurns               int     `json:"max_turns,omitempty"`
	TimeboxMinutes         int     `json:"timebox_minutes,omitempty"`
	CapabilitiesMapped     int     `json:"capabilities_mapped"`
	CapabilitiesSelected   int     `json:"capabilities_selected"`
	CapabilitiesOutOfScope int     `json:"capabilities_out_of_scope"`
	SelectedCriticality    string  `json:"selected_criticality,omitempty"`
}

// scoreIntegrityWire is ScoreIntegrity's field-for-field twin, used only by
// MarshalJSON to re-enter json.Marshal without recursing back into the
// method below.
type scoreIntegrityWire ScoreIntegrity

// MarshalJSON refuses to serialise a ScoreIntegrity block whose RunMode is
// empty or outside the closed live/replay vocabulary. This is the
// structural half of "a product this strict about never showing a score
// without coverage and recall must not show one without saying whether a
// model ran": Score's validate() already rejects a non-empty-but-invalid
// Input.RunMode before a Report is even built, but RunMode is otherwise
// permitted to be empty there (mirroring RunnerVersion/ModelVersion) so a
// caller with no hand-off yet (e.g. a synthetic run_completed event) can
// still compute ProductScore/CoveragePercent for storage. This method is
// the second, independent gate: the moment anyone tries to render, export
// or log that Report as JSON — which is the only way a human ever actually
// "sees" it — an empty/invalid run_mode fails loudly instead of shipping a
// score with no disclosure of whether a model ran.
func (si ScoreIntegrity) MarshalJSON() ([]byte, error) {
	if !si.RunMode.IsValid() {
		return nil, fmt.Errorf("scoring: ScoreIntegrity.MarshalJSON: run_mode %q is not one of live/replay: %w", si.RunMode, apperr.ErrInvalidInput)
	}
	return json.Marshal(scoreIntegrityWire(si))
}

// DimensionWeight pairs a Dimension with the weight Score used for it, in
// canonical D1-D7 order — used for Report.Weights so the weighting profile
// a Report was computed under travels with it (PRD §6.1: "Any non-default
// weighting is stamped on the report").
type DimensionWeight struct {
	Dimension models.Dimension `json:"dimension"`
	Weight    float64          `json:"weight"`
}

// DimensionScore is one dimension's contribution to a CapabilityReport.
type DimensionScore struct {
	Dimension models.Dimension `json:"dimension"`

	// Score is 0-5, computed from Findings via the active Strategy's
	// DimensionScore (step@1 and hysteresis@1 apply the §6.2 anchor table
	// and are always whole numbers; continuous@1 is a smooth function of
	// severity and may be fractional — see strategy.go and the package
	// doc). It is present even when Confidence is blocked, so a reader can
	// see what the evidence would have scored if it had counted;
	// EffectiveWeight is what actually excludes it from rollups.
	Score float64 `json:"score"`

	Confidence models.Confidence `json:"confidence"`

	// EffectiveWeight is DimensionWeight × the §6.4 confidence multiplier —
	// the weight this dimension actually carried in its capability's
	// CapabilityScore. Zero means it was excluded entirely (blocked).
	EffectiveWeight float64 `json:"effective_weight"`

	BlockedReason string `json:"blocked_reason,omitempty"`
	Rationale     string `json:"rationale,omitempty"`
	FindingCount  int    `json:"finding_count"`

	// ScenariosRun is how many scenarios the runner reported exercising for
	// this dimension. Carried through to the report because Confidence alone
	// does not distinguish a dimension exercised once from one exercised
	// twelve times, and both currently render as the same word.
	//
	// A pointer, and nil-able all the way to the renderer, for the reason
	// models.DimensionResult already gives: an explicit 0 ("attempted, ran
	// nothing") and an absent field ("the runner never said") are different
	// facts, and flattening them to 0 would print a number the run never
	// reported.
	ScenariosRun *int `json:"scenarios_run,omitempty"`
}

// CapabilityReport is one capability's rollup.
type CapabilityReport struct {
	CapabilityKey string             `json:"capability_key"`
	Name          string             `json:"name"`
	Criticality   models.Criticality `json:"criticality"`
	Status        CapabilityStatus   `json:"status"`

	// Score and Grade are nil/empty for CapabilityStatusBlocked,
	// CapabilityStatusUnreached and CapabilityStatusExcluded — structurally,
	// a capability that appears as a CoverageGap cannot carry a number that
	// could be misread as passing (docs/CONVENTIONS.md hard invariant 6).
	//
	// Unreached is the case where that rule takes work rather than falling
	// out: such a capability does have a computable score, because its
	// documentation dimension scored, and for a well-documented capability
	// with no findings that score is 100. Publishing it would put "unreached ·
	// 100 · A" in the capability table. The documentation result stays in
	// Dimensions, where a dimension's score belongs.
	Score *float64 `json:"score,omitempty"`
	Grade Grade    `json:"grade,omitempty"`

	Dimensions []DimensionScore `json:"dimensions"`
}

// UnconfirmedFindings is FR-3.3's "unreproducible is not a bug" disclosure:
// every Finding whose Source is FindingSourceUnconfirmed, gathered into its
// own section rather than merged into any capability's scored findings —
// mirroring how CoverageGaps discloses blocked/excluded capabilities instead
// of silently omitting them. Count and Findings always agree
// (Count == len(Findings)); Count is carried as its own field so a renderer
// needing only the number never has to load or iterate the full list.
type UnconfirmedFindings struct {
	Count int `json:"count"`

	// Findings is never nil — empty (not omitted) when no finding this run
	// was unconfirmed, so a JSON consumer never has to special-case a
	// missing key. Order is deterministic (sorted by JSON representation),
	// not insertion order, so Score stays shuffle-invariant.
	Findings []models.Finding `json:"findings"`
}

// CoverageGap is a capability excluded from scoring — blocked (PRD §6.4),
// unreached (scored only on documentation, which is read from the repository)
// or soft-removed (FR-1.6.1) — reported by name rather than aggregated away,
// per PRD §6.1's structure for the report's "Coverage gaps and blocked items"
// section.
type CoverageGap struct {
	CapabilityKey string             `json:"capability_key"`
	Name          string             `json:"name"`
	Criticality   models.Criticality `json:"criticality"`
	Status        CapabilityStatus   `json:"status"`
	Reason        string             `json:"reason"`
}

// DimensionRollup is one dimension's product-wide average — PRD §6.5:
// "your Security is a C, your Docs are an F". Computed the same way
// ProductScore is: criticality-weighted, over capabilities that scored that
// dimension with non-blocked confidence.
type DimensionRollup struct {
	Dimension  models.Dimension `json:"dimension"`
	Score      float64          `json:"score"`
	Grade      Grade            `json:"grade"`
	SampleSize int              `json:"sample_size"`
}

// Report is Score's sole output. Every field is deterministically derived
// from Input; nothing here is read from a clock, a database, or package
// state.
type Report struct {
	GeneratedAtUnix int64 `json:"generated_at_unix"`

	// ScoringStrategy is the name@version of the registered Strategy (see
	// strategy.go) this Report was computed under — always exactly one of
	// the closed StrategyIDs (step@1, continuous@1, hysteresis@1). Every
	// Report stamps it, so a consumer never has to guess which arithmetic
	// produced a given ProductScore/ProductGrade, and scores are only ever
	// compared within the same strategy.
	ScoringStrategy StrategyID `json:"scoring_strategy"`

	// ProductScore (0-100) and ProductGrade — PRD §6.5/§6.3. ProductScore is
	// always the raw criticality-weighted average; no strategy alters this
	// number. ProductGrade is the active Strategy's Band decision, which for
	// step@1 and continuous@1 is always letterGrade(ProductScore), and for
	// hysteresis@1 may hold the prior run's band instead — see
	// GradeHeldByHysteresis.
	//
	// Both are nil/empty when no capability scored — see ScoreWithheldReason.
	// They were a bare float64 and Grade until then, which meant a run that
	// measured nothing divided by a zero denominator, kept productScore at its
	// 0.0 zero value, and published `0 · F`: a verdict that the product is bad,
	// from a run that never saw it. Hard invariant 6 says blocked "never reads
	// as passing"; it must not read as failing either. See
	// docs/adr/0030-a-score-nothing-measured-is-withheld-not-zero.md.
	ProductScore *float64 `json:"product_score"`
	ProductGrade Grade    `json:"product_grade"`

	// Voided is set when this run has been disowned as a measurement. It is
	// reported *beside* the withheld score rather than instead of it, because
	// the two answer different questions: ScoreWithheldReason says why there is
	// no number, and this says who decided that and when.
	//
	// A voided run keeps everything else it produced. Its findings, evidence,
	// coverage and dimension rollups are all still here and still true about
	// what the run did — a reader diagnosing why the apparatus failed needs
	// exactly those. What voiding removes is only the claim that any of it
	// measures the customer's product.
	Voided *Voided `json:"voided,omitempty"`

	// ProductScoreInterval is PRD §6.3's fallback: the ± half-width
	// ProductScore must be published with, non-nil for exactly as long as this
	// strategy's measured NFR-9 spread stays outside its 5-point target. A
	// consumer rendering a score MUST render this alongside it — "74" and
	// "74 ±5.95" are different claims about how much the number is worth, and
	// only the second one is true today. nil means the bare number has been
	// earned. See interval.go and docs/adr/0034.
	//
	// Its GradeRange field carries the letter grades that interval spans, so a
	// consumer can tell a grade the measurement resolves from one it does not.
	ProductScoreInterval *ScoreInterval `json:"product_score_interval,omitempty"`

	// ScoreWithheldReason names why ProductScore is nil, and is empty exactly
	// when it is non-nil. A consumer rendering a score must branch on this
	// rather than substituting a number of its own: "we could not measure this"
	// and "we measured this and it scored zero" are different claims, and only
	// one of them is about the customer's product.
	ScoreWithheldReason string `json:"score_withheld_reason,omitempty"`

	// GradeHeldByHysteresis is true only when ScoringStrategy is
	// hysteresis@1 and this run's raw ProductScore crossed a letter-grade
	// boundary from Input.PreviousProductScore by less than
	// HysteresisMarginPoints: ProductGrade then reports the prior run's band
	// instead of the boundary-crossing one. Always false for step@1 and
	// continuous@1, and for hysteresis@1 whenever there is no prior score or
	// the band did not change. This is the "state that must be explained in
	// the report" a hysteresis-based redesign needs (PRD §6.2) — without it,
	// ProductGrade could silently disagree with letterGrade(ProductScore).
	GradeHeldByHysteresis bool `json:"grade_held_by_hysteresis,omitempty"`

	// CoveragePercent — PRD §6.4: (tested+partial) / mapped. Soft-removed
	// capabilities are out of the denominator (they are not "mapped" for
	// scoring purposes); blocked ones are deliberately IN it. Take blocked
	// out and a run that could exercise nothing divides zero by zero and
	// reports full coverage of ground it never reached, which is the one
	// thing Coverage exists to prevent. Methodology.Coverage states this
	// denominator on the report's own face — see methodology.go.
	//
	// The numerator is tested+partial *on a dimension that reached the
	// capability*. PRD §6.4 does not qualify it because when §6.4 was written
	// every dimension did: all of them ran against the running product. D4
	// broke that assumption — documentation is read from the repository — and
	// an unqualified numerator let it certify capabilities on surfaces the run
	// never entered. See CapabilityStatusUnreached and reachedOnItsOwnSurface.
	CoveragePercent float64 `json:"coverage_percent"`

	// RecallEstimatePercent and LowConfidenceMap — PRD §6.4.1/FR-1.8.
	RecallEstimatePercent float64  `json:"recall_estimate_percent"`
	RecallFloorPercent    float64  `json:"recall_floor_percent"`
	LowConfidenceMap      bool     `json:"low_confidence_map"`
	ComprehensionMisses   []string `json:"comprehension_misses,omitempty"`

	// IsBaseline and ScoreDelta reflect Input.PreviousProductScore — see
	// that field's doc and UX-7.
	IsBaseline bool     `json:"is_baseline"`
	ScoreDelta *float64 `json:"score_delta,omitempty"`

	// Capabilities is sorted by CapabilityKey — the sort is what makes
	// Report deterministic regardless of Input.Capabilities' order (see the
	// shuffle-invariance test).
	Capabilities []CapabilityReport `json:"capabilities"`

	// CoverageGaps lists every blocked, unreached or excluded capability, in
	// the same CapabilityKey order as Capabilities.
	CoverageGaps []CoverageGap `json:"coverage_gaps"`

	// DimensionRollups is in canonical D1-D7 order and omits any dimension
	// no capability scored.
	DimensionRollups []DimensionRollup `json:"dimension_rollups"`

	// Weights is the weighting profile this Report was computed under, in
	// canonical D1-D7 order, and WeightsAreDefault records whether it is
	// the §6.1 platform default — PRD §6.1: "Any non-default weighting is
	// stamped on the report so scores stay comparable only within a
	// weighting profile."
	Weights           []DimensionWeight `json:"weights"`
	WeightsAreDefault bool              `json:"weights_are_default"`

	// ScoreIntegrity is the FR-6.6 block (see its doc). It is a non-pointer,
	// required field — there is no way to construct a Report whose JSON has
	// product_score but not score_integrity, which is what makes coverage
	// and recall structurally inseparable from the score rather than a
	// section a caller could omit or a renderer could drop.
	ScoreIntegrity ScoreIntegrity `json:"score_integrity"`

	// Methodology is the FR-6.5 block (see methodology.go). Required and
	// non-pointer for the same reason ScoreIntegrity is: a report that can
	// omit what it did not measure will, and the reader who most needs that
	// disclosure is exactly the one reading a report with five dimensions
	// missing from it.
	Methodology Methodology `json:"methodology"`

	// UnconfirmedFindings is FR-3.3's dedicated section for findings whose
	// Source is FindingSourceUnconfirmed. These never appear in any
	// CapabilityReport's Dimensions[].FindingCount or contribute to any
	// score — see scoreDimensions.
	UnconfirmedFindings UnconfirmedFindings `json:"unconfirmed_findings"`
}

// Voided records that a run does not measure the product it ran against.
//
// The distinction it draws is the one the platform exists to keep straight. A
// low score is a claim about a customer's product; a failure of this platform's
// own browser, network or identity handling is a claim about us. Before this
// existed the two were the same number, and a run whose browser could not
// decrypt the identity it was handed published six critical findings and an F
// against a product that had none of them.
//
// Reason is mandatory and is shown verbatim wherever the score would have
// been. That is deliberate: a void a reader cannot evaluate is indistinguishable
// from a result someone found inconvenient, and the mechanism only earns trust
// if disagreeing with it is possible.
type Voided struct {
	// At is RFC3339Nano, from the control plane's clock at the moment the
	// decision was recorded — not the run's own timestamps.
	At string `json:"at"`
	// Reason is why this run is not a measurement, in a sentence a customer
	// reads. It is also what ScoreWithheldReason carries.
	Reason string `json:"reason"`
}
