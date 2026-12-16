package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the USER# item and its USEREMAIL# index, both written by
// CreateUser in a single transaction (§8.5).
func TestUser_CreateGet(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	userID := fmtID("user", t)
	email := fmtID("user", t) + "@example.com"

	require.NoError(t, c.CreateUser(ctx, User{
		TenantID:  tenantID,
		UserID:    userID,
		Email:     email,
		CreatedAt: "2026-08-01T00:00:00Z",
	}))

	got, err := c.GetUser(ctx, tenantID, userID)
	require.NoError(t, err)
	require.Equal(t, tenantID, got.TenantID)
	require.Equal(t, userID, got.UserID)
	require.Equal(t, email, got.Email)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, userSK(userID), got.SK)
}

func TestUser_GetByEmail(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	userID := fmtID("user", t)
	email := fmtID("user", t) + "@example.com"

	require.NoError(t, c.CreateUser(ctx, User{TenantID: tenantID, UserID: userID, Email: email}))

	got, err := c.GetUserByEmail(ctx, tenantID, email)
	require.NoError(t, err)
	require.Equal(t, userID, got.UserID)
	require.Equal(t, email, got.Email)
}

func TestUser_GetByEmailMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetUserByEmail(ctx, fmtID("tenant", t), "nobody@example.com")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestUser_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetUser(ctx, fmtID("tenant", t), fmtID("user-missing", t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestUser_CreateDuplicateUserIDReturnsConflict(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	userID := fmtID("user", t)

	require.NoError(t, c.CreateUser(ctx, User{TenantID: tenantID, UserID: userID, Email: fmtID("a", t) + "@example.com"}))
	err := c.CreateUser(ctx, User{TenantID: tenantID, UserID: userID, Email: fmtID("b", t) + "@example.com"})
	require.ErrorIs(t, err, apperr.ErrConflict)
}

func TestUser_CreateDuplicateEmailReturnsConflict(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	email := fmtID("dupe", t) + "@example.com"

	require.NoError(t, c.CreateUser(ctx, User{TenantID: tenantID, UserID: fmtID("user-a", t), Email: email}))
	err := c.CreateUser(ctx, User{TenantID: tenantID, UserID: fmtID("user-b", t), Email: email})
	require.ErrorIs(t, err, apperr.ErrConflict)
}

func TestUser_CreateMissingFieldsReturnsInvalidInput(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	cases := []User{
		{UserID: fmtID("user", t), Email: "a@example.com"},
		{TenantID: fmtID("tenant", t), Email: "a@example.com"},
		{TenantID: fmtID("tenant", t), UserID: fmtID("user", t)},
	}
	for _, u := range cases {
		err := c.CreateUser(ctx, u)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	}
}
