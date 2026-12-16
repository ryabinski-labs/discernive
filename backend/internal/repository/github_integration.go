package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// GitHubIntegrationRepository keeps GitHub installation metadata structurally
// tenant-scoped at the storage boundary.
type GitHubIntegrationRepository struct{ db *db.Client }

func NewGitHubIntegrationRepository(client *db.Client) *GitHubIntegrationRepository {
	return &GitHubIntegrationRepository{db: client}
}

func (r *GitHubIntegrationRepository) Put(ctx context.Context, integration db.GitHubIntegration) error {
	if err := r.db.PutGitHubIntegration(ctx, integration); err != nil {
		return fmt.Errorf("repository: GitHubIntegrationRepository.Put: %w", err)
	}
	return nil
}

func (r *GitHubIntegrationRepository) Get(ctx context.Context, tenantID, installationID string) (db.GitHubIntegration, error) {
	integration, err := r.db.GetGitHubIntegration(ctx, tenantID, installationID)
	if err != nil {
		return db.GitHubIntegration{}, fmt.Errorf("repository: GitHubIntegrationRepository.Get: %w", err)
	}
	return integration, nil
}

func (r *GitHubIntegrationRepository) List(ctx context.Context, tenantID string) ([]db.GitHubIntegration, error) {
	list, err := r.db.ListGitHubIntegrationsByTenant(ctx, tenantID)
	if err != nil {
		return nil, fmt.Errorf("repository: GitHubIntegrationRepository.List: %w", err)
	}
	return list, nil
}
