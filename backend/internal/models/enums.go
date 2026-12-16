// Package models defines the Go mirror of the three canonical wire schemas —
// Capability Map, Finding and Dimension Result (PRD Appendix A/B/C, see
// runner/src/schemas/*.json for the source of truth). Every exported struct
// here has an equivalent JSON Schema in runner/src/schemas; the conformance
// test in this package walks those schemas with reflection so the two
// representations cannot silently drift apart (docs/CONVENTIONS.md hard
// invariant 2).
//
// Enum-valued fields use small string types instead of bare `string` so an
// out-of-vocabulary value is rejected at unmarshal time rather than
// surfacing later as an invalid arithmetic input to internal/scoring (hard
// invariant 1) or a silently-wrong report.
package models

import (
	"encoding/json"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// unmarshalEnum decodes data as a JSON string and checks it against valid.
// It is the single implementation shared by every enum type's UnmarshalJSON
// below, so "reject unknown values" is enforced identically everywhere
// instead of being re-implemented (and possibly re-broken) per type.
func unmarshalEnum[T ~string](data []byte, valid []T, label string) (T, error) {
	var zero T
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return zero, fmt.Errorf("decoding %s: %w", label, err)
	}
	v := T(s)
	for _, candidate := range valid {
		if candidate == v {
			return v, nil
		}
	}
	return zero, fmt.Errorf("%s %q: %w", label, s, apperr.ErrInvalidInput)
}

// Dimension is one of the seven PRD quality dimensions (D1-D7). All seven
// are carried on Finding and DimensionResult; six of them now have a
// producer in the runner — functional and reliability from its testing
// phase, usability, documentation, visual and performance from its
// assessment phase. Security has none yet, and a run emits nothing for it
// rather than a blocked row per capability: scoring.Methodology already
// states an unevaluated dimension by name and by weight, which is the fact
// that matters. See the $comment in runner/src/schemas/finding.schema.json.
type Dimension string

const (
	DimensionFunctional    Dimension = "functional"
	DimensionReliability   Dimension = "reliability"
	DimensionUsability     Dimension = "usability"
	DimensionDocumentation Dimension = "documentation"
	DimensionVisual        Dimension = "visual"
	DimensionPerformance   Dimension = "performance"
	DimensionSecurity      Dimension = "security"
)

var allDimensions = []Dimension{
	DimensionFunctional,
	DimensionReliability,
	DimensionUsability,
	DimensionDocumentation,
	DimensionVisual,
	DimensionPerformance,
	DimensionSecurity,
}

func (d *Dimension) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allDimensions, "dimension")
	if err != nil {
		return err
	}
	*d = v
	return nil
}

// Severity is a Finding's defect severity.
type Severity string

const (
	SeverityCritical Severity = "critical"
	SeverityHigh     Severity = "high"
	SeverityMedium   Severity = "medium"
	SeverityLow      Severity = "low"
)

var allSeverities = []Severity{SeverityCritical, SeverityHigh, SeverityMedium, SeverityLow}

func (s *Severity) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allSeverities, "severity")
	if err != nil {
		return err
	}
	*s = v
	return nil
}

// SeverityRank is allSeverities' canonical critical-first ordering, exposed
// so a caller outside this package (internal/reports' severity-ordered
// findings query, PRD UX-7: "the prioritized fix list is exactly one click
// from every score surface") can sort by severity without re-declaring the
// vocabulary's order. Lower is more severe: critical=0, high=1, medium=2,
// low=3. An out-of-vocabulary Severity (impossible via UnmarshalJSON, but
// not via a zero-valued or hand-built struct) sorts last rather than
// panicking or matching a real severity by accident.
func SeverityRank(s Severity) int {
	for i, candidate := range allSeverities {
		if candidate == s {
			return i
		}
	}
	return len(allSeverities)
}

// Criticality is a Capability's business criticality. It shares its
// vocabulary with Severity but is kept as a distinct type: a capability's
// criticality and a finding's severity are different axes (one drives the
// §6.5 Product Score weighting, the other triages a defect) and conflating
// the two types would let a capability's weight be assigned where a
// finding's severity was meant, or vice versa, with no compiler error.
type Criticality string

const (
	CriticalityCritical Criticality = "critical"
	CriticalityHigh     Criticality = "high"
	CriticalityMedium   Criticality = "medium"
	CriticalityLow      Criticality = "low"
)

var allCriticalities = []Criticality{CriticalityCritical, CriticalityHigh, CriticalityMedium, CriticalityLow}

func (c *Criticality) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allCriticalities, "criticality")
	if err != nil {
		return err
	}
	*c = v
	return nil
}

