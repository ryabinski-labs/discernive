package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// EvidenceRepository is the repository for Evidence entities.
type EvidenceRepository struct {
	db *db.Client
}

// NewEvidenceRepository builds an EvidenceRepository over client.
func NewEvidenceRepository(client *db.Client) *EvidenceRepository {
	return &EvidenceRepository{db: client}
}

// Record stores one evidence artifact's pointer and metadata under its
// owning run.
func (r *EvidenceRepository) Record(ctx context.Context, e db.Evidence) error {
	if err := r.db.PutEvidence(ctx, e); err != nil {
		return fmt.Errorf("repository: EvidenceRepository.Record: %w", err)
	}
	return nil
}

// Get fetches one evidence artifact's pointer and metadata. Returns
// apperr.ErrNotFound if no such evidence exists.
func (r *EvidenceRepository) Get(ctx context.Context, runID, evidenceID string) (db.Evidence, error) {
	e, err := r.db.GetEvidence(ctx, runID, evidenceID)
	if err != nil {
		return db.Evidence{}, fmt.Errorf("repository: EvidenceRepository.Get: %w", err)
	}
	return e, nil
}

// List returns every evidence artifact captured during a run.
func (r *EvidenceRepository) List(ctx context.Context, runID string) ([]db.Evidence, error) {
	list, err := r.db.ListEvidenceByRun(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("repository: EvidenceRepository.List: %w", err)
	}
	return list, nil
}
