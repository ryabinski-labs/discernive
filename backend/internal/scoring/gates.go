package scoring

import (
	"fmt"
	"sort"
)

// Package-level pure arithmetic for the four M0 gates (docs/PRD.md §11
// NFR-9, NFR-14, NFR-15, NFR-16; docs/PRD.md §13's M0 exit criteria). These
// are the same kind of pure, deterministic function Score() itself is built
// from — hard invariant: scoring arithmetic is Go-only, in internal/scoring,
// no I/O, no clock, no randomness — so backend/cmd/harness calls these
// against real fixture-derived inputs instead of reimplementing the
// formulas itself.
//
// None of these functions reads a fixture, calls a model, or knows what
// "synthetic" means — that judgment belongs to the caller. backend/cmd/
// harness must refuse to call these against capture:"synthetic" inputs and
// publish the literal word UNMEASURED instead (see docs/m0-gates.md). A
// function down here computing a plausible-looking number does not make
// that number a measurement.

// RecallPercent is NFR-15: mapped capabilities ÷ independently-discovered
// surface (mapped+misses), expressed as a percentage in [0, 100] and
// rounded to 2 decimal places the same way Score() rounds every percentage
// it publishes. mapped+misses == 0 returns 0, not NaN — an empty corpus has
// no recall to report, but whether that's reportable at all is the
// caller's decision, not this function's.
func RecallPercent(mapped, misses int) float64 {
	total := mapped + misses
	if total <= 0 {
		return 0
	}
	return round2(float64(mapped) / float64(total) * 100)
}

// ScoreSpread is NFR-9: max−min of N≥2 repeat-run Product Scores from the
// same commit. Returns 0 for fewer than 2 scores — a single run has no
// spread to report, the same reasoning as RecallPercent's empty-corpus
// case.
func ScoreSpread(scores []float64) float64 {
	if len(scores) < 2 {
		return 0
	}
	min, max := scores[0], scores[0]
	for _, s := range scores[1:] {
		if s < min {
			min = s
		}
		if s > max {
			max = s
		}
	}
	return round2(max - min)
}

// PairwiseJaccard is the Jaccard similarity |A∩B|/|A∪B| of two finding-
// fingerprint sets. Two empty sets are defined as perfectly similar (1.0):
// two runs that both found nothing agree completely, not zero.
func PairwiseJaccard(a, b []string) float64 {
	setA := toSet(a)
	setB := toSet(b)
	if len(setA) == 0 && len(setB) == 0 {
		return 1
	}
	intersection := 0
	for k := range setA {
		if setB[k] {
			intersection++
		}
	}
	union := len(setA) + len(setB) - intersection
	if union == 0 {
		return 1
	}
	return round2(float64(intersection) / float64(union))
}

// MeanPairwiseJaccard is NFR-14: finding-set stability across N≥5 repeat
// runs of the same commit, defined as the mean of PairwiseJaccard over
// every unordered pair of runs (C(N,2) pairs) — not just consecutive pairs
// or a single min/max — so one outlier run among five isn't averaged away
// by four that agree with each other but not with it, any more than the
// reverse.
func MeanPairwiseJaccard(runs [][]string) float64 {
	if len(runs) < 2 {
		return 0
	}
	sum := 0.0
	pairs := 0
	for i := 0; i < len(runs); i++ {
		for j := i + 1; j < len(runs); j++ {
			sum += PairwiseJaccard(runs[i], runs[j])
			pairs++
		}
	}
	if pairs == 0 {
		return 0
	}
	return round2(sum / float64(pairs))
}

// MedianCostUsd picks the median of N repeat-run costs. NFR-16 is measured
// against "a representative run", and the median is the standard way to
// pick a representative value out of N noisy repeats without letting one
// outlier run set the gate.
func MedianCostUsd(costs []float64) float64 {
	if len(costs) == 0 {
		return 0
	}
	sorted := append([]float64(nil), costs...)
	sort.Float64s(sorted)
	mid := len(sorted) / 2
	if len(sorted)%2 == 1 {
		return round2(sorted[mid])
	}
	return round2((sorted[mid-1] + sorted[mid]) / 2)
}

