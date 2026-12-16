package capabilities

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// IdentifiedCapability is a models.Capability plus the opaque id
// {capId}-addressed routes accept to reach it individually — models.
// Capability itself carries no such id (it mirrors the runner's wire
// schema exactly, conformance-tested against
// runner/src/schemas/capability_map.schema.json), so this package adds one
// at the response boundary instead of on the shared model. Mirrors
// internal/reports.IdentifiedFinding.
type IdentifiedCapability struct {
	ID string
	models.Capability
}

// EditCounts is GET /projects/{id}/capabilities' summary of how many of a
// project's current capabilities carry each non-auto provenance (AC2):
// Added counts provenance=user_added, Removed counts provenance=
// user_removed (soft-removed, still listed), Edited counts provenance=
// user_edited. A capability contributes to at most one bucket — its
// current provenance, not its full history — since a capability that has
// been edited more than once still has exactly one current state.
type EditCounts struct {
	Added   int `json:"added"`
	Removed int `json:"removed"`
	Edited  int `json:"edited"`
}

// Map is GET /projects/{id}/capabilities' and POST /projects/{id}/
// capabilities' shared response shape: the project's full current
// capability map (soft-removed entries included, FR-1.6.1) plus its edit
// counts.
type Map struct {
	Capabilities []IdentifiedCapability `json:"capabilities"`
	EditCounts   EditCounts             `json:"edit_counts"`
}

// Service is the capability map read/write service.
type Service struct {
	capabilities *repository.CapabilityRepository
	projects     *repository.ProjectRepository
	mapSchema    *jsonschemaValidator
}

// NewService builds a Service, compiling the embedded capability_map.
// schema.json once so a bad embed fails fast at process startup rather
// than on the first POST /projects/{id}/capabilities request.
func NewService(capRepo *repository.CapabilityRepository, projectRepo *repository.ProjectRepository) (*Service, error) {
	sch, err := compileCapabilityMapSchema()
	if err != nil {
		return nil, fmt.Errorf("capabilities: NewService: %w", err)
	}
	return &Service{capabilities: capRepo, projects: projectRepo, mapSchema: &jsonschemaValidator{schema: sch}}, nil
}

// projectForTenant confirms projectID exists under tenantID, returning
// apperr.ErrNotFound (never ErrForbidden) if it belongs to a different
// tenant or doesn't exist — db.GetProject's key is scoped by tenantID
// itself (PK = TENANT#<id>), so a cross-tenant lookup is structurally a
// miss, not a comparison this package has to make (AC6). Every caller in
// this package only needs the existence check, not the fetched
// db.Project, unlike internal/reports.Service.projectForTenant.
func (s *Service) projectForTenant(ctx context.Context, tenantID, projectID string) error {
	if _, err := s.projects.Get(ctx, tenantID, projectID); err != nil {
		return fmt.Errorf("capabilities: %w", err)
	}
	return nil
}

// GetMap implements GET /projects/{id}/capabilities: the project's current
// capability map (soft-removed entries included, AC2) plus edit_counts
// (AC2). A project belonging to a different tenant, or no project at all,
// returns apperr.ErrNotFound (AC6).
func (s *Service) GetMap(ctx context.Context, tenantID, projectID string) (Map, error) {
	if err := s.projectForTenant(ctx, tenantID, projectID); err != nil {
		return Map{}, err
	}

	caps, err := s.capabilities.List(ctx, projectID)
	if err != nil {
		return Map{}, fmt.Errorf("capabilities: GetMap: listing: %w", err)
	}
	return buildMap(projectID, caps), nil
}

