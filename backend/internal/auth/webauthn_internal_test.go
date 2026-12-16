package auth

import (
	"context"
	"encoding/base64"
	"net"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
)

// A challenge is addressed in storage by its digest, never its plaintext, so
// a table dump cannot be replayed into a live ceremony.
func TestHashChallengeIsADigestNotThePlaintext(t *testing.T) {
	const challenge = "a-random-challenge-value"
	hashed := hashChallenge(challenge)

	require.NotContains(t, hashed, challenge)
	require.Equal(t, hashed, hashChallenge(challenge), "hashing must be deterministic")
	require.NotEqual(t, hashed, hashChallenge(challenge+"x"))

	raw, err := base64.RawURLEncoding.DecodeString(hashed)
	require.NoError(t, err)
	require.Len(t, raw, 32, "SHA-256")
}

func TestNormalizePasskeyName(t *testing.T) {
	require.Equal(t, "Passkey", normalizePasskeyName(""))
	require.Equal(t, "Passkey", normalizePasskeyName("   "))
	require.Equal(t, "Work laptop", normalizePasskeyName("  Work laptop  "))
	require.Len(t, normalizePasskeyName(strings.Repeat("x", 500)), maxPasskeyNameLen)
}

// Every passkey endpoint must degrade to a clear "not enabled" rather than a
// panic or a 500 when the deployment configured no relying party. Magic link
// is unaffected, which is the whole point of making passkeys opt-in.
func TestPasskeyEndpointsReportNotConfiguredWhenDisabled(t *testing.T) {
	svc := &Service{}
	ctx := context.Background()
	req := httptest.NewRequest("POST", "/auth/webauthn/login/verify", strings.NewReader("{}"))

	require.False(t, svc.PasskeysEnabled(),
		"the status probe the sign-in page asks must agree with what the endpoints do")

	_, err := svc.BeginPasskeyRegistration(ctx, db.User{})
	require.ErrorIs(t, err, apperr.ErrFeatureNotConfigured)

	_, err = svc.FinishPasskeyRegistration(ctx, db.User{}, "", req)
	require.ErrorIs(t, err, apperr.ErrFeatureNotConfigured)

	_, err = svc.BeginPasskeyLogin(ctx)
	require.ErrorIs(t, err, apperr.ErrFeatureNotConfigured)

	_, _, err = svc.FinishPasskeyLogin(ctx, req)
	require.ErrorIs(t, err, apperr.ErrFeatureNotConfigured)

	// And it says which settings turn it on, because the reader is an
	// operator who needs the variable names.
	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, msg, "WEBAUTHN_RP_ID")
}

func TestToLibraryCredentialRoundTripsThroughStorage(t *testing.T) {
	svc := &Service{clock: func() time.Time { return time.Unix(1_700_000_000, 0).UTC() }}
	user := db.User{TenantID: "t1", UserID: "u1", Email: "operator@example.com"}

	original := &webauthn.Credential{
		ID:              []byte{0x01, 0x02, 0x03},
		PublicKey:       []byte{0x0a, 0x0b},
		AttestationType: "none",
	}
	original.Authenticator.SignCount = 7
	original.Flags.BackupEligible = true
	original.Flags.BackupState = true

	stored := svc.toStoredCredential(user, original, "Work laptop", svc.clock())
	require.Equal(t, base64.RawURLEncoding.EncodeToString(original.ID), stored.CredentialID)
	require.Equal(t, uint32(7), stored.SignCount)
	require.Equal(t, "Work laptop", stored.Name)
	require.True(t, stored.BackupEligible)

	back, err := toLibraryCredential(stored)
	require.NoError(t, err)
	require.Equal(t, original.ID, back.ID)
	require.Equal(t, original.PublicKey, back.PublicKey)
	require.Equal(t, uint32(7), back.Authenticator.SignCount)
	require.True(t, back.Flags.BackupState)
}

func TestToLibraryCredentialRejectsAnUndecodableID(t *testing.T) {
	_, err := toLibraryCredential(db.WebAuthnCredential{CredentialID: "not!valid!base64url"})
	require.Error(t, err)
}

// The WebAuthn user handle is the user id, not the email. §5.4.3 requires
// authentication decisions be made on the handle, and an email is mutable:
// binding passkeys to it would break every credential on an address change
// and let a reassigned address inherit one.
func TestWebAuthnUserHandleIsTheUserIDNotTheEmail(t *testing.T) {
	u := webAuthnUser{user: db.User{UserID: "user-123", Email: "operator@example.com"}}
	require.Equal(t, []byte("user-123"), u.WebAuthnID())
	require.NotEqual(t, []byte("operator@example.com"), u.WebAuthnID())
	require.Equal(t, "operator@example.com", u.WebAuthnName())
}

func TestCeremonyConstantsAreDistinct(t *testing.T) {
	require.NotEqual(t, ceremonyRegistration, ceremonyLogin)
}

