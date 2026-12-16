package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func TestWebAuthnCredentialLifecycleIsTenantAndUserScoped(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("wa-tenant", t)
	userID := "user-alpha"

	cred := WebAuthnCredential{
		TenantID: tenantID, UserID: userID, CredentialID: "cred-1",
		PublicKey: []byte{0x01, 0x02}, SignCount: 3, Name: "Work laptop",
		Transports: []string{"internal", "hybrid"}, CreatedAt: "2026-01-02T03:04:05Z",
	}
	require.NoError(t, c.PutWebAuthnCredential(ctx, cred))

	got, err := c.GetWebAuthnCredential(ctx, tenantID, userID, "cred-1")
	require.NoError(t, err)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, webAuthnCredentialSK(userID, "cred-1"), got.SK)
	require.Equal(t, uint32(3), got.SignCount)
	require.Equal(t, []string{"internal", "hybrid"}, got.Transports)

	// Another user in the same tenant must not reach it, and neither must
	// another tenant. Both are structural: the id is part of the key.
	_, err = c.GetWebAuthnCredential(ctx, tenantID, "user-beta", "cred-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)
	_, err = c.GetWebAuthnCredential(ctx, fmtID("wa-other", t), userID, "cred-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	require.NoError(t, c.DeleteWebAuthnCredential(ctx, tenantID, userID, "cred-1"))
	_, err = c.GetWebAuthnCredential(ctx, tenantID, userID, "cred-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestListWebAuthnCredentialsReturnsOnlyThatUsers(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("wa-list", t)

	for _, id := range []string{"a", "b"} {
		require.NoError(t, c.PutWebAuthnCredential(ctx, WebAuthnCredential{
			TenantID: tenantID, UserID: "user-alpha", CredentialID: id, PublicKey: []byte{0x01},
		}))
	}
	require.NoError(t, c.PutWebAuthnCredential(ctx, WebAuthnCredential{
		TenantID: tenantID, UserID: "user-beta", CredentialID: "c", PublicKey: []byte{0x01},
	}))

	alpha, err := c.ListWebAuthnCredentials(ctx, tenantID, "user-alpha")
	require.NoError(t, err)
	require.Len(t, alpha, 2)
	for _, cred := range alpha {
		require.Equal(t, "user-alpha", cred.UserID)
	}

	// A user id that is a prefix of another must not sweep up its rows —
	// the "#" separator in the sort key is what prevents that.
	beta, err := c.ListWebAuthnCredentials(ctx, tenantID, "user-beta")
	require.NoError(t, err)
	require.Len(t, beta, 1)

	none, err := c.ListWebAuthnCredentials(ctx, tenantID, "user-gamma")
	require.NoError(t, err)
	require.Empty(t, none)
}

// The property the whole ceremony rests on: a challenge is usable exactly
// once. A read-then-delete would let two concurrent completions both
// succeed; the conditional delete is what makes the second one lose.
func TestConsumeWebAuthnChallengeIsSingleUse(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	hash := fmtID("wa-challenge", t)
	session, err := json.Marshal(map[string]string{"challenge": "abc"})
	require.NoError(t, err)
	require.NoError(t, c.PutWebAuthnChallenge(ctx, hash, WebAuthnChallenge{
		SessionData: session, Ceremony: "login", ExpiresAt: 1 << 40, CreatedAt: "2026-01-02T03:04:05Z",
	}))

	first, err := c.ConsumeWebAuthnChallenge(ctx, hash)
	require.NoError(t, err)
	require.Equal(t, "login", first.Ceremony)
	require.Equal(t, session, first.SessionData)

	_, err = c.ConsumeWebAuthnChallenge(ctx, hash)
	require.ErrorIs(t, err, apperr.ErrNotFound, "a challenge must not be redeemable twice")
}

func TestConsumeWebAuthnChallengeUnknownIsNotFound(t *testing.T) {
	c := newTestClient(t)
	_, err := c.ConsumeWebAuthnChallenge(testCtx(t), fmtID("wa-missing", t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestWebAuthnRequiredFields(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	require.ErrorIs(t, c.PutWebAuthnCredential(ctx, WebAuthnCredential{}), apperr.ErrInvalidInput)
	require.ErrorIs(t, c.PutWebAuthnCredential(ctx, WebAuthnCredential{TenantID: "t"}), apperr.ErrInvalidInput)
	_, err := c.ListWebAuthnCredentials(ctx, "", "u")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorIs(t, c.DeleteWebAuthnCredential(ctx, "t", "u", ""), apperr.ErrInvalidInput)
	require.ErrorIs(t, c.PutWebAuthnChallenge(ctx, "", WebAuthnChallenge{}), apperr.ErrInvalidInput)
}

// The public key is public, but nothing in the API has a use for it, and a
// field that cannot marshal cannot be leaked by a future read model.
func TestWebAuthnCredentialDoesNotSerializeKeyMaterial(t *testing.T) {
	raw, err := json.Marshal(WebAuthnCredential{
		TenantID: "t", UserID: "u", CredentialID: "c", PublicKey: []byte("PUBLIC-KEY-BYTES"),
	})
	require.NoError(t, err)
	require.NotContains(t, string(raw), "PUBLIC-KEY-BYTES")
	require.NotContains(t, string(raw), "public_key")
}

// The stored session carries the challenge, so it must not serialize either.
func TestWebAuthnChallengeDoesNotSerializeSessionData(t *testing.T) {
	raw, err := json.Marshal(WebAuthnChallenge{SessionData: []byte("CHALLENGE-INSIDE"), Ceremony: "login"})
	require.NoError(t, err)
	require.NotContains(t, string(raw), "CHALLENGE-INSIDE")
}
