package models

import "time"

// CapabilityMap is the Phase 1 comprehension output (PRD Appendix A,
// FR-1.*) — mirrors runner/src/schemas/capability_map.schema.json.
type CapabilityMap struct {
	// ProductSummary is a plain-language summary of what the product does,
	// derived from README/docs/code.
	ProductSummary string `json:"product_summary"`

	DetectedStack DetectedStack `json:"detected_stack"`
	Capabilities  []Capability  `json:"capabilities"`

	// UndocumentedOperations names capabilities that are implemented but
	// absent from the target's committed schema/doc artifact — optional,
	// only meaningful on hand-built ground-truth maps (samples/ground-truth/
	// *.json, NFR-15). The runner's live comprehension phase never sets
	// this.
	UndocumentedOperations []UndocumentedOperation `json:"undocumented_operations,omitempty"`

	// PlantedDefects names deliberately-introduced defects in a fixture
	// target (samples/target-*) with the capability, dimension and expected
	// severity a correct run's Finding should carry — optional, only
	// meaningful on hand-built ground-truth maps. The runner's live
	// comprehension phase never sets this.
	PlantedDefects []PlantedDefect `json:"planted_defects,omitempty"`
}

// PlantedDefect is one deliberately-introduced defect in a fixture target,
// with the capability, dimension and severity a correct run's Finding
// should carry.
type PlantedDefect struct {
	// CapabilityKey must match the capability_key of an entry in
	// CapabilityMap.Capabilities.
	CapabilityKey string `json:"capability_key"`

	// Dimension is the same enum as Finding.Dimension.
	Dimension Dimension `json:"dimension"`

	// ExpectedSeverity is the same enum as Finding.Severity.
	ExpectedSeverity Severity `json:"expected_severity"`

	// Summary is a one-line description of the defect.
	Summary string `json:"summary"`

	// Reproduction is how to trigger it, e.g. a curl command.
	Reproduction string `json:"reproduction,omitempty"`

	// DefectKey is this defect's stable identity for NFR-14 finding
	// stability. Unlike CapabilityKey it is not a namespaced triple and
	// never crosses the wire — it exists only to give the entry a name
	// Aliases can point at. Ground-truth-only, like Aliases below.
	DefectKey string `json:"defect_key,omitempty"`

	// Aliases are the finding_type strings live runs have actually used for
	// this same defect. finding_type is free text, so repeat runs name one
	// defect several ways; resolving them to a single DefectKey is what
	// stops NFR-14 counting the same defect as a different finding each
	// run. Matched verbatim by backend/cmd/harness/identity.go, never
	// fuzzily. Ground-truth-only: the live testing phase never emits it,
	// since a run has no way to know what else the same defect might be
	// called.
	Aliases []string `json:"aliases,omitempty"`
}

// UndocumentedOperation is one capability a ground-truth author confirmed is
// real and implemented but deliberately left out of the target's
// schema/doc artifact, to give recall measurement a known miss.
type UndocumentedOperation struct {
	// CapabilityKey must match the capability_key of an entry in
	// CapabilityMap.Capabilities.
	CapabilityKey string `json:"capability_key"`

	// Operation is the operation as actually implemented, e.g.
	// "DELETE /v1/customers/{id}".
	Operation string `json:"operation"`

	// Reason explains why it's undocumented, if known.
	Reason string `json:"reason,omitempty"`
}

// DetectedStack is the platform's best-effort read of the target's tech
// stack (FR-1.3, FR-1.4).
type DetectedStack struct {
	Languages       []string        `json:"languages,omitempty"`
	Frameworks      []string        `json:"frameworks,omitempty"`
	AuthMechanism   AuthMechanism   `json:"auth_mechanism,omitempty"`
	PaymentProvider PaymentProvider `json:"payment_provider,omitempty"`

	// ThirdPartyDeps are third-party dependencies that will need sandbox
	// credentials or stubbing (FR-1.4).
	ThirdPartyDeps []string `json:"third_party_deps,omitempty"`
}

