package auth

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/webauthntest"
)

// End-to-end ceremony tests: a real relying party, a real signature, and the
// library's own verification. Everything a stub would have let slide — a
// counter that went backwards, a challenge borrowed from another ceremony, an
// assertion for a credential the account does not own — fails here.

const (
	ceremonyTestRPID   = "localhost"
	ceremonyTestOrigin = "http://localhost:21588"
)

// newCeremonyService builds a Service with passkeys actually configured,
// backed by DynamoDB Local. Skips (not fails) when it is unreachable, per
// docs/CONVENTIONS.md.
func newCeremonyService(t *testing.T, now time.Time, opts ...Option) *Service {
	t.Helper()

	svc := newChallengeTestService(t, now)

	rp, err := webauthn.New(&webauthn.Config{
		RPID:          ceremonyTestRPID,
		RPDisplayName: "Discernive (test)",
		RPOrigins:     []string{ceremonyTestOrigin},
	})
	require.NoError(t, err)

	svc.webAuthn = rp
	svc.tenantID = ceremonyTenantID(t)
	svc.sessionTTL = DefaultSessionTTL
	for _, opt := range opts {
		opt(svc)
	}
	return svc
}

func ceremonyTenantID(t *testing.T) string {
	t.Helper()
	return "webauthn-ceremony-" + strings.ReplaceAll(t.Name(), "/", "-")
}

// seedCeremonyUser writes a user the ceremony can resolve back from a user
// handle, mirroring what the magic-link path would have created.
func seedCeremonyUser(t *testing.T, svc *Service, email string) db.User {
	t.Helper()
	ctx := context.Background()
	user, err := svc.createUser(ctx, email)
	require.NoError(t, err)
	return user
}

// postBody wraps a ceremony response in the *http.Request the Finish* methods
// read it from. The bytes go in untouched: an attestation and an assertion are
// each signed over their own serialization, so re-marshalling would invalidate
// them.
func postBody(raw []byte) *http.Request {
	req, _ := http.NewRequest(http.MethodPost, "http://example.test/", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	return req
}

// registerPasskey runs a full registration ceremony and returns the stored
// credential, so the login tests start from a real enrolment rather than a
// hand-built row that might not match what registration actually writes.
func registerPasskey(t *testing.T, svc *Service, user db.User, auth *webauthntest.Authenticator, name string) db.WebAuthnCredential {
	t.Helper()
	ctx := context.Background()

	creation, err := svc.BeginPasskeyRegistration(ctx, user)
	require.NoError(t, err)
	require.NotEmpty(t, creation.Response.Challenge)

	cred, err := svc.FinishPasskeyRegistration(
		ctx, user, name, postBody(auth.AttestationResponse(creation.Response.Challenge.String())),
	)
	require.NoError(t, err)
	return cred
}

func TestPasskeyRegistrationThenLoginMintsASession(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-happy@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)

	cred := registerPasskey(t, svc, user, authr, "  Work laptop  ")
	require.Equal(t, "Work laptop", cred.Name, "the label is trimmed before storage")
	require.Equal(t, user.UserID, cred.UserID)
	require.True(t, cred.BackupState, "the authenticator reported a synced credential")
	require.ElementsMatch(t, []string{"internal", "hybrid"}, cred.Transports)

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)

	authr.Advance()
	signedIn, sessionToken, err := svc.FinishPasskeyLogin(
		ctx, postBody(authr.AssertionResponse(assertion.Response.Challenge.String(), user.UserID)),
	)
	require.NoError(t, err)
	require.Equal(t, user.UserID, signedIn.UserID)
	require.NotEmpty(t, sessionToken)

	// The minted session must be a real one the rest of the API accepts —
	// otherwise a passkey login "succeeds" into a session nothing honours.
	authenticated, err := svc.Authenticate(ctx, sessionToken)
	require.NoError(t, err)
	require.Equal(t, user.UserID, authenticated.UserID)
}

// The counter is only worth storing if it is actually advanced on use; that
// write is what makes the next login's clone check mean anything.
func TestPasskeyLoginAdvancesTheStoredSignCounter(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-counter@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)

	cred := registerPasskey(t, svc, user, authr, "Key")
	ctx := context.Background()

	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)
	authr.Advance()
	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(authr.AssertionResponse(assertion.Response.Challenge.String(), user.UserID)))
	require.NoError(t, err)

	stored, err := svc.db.GetWebAuthnCredential(ctx, user.TenantID, user.UserID, cred.CredentialID)
	require.NoError(t, err)
	require.Greater(t, stored.SignCount, cred.SignCount, "the advanced counter must be persisted")
	require.NotEmpty(t, stored.LastUsedAt, "last-used is what the settings screen shows")
}

