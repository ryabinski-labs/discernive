// Package scoring is the platform-owned scoring engine (PRD §6). It is a
// pure function of its input: Score(Input) (Report, error) does no I/O,
// starts no goroutines, reads no clock, calls no random-number generator,
// and keeps no mutable package-level state. Every value the arithmetic
// needs — including "now" and the previous run's score — arrives on Input,
// never fetched by this package. That is what makes the function
// reproducible and auditable (docs/CONVENTIONS.md hard invariant 1): the
// same Input always produces a byte-identical Report, regardless of the
// order its slices are given in (see the shuffle-invariance test) and
// regardless of when or how many times it is called.
//
// # What Score computes, and from what
//
// A model-authored "score" field is never trusted as scoring input. The
// only model-authored numbers this package consumes are a Finding's
// severity (critical/high/medium/low) and a DimensionResult's confidence
// (tested/partial/inferred/blocked) — both closed enums, both classification
// calls a model already had to make to describe what it observed, not a
// number invented to describe how good something is. Every arithmetic score
// in the Report is derived from those closed enums by the fixed rules below.
//
//  1. Dimension score (0-5), per PRD §6.2's anchor table, derived from the
//     severity mix of a capability's findings on that dimension:
//
//     5  no findings
//     4  only low-severity findings
//     3  one or more medium-severity findings
//     2  exactly one high-severity finding
//     1  two or more high-severity findings
//     0  any critical-severity finding
//
//     This is a direct, literal reading of the §6.2 table as "a step
//     function on finding severity" (the PRD's own description of the
//     design, boundary sensitivity and all). The one anchor the table
//     states in terms Go cannot evaluate from severity alone — "1: ...
//     or one [high finding] that blocks a core path for a subset of
//     users" — is intentionally not modeled: "blocks a core path" is a
//     judgment call, and hard invariant 1 forbids taking that judgment
//     from anywhere but the severity classification itself. A single
//     high-severity finding therefore always anchors at 2, never at 1.
//
//  2. CapabilityScore (0-100), per PRD §6.3:
//
//     CapabilityScore = Σ (Dᵢ_score/5 × EffectiveWeightᵢ) / Σ EffectiveWeightᵢ × 100
//
//     summed over the dimensions that actually have a DimensionResult for
//     that capability. EffectiveWeight is DimensionWeight × the §6.4
//     confidence multiplier below; a dimension whose only DimensionResult
//     is `blocked` contributes to neither the numerator nor the
//     denominator, so one blocked dimension cannot silently drag a
//     capability's score toward zero (that's what CapabilityStatusBlocked
//     is for — see doc on CapabilityReport). A capability with zero
//     dimensions contributing (every DimensionResult blocked, or none
//     submitted at all) has no CapabilityScore: it is
//     CapabilityStatusBlocked and is excluded from every average.
//
//  3. ProductScore (0-100), per PRD §6.5, is CapabilityScore rolled up
//     weighted by CriticalityWeight, over capabilities that are neither
//     CapabilityStatusBlocked nor CapabilityStatusExcluded (soft-removed).
//
//  4. Coverage % is (tested + partial capabilities) ÷ (mapped capabilities,
//     excluding soft-removed) — "of what we found, how much did we test?"
//     (PRD §6.4.1). It is computed over the same excluded set as
//     ProductScore, so a blocked capability changes Coverage but leaves
//     ProductScore untouched — it was never in ProductScore's sum.
//
//  5. Recall estimate % is mapped ÷ (mapped + independently-discovered
//     unmapped) (PRD §6.4.1/FR-1.8) — "of the product, how much did we
//     find?" mapped counts every capability in the map, including blocked
//     and soft-removed ones: recall measures the comprehension agent's
//     discovery, which is a fact about the run regardless of what a user
//     later chose to exclude from scoring or what bring-up later blocked.
//     A Report whose recall estimate falls below RecallFloorPercent is
//     flagged LowConfidenceMap (FR-1.8.4).
//
//  6. ScoreIntegrity.Budget.Status (FR-6.6/FR-8.2) is derived purely from
//     Input.BudgetSpentUsd vs. Input.BudgetMaxUsd × BudgetDegradeThreshold
//     (0.8) — the same "80% of maxBudgetUsd" rule docs/CONVENTIONS.md
//     states for when a run's remainder is marked blocked (budget). A zero
//     BudgetMaxUsd means no ceiling was configured ("unset").
//
// # Confidence rollup multiplier (§6.4)
//
// Every DimensionResult's Confidence scales how much its dimension counts
// toward CapabilityScore and the product-wide dimension rollups:
//
//	tested    ConfidenceWeightTested    (1.0) — counts fully
//	partial   ConfidenceWeightPartial   (1.0) — counts fully, flagged in the
//	                                            capability's own status
//	inferred  ConfidenceWeightInferred  (0.6) — counts at reduced weight
//	blocked   ConfidenceWeightBlocked   (0.0) — excluded entirely, and
//	                                            reported as a coverage gap
//
//	not_applicable
//	          ConfidenceWeightNotApplicable
//	                                    (0.0) — excluded entirely, and NOT a
//	                                            coverage gap: the dimension
//	                                            does not exist for this
//	                                            capability's surface, so
//	                                            nothing was missed. Same
//	                                            weight as blocked, opposite
//	                                            meaning downstream — see
//	                                            applicability.go.
//
// # Criticality weight (§6.5)
//
// CapabilityScore rolls up into ProductScore weighted by the capability's
// business criticality, assigned during comprehension:
//
//	critical  CriticalityWeightCritical  (4)
//	high      CriticalityWeightHigh      (3)
//	medium    CriticalityWeightMedium    (2)
//	low       CriticalityWeightLow       (1)
//
// A finding of equal severity therefore moves ProductScore more when it
// lands on a critical capability than on a low one — see
// TestScore_CriticalCapabilityFailureMovesScoreMoreThanLowCriticality.
//
// # Letter grade (§6.3)
//
// Both CapabilityScore and ProductScore render a letter grade from the same
// thresholds: A ≥90, B 80-89, C 70-79, D 60-69, F <60
// (GradeThresholdA/B/C/D).
package scoring

