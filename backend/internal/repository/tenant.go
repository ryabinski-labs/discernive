package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// TenantRepository is the repository for Tenant entities.
type TenantRepository struct {
	db *db.Client
}

// NewTenantRepository builds a TenantRepository over client.
func NewTenantRepository(client *db.Client) *TenantRepository {
	return &TenantRepository{db: client}
}

// Create creates or replaces a tenant's profile. Returns
// apperr.ErrInvalidInput (via internal/db) if TenantID is empty.
func (r *TenantRepository) Create(ctx context.Context, t db.Tenant) error {
	if err := r.db.PutTenant(ctx, t); err != nil {
		return fmt.Errorf("repository: TenantRepository.Create: %w", err)
	}
	return nil
}

// Get fetches a tenant by id. Returns apperr.ErrNotFound if no such tenant
// exists.
func (r *TenantRepository) Get(ctx context.Context, tenantID string) (db.Tenant, error) {
	t, err := r.db.GetTenant(ctx, tenantID)
	if err != nil {
		return db.Tenant{}, fmt.Errorf("repository: TenantRepository.Get: %w", err)
	}
	return t, nil
}