// newChallengeTestService builds a Service over DynamoDB Local, skipping when
// it is not reachable — the convention every DB-backed test here follows.
func newChallengeTestService(t *testing.T, now time.Time) *Service {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = "http://localhost:21584"
	}
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := client.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}

	return &Service{
		db:                   client,
		clock:                func() time.Time { return now },
		webAuthnChallengeTTL: DefaultWebAuthnChallengeTTL,
	}
}

func storeTestChallenge(t *testing.T, svc *Service, challenge, ceremony string, expiresAt int64) {
	t.Helper()
	require.NoError(t, svc.db.PutWebAuthnChallenge(context.Background(), hashChallenge(challenge), db.WebAuthnChallenge{
		SessionData: []byte(`{"challenge":"` + challenge + `"}`),
		Ceremony:    ceremony,
		ExpiresAt:   expiresAt,
	}))
}

// A registration challenge must never complete a login. Both are random
// strings of the same shape, so without the recorded ceremony type the only
// thing separating them would be the caller's own claim about which it is.
func TestConsumeChallengeRefusesACeremonyMismatch(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	svc := newChallengeTestService(t, now)
	challenge := "ceremony-mismatch-" + t.Name()

	storeTestChallenge(t, svc, challenge, ceremonyRegistration, now.Add(time.Minute).Unix())

	_, _, err := svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)

	// And it is consumed either way, so a rejected attempt cannot be retried
	// against the ceremony it *would* have matched.
	storeTestChallenge(t, svc, challenge, ceremonyRegistration, now.Add(time.Minute).Unix())
	_, _, err = svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	require.Error(t, err)
	_, _, err = svc.consumeChallenge(context.Background(), challenge, ceremonyRegistration)
	require.ErrorIs(t, err, apperr.ErrUnauthorized, "the rejected challenge was already spent")
}

func TestConsumeChallengeIsSingleUse(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	svc := newChallengeTestService(t, now)
	challenge := "single-use-" + t.Name()

	storeTestChallenge(t, svc, challenge, ceremonyLogin, now.Add(time.Minute).Unix())

	session, stored, err := svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	require.NoError(t, err)
	require.Equal(t, challenge, session.Challenge)
	require.Equal(t, ceremonyLogin, stored.Ceremony)

	_, _, err = svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

func TestConsumeChallengeRefusesAnExpiredCeremony(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	svc := newChallengeTestService(t, now)
	challenge := "expired-" + t.Name()

	// DynamoDB TTL is eventual, so expiry is enforced in code as well —
	// otherwise a challenge stays usable for however long the sweep lags.
	storeTestChallenge(t, svc, challenge, ceremonyLogin, now.Add(-time.Second).Unix())

	_, _, err := svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, msg, "expired")
}

// An unknown challenge and a spent one must be indistinguishable to the
// caller, or the endpoint becomes an oracle for which ceremonies are live.
func TestConsumeChallengeUnknownAndSpentLookIdentical(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	svc := newChallengeTestService(t, now)

	_, _, unknownErr := svc.consumeChallenge(context.Background(), "never-existed-"+t.Name(), ceremonyLogin)
	require.Error(t, unknownErr)
	unknownMsg, ok := apperr.Message(unknownErr)
	require.True(t, ok)

	challenge := "spent-" + t.Name()
	storeTestChallenge(t, svc, challenge, ceremonyLogin, now.Add(time.Minute).Unix())
	_, _, err := svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	require.NoError(t, err)
	_, _, spentErr := svc.consumeChallenge(context.Background(), challenge, ceremonyLogin)
	spentMsg, ok := apperr.Message(spentErr)
	require.True(t, ok)

	require.Equal(t, unknownMsg, spentMsg)
}

// The TTL option exists so a deployment can shorten the window an abandoned
// ceremony stays replayable. A zero or negative value has to leave the safe
// default in place rather than produce a challenge that is born expired.
func TestWithWebAuthnChallengeTTL(t *testing.T) {
	for _, tc := range []struct {
		name string
		give time.Duration
		want time.Duration
	}{
		{"a real value is taken", 90 * time.Second, 90 * time.Second},
		{"zero keeps the default", 0, DefaultWebAuthnChallengeTTL},
		{"negative keeps the default", -time.Minute, DefaultWebAuthnChallengeTTL},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &Service{webAuthnChallengeTTL: DefaultWebAuthnChallengeTTL}
			WithWebAuthnChallengeTTL(tc.give)(svc)
			require.Equal(t, tc.want, svc.webAuthnChallengeTTL)
		})
	}
}

// WithWebAuthn is what makes the passkey endpoints answer at all; without it
// they report "not configured", which the test above pins.
func TestWithWebAuthnInstallsTheRelyingParty(t *testing.T) {
	rp, err := webauthn.New(&webauthn.Config{
		RPID: "localhost", RPDisplayName: "test", RPOrigins: []string{"http://localhost:21588"},
	})
	require.NoError(t, err)

	svc := &Service{}
	WithWebAuthn(rp)(svc)
	require.Same(t, rp, svc.webAuthn)
	require.True(t, svc.PasskeysEnabled())
}
