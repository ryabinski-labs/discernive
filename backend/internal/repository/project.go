package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// ProjectRepository is the repository for Project entities.
type ProjectRepository struct {
	db *db.Client
}

// NewProjectRepository builds a ProjectRepository over client.
func NewProjectRepository(client *db.Client) *ProjectRepository {
	return &ProjectRepository{db: client}
}

// Create creates or replaces a project under its owning tenant.
func (r *ProjectRepository) Create(ctx context.Context, p db.Project) error {
	if err := r.db.PutProject(ctx, p); err != nil {
		return fmt.Errorf("repository: ProjectRepository.Create: %w", err)
	}
	return nil
}

// Update replaces a project's stored state (PATCH /projects/{id}). Project
// items are always written whole (internal/db has no partial UpdateItem for
// them) — Update is a distinctly-named alias of Create so a PATCH call site
// reads as what it means, not as a second creation.
func (r *ProjectRepository) Update(ctx context.Context, p db.Project) error {
	if err := r.db.PutProject(ctx, p); err != nil {
		return fmt.Errorf("repository: ProjectRepository.Update: %w", err)
	}
	return nil
}

// Get fetches a project by tenant and project id. Returns
// apperr.ErrNotFound if no such project exists.
func (r *ProjectRepository) Get(ctx context.Context, tenantID, projectID string) (db.Project, error) {
	p, err := r.db.GetProject(ctx, tenantID, projectID)
	if err != nil {
		return db.Project{}, fmt.Errorf("repository: ProjectRepository.Get: %w", err)
	}
	return p, nil
}

// List returns every project belonging to a tenant.
func (r *ProjectRepository) List(ctx context.Context, tenantID string) ([]db.Project, error) {
	list, err := r.db.ListProjectsByTenant(ctx, tenantID)
	if err != nil {
		return nil, fmt.Errorf("repository: ProjectRepository.List: %w", err)
	}
	return list, nil
}
