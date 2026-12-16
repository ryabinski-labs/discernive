package github

import (
	"context"
	"errors"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// Service persists the non-secret, tenant-scoped installation view after the
// GitHub App has independently verified it. Routes use this rather than
// accepting a caller-supplied repository name as authorization.
type Service struct {
	client *Client
	store  *repository.GitHubIntegrationRepository
}

func NewService(client *Client, store *repository.GitHubIntegrationRepository) *Service {
	return &Service{client: client, store: store}
}

func (s *Service) Sync(ctx context.Context, tenantID, installationID string) (db.GitHubIntegration, error) {
	integration, err := s.client.SyncInstallation(ctx, tenantID, installationID)
	if err != nil {
		return db.GitHubIntegration{}, err
	}
	if existing, getErr := s.store.Get(ctx, tenantID, installationID); getErr == nil {
		integration.CreatedAt = existing.CreatedAt
	} else if !errors.Is(getErr, apperr.ErrNotFound) {
		return db.GitHubIntegration{}, fmt.Errorf("github: reading existing integration: %w", getErr)
	}
	if err := s.store.Put(ctx, integration); err != nil {
		return db.GitHubIntegration{}, err
	}
	return integration, nil
}

func (s *Service) List(ctx context.Context, tenantID string) ([]db.GitHubIntegration, error) {
	return s.store.List(ctx, tenantID)
}

// AuthorizeRepository implements projects.GitHubRepositoryAuthorizer. A
// cross-tenant installation ID is indistinguishable from missing storage.
func (s *Service) AuthorizeRepository(ctx context.Context, tenantID, installationID string, repositoryID int64, fullName string) error {
	integration, err := s.store.Get(ctx, tenantID, installationID)
	if err != nil {
		return err
	}
	for _, repo := range integration.Repositories {
		if repo.RepositoryID == repositoryID && repo.FullName == fullName {
			return nil
		}
	}
	return fmt.Errorf("github: repository is not authorized by this installation: %w", apperr.ErrNotFound)
}
