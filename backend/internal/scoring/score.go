package scoring

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// canonicalDimensions returns a fresh slice in D1-D7 order every call, so no
// caller can mutate shared state by writing into the slice it gets back —
// consistent with this package keeping no mutable package-level state.
func canonicalDimensions() []models.Dimension {
	return []models.Dimension{
		models.DimensionFunctional,
		models.DimensionReliability,
		models.DimensionUsability,
		models.DimensionDocumentation,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity,
	}
}

// DefaultDimensionWeights returns a fresh copy of the §6.1 default weighting
// profile every call.
func DefaultDimensionWeights() map[models.Dimension]float64 {
	return map[models.Dimension]float64{
		models.DimensionFunctional:    DimensionWeightFunctional,
		models.DimensionReliability:   DimensionWeightReliability,
		models.DimensionUsability:     DimensionWeightUsability,
		models.DimensionDocumentation: DimensionWeightDocumentation,
		models.DimensionVisual:        DimensionWeightVisual,
		models.DimensionPerformance:   DimensionWeightPerformance,
		models.DimensionSecurity:      DimensionWeightSecurity,
	}
}

// Score computes a Report from Input by fixed arithmetic only — see the
// package doc for the formulas. It is a pure function: same Input, same
// Report, every time, regardless of call order, slice order, or how many
// times it has been called before.
func Score(in Input) (Report, error) {
	strategyID := in.Strategy
	if strategyID == "" {
		strategyID = DefaultStrategy
	}
	strategy, err := Lookup(strategyID)
	if err != nil {
		return Report{}, err
	}

	if err := validate(in); err != nil {
		return Report{}, err
	}

	weights := in.DimensionWeights
	weightsAreDefault := in.DimensionWeights == nil
	if weights == nil {
		weights = DefaultDimensionWeights()
	}

	recallFloor := in.RecallFloorPercent
	if recallFloor == 0 {
		recallFloor = DefaultRecallFloorPercent
	}

	caps := append([]models.Capability(nil), in.Capabilities...)
	sort.Slice(caps, func(i, j int) bool { return caps[i].CapabilityKey < caps[j].CapabilityKey })

	// scorableFindings/unconfirmedFindings — FR-3.3: a finding whose Source
	// is FindingSourceUnconfirmed never entered dimension scoring, it is
	// only ever reported in the dedicated UnconfirmedFindings section built
	// below.
	scorableFindings, unconfirmedFindings := partitionUnconfirmed(in.Findings)

	findingsByCapDim := indexFindings(scorableFindings)

	// Every confidence is reconciled against the (dimension x surface)
	// applicability matrix before it is indexed, so the rest of this function
	// reads normalized values and no branch below has to ask whether a
	// not_applicable was the producer's to claim. See applicability.go —
	// rewrites run in both directions and every one of them is disclosed on
	// ScoreIntegrity rather than applied invisibly.
	dimensionResults, applicabilityRewrites := NormalizeApplicability(in.DimensionResults, caps)
	resultsByCapDim := indexDimensionResults(dimensionResults)

	var (
		// capabilityReports and coverageGaps start as empty (non-nil)
		// slices, not nil, so a Report with none of either serializes as
		// "[]" rather than "null" — a JSON consumer should never have to
		// special-case a null array.
		capabilityReports                    = make([]CapabilityReport, 0, len(caps))
		coverageGaps                         = make([]CoverageGap, 0)
		activeCount, testedOrPartialCount    int
		unreachedCount                       int
		productNumerator, productDenominator float64
		rollupNumerator, rollupDenominator   = map[models.Dimension]float64{}, map[models.Dimension]float64{}
		rollupSamples                        = map[models.Dimension]int{}
		// editCounts.Detail starts non-nil for the same "never null in
		// JSON" reason as capabilityReports/coverageGaps above.
		editCounts = CapabilityEditCounts{Detail: make([]CapabilityEdit, 0)}
	)

	for _, capa := range caps {
		dimScores, weightedNumerator, weightedDenominator := scoreDimensions(capa, resultsByCapDim, findingsByCapDim, weights, strategy)

		report := CapabilityReport{
			CapabilityKey: capa.CapabilityKey,
			Name:          capa.Name,
			Criticality:   capa.Criticality,
			Dimensions:    dimScores,
		}

		// Edit-count bookkeeping happens for every capability regardless of
		// its scoring status (tested/partial/blocked/excluded) — FR-1.6.2
		// discloses edits, it doesn't hide ones that also happened to be
		// blocked or removed.
		switch capa.Provenance {
		case models.ProvenanceUserAdded:
			editCounts.Added++
			editCounts.Detail = append(editCounts.Detail, CapabilityEdit{
				CapabilityKey: capa.CapabilityKey,
				Provenance:    capa.Provenance,
				Actor:         capa.ProvenanceActor,
			})
		case models.ProvenanceUserEdited:
			editCounts.Edited++
			editCounts.Detail = append(editCounts.Detail, CapabilityEdit{
				CapabilityKey: capa.CapabilityKey,
				Provenance:    capa.Provenance,
				Actor:         capa.ProvenanceActor,
			})
		case models.ProvenanceUserRemoved:
			editCounts.Removed++
			editCounts.Detail = append(editCounts.Detail, CapabilityEdit{
				CapabilityKey: capa.CapabilityKey,
				Provenance:    capa.Provenance,
				Actor:         capa.ProvenanceActor,
			})
		}

		if capa.Provenance == models.ProvenanceUserRemoved {
			report.Status = CapabilityStatusExcluded
			capabilityReports = append(capabilityReports, report)
			coverageGaps = append(coverageGaps, CoverageGap{
				CapabilityKey: capa.CapabilityKey,
				Name:          capa.Name,
				Criticality:   capa.Criticality,
				Status:        CapabilityStatusExcluded,
				Reason:        "excluded: " + capa.ExclusionReason,
			})
			continue
		}

		activeCount++

		if weightedDenominator == 0 {
			report.Status = CapabilityStatusBlocked
			capabilityReports = append(capabilityReports, report)
			coverageGaps = append(coverageGaps, CoverageGap{
				CapabilityKey: capa.CapabilityKey,
				Name:          capa.Name,
				Criticality:   capa.Criticality,
				Status:        CapabilityStatusBlocked,
				Reason:        blockedReasonFor(dimScores),
			})
			continue
		}

		capScore := round2(weightedNumerator / weightedDenominator * 100)
		critWeight := criticalityWeight(capa.Criticality)

		// Two predicates, deliberately separate, because they answer different
		// questions and one predicate doing both silently rewrites ADR 0025.
		//
		// scoredOnAReachingDimension asks whether the run addressed this
		// capability at all: did any dimension that must reach it produce a
		// usable score, at ANY confidence. A `functional: inferred` result is a
		// claim about the capability with no artifact behind it, and ADR 0025
		// decided such a claim still scores at reduced weight. That decision is
		// not this change's to revisit, so such a capability keeps its Partial
		// status and its place in ProductScore exactly as before. Only a
		// capability whose entire non-blocked evidence came from a dimension
		// that never touched it falls to the else branch.
		//
		// reachedOnItsOwnSurface is the stricter coverage question, and it
		// demands tested or partial on top. PRD §6.4 defines Coverage's
		// numerator as tested+partial and `inferred` is neither: mapping it to
		// capability status Partial once quietly put it in this count, so a run
		// that captured nothing downgraded every result to `inferred` and still
		// reported 100% coverage. The dimension half of the same rule is newer
		// and has the same shape — see CapabilityStatusUnreached for what a
		// documentation result alone was able to publish before it existed.
		//
		// So the inferred capability above is scored but not covered, which is
		// what ADR 0025 intended and what these two branches preserve between
		// them.
		if scoredOnAReachingDimension(dimScores) {
			report.Score = &capScore
			report.Grade = letterGrade(capScore)
			report.Status = capabilityStatusFor(dimScores)
			capabilityReports = append(capabilityReports, report)
			if reachedOnItsOwnSurface(dimScores) {
				testedOrPartialCount++
			}
			productNumerator += capScore * critWeight
			productDenominator += critWeight
		} else {
			// Score and Grade are deliberately left nil/empty, the same as for
			// blocked and excluded. capScore exists and is a real number — for
			// a documentation-only capability with no findings it is 100, an
			// A — and writing it here would put "unreached · 100 · A" in the
			// capability table and in every exported brief, which is hard
			// invariant 6 ("never reads as passing") broken by the very status
			// added to uphold it. The documentation measurement is not lost:
			// it is in report.Dimensions with its own score and confidence,
			// which is where a dimension's result belongs, and in the
			// documentation rollup below.
			report.Status = CapabilityStatusUnreached
			capabilityReports = append(capabilityReports, report)
			unreachedCount++
			coverageGaps = append(coverageGaps, CoverageGap{
				CapabilityKey: capa.CapabilityKey,
				Name:          capa.Name,
				Criticality:   capa.Criticality,
				Status:        CapabilityStatusUnreached,
				Reason:        unreachedReasonFor(dimScores),
			})
		}

		// Deliberately outside that branch. An unreached capability is out of
		// ProductScore because the product score answers "how good is what the
		// run exercised", and it exercised nothing here. It stays in the
		// dimension rollup because the rollup answers a different question —
		// "how did documentation score across this product" — and the
		// documentation result is a real measurement of a real dimension. Drop
		// it here too and D4 would report a sample size that silently excluded
		// every capability it was the only dimension to reach.
		for _, ds := range dimScores {
			if !ds.Confidence.Scores() {
				continue
			}
			rollupNumerator[ds.Dimension] += ds.Score / 5 * 100 * critWeight
			rollupDenominator[ds.Dimension] += critWeight
			rollupSamples[ds.Dimension]++
		}
	}

	// A zero denominator means no capability scored — every one was blocked,
	// excluded or submitted without a usable dimension. There is no score to
	// report, and reporting the 0.0 zero value graded a product F for a run
	// that never reached it. Withheld from here down: ProductScore stays nil,
	// ProductGrade stays empty, and ScoreWithheldReason says why.
	var productScorePtr *float64
	scoreWithheldReason := ""
	productScore := 0.0
	if productDenominator > 0 {
		productScore = round2(productNumerator / productDenominator)
		productScorePtr = &productScore
	} else {
		scoreWithheldReason = withheldReasonFor(activeCount, unreachedCount, len(caps))
	}

	// A voided run withholds its score for a reason no amount of measuring can
	// fix: the apparatus, not the product, produced the numbers.
	//
	// Routed through the existing withheld path rather than added as a parallel
	// one. Every consumer of a Report already has to branch on
	// ScoreWithheldReason before rendering a score — that is invariant, tested
	// and shipped — so a voided run inherits correct behaviour in every
	// renderer that exists today and every one written later. A second
	// "don't show this score" flag beside it would be a rule each of those
	// consumers had to learn separately, and the first one to miss it would
	// publish an F against a product nobody tested.
	//
	// This runs last so it wins over a computed score. That direction is the
	// whole point: voiding exists precisely for runs that *did* produce a
	// number.
	if in.Voided != nil {
		productScorePtr = nil
		scoreWithheldReason = in.Voided.Reason
	}

	coveragePercent := 0.0
	if activeCount > 0 {
		coveragePercent = round2(float64(testedOrPartialCount) / float64(activeCount) * 100)
	}

	misses := sortedUnique(in.ComprehensionMisses)
	// The recall phase's own count of discovered entry points that matched
	// the map — see ScoreInput.RecallMapped for why len(caps) is the wrong
	// numerator and is kept only as the pre-field fallback.
	mapped := len(caps)
	if in.RecallMapped != nil && *in.RecallMapped >= 0 {
		mapped = *in.RecallMapped
	}
	recallPercent := 0.0
	if mapped+len(misses) > 0 {
		recallPercent = round2(float64(mapped) / float64(mapped+len(misses)) * 100)
	}

	rollups := make([]DimensionRollup, 0)
	for _, d := range canonicalDimensions() {
		denom := rollupDenominator[d]
		if denom == 0 {
			continue
		}
		score := round2(rollupNumerator[d] / denom)
		rollups = append(rollups, DimensionRollup{
			Dimension:  d,
			Score:      score,
			Grade:      letterGrade(score),
			SampleSize: rollupSamples[d],
		})
	}

	// Both a delta and a band are claims about a score. With the score withheld
	// there is nothing to difference and nothing to band: a withheld run is not
	// a regression from the last one, and banding 0.0 is how `F` appeared.
	var scoreDelta *float64
	if in.PreviousProductScore != nil && productScorePtr != nil {
		delta := round2(productScore - *in.PreviousProductScore)
		scoreDelta = &delta
	}

	band := BandDecision{}
	if productScorePtr != nil {
		band = strategy.Band(productScore, in.PreviousProductScore)
	}

	lowConfidenceMap := recallPercent < recallFloor

	budget := BudgetOutcome{
		MaxUsd:   in.BudgetMaxUsd,
		SpentUsd: in.BudgetSpentUsd,
		Status:   budgetStatus(in.BudgetMaxUsd, in.BudgetSpentUsd),
	}

	// comprehensionMissesForIntegrity mirrors misses' "nil means none"
	// convention up to the top-level Report field (comprehension_misses is
	// omitempty there — see Report.ComprehensionMisses) but the FR-6.6 block
	// always renders the key, so a consumer reading only ScoreIntegrity
	// never has to special-case a missing field.
	comprehensionMissesForIntegrity := misses
	if comprehensionMissesForIntegrity == nil {
		comprehensionMissesForIntegrity = []string{}
	}

	scoreIntegrity := ScoreIntegrity{
		CoveragePercent:       coveragePercent,
		RecallEstimatePercent: recallPercent,
		RecallFloorPercent:    recallFloor,
		LowConfidenceMap:      lowConfidenceMap,
		ComprehensionMisses:   comprehensionMissesForIntegrity,
		CoverageGaps:          coverageGaps,
		ApplicabilityRewrites: sortedApplicabilityRewrites(applicabilityRewrites),
		CapabilityEdits:       editCounts,
		SkillsBundleVersion:   in.SkillsBundleVersion,
		ScoringStrategy:       strategyID,
		RunnerVersion:         in.RunnerVersion,
		ModelVersion:          in.ModelVersion,
		RunMode:               in.RunMode,
		Budget:                budget,
		EffectiveConfig:       in.EffectiveConfig,
	}

	var scoreInterval *ScoreInterval
	if productScorePtr != nil {
		scoreInterval = ScoreIntervalFor(strategyID, *productScorePtr)
	}

	methodology := methodologyFor(methodologyInput{
		weights:          weights,
		rollupSamples:    rollupSamples,
		coverageNum:      testedOrPartialCount,
		coverageDenom:    activeCount,
		unreachedCount:   unreachedCount,
		coveragePercent:  coveragePercent,
		recallNum:        mapped,
		recallDenom:      mapped + len(misses),
		recallPercent:    recallPercent,
		recallFloor:      recallFloor,
		lowConfidenceMap: lowConfidenceMap,
		applicableDims:   ApplicableDimensions(caps),
		scorableFindings: scorableFindings,
		unconfirmed:      unconfirmedFindings,
		scoreWithheld:    scoreWithheldReason,
		interval:         scoreInterval,
		runMode:          in.RunMode,
		modelVersion:     in.ModelVersion,
		skillsBundle:     in.SkillsBundleVersion,
		effectiveConfig:  in.EffectiveConfig,
		budget:           budget,
	})

	return Report{
		GeneratedAtUnix: in.GeneratedAtUnix,
		ScoringStrategy: strategyID,
		ProductScore:    productScorePtr,
		ProductGrade:    band.Grade,
		Voided:          in.Voided,
		// An interval and a grade range are meaningless without a score to
		// centre them on: a withheld score (ADR 0030) stays withheld, and does
		// not acquire a range around a number that was never published.
		ProductScoreInterval:  scoreInterval,
		ScoreWithheldReason:   scoreWithheldReason,
		GradeHeldByHysteresis: band.Held,
		CoveragePercent:       coveragePercent,
		RecallEstimatePercent: recallPercent,
		RecallFloorPercent:    recallFloor,
		LowConfidenceMap:      recallPercent < recallFloor,
		ComprehensionMisses:   misses,
		IsBaseline:            in.PreviousProductScore == nil,
		ScoreDelta:            scoreDelta,
		Capabilities:          capabilityReports,
		CoverageGaps:          coverageGaps,
		DimensionRollups:      rollups,
		Weights:               weightsAsSortedSlice(weights),
		WeightsAreDefault:     weightsAreDefault || weightsEqual(weights, DefaultDimensionWeights()),
		ScoreIntegrity:        scoreIntegrity,
		Methodology:           methodology,
		UnconfirmedFindings: UnconfirmedFindings{
			Count:    len(unconfirmedFindings),
			Findings: sortedFindings(unconfirmedFindings),
		},
	}, nil
}

