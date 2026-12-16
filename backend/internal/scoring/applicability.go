package scoring

import (
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// Applicability answers one question for one (dimension, surface) pair: could
// this dimension exist here at all?
//
// It exists because a run cannot otherwise tell two very different silences
// apart. A browser-based usability probe handed an HTTP endpoint and a
// browser-based performance probe handed the same endpoint both return
// nothing, and until this file both said "blocked" — the same word the run
// uses for a login it could not complete and a device it did not have. One of
// those two is a property of the endpoint: an API has no interface a person
// tab-navigates, and no run, probe or budget will ever produce one. The other
// is a property of this platform: an endpoint's latency is entirely
// measurable and our probe just happens to drive a browser.
//
// Collapsing them costs the report its two most load-bearing numbers at once.
// Coverage counts the second kind against reach, which is right, and the first
// kind too, which is not — a self-test run reported 44.5% where the honest
// figure was 62.5%. And CapabilityStatus falls to partial the moment any
// dimension is unscored, so an API capability tested to completion on every
// dimension it has was published as partially assessed for want of a
// screenshot that cannot be taken.
//
// # Why the matrix is here and not in the prompt
//
// The producers already know which capabilities they cannot reach — every one
// of them is told to say so, and they do. What they cannot be given is the
// authority to decide which of those two kinds it was. A dimension a model may
// declare inapplicable is a dimension a model may decline, and the decline is
// cheaper than the measurement every time. So the producer reports
// not_applicable as a claim, and Normalize below is what makes it a fact: a
// claim this matrix disagrees with is rewritten to blocked, keeps its reason,
// and lands back in the coverage gaps where a reader can see it.
//
// This is classifyDimensionReach's argument one axis over, and it resolves the
// same way: an unclassified pair earns nothing. A surface nobody has thought
// about yet is treated as one where every dimension applies, so a new surface
// under-reports visibly rather than excusing itself silently.
type Applicability int

const (
	// ApplicabilityMeasurable means the dimension exists for this surface.
	// A result that carries no score for such a pair is a coverage gap,
	// whatever the producer called it.
	ApplicabilityMeasurable Applicability = iota

	// ApplicabilityNotApplicable means the dimension cannot exist for this
	// surface. There is no artifact to capture, no interface to operate, no
	// rendering to judge — not for want of a tool but for want of a thing.
	ApplicabilityNotApplicable
)

// applicabilityOf returns whether dimension d can be measured against surface
// s, and whether this function has an opinion at all.
//
// `classified` carries the same weight it does in classifyDimensionReach.
// Without it the default arm is indistinguishable from a considered
// "measurable", and a surface added to models.Surface next year would inherit
// a silent answer nobody chose. TestEveryDimensionSurfacePairIsClassified
// fails the moment either enum grows a member this switch does not name.
func applicabilityOf(d models.Dimension, s models.Surface) (a Applicability, classified bool) {
	switch d {
	// D1, D2, D4, D6 and D7 apply everywhere, each for its own reason.
	//
	// Functional and reliability are what a capability IS — a background job
	// either does its work or does not, and either survives a bad input or
	// does not. Documentation is assessed against the repository, so it is
	// available for a capability on a surface the run never entered (which is
	// its own problem, and CapabilityStatusUnreached is what handles it).
	//
	// Performance and security are the two worth stating out loud, because
	// both are unmeasured today on most surfaces and it would be convenient
	// to call them inapplicable. They are not. A CLI invocation has a
	// duration; a background job has a throughput and a queue depth; a
	// cron-triggered worker running with more privilege than it needs is a
	// security defect whether or not anything can currently observe it. Every
	// one of those is a real property of the product that this platform
	// cannot yet see, and a real property nobody can see is precisely what
	// "blocked" is for.
	case models.DimensionFunctional,
		models.DimensionReliability,
		models.DimensionDocumentation,
		models.DimensionPerformance,
		models.DimensionSecurity:
		if !knownSurface(s) {
			return ApplicabilityMeasurable, false
		}
		return ApplicabilityMeasurable, true

	// D3 — usability. PRD §7.4 scopes this dimension to a human interface:
	// whether a person can find the control, reach it from the keyboard, tell
	// what it does and recover when it goes wrong. A CLI has all of that
	// (help text, flag names, error messages, exit codes) and a mobile app
	// obviously does, so both are measurable and both are simply unmeasured
	// today — the probe drives a browser. An HTTP endpoint and a background
	// job have no such interface: their consumer is a program, and a
	// program's ergonomics are the API-design half of D4 rather than
	// anything D3's rubric can score.
	case models.DimensionUsability:
		switch s {
		case models.SurfaceWeb, models.SurfaceCLI, models.SurfaceMobile:
			return ApplicabilityMeasurable, true
		case models.SurfaceAPI, models.SurfaceBackground:
			return ApplicabilityNotApplicable, true
		}
		return ApplicabilityMeasurable, false

	// D5 — visual. The narrowest of the seven, and the only one whose subject
	// is a rendering. Web and mobile render; an endpoint, a command and a
	// worker do not.
	//
	// A CLI is the arguable one — terminal output has alignment, colour and
	// truncation, and a person does look at it. It is called inapplicable
	// here because D5's rubric is layout, hierarchy, spacing and visual
	// consistency against a design language, and none of those four
	// transfers. If a text-rendering rubric ever ships, this arm is the line
	// to change, and it should change rather than being worked around.
	case models.DimensionVisual:
		switch s {
		case models.SurfaceWeb, models.SurfaceMobile:
			return ApplicabilityMeasurable, true
		case models.SurfaceAPI, models.SurfaceCLI, models.SurfaceBackground:
			return ApplicabilityNotApplicable, true
		}
		return ApplicabilityMeasurable, false
	}
	return ApplicabilityMeasurable, false
}

// knownSurface reports whether s is a member of models.Surface this file has
// been shown. It exists so the always-measurable arm above can still report
// `classified: false` for a surface added later — otherwise that arm would
// swallow every new surface as a considered decision, which is the one thing
// the classified flag is for.
func knownSurface(s models.Surface) bool {
	switch s {
	case models.SurfaceWeb, models.SurfaceAPI, models.SurfaceCLI, models.SurfaceMobile, models.SurfaceBackground:
		return true
	}
	return false
}

// IsClassified reports whether this file has a deliberate answer for the
// (dimension, surface) pair — exported so a test can assert that every pair in
// the two enums has one, which is what stops a surface added later from
// inheriting a default nobody chose.
func IsClassified(d models.Dimension, s models.Surface) bool {
	_, classified := applicabilityOf(d, s)
	return classified
}

// IsApplicable reports whether dimension d can be measured against surface s.
// An unclassified pair reports true: a dimension nobody has ruled out is one
// the run still owes an answer for.
func IsApplicable(d models.Dimension, s models.Surface) bool {
	a, _ := applicabilityOf(d, s)
	return a == ApplicabilityMeasurable
}

// NotApplicableReason is the sentence a Report carries for a dimension that
// cannot exist on this surface. It is written here rather than taken from the
// producer for the same reason the classification is: the producer's own
// wording for these ranged from "This capability has no web interface to
// measure" to the single word "api", and a reader deserves the same sentence
// every time regardless of which model wrote the result.
func NotApplicableReason(d models.Dimension, s models.Surface) string {
	switch d {
	case models.DimensionUsability:
		return "not_applicable: a " + string(s) + " capability has no human interface to operate, so there is no usability to measure. This is a property of the capability, not a gap in the run."
	case models.DimensionVisual:
		return "not_applicable: a " + string(s) + " capability renders nothing, so there is no visual design to judge. This is a property of the capability, not a gap in the run."
	}
	return "not_applicable: this dimension does not exist for a " + string(s) + " capability. This is a property of the capability, not a gap in the run."
}

// RewrittenApplicability records one producer claim this package overruled,
// so the correction is disclosed rather than applied invisibly.
//
// A run whose producers systematically mislabel gaps as inapplicable is a run
// worth knowing about — it is the failure this whole file was built to catch,
// and catching it silently would leave the next reader with a clean report
// and no way to tell that anything had been fixed.
type RewrittenApplicability struct {
	CapabilityKey string           `json:"capability_key"`
	Dimension     models.Dimension `json:"dimension"`
	Surface       models.Surface   `json:"surface"`

	// From and To are the producer's confidence and this package's. Today
	// From is always not_applicable and To is always blocked; both are
	// carried anyway so a future correction in the other direction does not
	// need a new type to be readable.
	From models.Confidence `json:"from"`
	To   models.Confidence `json:"to"`
}

// NormalizeApplicability reconciles every producer-authored confidence against
// the matrix above, returning the corrected results and a record of each
// change. Input is never mutated — Score is a pure function of its Input, and
// a normalizer that edited the caller's slice in place would quietly end that.
//
// Two corrections, and they run in both directions on purpose:
//
//   - not_applicable on a pair the matrix calls measurable becomes blocked.
//     This is the one that matters: it is the escape hatch closing, and
//     without it the value added here is worth more to a producer than any
//     measurement it could have made.
//
//   - blocked on a pair the matrix calls inapplicable becomes not_applicable,
//     with this package's reason replacing the producer's. Existing producers
//     already emit exactly this — 123 of them in the run that prompted the
//     change — and rewriting it here means the fix lands on runs whose
//     prompts have not caught up, including every run already in the database
//     when a report is regenerated.
//
// A capability whose surface is unknown to models.Surface is left entirely
// alone: an unclassified pair earns no correction in either direction, which
// keeps a new surface visibly under-reported rather than silently excused.
func NormalizeApplicability(
	results []models.DimensionResult,
	capabilities []models.Capability,
) (normalized []models.DimensionResult, rewritten []RewrittenApplicability) {
	surfaceOf := make(map[string]models.Surface, len(capabilities))
	for _, capa := range capabilities {
		surfaceOf[capa.CapabilityKey] = capa.Surface
	}

	normalized = make([]models.DimensionResult, len(results))
	copy(normalized, results)
	rewritten = make([]RewrittenApplicability, 0)

	for i := range normalized {
		dr := &normalized[i]
		surface, known := surfaceOf[dr.CapabilityKey]
		if !known {
			continue
		}
		applicability, classified := applicabilityOf(dr.Dimension, surface)
		if !classified {
			continue
		}

		switch {
		case dr.Confidence == models.ConfidenceNotApplicable && applicability == ApplicabilityMeasurable:
			rewritten = append(rewritten, RewrittenApplicability{
				CapabilityKey: dr.CapabilityKey,
				Dimension:     dr.Dimension,
				Surface:       surface,
				From:          models.ConfidenceNotApplicable,
				To:            models.ConfidenceBlocked,
			})
			dr.Confidence = models.ConfidenceBlocked
			// The producer's own reason is kept and prefixed rather than
			// replaced. It is the only account anyone has of what actually
			// stopped this measurement, and the prefix is what tells a
			// reader the label around it was not the producer's to choose.
			dr.BlockedReason = "claimed not_applicable, but " + string(dr.Dimension) +
				" is measurable on a " + string(surface) + " capability — reported as a gap. Producer's reason: " +
				fallbackReason(dr.BlockedReason)

		case dr.Confidence == models.ConfidenceBlocked && applicability == ApplicabilityNotApplicable:
			rewritten = append(rewritten, RewrittenApplicability{
				CapabilityKey: dr.CapabilityKey,
				Dimension:     dr.Dimension,
				Surface:       surface,
				From:          models.ConfidenceBlocked,
				To:            models.ConfidenceNotApplicable,
			})
			dr.Confidence = models.ConfidenceNotApplicable
			dr.BlockedReason = NotApplicableReason(dr.Dimension, surface)

		case dr.Confidence == models.ConfidenceNotApplicable && applicability == ApplicabilityNotApplicable:
			// Agreed. Still normalise the sentence, so the report reads the
			// same whichever producer wrote it and whichever model that
			// producer was running.
			dr.BlockedReason = NotApplicableReason(dr.Dimension, surface)
		}
	}
	return normalized, rewritten
}

// fallbackReason keeps the rewrite sentence readable when a producer supplied
// no reason at all. Schema validation requires one, so this is for results
// that reached Score by another door — a fixture, a replayed run, a test.
func fallbackReason(reason string) string {
	if reason == "" {
		return "(none given)"
	}
	return reason
}

// ApplicableDimensions reports, for each of the seven dimensions, whether ANY
// capability in scope has a surface it could be measured on.
//
// Derived from the capability map's surfaces, never from what the run
// produced. That direction matters: asking "did anything score this
// dimension?" and concluding it was inapplicable is circular — it lets a
// producer's silence redefine what the product owed, which is the failure the
// whole applicability idea exists to prevent. Here a dimension is
// inapplicable only when the map says there is nowhere it could have been
// measured.
//
// One applicable capability is enough. A single CLI capability in an
// otherwise-API product keeps D3 applicable, and therefore keeps it in
// Methodology.DimensionsNotEvaluated where an unmeasured-but-real dimension
// belongs. An empty capability list yields every dimension applicable, which
// is the safe direction: a run that mapped nothing has excused nothing.
func ApplicableDimensions(capabilities []models.Capability) map[models.Dimension]bool {
	// Seeded from the IN-SCOPE set, not the raw slice. A map that is non-empty
	// but entirely user_removed has nothing left to measure, and seeding from
	// `len(capabilities) == 0` left every dimension false for it — so
	// Methodology published "7 of 7 dimensions do not exist for this product …
	// no re-run produces a result for it" about a product whose functional,
	// reliability and security dimensions plainly exist. The same report's
	// ScoreWithheldReason said the true thing ("Every mapped capability was
	// excluded from scope") directly beside it.
	//
	// An excluded map excuses nothing, exactly as an empty one does.
	inScope := 0
	for _, capa := range capabilities {
		if capa.Provenance != models.ProvenanceUserRemoved {
			inScope++
		}
	}

	out := make(map[models.Dimension]bool, len(canonicalDimensions()))
	for _, d := range canonicalDimensions() {
		applicable := inScope == 0
		for _, capa := range capabilities {
			// A capability the user removed from scope cannot make a
			// dimension applicable — it is not being scored, so a dimension
			// that exists only on its surface has nothing left to measure.
			if capa.Provenance == models.ProvenanceUserRemoved {
				continue
			}
			if IsApplicable(d, capa.Surface) {
				applicable = true
				break
			}
		}
		out[d] = applicable
	}
	return out
}