// §6.1.1: a counter that does not advance means two authenticators are
// answering for one credential. Refusing is the conservative reading, and the
// user still has the emailed link.
func TestPasskeyLoginRefusesAClonedAuthenticator(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-clone@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)

	cred := registerPasskey(t, svc, user, authr, "Key")
	ctx := context.Background()

	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)

	// Replay the counter the credential was registered with.
	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(
		authr.AssertionResponseWithSignCount(assertion.Response.Challenge.String(), user.UserID, cred.SignCount),
	))
	require.Error(t, err)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	require.Contains(t, err.Error(), "clone warning")
}

// A registration challenge must not complete a login, verified through the
// public API rather than only against consumeChallenge directly.
func TestPasskeyLoginRefusesARegistrationChallenge(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-crossceremony@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	registerPasskey(t, svc, user, authr, "Key")

	ctx := context.Background()
	creation, err := svc.BeginPasskeyRegistration(ctx, user)
	require.NoError(t, err)

	authr.Advance()
	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(
		authr.AssertionResponse(creation.Response.Challenge.String(), user.UserID),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// The mirror image: a login challenge must not complete a registration.
func TestPasskeyRegistrationRefusesALoginChallenge(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-crossceremony2@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)

	_, err = svc.FinishPasskeyRegistration(ctx, user, "Key", postBody(
		authr.AttestationResponse(assertion.Response.Challenge.String()),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// Without the owner check a signed-in user could finish someone else's
// registration challenge and attach their own authenticator to that account.
func TestPasskeyRegistrationRefusesAnotherUsersChallenge(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	victim := seedCeremonyUser(t, svc, "ceremony-victim@example.test")
	attacker := seedCeremonyUser(t, svc, "ceremony-attacker@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)

	ctx := context.Background()
	creation, err := svc.BeginPasskeyRegistration(ctx, victim)
	require.NoError(t, err)

	_, err = svc.FinishPasskeyRegistration(ctx, attacker, "Stolen", postBody(
		authr.AttestationResponse(creation.Response.Challenge.String()),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	require.Contains(t, err.Error(), "belongs to another user")

	// And nothing was written to either account.
	for _, u := range []db.User{victim, attacker} {
		creds, listErr := svc.ListPasskeys(ctx, u)
		require.NoError(t, listErr)
		require.Empty(t, creds)
	}
}

// A ceremony is single-use: the same signed assertion must not mint a second
// session, or a captured response would be replayable forever.
func TestPasskeyLoginCannotBeReplayed(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-replay@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	registerPasskey(t, svc, user, authr, "Key")

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)
	authr.Advance()
	body := authr.AssertionResponse(assertion.Response.Challenge.String(), user.UserID)

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(body))
	require.NoError(t, err)

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(body))
	require.ErrorIs(t, err, apperr.ErrUnauthorized, "the challenge was already spent")
}

// The allowlist has to gate the passkey path too. A credential registered
// while an address was permitted must stop working once it is not, otherwise
// AUTH_ALLOWED_EMAILS only covers the magic link.
func TestPasskeyLoginHonoursTheEmailAllowlist(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-allowlist@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	registerPasskey(t, svc, user, authr, "Key")

	WithAllowedEmails([]string{"someone-else@example.test"})(svc)

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)
	authr.Advance()

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(
		authr.AssertionResponse(assertion.Response.Challenge.String(), user.UserID),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	require.NotContains(t, err.Error(), "allowed",
		"the wire message must not distinguish a disallowed address from a bad signature")
}

// An unknown user handle must fail the same generic way as a bad signature.
func TestPasskeyLoginRefusesAnUnknownUserHandle(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-unknown@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	registerPasskey(t, svc, user, authr, "Key")

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)
	authr.Advance()

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(
		authr.AssertionResponse(assertion.Response.Challenge.String(), "usr_does_not_exist"),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// An assertion signed by a key the account never registered must be refused
// even though the ceremony and the user handle are both genuine.
func TestPasskeyLoginRefusesAnUnregisteredCredential(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-stranger@example.test")
	registered := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	registerPasskey(t, svc, user, registered, "Key")

	stranger := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)
	stranger.Advance()

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(
		stranger.AssertionResponse(assertion.Response.Challenge.String(), user.UserID),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// A ceremony started against a different origin must not verify — this is the
// check that makes WEBAUTHN_RP_ORIGINS load-bearing rather than decorative.
func TestPasskeyRegistrationRefusesAForeignOrigin(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-origin@example.test")
	evil := webauthntest.New(t, ceremonyTestRPID, "https://attacker.example")

	ctx := context.Background()
	creation, err := svc.BeginPasskeyRegistration(ctx, user)
	require.NoError(t, err)

	_, err = svc.FinishPasskeyRegistration(ctx, user, "Key", postBody(
		evil.AttestationResponse(creation.Response.Challenge.String()),
	))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// A second registration excludes the credentials already enrolled, so the
// authenticator itself refuses a duplicate rather than the server discovering
// one after the fact.
func TestBeginPasskeyRegistrationExcludesEnrolledCredentials(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-exclude@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	cred := registerPasskey(t, svc, user, authr, "First")

	creation, err := svc.BeginPasskeyRegistration(context.Background(), user)
	require.NoError(t, err)
	require.Len(t, creation.Response.CredentialExcludeList, 1)
	require.Equal(t, cred.CredentialID,
		encodeCredentialID(creation.Response.CredentialExcludeList[0].CredentialID))

	// Discoverable credentials are the whole point: a passkey has to be
	// selectable without the user first typing an address.
	require.Equal(t, "required", string(creation.Response.AuthenticatorSelection.ResidentKey))
}

func TestListAndDeletePasskeyRoundTrip(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-list@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	cred := registerPasskey(t, svc, user, authr, "Only key")

	ctx := context.Background()
	creds, err := svc.ListPasskeys(ctx, user)
	require.NoError(t, err)
	require.Len(t, creds, 1)
	require.Equal(t, "Only key", creds[0].Name)

	// Removing the last passkey is deliberately allowed — the magic link is
	// always available, so this cannot lock anyone out.
	require.NoError(t, svc.DeletePasskey(ctx, user, cred.CredentialID))

	creds, err = svc.ListPasskeys(ctx, user)
	require.NoError(t, err)
	require.Empty(t, creds)
}

func TestDeletePasskeyRejectsABlankIDAndAnUnknownOne(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-delete@example.test")

	ctx := context.Background()
	require.ErrorIs(t, svc.DeletePasskey(ctx, user, "   "), apperr.ErrInvalidInput)
	require.ErrorIs(t, svc.DeletePasskey(ctx, user, "not-a-real-credential"), apperr.ErrNotFound)
}

// One user must not be able to delete another's credential. The tenant+user
// scoping in the key makes that structural, and this pins it.
func TestDeletePasskeyCannotReachAnotherUsersCredential(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	owner := seedCeremonyUser(t, svc, "ceremony-owner@example.test")
	other := seedCeremonyUser(t, svc, "ceremony-other@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	cred := registerPasskey(t, svc, owner, authr, "Owner key")

	ctx := context.Background()
	require.ErrorIs(t, svc.DeletePasskey(ctx, other, cred.CredentialID), apperr.ErrNotFound)

	still, err := svc.ListPasskeys(ctx, owner)
	require.NoError(t, err)
	require.Len(t, still, 1, "the owner's credential must survive")
}

// A malformed body is a client mistake, not an authentication failure — the
// status the caller sees decides whether the UI says "try again" or "sign in".
func TestPasskeyCeremoniesRejectAnUnreadableBody(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-garbage@example.test")

	ctx := context.Background()
	_, err := svc.FinishPasskeyRegistration(ctx, user, "Key", postBody([]byte("{not json")))
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody([]byte("{not json")))
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// An expired ceremony must fail even though the signature over it is valid.
func TestPasskeyLoginRefusesAnExpiredChallenge(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-expired@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	registerPasskey(t, svc, user, authr, "Key")

	ctx := context.Background()
	assertion, err := svc.BeginPasskeyLogin(ctx)
	require.NoError(t, err)
	authr.Advance()
	body := authr.AssertionResponse(assertion.Response.Challenge.String(), user.UserID)

	svc.clock = func() time.Time { return now.Add(DefaultWebAuthnChallengeTTL + time.Minute) }

	_, _, err = svc.FinishPasskeyLogin(ctx, postBody(body))
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	require.Contains(t, err.Error(), "expired")
}

// An unreadable stored row must not lock a user out of the passkeys that are
// still fine — the skip branch in webAuthnUserFor.
func TestWebAuthnUserForSkipsAnUnreadableStoredCredential(t *testing.T) {
	now := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	svc := newCeremonyService(t, now)
	user := seedCeremonyUser(t, svc, "ceremony-corrupt@example.test")
	authr := webauthntest.New(t, ceremonyTestRPID, ceremonyTestOrigin)
	good := registerPasskey(t, svc, user, authr, "Good")

	ctx := context.Background()
	require.NoError(t, svc.db.PutWebAuthnCredential(ctx, db.WebAuthnCredential{
		TenantID:     user.TenantID,
		UserID:       user.UserID,
		CredentialID: "not!valid!base64url", // undecodable on the way back out
		CreatedAt:    now.UTC().Format(time.RFC3339),
	}))

	waUser, err := svc.webAuthnUserFor(ctx, user)
	require.NoError(t, err)
	require.Len(t, waUser.creds, 1, "the readable credential must survive its broken neighbour")
	require.Equal(t, good.CredentialID, encodeCredentialID(waUser.creds[0].ID))
}