// Confidence expresses how a Finding or DimensionResult was arrived at.
// ConfidenceBlocked and ConfidenceNotApplicable are only valid on
// DimensionResult. finding.schema.json accepts neither for a Finding's
// confidence; that narrower rule is enforced by JSON Schema validation
// against the fixture, not by the Go type, so both Finding and
// DimensionResult can share one Confidence type.
type Confidence string

const (
	ConfidenceTested   Confidence = "tested"
	ConfidencePartial  Confidence = "partial"
	ConfidenceInferred Confidence = "inferred"

	// ConfidenceBlocked means the run tried, or would have had to try, and
	// could not. It is excluded from scores and reported as a coverage gap
	// (hard invariant 6) rather than silently missing — it never reads as
	// passing.
	ConfidenceBlocked Confidence = "blocked"

	// ConfidenceNotApplicable means the dimension does not exist for this
	// capability: there is no rendered surface to look at, no interface a
	// person operates. It is excluded from scores exactly as blocked is, and
	// differs from it in one respect that matters to every number downstream
	// — it is NOT a coverage gap, because nothing was missed.
	//
	// The two were one value until a self-test run made the cost visible.
	// 123 of that run's 237 blocked results were a browser-only probe
	// correctly declining an HTTP endpoint, filed as 123 things the run
	// failed to reach. Coverage understated the platform's actual reach by
	// nineteen points, and every API capability carried CapabilityStatus
	// partial no matter how completely its own dimensions had been tested.
	//
	// Producers do not get to assert this freely — a model asked whether a
	// dimension applies to it has every fluent answer available, and the
	// escape hatch would be worth more to it than the measurement. See
	// applicability.go: a deterministic (dimension x surface) matrix decides,
	// and a not_applicable claimed for a pair that matrix calls measurable is
	// rewritten to blocked before it reaches the score.
	ConfidenceNotApplicable Confidence = "not_applicable"
)

var allConfidences = []Confidence{ConfidenceTested, ConfidencePartial, ConfidenceInferred, ConfidenceBlocked, ConfidenceNotApplicable}

// Scores reports whether a result with this confidence contributes a number
// to any average. Two values do not, for different reasons; callers that
// branch on "is this scored" should ask here rather than testing against
// ConfidenceBlocked alone, which is the check that silently omitted
// ConfidenceNotApplicable everywhere it was added.
func (c Confidence) Scores() bool {
	return c != ConfidenceBlocked && c != ConfidenceNotApplicable
}

// IsCoverageGap reports whether a result with this confidence represents
// something the run failed to reach. Deliberately not the negation of
// Scores: not_applicable is unscored and is not a gap, and collapsing the
// two questions into one predicate is exactly the conflation this value was
// added to end.
func (c Confidence) IsCoverageGap() bool {
	return c == ConfidenceBlocked
}

func (c *Confidence) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allConfidences, "confidence")
	if err != nil {
		return err
	}
	*c = v
	return nil
}

// Surface is where a Capability is reached from.
type Surface string

const (
	SurfaceWeb        Surface = "web"
	SurfaceAPI        Surface = "api"
	SurfaceCLI        Surface = "cli"
	SurfaceMobile     Surface = "mobile"
	SurfaceBackground Surface = "background"
)

var allSurfaces = []Surface{SurfaceWeb, SurfaceAPI, SurfaceCLI, SurfaceMobile, SurfaceBackground}

func (s *Surface) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allSurfaces, "surface")
	if err != nil {
		return err
	}
	*s = v
	return nil
}

// AuthMechanism is the detected authentication mechanism (FR-1.3).
type AuthMechanism string

const (
	AuthMechanismMagicLink AuthMechanism = "magic_link"
	AuthMechanismPassword  AuthMechanism = "password"
	AuthMechanismOAuth     AuthMechanism = "oauth"
	AuthMechanismWebAuthn  AuthMechanism = "webauthn"
	AuthMechanismSSO       AuthMechanism = "sso"
	AuthMechanismNone      AuthMechanism = "none"
	AuthMechanismUnknown   AuthMechanism = "unknown"
)

var allAuthMechanisms = []AuthMechanism{
	AuthMechanismMagicLink,
	AuthMechanismPassword,
	AuthMechanismOAuth,
	AuthMechanismWebAuthn,
	AuthMechanismSSO,
	AuthMechanismNone,
	AuthMechanismUnknown,
}

func (a *AuthMechanism) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allAuthMechanisms, "auth_mechanism")
	if err != nil {
		return err
	}
	*a = v
	return nil
}