// budgetStatus derives BudgetStatus from Input's two caller-supplied cost
// numbers alone — no I/O, no clock, just the "80% of maxBudgetUsd" rule
// docs/CONVENTIONS.md states for when a run's remainder degrades to
// blocked (budget). A zero/negative maxUsd means no ceiling was configured
// for this run.
func budgetStatus(maxUsd, spentUsd float64) BudgetStatus {
	if maxUsd <= 0 {
		return BudgetStatusUnset
	}
	if spentUsd >= maxUsd*BudgetDegradeThreshold {
		return BudgetStatusDegraded
	}
	return BudgetStatusOK
}

// scoreDimensions computes every DimensionScore for capa, in canonical D1-D7
// order, plus the numerator/denominator of its CapabilityScore weighted
// average. Order is canonical (not input order) so floating-point summation
// is identical regardless of how Input.DimensionResults/Findings were
// ordered — this is what makes Score shuffle-invariant.
func scoreDimensions(
	capa models.Capability,
	resultsByCapDim map[string]map[models.Dimension]models.DimensionResult,
	findingsByCapDim map[string]map[models.Dimension][]models.Finding,
	weights map[models.Dimension]float64,
	strategy Strategy,
) (dimScores []DimensionScore, weightedNumerator, weightedDenominator float64) {
	dimScores = make([]DimensionScore, 0)
	dims := resultsByCapDim[capa.CapabilityKey]
	findings := findingsByCapDim[capa.CapabilityKey]

	for _, d := range canonicalDimensions() {
		dr, ok := dims[d]
		if !ok {
			continue
		}
		dimFindings := findings[d]
		score := strategy.DimensionScore(dimFindings)
		effectiveWeight := weights[d] * confidenceMultiplier(dr.Confidence)

		dimScores = append(dimScores, DimensionScore{
			Dimension:       d,
			Score:           score,
			Confidence:      dr.Confidence,
			EffectiveWeight: effectiveWeight,
			BlockedReason:   dr.BlockedReason,
			Rationale:       dr.Rationale,
			FindingCount:    len(dimFindings),
			// Copied, not aliased: every other field here crosses by value,
			// and a Report sharing a pointer with its Input would let a
			// caller mutate a "pure function of its input" after the fact.
			ScenariosRun: copyIntPtr(dr.ScenariosRun),
		})

		// Two confidences carry no score, for reasons that differ everywhere
		// else in this file and not here: blocked measured nothing, and
		// not_applicable had nothing to measure. Either way there is no
		// number to average, so both leave the weighted average untouched.
		if !dr.Confidence.Scores() {
			continue
		}
		weightedNumerator += score / 5 * effectiveWeight
		weightedDenominator += effectiveWeight
	}
	return dimScores, weightedNumerator, weightedDenominator
}

