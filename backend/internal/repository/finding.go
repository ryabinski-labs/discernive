package repository

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// StoredFinding is a models.Finding (the PRD Appendix B wire-schema mirror)
// plus the lifecycle metadata a persisted finding carries beyond any single
// run's raw output: which project it belongs to, its stable fingerprint,
// its lifecycle state, and when it was first/last seen.
type StoredFinding struct {
	models.Finding

	ProjectID   string `json:"project_id"`
	Fingerprint string `json:"fingerprint"`
	State       string `json:"state"`
	FirstSeenAt string `json:"first_seen_at"`
	LastSeenAt  string `json:"last_seen_at"`
	IssueURL    string `json:"issue_url,omitempty"`
}

// FindingRepository is the repository for Finding entities.
type FindingRepository struct {
	db *db.Client
}

// NewFindingRepository builds a FindingRepository over client.
func NewFindingRepository(client *db.Client) *FindingRepository {
	return &FindingRepository{db: client}
}

// Put creates or replaces a finding under its owning project. Returns
// apperr.ErrInvalidInput if project_id, fingerprint, or a non-empty
// evidence list are missing — a finding is never persisted without
// evidence (AC5).
func (r *FindingRepository) Put(ctx context.Context, f StoredFinding) error {
	if err := r.db.PutFinding(ctx, toDBFinding(f)); err != nil {
		return fmt.Errorf("repository: FindingRepository.Put: %w", err)
	}
	return nil
}

// Get fetches a finding by project and fingerprint. Returns
// apperr.ErrNotFound if no such finding exists.
func (r *FindingRepository) Get(ctx context.Context, projectID, fingerprint string) (StoredFinding, error) {
	f, err := r.db.GetFinding(ctx, projectID, fingerprint)
	if err != nil {
		return StoredFinding{}, fmt.Errorf("repository: FindingRepository.Get: %w", err)
	}
	return fromDBFinding(f), nil
}

// List returns every finding for a project.
func (r *FindingRepository) List(ctx context.Context, projectID string) ([]StoredFinding, error) {
	list, err := r.db.ListFindingsByProject(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("repository: FindingRepository.List: %w", err)
	}
	out := make([]StoredFinding, 0, len(list))
	for _, f := range list {
		out = append(out, fromDBFinding(f))
	}
	return out, nil
}

// GetByFingerprints fetches a specific set of findings under one project,
// in fingerprints order. It skips (rather than errors on) a fingerprint
// that no longer resolves to a finding, since the only caller
// (internal/reports, resolving a run's DimensionResult.FindingFingerprints)
// must still be able to build a report if a referenced finding was later
// deleted — a missing finding is a data anomaly to disclose narrower up the
// stack, not a reason to fail the whole report.
func (r *FindingRepository) GetByFingerprints(ctx context.Context, projectID string, fingerprints []string) ([]StoredFinding, error) {
	out := make([]StoredFinding, 0, len(fingerprints))
	for _, fp := range fingerprints {
		f, err := r.db.GetFinding(ctx, projectID, fp)
		if err != nil {
			if errors.Is(err, apperr.ErrNotFound) {
				continue
			}
			return nil, fmt.Errorf("repository: FindingRepository.GetByFingerprints: %w", err)
		}
		out = append(out, fromDBFinding(f))
	}
	return out, nil
}

// Fingerprint computes a stable identity hash for a finding from its
// (capability, dimension, defect shape, location) — never from a
// runner-assigned id, so re-ingesting the same underlying defect across runs
// always resolves to the same stored item's lifecycle rather than creating a
// duplicate, and a value the runner supplies for its own bookkeeping (e.g.
// DimensionResult.FindingFingerprints) is never trusted as this identity —
// callers persisting results recompute it here and overwrite whatever the
// runner sent (see internal/runs.Service.IngestResults).
func Fingerprint(f models.Finding) string {
	h := sha256.New()
	for _, part := range []string{f.CapabilityKey, string(f.Dimension), f.FindingType, string(f.Location.Kind), f.Location.Value} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:24]
}

