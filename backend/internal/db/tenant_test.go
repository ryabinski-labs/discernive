package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the TENANT# prefix (PK = TENANT#<id>, SK = PROFILE).
func TestTenant_PutGet(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	want := Tenant{
		TenantID:          tenantID,
		Plan:              "trial",
		Quota:             10,
		BillingCustomerID: "cus_123",
		CreatedAt:         "2026-08-01T00:00:00Z",
	}

	require.NoError(t, c.PutTenant(ctx, want))

	got, err := c.GetTenant(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, want.TenantID, got.TenantID)
	require.Equal(t, want.Plan, got.Plan)
	require.Equal(t, want.Quota, got.Quota)
	require.Equal(t, want.BillingCustomerID, got.BillingCustomerID)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, skProfile, got.SK)
}

func TestTenant_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetTenant(ctx, fmtID("tenant-missing", t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestTenant_PutReplaces(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	require.NoError(t, c.PutTenant(ctx, Tenant{TenantID: tenantID, Plan: "trial"}))
	require.NoError(t, c.PutTenant(ctx, Tenant{TenantID: tenantID, Plan: "pro"}))

	got, err := c.GetTenant(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, "pro", got.Plan)
}