// anchorScore derives a 0-5 dimension score from findings' severities per
// the §6.2 anchor table — see the package doc for the exact rule and its one
// documented simplification. Counting severities is commutative, so this
// function's result never depends on findings' input order.
func anchorScore(findings []models.Finding) int {
	var critical, high, medium, low int
	for _, f := range findings {
		switch f.Severity {
		case models.SeverityCritical:
			critical++
		case models.SeverityHigh:
			high++
		case models.SeverityMedium:
			medium++
		case models.SeverityLow:
			low++
		}
	}
	switch {
	case critical > 0:
		return 0
	case high >= 2:
		return 1
	case high == 1:
		return 2
	case medium > 0:
		return 3
	case low > 0:
		return 4
	default:
		return 5
	}
}

// capabilityStatusFor rolls dimScores up to a CapabilityStatus (PRD §6.4).
//
// It decides only between Tested and Partial. Blocked, Unreached and Excluded
// are decided by the caller, from facts this function cannot see — a zero
// weighted denominator, whether any reaching dimension scored, and the
// capability's provenance. Looking here for "where status is decided" finds
// two of the five answers.
//
// The rule for the two it does own:
// Tested only if every scored dimension is Confidence tested; Partial if any
// scored dimension is partial/inferred, or if some dimensions are blocked
// while others still scored (weightedDenominator > 0 is already guaranteed
// by the caller).
func capabilityStatusFor(dimScores []DimensionScore) CapabilityStatus {
	allTested := true
	for _, ds := range dimScores {
		// A dimension that cannot exist here is not evidence of anything, in
		// either direction. Skipping it entirely is the whole point of the
		// value: an API capability tested to completion on all five
		// dimensions it has reads `tested`, where before it read `partial`
		// for want of a screenshot nobody could have taken.
		if ds.Confidence == models.ConfidenceNotApplicable {
			continue
		}
		if ds.Confidence == models.ConfidenceBlocked {
			allTested = false
			continue
		}
		if ds.Confidence != models.ConfidenceTested {
			allTested = false
		}
	}
	if allTested {
		return CapabilityStatusTested
	}
	return CapabilityStatusPartial
}