// Capability is a single user-facing capability the comprehension agent
// found. Provenance, ProvenanceActor and ProvenanceAt are set by the
// platform, never by the comprehension agent, and are mandatory on every
// capability so the scoring denominator is always attributable (FR-1.6.1).
type Capability struct {
	// CapabilityKey is the stable slug surface:group:verb-noun (§6.6, ADR
	// 0032) — findings and dimension results reference it verbatim. The
	// middle segment is a plain group name ("auth", "notes"), never a
	// route: the route lives in EntryPoints. A run does not compose this
	// freely — the runner resolves a freshly proposed key against the keys
	// the project already uses before hand-off (ADR 0043), and keeps the
	// proposed spelling in Aliases when it moves one.
	CapabilityKey string `json:"capability_key"`

	Name        string  `json:"name"`
	Description string  `json:"description,omitempty"`
	Surface     Surface `json:"surface"`

	EntryPoints []string `json:"entry_points,omitempty"`
	UserRoles   []string `json:"user_roles,omitempty"`

	// Criticality drives the §6.5 Product Score criticality weighting
	// (critical=4, high=3, medium=2, low=1).
	Criticality Criticality `json:"criticality"`

	// IntendedBehavior is what the capability should do, derived from code
	// and docs.
	IntendedBehavior string `json:"intended_behavior"`

	// AcceptanceCriteria are testable assertions; the schema requires at
	// least one.
	AcceptanceCriteria []string `json:"acceptance_criteria"`

	DocReferences []string `json:"doc_references,omitempty"`
	Dependencies  []string `json:"dependencies,omitempty"`

	// Confirmed is false when the capability was inferred from code but not
	// corroborated by docs or tests (FR-1.2). A pointer because the schema
	// treats absence and false differently from true — omit it entirely
	// rather than default it to false.
	Confirmed *bool `json:"confirmed,omitempty"`

	// Origin is the scheme and host this capability is served from, when
	// that is not the project's default origin — empty for every capability
	// on a single-origin product, which is most of them (ADR 0051).
	//
	// EntryPoints carries the path and nothing about the host, so before
	// this field a capability had no way to say it lived somewhere else.
	// Run e315b7bb probed Example's discovery, relay, blog and invite
	// services at the project's one api_base_url and filed four High
	// findings against services it never reached — a wrong-origin probe
	// does not fail loudly, it returns another service's 404 or a
	// single-page app shell with 200 and text/html.
	//
	// Written by the comprehension phase from repository evidence, and
	// therefore model-authored: capabilities.ResolveOrigin demotes an
	// Origin the project has not attested in Project.AllowedOrigins rather
	// than dialing it, so this field can widen what is measured but never
	// what may be reached.
	Origin string `json:"origin,omitempty"`

	// Protocol is "http" (the default; empty means this) or "non_http" for
	// a capability no HTTP request could exercise — a raw TCP listener, an
	// event-driven function with no endpoint, a queue consumer. A non_http
	// capability is blocked with a stated reason before a testing batch is
	// built for it, which is what stops a producer spending a turn per
	// dimension inventing a failure for an API that does not exist. See
	// capabilities.ClassifyProtocol.
	Protocol string `json:"protocol,omitempty"`

	// RequiresSession is "yes", "no", or "unknown" (the default; empty means
	// this) — whether reaching this capability needs a logged-in session.
	// Model-authored from the code that guards the route, like Origin above.
	//
	// It is read when a run was asked to authenticate and could not: the
	// capabilities marked "no" are still exercised against the live product
	// instead of the whole map becoming coverage gaps, and everything else is
	// blocked with the login's own failure quoted. "unknown" and empty are
	// treated as needing a session, because the two mistakes are not
	// symmetric — a public capability wrongly held back loses one measurement
	// on one run, while a gated one wrongly called without a session answers
	// with a refusal that a producer can write up as broken authentication in
	// a product that has none.
	RequiresSession string `json:"requires_session,omitempty"`

	// Provenance is auto | user_added | user_edited | user_removed.
	// user_removed is a soft exclusion: the capability is retained and
	// visible, excluded from scoring.
	Provenance Provenance `json:"provenance"`

	// ProvenanceActor is the user id for any non-auto provenance, or
	// "system" for auto.
	ProvenanceActor string    `json:"provenance_actor"`
	ProvenanceAt    time.Time `json:"provenance_at"`

	// ExclusionReason is required when Provenance is ProvenanceUserRemoved.
	ExclusionReason string `json:"exclusion_reason,omitempty"`

	// Aliases are other capability_key spellings that denote this same real
	// capability, so a live run that named it differently still counts as
	// having found it. Ground-truth-only, like CapabilityMap's own
	// UndocumentedOperations and PlantedDefects: the live comprehension
	// phase never emits it, and omitempty keeps it off the wire for every
	// map that isn't a hand-authored samples/ground-truth/*.json.
	//
	// It lives here rather than only on backend/cmd/harness's private
	// groundTruthCapability because the harness's own loader used to
	// discard it silently when decoding into this struct — a trap that
	// required every alias-aware call site to remember to use a second
	// loader. See docs/adr/0017-ground-truth-aliases-in-capability-map.md.
	Aliases []string `json:"aliases,omitempty"`
}