// CostPercentOfListPrice is NFR-16: cost per Standard-scope run as a
// percentage of that run's list price. The gate target is ≤10%; this
// function only computes the percentage — it does not decide pass/fail.
// docs/m0-gates.md is deliberately never rendered as a PASS/FAIL table (see
// backend/cmd/harness).
func CostPercentOfListPrice(costUsd, listPriceUsd float64) float64 {
	if listPriceUsd <= 0 {
		return 0
	}
	return round2(costUsd / listPriceUsd * 100)
}

// NFR16RepresentativenessCorpusFloor is docs/PRD.md §11 line 650's own
// scope for NFR-16: "a representative (30+ capability) repo". A corpus
// scored below this floor measures something real, but not what the gate
// promises — see NFR16RepresentativenessCaveat.
const NFR16RepresentativenessCorpusFloor = 30

// NFR16RepresentativenessCaveat reports whether an archetype of
// capabilityCount capabilities (samples/ground-truth/<archetype>.json's own
// count — the independently-authored reference-corpus size, not a live
// run's possibly-incomplete discovered count) falls short of NFR-16's
// representative-repo floor and, if so, the exact caveat sentence that must
// accompany every NFR-16 percentage computed from it, in the same table
// cell as the percentage — never a footnote, never a bare percentage. More
// capabilities means more amortized comprehension cost spread across more
// findings, not less, so a percentage measured on a smaller-than-30 corpus
// understates what a real Standard run against a representative repo would
// cost. applies is false (caveat is "") once capabilityCount reaches the
// floor — this function is the single place that decision is made, so it
// cannot be silently dropped by a caller that forgets to check corpus size.
func NFR16RepresentativenessCaveat(capabilityCount int) (caveat string, applies bool) {
	if capabilityCount >= NFR16RepresentativenessCorpusFloor {
		return "", false
	}
	return fmt.Sprintf(
		"measured on a %d-capability corpus against the NFR's %d+ representative repo, so this figure UNDERSTATES a real Standard run, plausibly ~2x",
		capabilityCount, NFR16RepresentativenessCorpusFloor,
	), true
}

func toSet(items []string) map[string]bool {
	set := make(map[string]bool, len(items))
	for _, item := range items {
		set[item] = true
	}
	return set
}

// SurfaceStability is NFR-14 measured on one surface rather than on a whole
// run: the mean pairwise Jaccard of the finding sets the repeat runs produced
// *there*, alongside the denominator a reader needs to know what the ratio is
// worth.
//
// #259: the single number NFR-14 publishes is an average over every surface a
// run touched, and averages hide exactly the thing this measurement exists to
// catch. A product with a stable web surface and an unstable one elsewhere
// reports a healthy overall Jaccard; the instability is real, concentrated, and
// the number says nothing about where it is — so the response ("the harness is
// fine") is wrong in the one place it matters.
type SurfaceStability struct {
	// Surface is the capability's own `surface` value, or the empty string for
	// findings that resolved to no capability in the run's map — which is
	// reported as its own row rather than folded into a real surface. A run's
	// unattributable findings are a fact about the run, and hiding them inside
	// `web` would be a different measurement wearing the same name.
	Surface string
	// Jaccard is MeanPairwiseJaccard over the runs that measured this surface.
	Jaccard float64
	// MeasuredBy is how many runs had this surface in scope at all. A surface
	// two runs out of five reached has a Jaccard computed from one pair, and a
	// reader who cannot see that reads it as five runs agreeing.
	MeasuredBy int
	// FindingsByRun is how many findings each measuring run contributed here,
	// in run order. This is the denominator: a surface with two findings has a
	// Jaccard that means very little, and per the reporting rule the reader
	// needs the true denominator rather than a bare ratio.
	FindingsByRun []int
}