// blockedReasonFor picks a human-readable reason for a fully-blocked
// capability's CoverageGap: the first non-empty BlockedReason among its
// dimensions, or an explicit "no dimension results" when none were
// submitted at all.
// reachedOnItsOwnSurface reports whether any of a capability's dimensions rests
// on something the run did *to that capability*. Two conditions, and both are
// load-bearing.
//
// The confidence must be tested or partial. `inferred` deliberately does not
// qualify — see the call site and ADR 0025.
//
// The dimension must be one that could only have been measured against the
// running product. This is the newer half. Six of the seven dimensions reach
// the capability by construction: functional and reliability exercise it,
// usability walks its tab order, visual renders it, performance loads it, and
// security probes it. Documentation, as built, does not — see
// classifyDimensionReach, which is also where to look before assuming that is
// permanent.
//
// Note what this does NOT do: it does not stop a documentation result from
// scoring, and it does not second-guess the confidence the producer reported.
// The producer is the thing that cannot be trusted here — a model asked
// whether it reached something has every fluent answer available — so this
// rule is deterministic and derives from the dimension alone.
func reachedOnItsOwnSurface(dimScores []DimensionScore) bool {
	for _, ds := range dimScores {
		if ds.Confidence != models.ConfidenceTested && ds.Confidence != models.ConfidencePartial {
			continue
		}
		if reachesTheCapability(ds.Dimension) {
			return true
		}
	}
	return false
}

