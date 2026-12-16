package repository

import (
	"context"
	"fmt"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// CapabilityVersion is a repository-facing view of one entry in a
// capability's edit/provenance history.
type CapabilityVersion struct {
	Provenance          models.Provenance `json:"provenance"`
	Actor               string            `json:"actor"`
	Timestamp           time.Time         `json:"timestamp"`
	Removed             bool              `json:"removed"`
	ExcludedFromScoring bool              `json:"excluded_from_scoring"`
	Reason              string            `json:"reason,omitempty"`
}

// CapabilityRepository is the repository for Capability (Capability Map
// entry) entities. Its public methods speak in models.Capability
// (internal/models, the PRD Appendix A wire-schema mirror) rather than
// internal/db's storage-shaped Capability struct.
type CapabilityRepository struct {
	db *db.Client
}

// NewCapabilityRepository builds a CapabilityRepository over client.
func NewCapabilityRepository(client *db.Client) *CapabilityRepository {
	return &CapabilityRepository{db: client}
}

// Put creates or replaces a project's entry for one capability. Every call
// is "a capability mutation": internal/db.PutCapability appends a new
// version to GSI1 carrying provenance, actor and timestamp (AC3).
func (r *CapabilityRepository) Put(ctx context.Context, projectID string, cap models.Capability) error {
	if err := r.db.PutCapability(ctx, toDBCapability(projectID, cap)); err != nil {
		return fmt.Errorf("repository: CapabilityRepository.Put: %w", err)
	}
	return nil
}

// Remove soft-removes a project's entry for one capability: the item is
// retained, Removed and ExcludedFromScoring are set, and reason/actor are
// stored (AC2). Returns apperr.ErrNotFound if no such capability exists,
// apperr.ErrInvalidInput if actor or reason is empty.
func (r *CapabilityRepository) Remove(ctx context.Context, projectID, capabilityKey, actor, reason string) (models.Capability, error) {
	removed, err := r.db.RemoveCapability(ctx, projectID, capabilityKey, actor, reason)
	if err != nil {
		return models.Capability{}, fmt.Errorf("repository: CapabilityRepository.Remove: %w", err)
	}
	return fromDBCapability(removed), nil
}

// Restore reverses a soft removal of a project's entry for one capability:
// removed/excluded_from_scoring/exclusion_reason are cleared and the change
// is recorded as a new history entry. Returns apperr.ErrNotFound if no such
// capability exists, apperr.ErrInvalidInput if actor is empty, and
// apperr.ErrConflict if the capability is not currently removed.
func (r *CapabilityRepository) Restore(ctx context.Context, projectID, capabilityKey, actor string) (models.Capability, error) {
	restored, err := r.db.RestoreCapability(ctx, projectID, capabilityKey, actor)
	if err != nil {
		return models.Capability{}, fmt.Errorf("repository: CapabilityRepository.Restore: %w", err)
	}
	return fromDBCapability(restored), nil
}

// Get fetches a project's current entry for one capability. Returns
// apperr.ErrNotFound if no such capability exists.
func (r *CapabilityRepository) Get(ctx context.Context, projectID, capabilityKey string) (models.Capability, error) {
	cap, err := r.db.GetCapability(ctx, projectID, capabilityKey)
	if err != nil {
		return models.Capability{}, fmt.Errorf("repository: CapabilityRepository.Get: %w", err)
	}
	return fromDBCapability(cap), nil
}

// List returns a project's current capability map, including soft-removed
// entries — they stay visible per FR-1.6.1 (AC2).
func (r *CapabilityRepository) List(ctx context.Context, projectID string) ([]models.Capability, error) {
	list, err := r.db.ListCapabilitiesByProject(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("repository: CapabilityRepository.List: %w", err)
	}
	out := make([]models.Capability, 0, len(list))
	for _, cap := range list {
		out = append(out, fromDBCapability(cap))
	}
	return out, nil
}

// History returns one capability's mutation history, newest first, each
// entry carrying its actor and timestamp (AC3).
func (r *CapabilityRepository) History(ctx context.Context, projectID, capabilityKey string) ([]CapabilityVersion, error) {
	versions, err := r.db.QueryCapabilityVersions(ctx, projectID, capabilityKey)
	if err != nil {
		return nil, fmt.Errorf("repository: CapabilityRepository.History: %w", err)
	}

	out := make([]CapabilityVersion, 0, len(versions))
	for _, v := range versions {
		ts, _ := time.Parse(time.RFC3339Nano, v.Timestamp)
		out = append(out, CapabilityVersion{
			Provenance:          models.Provenance(v.Provenance),
			Actor:               v.Actor,
			Timestamp:           ts,
			Removed:             v.Removed,
			ExcludedFromScoring: v.ExcludedFromScoring,
			Reason:              v.Reason,
		})
	}
	return out, nil
}

func toDBCapability(projectID string, cap models.Capability) db.Capability {
	return db.Capability{
		ProjectID:           projectID,
		CapabilityKey:       cap.CapabilityKey,
		Name:                cap.Name,
		Description:         cap.Description,
		Surface:             string(cap.Surface),
		EntryPoints:         cap.EntryPoints,
		UserRoles:           cap.UserRoles,
		Criticality:         string(cap.Criticality),
		IntendedBehavior:    cap.IntendedBehavior,
		AcceptanceCriteria:  cap.AcceptanceCriteria,
		DocReferences:       cap.DocReferences,
		Dependencies:        cap.Dependencies,
		Confirmed:           cap.Confirmed,
		Origin:              cap.Origin,
		Protocol:            cap.Protocol,
		RequiresSession:     cap.RequiresSession,
		Provenance:          string(cap.Provenance),
		ProvenanceActor:     cap.ProvenanceActor,
		ProvenanceAt:        formatProvenanceAt(cap.ProvenanceAt),
		ExclusionReason:     cap.ExclusionReason,
		Removed:             cap.Provenance == models.ProvenanceUserRemoved,
		ExcludedFromScoring: cap.Provenance == models.ProvenanceUserRemoved,
	}
}

func fromDBCapability(cap db.Capability) models.Capability {
	provenanceAt, _ := time.Parse(time.RFC3339Nano, cap.ProvenanceAt)
	return models.Capability{
		CapabilityKey:      cap.CapabilityKey,
		Name:               cap.Name,
		Description:        cap.Description,
		Surface:            models.Surface(cap.Surface),
		EntryPoints:        cap.EntryPoints,
		UserRoles:          cap.UserRoles,
		Criticality:        models.Criticality(cap.Criticality),
		IntendedBehavior:   cap.IntendedBehavior,
		AcceptanceCriteria: cap.AcceptanceCriteria,
		DocReferences:      cap.DocReferences,
		Dependencies:       cap.Dependencies,
		Confirmed:          cap.Confirmed,
		Origin:             cap.Origin,
		Protocol:           cap.Protocol,
		RequiresSession:    cap.RequiresSession,
		Provenance:         models.Provenance(cap.Provenance),
		ProvenanceActor:    cap.ProvenanceActor,
		ProvenanceAt:       provenanceAt,
		ExclusionReason:    cap.ExclusionReason,
	}
}

// formatProvenanceAt renders t as the RFC3339Nano string internal/db
// stores. A zero time.Time (the caller didn't set one) is left empty so
// internal/db.PutCapability's own default (now) applies, rather than this
// layer persisting the Unix epoch.
func formatProvenanceAt(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}