// MeanPairwiseJaccardBySurface is NFR-14 split by surface. Each element of
// runs maps a surface to that run's finding fingerprints on it.
//
// A surface's *presence* as a key means the run had it in scope; an empty
// slice under a present key means the run measured it and found nothing. The
// two are not the same and must not be collapsed: PairwiseJaccard scores two
// empty sets as 1.0 — two runs that both found nothing do agree completely —
// but a run that never reached a surface has not agreed about anything there,
// and counting it as agreement would turn an unreached surface into a stable
// one. Callers therefore seed the key from the run's own capability map, not
// from its findings.
//
// The result is sorted by surface so a report and its diff are stable.
func MeanPairwiseJaccardBySurface(runs []map[string][]string) []SurfaceStability {
	surfaces := map[string]struct{}{}
	for _, run := range runs {
		for surface := range run {
			surfaces[surface] = struct{}{}
		}
	}

	stability := make([]SurfaceStability, 0, len(surfaces))
	for surface := range surfaces {
		sets := make([][]string, 0, len(runs))
		counts := make([]int, 0, len(runs))
		for _, run := range runs {
			fingerprints, measured := run[surface]
			if !measured {
				continue
			}
			sets = append(sets, fingerprints)
			counts = append(counts, len(fingerprints))
		}
		stability = append(stability, SurfaceStability{
			Surface:       surface,
			Jaccard:       MeanPairwiseJaccard(sets),
			MeasuredBy:    len(sets),
			FindingsByRun: counts,
		})
	}
	sort.Slice(stability, func(i, j int) bool { return stability[i].Surface < stability[j].Surface })
	return stability
}

// SurfaceEnumeration is one surface's capability count across N repeat
// comprehension captures of the same commit.
//
// Enumeration spread is a rule, not noise, and the total actively misleads.
// This repository's own target-web captures read 15/15/26/26/27 as totals — a
// range to be narrowed. Split by surface they are two clusters with nothing
// between them: web barely moves while api is either 2 or 14–15, because a run
// either lists an HTTP endpoint behind a web form as its own capability or
// treats it as that form's implementation detail. One unstated modelling rule
// moves the total by eleven, and no amount of repeating narrows it.
// See ADR 0032.
type SurfaceEnumeration struct {
	Surface string
	// CountByRun is the capability count on this surface, one per capture, in
	// capture order. The denominator: a spread of 1 over two captures and a
	// spread of 1 over nine are not the same claim.
	CountByRun []int
	Min        int
	Max        int
	// Spread is Max−Min. Zero when a single capture measured this surface,
	// which is why CountByRun has to be read beside it.
	Spread int
}

// EnumerationSpreadBySurface splits capability counts by surface across repeat
// comprehension captures. Each element of captures maps a surface to how many
// capabilities that capture enumerated on it.
//
// Unlike MeanPairwiseJaccardBySurface, an absent key here is a real zero: a
// comprehension capture enumerates the whole product, so a surface it did not
// list is a surface it found nothing on — which is exactly the disagreement
// worth measuring, and the shape target-web's api column takes when a run
// folds an endpoint into the form in front of it. Callers therefore pass only
// what each capture actually enumerated, and every surface any capture named
// is counted across all of them.
//
// Sorted by surface, so a report and its diff are stable.
func EnumerationSpreadBySurface(captures []map[string]int) []SurfaceEnumeration {
	surfaces := map[string]struct{}{}
	for _, capture := range captures {
		for surface := range capture {
			surfaces[surface] = struct{}{}
		}
	}

	enumerations := make([]SurfaceEnumeration, 0, len(surfaces))
	for surface := range surfaces {
		counts := make([]int, 0, len(captures))
		low, high := 0, 0
		for i, capture := range captures {
			count := capture[surface]
			counts = append(counts, count)
			if i == 0 || count < low {
				low = count
			}
			if i == 0 || count > high {
				high = count
			}
		}
		enumerations = append(enumerations, SurfaceEnumeration{
			Surface:    surface,
			CountByRun: counts,
			Min:        low,
			Max:        high,
			Spread:     high - low,
		})
	}
	sort.Slice(enumerations, func(i, j int) bool { return enumerations[i].Surface < enumerations[j].Surface })
	return enumerations
}