// scoredOnAReachingDimension reports whether any dimension that must reach the
// capability produced a usable score, at any confidence.
//
// The confidence is deliberately not consulted. This predicate decides whether
// a capability is CapabilityStatusUnreached — whether the run addressed it at
// all — and ADR 0025 already settled that an `inferred` claim about a
// capability is an addressing of it that scores at reduced weight. Only a
// capability whose entire non-blocked evidence comes from dimensions that never
// touch it is unreached, and today that means documentation and nothing else.
func scoredOnAReachingDimension(dimScores []DimensionScore) bool {
	for _, ds := range dimScores {
		if !ds.Confidence.Scores() {
			continue
		}
		if reachesTheCapability(ds.Dimension) {
			return true
		}
	}
	return false
}

// reachesTheCapability reports whether measuring this dimension requires having
// reached the capability itself. An unclassified dimension reaches nothing —
// see classifyDimensionReach for why that is the safe direction.
func reachesTheCapability(d models.Dimension) bool {
	reaches, _ := classifyDimensionReach(d)
	return reaches
}

// classifyDimensionReach returns whether a dimension can only be measured by
// reaching the capability, and whether this function has an opinion about it
// at all.
//
// An allowlist, and not a denylist of documentation, on purpose. The failure
// being guarded against is a dimension quietly certifying ground the run never
// covered, so the safe direction for a dimension nobody has classified yet is
// "earns no coverage": a new dimension then under-reports until somebody
// decides, which a reader can see and correct, rather than over-reporting
// silently, which is the failure mode that produced this function.
//
// `classified` is what makes that safety visible instead of merely quiet.
// Without it the default arm is indistinguishable from a considered `false`,
// and D7 could ship reaching the product on every call and still earn no
// coverage, with nothing anywhere to say so. TestEveryDimensionIsClassified
// fails the moment canonicalDimensions grows a member this switch does not
// name.
func classifyDimensionReach(d models.Dimension) (reaches, classified bool) {
	switch d {
	case models.DimensionFunctional,
		models.DimensionReliability,
		models.DimensionUsability,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity:
		return true, true
	case models.DimensionDocumentation:
		// A statement about D4 as it is built, not about the dimension in
		// principle, and the distinction is worth stating precisely because
		// the PRD points the other way.
		//
		// PRD §7.4 defines D4's sufficiency sub-criterion as empirical: a
		// subagent gets the documentation and nothing else and tries to
		// complete the capability's primary task *against the running
		// product*. That subagent does not exist. What exists is a producer
		// whose only tool is `capture_doc`, which reads the mounted checkout —
		// nothing in D4's tool set opens a browser, a device or an endpoint.
		// Its prompt does say in-product help counts, but it has no way to go
		// and read any, so on every surface the run could not enter, a
		// truthful `documentation: tested` is compatible with never having
		// built the app.
		//
		// So this arm flips to `true, true` on the day §7.4's subagent ships,
		// and not before. Until then the safe answer and the accurate one are
		// the same.
		return false, true
	default:
		return false, false
	}
}

