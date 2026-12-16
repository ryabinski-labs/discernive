// Strategy registry — pluggable, versioned scoring strategies (PRD §6.2's
// three named alternatives, discussed there as a still-open design question
// and settled here with real implementations of all three so the choice can
// be made on M0 data instead of argued from priors).
//
// A Strategy governs exactly two decisions, both pure functions of their
// arguments:
//
//  1. DimensionScore — how a dimension's 0-5 (possibly fractional) score is
//     derived from its findings' severities. This replaces the package-level
//     anchorScore call inside scoreDimensions.
//  2. Band — how the run's raw ProductScore resolves to a reported
//     ProductGrade, given the immediately preceding run's ProductScore (nil
//     for a project's first run). This is where hysteresis@1 does its work;
//     step@1 and continuous@1 both report the boundary-crossing grade
//     unconditionally.
//
// Every other computation in Score (CapabilityScore, Coverage %, Recall %,
// the confidence/criticality weighting, letter-grade thresholds) is shared
// across all three strategies — a strategy changes how *evidence* becomes a
// dimension score and how a *band change* is gated, nothing else. Neither
// method touches a clock, I/O, or package state, so every strategy inherits
// Score's purity guarantee (docs/CONVENTIONS.md hard invariant 1).
package scoring

import (
	"fmt"
	"math"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// StrategyID names a registered Strategy as "name@version" (PRD/CONVENTIONS
// naming rule for scoring strategies). It is stamped verbatim onto every
// Report.ScoringStrategy.
type StrategyID string

// The closed set of registered strategy ids. Lookup recognises exactly
// these three and no others — there is no dynamic registration, so "closed
// constant list" is enforced by the type system and the registry map below,
// not by convention.
const (
	// StrategyStepV1 is the platform default: the §6.2 anchor table read
	// literally as a step function on finding severity (see weights.go's
	// package doc, point 1). Selected when Input.Strategy is empty.
	StrategyStepV1 StrategyID = "step@1"

	// StrategyContinuousV1 replaces the step anchors with a smooth penalty
	// proportional to weighted finding severity (PRD §6.2's first named
	// alternative): a single severity reclassification moves the dimension
	// score by a fraction of a point instead of a full step.
	StrategyContinuousV1 StrategyID = "continuous@1"

	// StrategyHysteresisV1 preserves the step@1 anchors exactly, but gates
	// the *reported* ProductGrade: a letter-grade band change is only
	// reported once the raw ProductScore has moved away from the prior
	// run's ProductScore by at least HysteresisMarginPoints (PRD §6.2's
	// second named alternative). Input.PreviousProductScore supplies the
	// prior score; with no prior score, StrategyHysteresisV1 is
	// indistinguishable from StrategyStepV1 (see the registry test for this
	// task's AC4).
	StrategyHysteresisV1 StrategyID = "hysteresis@1"

	// DefaultStrategy is used whenever Input.Strategy is empty, so every
	// caller written before pluggable strategies existed keeps computing
	// byte-identical Reports.
	DefaultStrategy StrategyID = StrategyStepV1
)

// BandDecision is a Strategy's answer to "what ProductGrade does this run
// report, and did anything unusual happen deciding that" — Strategy.Band's
// return value.
type BandDecision struct {
	// Grade is the ProductGrade this Report stamps.
	Grade Grade

	// Held is true only when the strategy suppressed a boundary-crossing
	// grade change (currently only StrategyHysteresisV1 ever sets this) —
	// surfaced on Report.GradeHeldByHysteresis so a reader can see that the
	// number and the letter disagree on purpose, not by omission. This is
	// the "state that must be explained in the report" PRD §6.2 anticipates
	// for a hysteresis-based redesign.
	Held bool
}

// Strategy is the seam a registered scoring strategy implements. Every
// method is a pure function of its arguments — no I/O, no clock, no
// randomness, no shared mutable state — so the same call always returns the
// same result (see TestStrategyRegistry_EachStrategyIsPure).
type Strategy interface {
	// ID returns this strategy's registry key, matching the constant it was
	// looked up by.
	ID() StrategyID

	// DimensionScore derives one dimension's 0-5 score (fractional for
	// StrategyContinuousV1) from the findings attached to it. findings may
	// be empty (no findings on that dimension) but is never nil-checked by
	// callers — implementations must treat nil and empty identically.
	DimensionScore(findings []models.Finding) float64

	// Band decides the reported ProductGrade for a raw ProductScore, given
	// the prior run's ProductScore (nil if this is the project's first
	// run, or if the caller chose not to supply one).
	Band(rawProductScore float64, previousProductScore *float64) BandDecision
}

// registry is the closed name@version -> Strategy map. It is built once at
// package init from stateless, side-effect-free values and never mutated
// afterward — the "no dynamic registration" half of "closed constant list".
var registry = map[StrategyID]Strategy{
	StrategyStepV1:       stepStrategy{},
	StrategyContinuousV1: continuousStrategy{},
	StrategyHysteresisV1: hysteresisStrategy{},
}

// RegisteredStrategyIDs returns the closed set of valid StrategyIDs, in
// stable declaration order — a fresh slice every call, so no caller can
// mutate shared state by writing into what it gets back.
func RegisteredStrategyIDs() []StrategyID {
	return []StrategyID{StrategyStepV1, StrategyContinuousV1, StrategyHysteresisV1}
}

// Lookup resolves id to its registered Strategy. An id outside the closed
// set — including the empty string, which callers should resolve to
// DefaultStrategy themselves before calling Lookup — returns
// apperr.ErrInvalidInput and a nil Strategy. Lookup never panics: an unknown
// id is exactly as ordinary an outcome as a known one, just an error one.
func Lookup(id StrategyID) (Strategy, error) {
	s, ok := registry[id]
	if !ok {
		return nil, fmt.Errorf("unregistered scoring strategy %q: %w", id, apperr.ErrInvalidInput)
	}
	return s, nil
}

// -----------------------------------------------------------------------
// step@1 — the platform default. See weights.go's package doc, point 1, for
// the anchor table this reads literally.
// -----------------------------------------------------------------------

type stepStrategy struct{}

func (stepStrategy) ID() StrategyID { return StrategyStepV1 }

func (stepStrategy) DimensionScore(findings []models.Finding) float64 {
	return float64(anchorScore(findings))
}

// Band never gates a step@1 grade change: the reported ProductGrade is
// always the raw score's letter grade, regardless of any prior score.
func (stepStrategy) Band(raw float64, _ *float64) BandDecision {
	return BandDecision{Grade: letterGrade(raw)}
}

// -----------------------------------------------------------------------
// continuous@1 — penalty proportional to weighted severity (PRD §6.2:
// "dimension score as a smooth function of severity-weighted finding count
// (e.g. 5 − Σ severity_weightᵢ, clamped)").
// -----------------------------------------------------------------------

// Continuous severity weights for StrategyContinuousV1's penalty function:
// DimensionScore = clamp(5 − Σ weight(severity of each finding), 0, 5).
// ContinuousSeverityWeightCritical is deliberately set to the full 5-point
// ceiling so a single critical finding alone still floors the dimension at
// 0 — matching step@1's "any critical finding → 0" anchor exactly at n=1,
// while every other severity accumulates smoothly instead of jumping across
// a whole step per finding.
const (
	ContinuousSeverityWeightCritical float64 = 5.0
	ContinuousSeverityWeightHigh     float64 = 1.5
	ContinuousSeverityWeightMedium   float64 = 0.75
	ContinuousSeverityWeightLow      float64 = 0.25
)

type continuousStrategy struct{}

func (continuousStrategy) ID() StrategyID { return StrategyContinuousV1 }

func (continuousStrategy) DimensionScore(findings []models.Finding) float64 {
	var penalty float64
	for _, f := range findings {
		switch f.Severity {
		case models.SeverityCritical:
			penalty += ContinuousSeverityWeightCritical
		case models.SeverityHigh:
			penalty += ContinuousSeverityWeightHigh
		case models.SeverityMedium:
			penalty += ContinuousSeverityWeightMedium
		case models.SeverityLow:
			penalty += ContinuousSeverityWeightLow
		}
	}
	score := 5 - penalty
	switch {
	case score < 0:
		return 0
	case score > 5:
		return 5
	default:
		return score
	}
}

// Band never gates a continuous@1 grade change either — continuous@1's
// smoothing already happens at the dimension level; it does not also apply
// hysteresis at the product level.
func (continuousStrategy) Band(raw float64, _ *float64) BandDecision {
	return BandDecision{Grade: letterGrade(raw)}
}

// -----------------------------------------------------------------------
// hysteresis@1 — a band change requires a margin over the prior score (PRD
// §6.2: "a dimension only crosses a boundary when the evidence crosses it
// by a margin, so borderline findings don't flip the score between runs").
// -----------------------------------------------------------------------

// HysteresisMarginPoints is the minimum |rawProductScore -
// previousProductScore| a run must show before StrategyHysteresisV1 allows
// the reported ProductGrade to cross a letter-grade boundary
// (GradeThreshold A/B/C/D). Chosen as half of the "6 points of
// CapabilityScore from one severity call" example weights.go's package doc
// gives for a single D1-weighted severity reclassification — enough to
// absorb one borderline call without absorbing a second, independent one.
const HysteresisMarginPoints float64 = 3.0

type hysteresisStrategy struct{}

func (hysteresisStrategy) ID() StrategyID { return StrategyHysteresisV1 }

// DimensionScore preserves the §6.2 anchors verbatim — hysteresis@1 adds
// state only to the product-level band decision, not to the anchors
// themselves (PRD §6.2: "Preserves the anchors; adds state that must be
// explained in the report").
func (hysteresisStrategy) DimensionScore(findings []models.Finding) float64 {
	return float64(anchorScore(findings))
}

// Band reports the raw score's letter grade unconditionally when there is
// no prior score (nil) or the raw score is already in the prior score's
// band. Otherwise, a band change is only reported once the raw score has
// moved away from the prior score by at least HysteresisMarginPoints;
// short of that margin, Band holds the prior run's band and sets
// BandDecision.Held so the Report can surface that it did — this is
// StrategyHysteresisV1's entire behavioral difference from step@1, and the
// only place any strategy reads Input.PreviousProductScore.
func (hysteresisStrategy) Band(raw float64, previous *float64) BandDecision {
	rawGrade := letterGrade(raw)
	if previous == nil {
		return BandDecision{Grade: rawGrade}
	}

	prevGrade := letterGrade(*previous)
	if rawGrade == prevGrade {
		return BandDecision{Grade: rawGrade}
	}
	if math.Abs(raw-*previous) >= HysteresisMarginPoints {
		return BandDecision{Grade: rawGrade}
	}
	return BandDecision{Grade: prevGrade, Held: true}
}
