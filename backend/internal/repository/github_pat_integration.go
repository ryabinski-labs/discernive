package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// GitHubPATIntegrationRepository keeps a tenant's account-wide GitHub token
// structurally tenant-scoped at the storage boundary, the same way
// AgentDraftIntegrationRepository does for its mailbox account.
type GitHubPATIntegrationRepository struct{ db *db.Client }

func NewGitHubPATIntegrationRepository(client *db.Client) *GitHubPATIntegrationRepository {
	return &GitHubPATIntegrationRepository{db: client}
}

func (r *GitHubPATIntegrationRepository) Put(ctx context.Context, integration db.GitHubPATIntegration) error {
	if err := r.db.PutGitHubPATIntegration(ctx, integration); err != nil {
		return fmt.Errorf("repository: GitHubPATIntegrationRepository.Put: %w", err)
	}
	return nil
}

// Get returns apperr.ErrNotFound (via internal/db) when the tenant has no
// account-wide GitHub token configured.
func (r *GitHubPATIntegrationRepository) Get(ctx context.Context, tenantID string) (db.GitHubPATIntegration, error) {
	integration, err := r.db.GetGitHubPATIntegration(ctx, tenantID)
	if err != nil {
		return db.GitHubPATIntegration{}, fmt.Errorf("repository: GitHubPATIntegrationRepository.Get: %w", err)
	}
	return integration, nil
}

func (r *GitHubPATIntegrationRepository) Delete(ctx context.Context, tenantID string) error {
	if err := r.db.DeleteGitHubPATIntegration(ctx, tenantID); err != nil {
		return fmt.Errorf("repository: GitHubPATIntegrationRepository.Delete: %w", err)
	}
	return nil
}