// unreachedReasonFor names what stopped the run from reaching a capability that
// was nonetheless scored. It looks only at the dimensions that would have had
// to reach it: the documentation result is why the capability has a score at
// all, so quoting it here would answer the wrong question.
func unreachedReasonFor(dimScores []DimensionScore) string {
	for _, ds := range dimScores {
		if ds.Confidence == models.ConfidenceNotApplicable {
			continue
		}
		if reachesTheCapability(ds.Dimension) && ds.BlockedReason != "" {
			return ds.BlockedReason
		}
	}
	// No blocked_reason to quote. Either the producers returned `inferred`
	// rather than blocking, or they emitted nothing for this capability at
	// all. Both mean the same thing to a reader and neither is a defect in
	// the product, so say the true and useful part rather than inventing a
	// cause.
	return "unreached: only this capability's documentation was assessed, which is read from the repository — nothing in this run exercised the capability itself"
}

// withheldReasonFor names, in the reader's terms, why there is no score. The
// four cases are genuinely different to whoever has to act on the report: a
// map with nothing in it is a comprehension problem, capabilities that were all
// excluded is a scoping decision, capabilities that were all blocked is an
// access or environment problem the coverage gaps below already itemise, and
// capabilities that were all unreached is the one a reader is most likely to
// misread — the run produced documentation scores, so the report is visibly
// full of numbers, and none of them is about the product running.
func withheldReasonFor(activeCount, unreachedCount, mappedCount int) string {
	switch {
	case mappedCount == 0:
		return "No capability was mapped for this run, so there was nothing to score."
	case activeCount == 0:
		return "Every mapped capability was excluded from scope, so no capability was scored."
	case unreachedCount > 0:
		return fmt.Sprintf(
			"No capability in scope was reached. Documentation was assessed for %d of them from the repository, "+
				"which is why they carry a documentation score, but nothing in this run exercised the capabilities "+
				"themselves — so there is no product score to report. See the coverage gaps for what stopped each one.",
			unreachedCount,
		)
	default:
		return "Every capability in scope was blocked, so no capability was scored. This is a statement about what the run could reach, not about the product — see the coverage gaps for what stopped each one."
	}
}

func blockedReasonFor(dimScores []DimensionScore) string {
	// not_applicable results carry a reason in the same field, and quoting
	// one here would answer a question nobody asked: "no rendered interface
	// to measure" is a true sentence about D5 and a false explanation of why
	// the whole capability went unscored.
	blockedSeen := false
	for _, ds := range dimScores {
		if ds.Confidence == models.ConfidenceNotApplicable {
			continue
		}
		blockedSeen = true
		if ds.BlockedReason != "" {
			return ds.BlockedReason
		}
	}
	if len(dimScores) == 0 {
		return "no dimension results submitted"
	}
	// Every result was not_applicable, so "all attempted dimensions blocked"
	// is a false sentence twice over: nothing was attempted and nothing was
	// blocked. What actually happened is that no dimension which could exist
	// for this capability produced a result — a gap in the run, and one whose
	// remedy is nothing like unblocking something.
	//
	// Reachable without anyone writing not_applicable by hand: the phases
	// backfill `blocked` rows for capabilities a producer returned nothing
	// for, and NormalizeApplicability rewrites the D3/D5 ones on an API
	// surface. A capability whose only rows are those backfills arrives here
	// with nothing but not_applicable.
	if !blockedSeen {
		return "not_assessed: every dimension reported for this capability is one that cannot exist on its surface, so nothing was measured. This is a gap in the run, not something that blocked it."
	}
	return "all attempted dimensions blocked"
}

// sortedApplicabilityRewrites orders the rewrites by capability then
// dimension, so a Report stays shuffle-invariant: NormalizeApplicability walks
// Input.DimensionResults in the caller's order, and that order is not part of
// the Input's meaning.
func sortedApplicabilityRewrites(in []RewrittenApplicability) []RewrittenApplicability {
	out := make([]RewrittenApplicability, len(in))
	copy(out, in)
	sort.Slice(out, func(i, j int) bool {
		if out[i].CapabilityKey != out[j].CapabilityKey {
			return out[i].CapabilityKey < out[j].CapabilityKey
		}
		return out[i].Dimension < out[j].Dimension
	})
	return out
}

func copyIntPtr(v *int) *int {
	if v == nil {
		return nil
	}
	out := *v
	return &out
}

func confidenceMultiplier(c models.Confidence) float64 {
	switch c {
	case models.ConfidenceTested:
		return ConfidenceWeightTested
	case models.ConfidencePartial:
		return ConfidenceWeightPartial
	case models.ConfidenceInferred:
		return ConfidenceWeightInferred
	case models.ConfidenceBlocked:
		return ConfidenceWeightBlocked
	case models.ConfidenceNotApplicable:
		return ConfidenceWeightNotApplicable
	default:
		return 0
	}
}

