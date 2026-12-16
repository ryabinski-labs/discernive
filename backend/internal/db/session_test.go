package db

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the SESSION# item, keyed by PK = SK = SESSION#<hash of the raw
// bearer token> — CreateSession never receives or stores the raw token
// itself, only its hash (docs/adr/0004-auth-token-session-keys.md).
func TestSession_CreateGet(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	userID := fmtID("user", t)
	tokenHash := fmtID("hash", t)

	require.NoError(t, c.CreateSession(ctx, Session{
		TenantID:  tenantID,
		UserID:    userID,
		TokenHash: tokenHash,
		ExpiresAt: time.Now().Add(time.Hour).Unix(),
		CreatedAt: "2026-08-01T00:00:00Z",
	}))

	got, err := c.GetSession(ctx, tokenHash)
	require.NoError(t, err)
	require.Equal(t, tenantID, got.TenantID)
	require.Equal(t, userID, got.UserID)
	require.Equal(t, sessionKey(tokenHash), got.PK)
	require.Equal(t, sessionKey(tokenHash), got.SK)
}

// GetSession does not itself check expiry (AC3 in the doc comment): a
// session past its ExpiresAt is still returned, unauthenticated-ness is the
// caller's (internal/auth.Service.Authenticate) call against its own clock.
func TestSession_GetReturnsExpiredSessionUnfiltered(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tokenHash := fmtID("hash-expired", t)
	require.NoError(t, c.CreateSession(ctx, Session{
		TenantID:  fmtID("tenant", t),
		UserID:    fmtID("user", t),
		TokenHash: tokenHash,
		ExpiresAt: time.Now().Add(-time.Hour).Unix(),
	}))

	got, err := c.GetSession(ctx, tokenHash)
	require.NoError(t, err)
	require.Less(t, got.ExpiresAt, time.Now().Unix())
}

func TestSession_GetMissingReturnsUnauthorized(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetSession(ctx, fmtID("hash-missing", t))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

func TestSession_CreateDuplicateTokenHashReturnsConflict(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tokenHash := fmtID("hash", t)
	s := Session{TenantID: fmtID("tenant", t), UserID: fmtID("user", t), TokenHash: tokenHash, ExpiresAt: time.Now().Add(time.Hour).Unix()}
	require.NoError(t, c.CreateSession(ctx, s))
	err := c.CreateSession(ctx, s)
	require.ErrorIs(t, err, apperr.ErrConflict)
}

func TestSession_CreateMissingFieldsReturnsInvalidInput(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	future := time.Now().Add(time.Hour).Unix()
	cases := []Session{
		{UserID: fmtID("user", t), TokenHash: fmtID("hash", t), ExpiresAt: future},
		{TenantID: fmtID("tenant", t), TokenHash: fmtID("hash", t), ExpiresAt: future},
		{TenantID: fmtID("tenant", t), UserID: fmtID("user", t), ExpiresAt: future},
		{TenantID: fmtID("tenant", t), UserID: fmtID("user", t), TokenHash: fmtID("hash", t)},
	}
	for _, s := range cases {
		err := c.CreateSession(ctx, s)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	}
}

func TestSession_DeleteRemovesSession(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	hash := fmtID("hash-delete", t)
	require.NoError(t, c.CreateSession(ctx, Session{
		TenantID: fmtID("tenant-delete", t), UserID: fmtID("user-delete", t), TokenHash: hash, ExpiresAt: 4102444800,
	}))

	require.NoError(t, c.DeleteSession(ctx, hash))

	_, err := c.GetSession(ctx, hash)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	// Idempotent second delete.
	require.NoError(t, c.DeleteSession(ctx, hash))
}

func TestSession_DeleteMissingHashReturnsInvalidInput(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	require.ErrorIs(t, c.DeleteSession(ctx, ""), apperr.ErrInvalidInput)
}
