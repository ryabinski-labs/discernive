package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// AgentDraftIntegrationRepository keeps a tenant's AgentDraft account
// structurally tenant-scoped at the storage boundary, the same way
// GitHubIntegrationRepository does for a GitHub App installation.
type AgentDraftIntegrationRepository struct{ db *db.Client }

func NewAgentDraftIntegrationRepository(client *db.Client) *AgentDraftIntegrationRepository {
	return &AgentDraftIntegrationRepository{db: client}
}

func (r *AgentDraftIntegrationRepository) Put(ctx context.Context, integration db.AgentDraftIntegration) error {
	if err := r.db.PutAgentDraftIntegration(ctx, integration); err != nil {
		return fmt.Errorf("repository: AgentDraftIntegrationRepository.Put: %w", err)
	}
	return nil
}

// Get returns apperr.ErrNotFound (via internal/db) when the tenant has no
// AgentDraft integration configured.
func (r *AgentDraftIntegrationRepository) Get(ctx context.Context, tenantID string) (db.AgentDraftIntegration, error) {
	integration, err := r.db.GetAgentDraftIntegration(ctx, tenantID)
	if err != nil {
		return db.AgentDraftIntegration{}, fmt.Errorf("repository: AgentDraftIntegrationRepository.Get: %w", err)
	}
	return integration, nil
}

func (r *AgentDraftIntegrationRepository) Delete(ctx context.Context, tenantID string) error {
	if err := r.db.DeleteAgentDraftIntegration(ctx, tenantID); err != nil {
		return fmt.Errorf("repository: AgentDraftIntegrationRepository.Delete: %w", err)
	}
	return nil
}