// PaymentProvider is the detected payment provider (FR-1.3).
type PaymentProvider string

const (
	PaymentProviderStripe       PaymentProvider = "stripe"
	PaymentProviderPaddle       PaymentProvider = "paddle"
	PaymentProviderLemonSqueezy PaymentProvider = "lemonsqueezy"
	PaymentProviderPayPal       PaymentProvider = "paypal"
	PaymentProviderNone         PaymentProvider = "none"
	PaymentProviderUnknown      PaymentProvider = "unknown"
)

var allPaymentProviders = []PaymentProvider{
	PaymentProviderStripe,
	PaymentProviderPaddle,
	PaymentProviderLemonSqueezy,
	PaymentProviderPayPal,
	PaymentProviderNone,
	PaymentProviderUnknown,
}

func (p *PaymentProvider) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allPaymentProviders, "payment_provider")
	if err != nil {
		return err
	}
	*p = v
	return nil
}

// Provenance records who last touched a Capability entry (FR-1.6.1). It is
// set by the platform, never by the comprehension agent.
type Provenance string

const (
	ProvenanceAuto        Provenance = "auto"
	ProvenanceUserAdded   Provenance = "user_added"
	ProvenanceUserEdited  Provenance = "user_edited"
	ProvenanceUserRemoved Provenance = "user_removed"
)

var allProvenances = []Provenance{ProvenanceAuto, ProvenanceUserAdded, ProvenanceUserEdited, ProvenanceUserRemoved}

func (p *Provenance) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allProvenances, "provenance")
	if err != nil {
		return err
	}
	*p = v
	return nil
}

// LocationKind is what kind of thing a Finding.Location or
// Recommendation points at.
type LocationKind string

const (
	LocationKindFile      LocationKind = "file"
	LocationKindRoute     LocationKind = "route"
	LocationKindEndpoint  LocationKind = "endpoint"
	LocationKindComponent LocationKind = "component"
	LocationKindDoc       LocationKind = "doc"
	LocationKindCommand   LocationKind = "command"
)

var allLocationKinds = []LocationKind{
	LocationKindFile,
	LocationKindRoute,
	LocationKindEndpoint,
	LocationKindComponent,
	LocationKindDoc,
	LocationKindCommand,
}

func (l *LocationKind) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allLocationKinds, "location.kind")
	if err != nil {
		return err
	}
	*l = v
	return nil
}

// EvidenceKind is the medium of a single piece of Finding evidence.
type EvidenceKind string

// Every value here has a producer in the runner, and #212 is the reason that
// sentence is true rather than aspirational. `har`, `trace` and `email` did
// not, and left in #212: an enum value nothing can emit is a medium a
// finding's author may reasonably believe is available, and a promise the
// report cannot keep. Across 36 recorded runs, none of the three was ever
// cited once — the vocabulary offered them and nothing, model included, could
// use them. `email` has since come back, under the rule rather than around
// it: see below.
//
// `log` was the exception, and it is not one any more. It had no producer
// either, and unlike the other three it is cited by real runs — 13 times
// across the corpus — so removing it would have made those findings
// schema-invalid and dropped 14 of them, moving the NFR-9/14/15 figures in
// docs/m0-gates.md for a reason that has nothing to do with the product being
// measured. That is the circularity ADR 0033 forbids, arriving through the
// vocabulary instead of through an alias table, so it stayed on the condition
// that it acquire a producer or the corpus stop depending on it.
//
// It acquired one. The wait was for Mode A (#199) to own a target's process,
// and that was the wrong thing to wait for: a web target driven through a real
// Chromium is already emitting its process output — uncaught exceptions,
// rejected promises, subresources that 404, CSP violations — into a stream the
// runner had a handle on and never read. runner/src/tools/console-capture.ts
// listens to it and stores what it hears. That is a `log` and not an
// `api_response` for the reason `email` is not one either: this is the product
// speaking about its own execution, not a call this runner made to it, and a
// reader weighing "the page threw while submitting" is judging different
// provenance from "the API answered 500".
//
// `doc` is the newest, and it arrived under the same rule the others are held
// to: it has a producer. runner/src/tools/doc-capture.ts stores the excerpt a
// documentation finding is about, so the artifact carries a digest and a
// reader without the repository can still check the claim. Adding it was not
// a convenience — `finding.schema.json` requires at least one evidence item,
// so with no medium for a document every D4 finding was schema-invalid and
// dropped, and internal/scoring anchors a dimension with no findings at 5. An
// absent vocabulary entry was a guaranteed perfect documentation score, not a
// missing way to phrase one.
//
// `email` is the one value here that was removed and restored, and it was
// restored the same way `doc` was added: with its producer, in the same
// change. runner/src/tools/mail-capture.ts stores a message the target sent
// to the run's own test account, retrieved from the mailbox that received it.
// Without it a passwordless product's login could not be tested at all — the
// runner can ask for a link and can exchange a token, and could not read the
// mail in between, so `web:auth:verify-magic-link` reported `blocked` with a
// reason describing the runner's missing tool as a property of the product.
// It is deliberately not folded into `api_response`: that kind is a call the
// runner made to the target, this is the target's own outbound mail obtained
// from a third party, and a reader judging "the product emails a working
// login link" is judging different provenance.
const (
	EvidenceKindScreenshot  EvidenceKind = "screenshot"
	EvidenceKindLog         EvidenceKind = "log"
	EvidenceKindAPIResponse EvidenceKind = "api_response"
	EvidenceKindTestOutput  EvidenceKind = "test_output"
	EvidenceKindDoc         EvidenceKind = "doc"
	EvidenceKindEmail       EvidenceKind = "email"
)