// AcceptMap implements POST /projects/{id}/capabilities (AC5): validates
// raw against the embedded capability_map.schema.json, returning
// apperr.ErrInvalidInput carrying the schema violations as details on
// failure, then persists every capability entry it names — each write goes
// through internal/repository.CapabilityRepository.Put, which records a
// provenance-carrying history entry exactly like every other capability
// mutation (AC3). Returns the project's resulting current map.
func (s *Service) AcceptMap(ctx context.Context, tenantID, projectID string, raw []byte) (Map, error) {
	if err := s.projectForTenant(ctx, tenantID, projectID); err != nil {
		return Map{}, err
	}

	var doc any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return Map{}, fmt.Errorf("capabilities: AcceptMap: decoding request body: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "That capability map is not valid JSON."))
	}

	if violations := s.mapSchema.validate(doc); len(violations) > 0 {
		// The specifics are in `details.violations`, which the editor renders
		// per-field; this sentence is what it puts above them.
		return Map{}, apperr.WithDetails(
			fmt.Errorf("capabilities: AcceptMap: %w",
				apperr.WithMessage(apperr.ErrInvalidInput, "That capability map does not match the expected shape.")),
			map[string]any{"violations": violations},
		)
	}

	var body struct {
		Capabilities []models.Capability `json:"capabilities"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		// Schema validation above already passed, so this can only mean an
		// enum value models.Capability's stricter UnmarshalJSON rejects
		// that the JSON Schema (deliberately, per its own $comment) leaves
		// unrestricted — still a client-input problem, so still 400.
		return Map{}, fmt.Errorf("capabilities: AcceptMap: %w: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "That capability map uses a value this release does not accept."), err)
	}

	for _, cap := range body.Capabilities {
		if err := s.capabilities.Put(ctx, projectID, cap); err != nil {
			return Map{}, fmt.Errorf("capabilities: AcceptMap: persisting %q: %w", cap.CapabilityKey, err)
		}
	}

	caps, err := s.capabilities.List(ctx, projectID)
	if err != nil {
		return Map{}, fmt.Errorf("capabilities: AcceptMap: listing: %w", err)
	}
	return buildMap(projectID, caps), nil
}

// UpdateInput is PATCH /capabilities/{capId}'s request: both fields are
// optional pointers so "omitted" and "cleared to empty" are distinguishable
// — a nil field is left untouched.
type UpdateInput struct {
	Criticality *models.Criticality
	Description *string
}

// UpdateCapability implements PATCH /capabilities/{capId}: updates
// criticality and/or description and records the change as
// provenance=user_edited (AC3). Returns apperr.ErrNotFound if capID is
// malformed, its project belongs to another tenant, or no such capability
// exists (AC6). Returns apperr.ErrConflict if the capability is currently
// soft-removed — restore it first (POST .../restore) rather than editing a
// capability that is, right now, excluded from scoring.
func (s *Service) UpdateCapability(ctx context.Context, tenantID, capID, actor string, in UpdateInput) (IdentifiedCapability, error) {
	projectID, capKey, err := s.resolve(ctx, tenantID, capID)
	if err != nil {
		return IdentifiedCapability{}, err
	}

	cap, err := s.capabilities.Get(ctx, projectID, capKey)
	if err != nil {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: UpdateCapability: %w", err)
	}
	if cap.Provenance == models.ProvenanceUserRemoved {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: UpdateCapability: %w",
			apperr.WithMessage(apperr.ErrConflict, "This capability was removed. Restore it before editing it."))
	}

	if in.Criticality != nil {
		cap.Criticality = *in.Criticality
	}
	if in.Description != nil {
		cap.Description = *in.Description
	}
	cap.Provenance = models.ProvenanceUserEdited
	cap.ProvenanceActor = actor
	cap.ProvenanceAt = time.Time{} // left zero — internal/db defaults it to "now"

	if err := s.capabilities.Put(ctx, projectID, cap); err != nil {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: UpdateCapability: %w", err)
	}

	updated, err := s.capabilities.Get(ctx, projectID, capKey)
	if err != nil {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: UpdateCapability: re-reading: %w", err)
	}
	return IdentifiedCapability{ID: capID, Capability: updated}, nil
}

// RemoveCapability implements DELETE /capabilities/{capId} (AC1): a soft
// removal. reason must be non-empty — an empty reason returns
// apperr.ErrInvalidInput (AC1's 400), never silently defaulted.
func (s *Service) RemoveCapability(ctx context.Context, tenantID, capID, actor, reason string) (IdentifiedCapability, error) {
	if reason == "" {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: RemoveCapability: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "Give a reason for removing this capability."))
	}

	projectID, capKey, err := s.resolve(ctx, tenantID, capID)
	if err != nil {
		return IdentifiedCapability{}, err
	}

	removed, err := s.capabilities.Remove(ctx, projectID, capKey, actor, reason)
	if err != nil {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: RemoveCapability: %w", err)
	}
	return IdentifiedCapability{ID: capID, Capability: removed}, nil
}

// RestoreCapability implements POST /capabilities/{capId}/restore:
// reverses a soft removal. Returns apperr.ErrConflict if the capability is
// not currently removed.
func (s *Service) RestoreCapability(ctx context.Context, tenantID, capID, actor string) (IdentifiedCapability, error) {
	projectID, capKey, err := s.resolve(ctx, tenantID, capID)
	if err != nil {
		return IdentifiedCapability{}, err
	}

	restored, err := s.capabilities.Restore(ctx, projectID, capKey, actor)
	if err != nil {
		return IdentifiedCapability{}, fmt.Errorf("capabilities: RestoreCapability: %w", err)
	}
	return IdentifiedCapability{ID: capID, Capability: restored}, nil
}

// History implements GET /capabilities/{capId}/history: every mutation
// recorded against this capability, newest first, each with actor,
// timestamp and the resulting provenance/removed/excluded_from_scoring/
// reason (AC3).
func (s *Service) History(ctx context.Context, tenantID, capID string) ([]repository.CapabilityVersion, error) {
	projectID, capKey, err := s.resolve(ctx, tenantID, capID)
	if err != nil {
		return nil, err
	}

	history, err := s.capabilities.History(ctx, projectID, capKey)
	if err != nil {
		return nil, fmt.Errorf("capabilities: History: %w", err)
	}
	return history, nil
}

// resolve parses capID and confirms its project belongs to tenantID,
// mapping either failure to apperr.ErrNotFound (never a distinct "bad id"
// error and never ErrForbidden) so a malformed id and a cross-tenant id are
// indistinguishable to the caller, exactly like a missing one (AC6).
func (s *Service) resolve(ctx context.Context, tenantID, capID string) (projectID, capabilityKey string, err error) {
	projectID, capabilityKey, ok := ParseID(capID)
	if !ok {
		return "", "", fmt.Errorf("capabilities: %w: malformed capability id", apperr.ErrNotFound)
	}
	if err := s.projectForTenant(ctx, tenantID, projectID); err != nil {
		return "", "", err
	}
	return projectID, capabilityKey, nil
}

// buildMap assembles a Map from a project's current capability list,
// computing edit_counts (AC2) from each capability's current provenance.
// Deterministically ordered by capability_key so two callers listing the
// same project always see entries in the same order.
func buildMap(projectID string, caps []models.Capability) Map {
	sort.SliceStable(caps, func(i, j int) bool {
		return caps[i].CapabilityKey < caps[j].CapabilityKey
	})

	m := Map{Capabilities: make([]IdentifiedCapability, 0, len(caps))}
	for _, cap := range caps {
		m.Capabilities = append(m.Capabilities, IdentifiedCapability{ID: ID(projectID, cap.CapabilityKey), Capability: cap})
		switch cap.Provenance {
		case models.ProvenanceUserAdded:
			m.EditCounts.Added++
		case models.ProvenanceUserRemoved:
			m.EditCounts.Removed++
		case models.ProvenanceUserEdited:
			m.EditCounts.Edited++
		}
	}
	return m
}