func criticalityWeight(c models.Criticality) float64 {
	switch c {
	case models.CriticalityCritical:
		return CriticalityWeightCritical
	case models.CriticalityHigh:
		return CriticalityWeightHigh
	case models.CriticalityMedium:
		return CriticalityWeightMedium
	case models.CriticalityLow:
		return CriticalityWeightLow
	default:
		return 0
	}
}

// partitionUnconfirmed splits findings into the subset that participates in
// dimension scoring and the subset whose Source is FindingSourceUnconfirmed
// (FR-3.3), which never does. Order within each returned slice matches
// findings' order — sortedFindings is what makes the unconfirmed side
// shuffle-invariant for the Report.
func partitionUnconfirmed(findings []models.Finding) (scorable, unconfirmed []models.Finding) {
	scorable = make([]models.Finding, 0, len(findings))
	unconfirmed = make([]models.Finding, 0)
	for _, f := range findings {
		if f.Source == models.FindingSourceUnconfirmed {
			unconfirmed = append(unconfirmed, f)
			continue
		}
		scorable = append(scorable, f)
	}
	return scorable, unconfirmed
}

// sortedFindings returns a never-nil copy of findings sorted by their JSON
// representation, so Report.UnconfirmedFindings.Findings never depends on
// Input.Findings' order (shuffle-invariance, like sortedUnique above).
func sortedFindings(findings []models.Finding) []models.Finding {
	out := make([]models.Finding, len(findings))
	copy(out, findings)
	sort.Slice(out, func(i, j int) bool {
		bi, _ := json.Marshal(out[i])
		bj, _ := json.Marshal(out[j])
		return string(bi) < string(bj)
	})
	return out
}

func indexFindings(findings []models.Finding) map[string]map[models.Dimension][]models.Finding {
	out := make(map[string]map[models.Dimension][]models.Finding, len(findings))
	for _, f := range findings {
		byDim, ok := out[f.CapabilityKey]
		if !ok {
			byDim = make(map[models.Dimension][]models.Finding)
			out[f.CapabilityKey] = byDim
		}
		byDim[f.Dimension] = append(byDim[f.Dimension], f)
	}
	return out
}

func indexDimensionResults(results []models.DimensionResult) map[string]map[models.Dimension]models.DimensionResult {
	out := make(map[string]map[models.Dimension]models.DimensionResult, len(results))
	for _, r := range results {
		byDim, ok := out[r.CapabilityKey]
		if !ok {
			byDim = make(map[models.Dimension]models.DimensionResult)
			out[r.CapabilityKey] = byDim
		}
		byDim[r.Dimension] = r
	}
	return out
}

// sortedUnique de-duplicates and sorts in, dropping empty strings, so
// Report.ComprehensionMisses and the recall count never depend on
// Input.ComprehensionMisses' order or on accidental duplicates.
func sortedUnique(in []string) []string {
	set := make(map[string]struct{}, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		set[s] = struct{}{}
	}
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for s := range set {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func weightsAsSortedSlice(w map[models.Dimension]float64) []DimensionWeight {
	out := make([]DimensionWeight, 0, len(w))
	for _, d := range canonicalDimensions() {
		if v, ok := w[d]; ok {
			out = append(out, DimensionWeight{Dimension: d, Weight: v})
		}
	}
	return out
}

func weightsEqual(a, b map[models.Dimension]float64) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		bv, ok := b[k]
		if !ok || math.Abs(v-bv) > 1e-9 {
			return false
		}
	}
	return true
}

// round2 rounds to 2 decimal places. It is a pure function of its argument,
// so applying it in canonical-order computations never threatens
// shuffle-invariance.
func round2(f float64) float64 {
	return math.Round(f*100) / 100
}