var allEvidenceKinds = []EvidenceKind{
	EvidenceKindScreenshot,
	EvidenceKindLog,
	EvidenceKindAPIResponse,
	EvidenceKindTestOutput,
	EvidenceKindDoc,
	EvidenceKindEmail,
}

func (e *EvidenceKind) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allEvidenceKinds, "evidence.kind")
	if err != nil {
		return err
	}
	*e = v
	return nil
}

// EffortEstimate is a Finding's rough fix-effort t-shirt size.
type EffortEstimate string

const (
	EffortEstimateSmall  EffortEstimate = "S"
	EffortEstimateMedium EffortEstimate = "M"
	EffortEstimateLarge  EffortEstimate = "L"
)

var allEffortEstimates = []EffortEstimate{EffortEstimateSmall, EffortEstimateMedium, EffortEstimateLarge}

func (e *EffortEstimate) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allEffortEstimates, "effort_estimate")
	if err != nil {
		return err
	}
	*e = v
	return nil
}

// FindingSource is how a Finding was surfaced. FindingSourceUnconfirmed is
// FR-3.3's "unreproducible is not a bug": a suspected defect that could not
// be reproduced is recorded with this source instead of being filed as a
// scored finding — internal/scoring.Score excludes every finding with this
// source from dimension scoring and reports it separately (mirroring how
// ConfidenceBlocked is excluded and reported as a coverage gap).
type FindingSource string

const (
	FindingSourceReproduced       FindingSource = "reproduced"
	FindingSourceSpecialist       FindingSource = "specialist"
	FindingSourceSimulatedPersona FindingSource = "simulated_persona"
	FindingSourceStaticAnalysis   FindingSource = "static_analysis"
	FindingSourceUnconfirmed      FindingSource = "unconfirmed"
)

var allFindingSources = []FindingSource{
	FindingSourceReproduced,
	FindingSourceSpecialist,
	FindingSourceSimulatedPersona,
	FindingSourceStaticAnalysis,
	FindingSourceUnconfirmed,
}

func (f *FindingSource) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allFindingSources, "source")
	if err != nil {
		return err
	}
	*f = v
	return nil
}

// RunMode records whether a run's hand-off actually dispatched a live model
// call or replayed a recorded fixture — computed by the runner from which
// concrete SdkClient executed the run (runner/src/sdk/client.ts's
// `mode: 'live'` vs. runner/src/record/fixture-sdk-client.ts's
// `mode: 'replay'`), never from config intent such as whether
// ANTHROPIC_API_KEY happened to be set. It travels on the hand-off
// (runner/src/schemas/handoff.schema.json), is persisted on db.Run, and is
// surfaced on internal/scoring.ScoreIntegrity so a Product Score can never
// be shown without disclosing whether a model actually ran.
type RunMode string

const (
	RunModeLive   RunMode = "live"
	RunModeReplay RunMode = "replay"
)

var allRunModes = []RunMode{RunModeLive, RunModeReplay}

// IsValid reports whether m is one of the closed run_mode vocabulary — used
// by internal/scoring to reject a garbage (but non-empty) value without
// requiring every caller to funnel through JSON unmarshaling first.
func (m RunMode) IsValid() bool {
	for _, candidate := range allRunModes {
		if candidate == m {
			return true
		}
	}
	return false
}

func (m *RunMode) UnmarshalJSON(data []byte) error {
	v, err := unmarshalEnum(data, allRunModes, "run_mode")
	if err != nil {
		return err
	}
	*m = v
	return nil
}
