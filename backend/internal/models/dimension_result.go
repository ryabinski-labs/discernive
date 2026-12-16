package models

// DimensionResult is a per-capability, per-dimension score emitted by a
// scoring specialist (PRD Appendix C, FR-4.*/FR-6.*) — mirrors
// runner/src/schemas/dimension_result.schema.json. Score is a
// model-authored input only; the arithmetic that turns it into a Product
// Score is Go-only in internal/scoring (docs/CONVENTIONS.md hard
// invariant 1).
type DimensionResult struct {
	// CapabilityKey must match a capability_key from the Capability Map
	// this result was scored against.
	CapabilityKey string    `json:"capability_key"`
	Dimension     Dimension `json:"dimension"`
	Score         int       `json:"score"`

	// Confidence of ConfidenceBlocked excludes this result from scores and
	// reports it as a coverage gap instead (hard invariant 6) — it never
	// reads as passing.
	Confidence Confidence `json:"confidence"`

	// BlockedReason is required when Confidence is ConfidenceBlocked.
	BlockedReason string `json:"blocked_reason,omitempty"`
	Rationale     string `json:"rationale"`

	// ScenariosRun is a pointer so an explicit 0 (attempted but never
	// completed a scenario) can be distinguished from "not reported".
	ScenariosRun        *int     `json:"scenarios_run,omitempty"`
	FindingFingerprints []string `json:"finding_fingerprints,omitempty"`
}