// Criticality weights — PRD §6.5. Named constants (not a map literal) so a
// typo in a weight is a compile error, and so the weight a given
// criticality carries is grep-able from call sites instead of hidden inside
// a map.
const (
	CriticalityWeightCritical float64 = 4
	CriticalityWeightHigh     float64 = 3
	CriticalityWeightMedium   float64 = 2
	CriticalityWeightLow      float64 = 1
)

// Dimension weights — PRD §6.1 default weighting profile. These sum to
// 1.0 and are the platform default; Input.DimensionWeights may override
// them per project (PRD §6.1's "Weights are configurable per project"),
// in which case Report.WeightsAreDefault is false and the override is
// stamped onto Report.Weights so scores stay comparable only within a
// weighting profile.
const (
	DimensionWeightFunctional    float64 = 0.30
	DimensionWeightReliability   float64 = 0.10
	DimensionWeightUsability     float64 = 0.15
	DimensionWeightDocumentation float64 = 0.15
	DimensionWeightVisual        float64 = 0.10
	DimensionWeightPerformance   float64 = 0.10
	DimensionWeightSecurity      float64 = 0.10
)

// Confidence rollup multipliers — PRD §6.4's rollup-treatment table.
const (
	ConfidenceWeightTested   float64 = 1.0
	ConfidenceWeightPartial  float64 = 1.0
	ConfidenceWeightInferred float64 = 0.6
	ConfidenceWeightBlocked  float64 = 0.0

	// Zero for the same arithmetic reason as blocked and for a different
	// substantive one: there is no measurement to weight, because there was
	// never anything to measure. Everything that distinguishes the two lives
	// outside this multiplier — CapabilityStatus, CoverageGaps and the
	// coverage denominator all read the confidence itself.
	ConfidenceWeightNotApplicable float64 = 0.0
)

// Letter-grade thresholds — PRD §6.3.
const (
	GradeThresholdA float64 = 90
	GradeThresholdB float64 = 80
	GradeThresholdC float64 = 70
	GradeThresholdD float64 = 60
)

// DefaultRecallFloorPercent is the default floor below which a Report is
// flagged LowConfidenceMap (FR-1.8.4: "a configurable floor (default 80%)").
const DefaultRecallFloorPercent float64 = 80

// BudgetDegradeThreshold is the fraction of Input.BudgetMaxUsd at which a
// run's ScoreIntegrity.Budget.Status becomes BudgetStatusDegraded.
//
// This was 0.8, to mirror the runner governor's old "stop dispatching at
// 80% of maxBudgetUsd" rule. Both are now 1.0 (runner/src/budget.ts): the
// 80% line stranded a fifth of every ceiling without buying any safety —
// the hard stop is the SDK's own per-dispatch ceiling — and it stamped
// "Budget degraded" on reports for runs that had degraded nothing, because
// reaching 80% of a budget does not, by itself, cost a run any coverage.
const BudgetDegradeThreshold float64 = 1.0