func toDBFinding(f StoredFinding) db.Finding {
	evidence := make([]db.FindingEvidenceRef, 0, len(f.Evidence))
	for _, e := range f.Evidence {
		evidence = append(evidence, db.FindingEvidenceRef{
			Kind:     string(e.Kind),
			Ref:      e.Ref,
			Caption:  e.Caption,
			Captured: e.Captured,
		})
	}

	return db.Finding{
		ProjectID:         f.ProjectID,
		Fingerprint:       f.Fingerprint,
		State:             f.State,
		Severity:          string(f.Severity),
		FirstSeenAt:       f.FirstSeenAt,
		LastSeenAt:        f.LastSeenAt,
		IssueURL:          f.IssueURL,
		CapabilityKey:     f.CapabilityKey,
		Dimension:         string(f.Dimension),
		FindingType:       f.FindingType,
		Title:             f.Title,
		UserImpact:        f.UserImpact,
		Location:          db.FindingLocation{Kind: string(f.Location.Kind), Value: f.Location.Value, Line: f.Location.Line},
		ExpectedBehavior:  f.ExpectedBehavior,
		ObservedBehavior:  f.ObservedBehavior,
		ReproductionSteps: f.ReproductionSteps,
		Evidence:          evidence,
		Recommendation: db.FindingRecommendation{
			Summary:        f.Recommendation.Summary,
			Location:       f.Recommendation.Location,
			TargetBehavior: f.Recommendation.TargetBehavior,
		},
		EffortEstimate: string(f.EffortEstimate),
		Source:         string(f.Source),
		Confidence:     string(f.Confidence),
		Cause:          toDBCause(f.Cause),
	}
}

// toDBCause and fromDBCause carry models.Cause across the storage boundary.
//
// They exist as named functions rather than inline literals because the field
// is a pointer and every other field here is a value: an inline `&db.FindingCause{...}`
// on a nil source is the shape that panics, and an inline nil check is the
// shape that gets dropped when someone adds a field. The whole `cause`
// feature was inert for exactly this reason — the mirror had no such field at
// all, so a schema change, a Go model, ingest validation, a prompt discipline
// and a rendered UI block all shipped around a value that never reached the
// database.
func toDBCause(c *models.Cause) *db.FindingCause {
	if c == nil {
		return nil
	}
	return &db.FindingCause{
		Statement:   c.Statement,
		Basis:       string(c.Basis),
		EvidenceRef: c.EvidenceRef,
	}
}

func fromDBCause(c *db.FindingCause) *models.Cause {
	if c == nil {
		return nil
	}
	return &models.Cause{
		Statement:   c.Statement,
		Basis:       models.CauseBasis(c.Basis),
		EvidenceRef: c.EvidenceRef,
	}
}

func fromDBFinding(f db.Finding) StoredFinding {
	evidence := make([]models.EvidenceItem, 0, len(f.Evidence))
	for _, e := range f.Evidence {
		evidence = append(evidence, models.EvidenceItem{
			Kind:     models.EvidenceKind(e.Kind),
			Ref:      e.Ref,
			Caption:  e.Caption,
			Captured: e.Captured,
		})
	}

	return StoredFinding{
		Finding: models.Finding{
			CapabilityKey:     f.CapabilityKey,
			Dimension:         models.Dimension(f.Dimension),
			FindingType:       f.FindingType,
			Severity:          models.Severity(f.Severity),
			Title:             f.Title,
			UserImpact:        f.UserImpact,
			Location:          models.Location{Kind: models.LocationKind(f.Location.Kind), Value: f.Location.Value, Line: f.Location.Line},
			ExpectedBehavior:  f.ExpectedBehavior,
			ObservedBehavior:  f.ObservedBehavior,
			ReproductionSteps: f.ReproductionSteps,
			Evidence:          evidence,
			Recommendation: models.Recommendation{
				Summary:        f.Recommendation.Summary,
				Location:       f.Recommendation.Location,
				TargetBehavior: f.Recommendation.TargetBehavior,
			},
			EffortEstimate: models.EffortEstimate(f.EffortEstimate),
			Source:         models.FindingSource(f.Source),
			Confidence:     models.Confidence(f.Confidence),
			Cause:          fromDBCause(f.Cause),
		},
		ProjectID:   f.ProjectID,
		Fingerprint: f.Fingerprint,
		State:       f.State,
		FirstSeenAt: f.FirstSeenAt,
		LastSeenAt:  f.LastSeenAt,
		IssueURL:    f.IssueURL,
	}
}
