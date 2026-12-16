// Package repository is the entity-repository layer over the single
// DynamoDB table: one file per entity (Tenant, Project, Run, Capability,
// Finding, Evidence, Event), each wrapping internal/db.Client.
//
// This package never imports an aws-sdk-go package or calls DynamoDB
// itself — internal/db remains the only seam that does
// (docs/CONVENTIONS.md hard invariant, restated in internal/db's own package
// doc). Every method here takes context.Context and returns errors
// satisfying errors.Is against internal/apperr's sentinels (ErrNotFound,
// ErrInvalidInput, ErrConflict) — already true of internal/db's methods, so
// this layer mostly forwards them, adding value in two places:
//
//   - Capability and Finding are exposed in terms of internal/models types
//     (models.Capability, models.Finding — the PRD Appendix A/B wire
//     schema mirrors) rather than internal/db's storage-shaped structs, so
//     a caller building on this package never hand-converts between the
//     two.
//   - Business rules that span more than one internal/db call (capability
//     soft-remove + version history, run enqueue/claim/complete) are named
//     and documented at this layer, even though internal/db already
//     implements their DynamoDB mechanics.
package repository
