package models

// Finding is a single defect surfaced during Phase 2-4 testing (PRD
// Appendix B, FR-3.*) — mirrors runner/src/schemas/finding.schema.json.
// Evidence has a minimum of one item and Recommendation is required
// (FR-3.2, FR-6.3); both are enforced by JSON Schema validation against the
// marshalled struct, not by Go field types, since Go has no way to express
// "non-empty slice" at compile time (docs/CONVENTIONS.md hard invariant 2).
type Finding struct {
	// CapabilityKey must match a capability_key from the Capability Map
	// this finding was raised against.
	CapabilityKey string    `json:"capability_key"`
	Dimension     Dimension `json:"dimension"`

	// FindingType is a kebab-case class used in fingerprinting.
	FindingType string   `json:"finding_type,omitempty"`
	Severity    Severity `json:"severity"`
	Title       string   `json:"title"`

	// UserImpact is the concrete consequence for a real user.
	UserImpact       string   `json:"user_impact"`
	Location         Location `json:"location"`
	ExpectedBehavior string   `json:"expected_behavior"`
	ObservedBehavior string   `json:"observed_behavior"`

	// ReproductionSteps is required (minItems 1) whenever Source is
	// FindingSourceReproduced — enforced by finding.schema.json's if/then,
	// not by this Go field, for the same reason evidence/recommendation are
	// schema-enforced (docs/CONVENTIONS.md hard invariant 2).
	ReproductionSteps []string       `json:"reproduction_steps,omitempty"`
	Evidence          []EvidenceItem `json:"evidence"`
	Recommendation    Recommendation `json:"recommendation"`

	// Cause is why the defect happens, carried separately from what was
	// observed because the two are arrived at completely differently and one
	// of them is far easier to invent. Nil means the finding reproduces and
	// no cause was established, which is a complete finding and the right
	// thing to file when nobody opened the code.
	Cause *Cause `json:"cause,omitempty"`

	EffortEstimate EffortEstimate `json:"effort_estimate,omitempty"`

	// Source is FR-3.3's provenance of a Finding. FindingSourceUnconfirmed
	// marks a suspected defect that never reproduced — internal/scoring.Score
	// excludes it from dimension scoring and reports it separately.
	Source     FindingSource `json:"source,omitempty"`
	Confidence Confidence    `json:"confidence,omitempty"`
}

// Location points at where a Finding was observed.
type Location struct {
	Kind  LocationKind `json:"kind"`
	Value string       `json:"value"`
	Line  int          `json:"line,omitempty"`
}

// EvidenceItem is one piece of proof attached to a Finding.
type EvidenceItem struct {
	Kind    EvidenceKind `json:"kind"`
	Ref     string       `json:"ref"`
	Caption string       `json:"caption,omitempty"`

	// Captured reports whether Ref names an artifact the run actually
	// captured, as reconciled by the runner at hand-off against its evidence
	// recorder (runner/src/evidence/reconcile.ts). A pointer because three
	// states are distinct and only two of them are a boolean: true (the
	// artifact exists), false (the finding cites something that was never
	// captured), and nil (the run predates the check, so we do not know).
	// Rendering nil as false would state a fact about an old run on the
	// strength of when it happened to execute.
	Captured *bool `json:"captured,omitempty"`
}

// Cause is a Finding's account of why the defect happens, with its own
// provenance attached.
//
// It exists because a self-test run reproduced two real 500s and then
// explained both of them wrong. One report said the endpoint "panics" — it
// does not; the handler returns a bare error that the classifier maps to 500.
// The other recommended "explicit ID validation" for an endpoint that never
// reads the id. Neither sentence was marked as a guess, because there was
// nowhere to mark it: observation and explanation shared `observed_behavior`
// and `recommendation`, in the same register, and a reader had no way to tell
// the reproduction (true, checkable, valuable) from the mechanism (invented).
//
// Splitting them costs a producer nothing it should not already be paying.
// The repository is mounted; reading the handler and citing the excerpt is a
// tool call away. What the split removes is the option of sounding certain
// for free.
type Cause struct {
	// Statement is what makes the defect happen.
	Statement string `json:"statement"`

	// Basis is how Statement was arrived at — CauseBasisCodeRead requires
	// EvidenceRef, enforced by finding.schema.json's if/then and again in
	// internal/runs.validateResultsReferences, which additionally checks the
	// ref against the finding's own evidence.
	Basis CauseBasis `json:"basis"`

	// EvidenceRef is the evidence_id of the captured code excerpt supporting
	// Statement.
	EvidenceRef string `json:"evidence_ref,omitempty"`
}

// CauseBasis is how a Cause was arrived at. The distinction is reported to
// the reader rather than resolved away: a conjecture is not a lesser finding,
// it is an honest one, and the failure this vocabulary prevents is a
// conjecture that reads like a code read.
type CauseBasis string

const (
	// CauseBasisCodeRead means the producer opened the source in the mounted
	// repository and the statement describes what it does.
	CauseBasisCodeRead CauseBasis = "code_read"

	// CauseBasisConjecture means the statement is inference from observed
	// behaviour, unchecked against the source.
	CauseBasisConjecture CauseBasis = "conjecture"
)

var allCauseBases = []CauseBasis{CauseBasisCodeRead, CauseBasisConjecture}

func (c *CauseBasis) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allCauseBases, "cause basis")
	if err != nil {
		return err
	}
	*c = v
	return nil
}

// Recommendation is the specific fix for a Finding. It must name a location
// and, ideally, a target behavior (FR-6.3).
type Recommendation struct {
	// Summary is the specific fix to apply.
	Summary string `json:"summary"`

	// Location is where the fix belongs — must name a non-empty location.
	Location string `json:"location"`

	// TargetBehavior is the behavior the fix should produce.
	TargetBehavior string `json:"target_behavior,omitempty"`
}
