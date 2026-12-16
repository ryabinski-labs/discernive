package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// RunCapabilityResultRepository is the repository for a run's
// per-capability, per-dimension scoring inputs (db.RunCapabilityResult) —
// speaks in models.DimensionResult (the PRD Appendix C wire-schema mirror)
// rather than internal/db's storage-shaped struct, the same convention
// CapabilityRepository and FindingRepository already follow.
type RunCapabilityResultRepository struct {
	db *db.Client
}

// NewRunCapabilityResultRepository builds a RunCapabilityResultRepository
// over client.
func NewRunCapabilityResultRepository(client *db.Client) *RunCapabilityResultRepository {
	return &RunCapabilityResultRepository{db: client}
}

// PutCapabilityDimensions writes one capability's full set of dimension
// results for a run — every models.DimensionResult in dims must share
// capabilityKey (CapabilityRepository.Put's project-scoped analogue, but
// keyed under the run rather than the project — see db.RunCapabilityResult's
// doc comment).
func (r *RunCapabilityResultRepository) PutCapabilityDimensions(ctx context.Context, runID, projectID, capabilityKey, runTimestamp string, dims []models.DimensionResult) error {
	return r.putCapabilityAssessment(ctx, runID, projectID, capabilityKey, runTimestamp, dims, nil, nil)
}

// PutCapabilityAssessment writes the immutable capability, finding, and
// dimension snapshot used to reconstruct this run's report.
func (r *RunCapabilityResultRepository) PutCapabilityAssessment(ctx context.Context, runID, projectID string, capability models.Capability, runTimestamp string, dims []models.DimensionResult, findings []models.Finding) error {
	return r.putCapabilityAssessment(ctx, runID, projectID, capability.CapabilityKey, runTimestamp, dims, &capability, findings)
}

func (r *RunCapabilityResultRepository) putCapabilityAssessment(ctx context.Context, runID, projectID, capabilityKey, runTimestamp string, dims []models.DimensionResult, capability *models.Capability, findings []models.Finding) error {
	dbDims := make([]db.RunCapabilityResultDimension, 0, len(dims))
	for _, d := range dims {
		dbDims = append(dbDims, db.RunCapabilityResultDimension{
			Dimension:           string(d.Dimension),
			Score:               d.Score,
			Confidence:          string(d.Confidence),
			BlockedReason:       d.BlockedReason,
			Rationale:           d.Rationale,
			ScenariosRun:        d.ScenariosRun,
			FindingFingerprints: d.FindingFingerprints,
		})
	}

	if err := r.db.PutRunCapabilityResult(ctx, db.RunCapabilityResult{
		RunID:         runID,
		ProjectID:     projectID,
		CapabilityKey: capabilityKey,
		RunTimestamp:  runTimestamp,
		Dimensions:    dbDims,
		Capability:    capability,
		Findings:      append([]models.Finding(nil), findings...),
	}); err != nil {
		return fmt.Errorf("repository: RunCapabilityResultRepository.PutCapabilityAssessment: %w", err)
	}
	return nil
}

// ListCapabilitySnapshots returns the immutable capability map stored with a
// run. Legacy rows written before snapshots return an empty slice.
func (r *RunCapabilityResultRepository) ListCapabilitySnapshots(ctx context.Context, runID string) ([]models.Capability, error) {
	list, err := r.db.ListRunCapabilityResults(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("repository: RunCapabilityResultRepository.ListCapabilitySnapshots: %w", err)
	}
	out := make([]models.Capability, 0, len(list))
	for _, result := range list {
		if result.Capability != nil {
			out = append(out, *result.Capability)
		}
	}
	return out, nil
}

// ListFindingSnapshots returns findings exactly as observed in a run.
func (r *RunCapabilityResultRepository) ListFindingSnapshots(ctx context.Context, runID string) ([]models.Finding, error) {
	list, err := r.db.ListRunCapabilityResults(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("repository: RunCapabilityResultRepository.ListFindingSnapshots: %w", err)
	}
	out := make([]models.Finding, 0)
	for _, result := range list {
		out = append(out, result.Findings...)
	}
	return out, nil
}

// ListDimensionResults returns every models.DimensionResult submitted for
// runID, across every capability, flattened — each result's CapabilityKey
// (a top-level field) is what a caller uses to regroup by capability.
func (r *RunCapabilityResultRepository) ListDimensionResults(ctx context.Context, runID string) ([]models.DimensionResult, error) {
	list, err := r.db.ListRunCapabilityResults(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("repository: RunCapabilityResultRepository.ListDimensionResults: %w", err)
	}

	out := make([]models.DimensionResult, 0, len(list))
	for _, res := range list {
		for _, d := range res.Dimensions {
			out = append(out, models.DimensionResult{
				CapabilityKey:       res.CapabilityKey,
				Dimension:           models.Dimension(d.Dimension),
				Score:               d.Score,
				Confidence:          models.Confidence(d.Confidence),
				BlockedReason:       d.BlockedReason,
				Rationale:           d.Rationale,
				ScenariosRun:        d.ScenariosRun,
				FindingFingerprints: d.FindingFingerprints,
			})
		}
	}
	return out, nil
}