// validate rejects Input that would make Score's arithmetic meaningless or
// silently wrong: unknown capability references, duplicate keys, a blocked
// DimensionResult with no reason, an out-of-vocabulary enum on a
// hand-constructed (not JSON-unmarshalled) struct, or a weighting profile
// that does not sum to 1.0.
func validate(in Input) error {
	capIndex := make(map[string]models.Capability, len(in.Capabilities))
	for _, c := range in.Capabilities {
		if c.CapabilityKey == "" {
			return fmt.Errorf("capability has empty capability_key: %w", apperr.ErrInvalidInput)
		}
		if !isValidCriticality(c.Criticality) {
			return fmt.Errorf("capability %q: invalid criticality %q: %w", c.CapabilityKey, c.Criticality, apperr.ErrInvalidInput)
		}
		if _, dup := capIndex[c.CapabilityKey]; dup {
			return fmt.Errorf("duplicate capability_key %q: %w", c.CapabilityKey, apperr.ErrConflict)
		}
		if c.Provenance == models.ProvenanceUserRemoved && c.ExclusionReason == "" {
			return fmt.Errorf("capability %q: user_removed without exclusion_reason: %w", c.CapabilityKey, apperr.ErrInvalidInput)
		}
		capIndex[c.CapabilityKey] = c
	}

	drSeen := make(map[string]struct{}, len(in.DimensionResults))
	for _, dr := range in.DimensionResults {
		if !isValidDimension(dr.Dimension) {
			return fmt.Errorf("dimension result %s/%s: invalid dimension: %w", dr.CapabilityKey, dr.Dimension, apperr.ErrInvalidInput)
		}
		if !isValidConfidence(dr.Confidence) {
			return fmt.Errorf("dimension result %s/%s: invalid confidence %q: %w", dr.CapabilityKey, dr.Dimension, dr.Confidence, apperr.ErrInvalidInput)
		}
		if _, ok := capIndex[dr.CapabilityKey]; !ok {
			return fmt.Errorf("dimension result references unknown capability_key %q: %w", dr.CapabilityKey, apperr.ErrInvalidInput)
		}
		key := dr.CapabilityKey + "\x00" + string(dr.Dimension)
		if _, dup := drSeen[key]; dup {
			return fmt.Errorf("duplicate dimension result for %s/%s: %w", dr.CapabilityKey, dr.Dimension, apperr.ErrConflict)
		}
		drSeen[key] = struct{}{}
		if !dr.Confidence.Scores() && dr.BlockedReason == "" {
			return fmt.Errorf("dimension result %s/%s: %s without blocked_reason: %w", dr.CapabilityKey, dr.Dimension, dr.Confidence, apperr.ErrInvalidInput)
		}
	}

	for _, f := range in.Findings {
		if !isValidDimension(f.Dimension) {
			return fmt.Errorf("finding for %s: invalid dimension %q: %w", f.CapabilityKey, f.Dimension, apperr.ErrInvalidInput)
		}
		if !isValidSeverity(f.Severity) {
			return fmt.Errorf("finding for %s/%s: invalid severity %q: %w", f.CapabilityKey, f.Dimension, f.Severity, apperr.ErrInvalidInput)
		}
		if _, ok := capIndex[f.CapabilityKey]; !ok {
			return fmt.Errorf("finding references unknown capability_key %q: %w", f.CapabilityKey, apperr.ErrInvalidInput)
		}
		key := f.CapabilityKey + "\x00" + string(f.Dimension)
		if _, ok := drSeen[key]; !ok {
			return fmt.Errorf("finding for %s/%s has no corresponding dimension result: %w", f.CapabilityKey, f.Dimension, apperr.ErrInvalidInput)
		}
	}

	if in.DimensionWeights != nil {
		var sum float64
		for d, w := range in.DimensionWeights {
			if !isValidDimension(d) {
				return fmt.Errorf("dimension weight for invalid dimension %q: %w", d, apperr.ErrInvalidInput)
			}
			if w < 0 {
				return fmt.Errorf("negative dimension weight for %q: %w", d, apperr.ErrInvalidInput)
			}
			sum += w
		}
		if math.Abs(sum-1.0) > 1e-9 {
			return fmt.Errorf("dimension weights must sum to 1.0, got %v: %w", sum, apperr.ErrInvalidInput)
		}
	}

	if in.RecallFloorPercent < 0 || in.RecallFloorPercent > 100 {
		return fmt.Errorf("recall floor percent %v out of [0,100]: %w", in.RecallFloorPercent, apperr.ErrInvalidInput)
	}

	if in.BudgetMaxUsd < 0 {
		return fmt.Errorf("budget max usd %v is negative: %w", in.BudgetMaxUsd, apperr.ErrInvalidInput)
	}
	if in.BudgetSpentUsd < 0 {
		return fmt.Errorf("budget spent usd %v is negative: %w", in.BudgetSpentUsd, apperr.ErrInvalidInput)
	}

	// RunMode is permitted to be empty (mirroring RunnerVersion/ModelVersion
	// — no hand-off has supplied one yet), but a non-empty value must be one
	// of the closed live/replay vocabulary rather than silently accepted
	// garbage that would later fail ScoreIntegrity.MarshalJSON with a less
	// actionable error far from the actual bad input.
	if in.RunMode != "" && !in.RunMode.IsValid() {
		return fmt.Errorf("run_mode %q is not one of live/replay: %w", in.RunMode, apperr.ErrInvalidInput)
	}

	return nil
}

func isValidDimension(d models.Dimension) bool {
	switch d {
	case models.DimensionFunctional, models.DimensionReliability, models.DimensionUsability,
		models.DimensionDocumentation, models.DimensionVisual, models.DimensionPerformance, models.DimensionSecurity:
		return true
	}
	return false
}

func isValidSeverity(s models.Severity) bool {
	switch s {
	case models.SeverityCritical, models.SeverityHigh, models.SeverityMedium, models.SeverityLow:
		return true
	}
	return false
}

func isValidCriticality(c models.Criticality) bool {
	switch c {
	case models.CriticalityCritical, models.CriticalityHigh, models.CriticalityMedium, models.CriticalityLow:
		return true
	}
	return false
}

func isValidConfidence(c models.Confidence) bool {
	switch c {
	case models.ConfidenceTested, models.ConfidencePartial, models.ConfidenceInferred, models.ConfidenceBlocked, models.ConfidenceNotApplicable:
		return true
	}
	return false
}
