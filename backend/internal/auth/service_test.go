package auth_test

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/auth"
)

func uniqueEmail(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return "user-" + hex.EncodeToString(b) + "@example.com"
}

func newTestService(t *testing.T, mailer *capturingMailer, now func() time.Time) *auth.Service {
	return newTestServiceWithOptions(t, mailer, now)
}

func newTestServiceWithOptions(t *testing.T, mailer *capturingMailer, now func() time.Time, opts ...auth.Option) *auth.Service {
	t.Helper()
	dbClient := newTestDBClient(t)
	tenantID := "tenant-" + hex.EncodeToString(mustRandBytes(t, 4))
	options := []auth.Option{}
	if now != nil {
		options = append(options, auth.WithClock(now))
	}
	options = append(options, opts...)
	return auth.NewService(dbClient, mailer, tenantID, "http://localhost:21587", options...)
}

func mustRandBytes(t *testing.T, n int) []byte {
	t.Helper()
	b := make([]byte, n)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return b
}

// TestRequestMagicLinkUnknownEmailCreatesUserAndSendsOneMessage covers AC1's
// "unknown email" half: the first request for an address creates the user
// and sends exactly one message.
func TestRequestMagicLinkUnknownEmailCreatesUserAndSendsOneMessage(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestService(t, mailer, nil)
	email := uniqueEmail(t)

	err := svc.RequestMagicLink(t.Context(), email)

	require.NoError(t, err)
	require.Equal(t, 1, mailer.count())
	require.Equal(t, email, mailer.last().To)
}

// TestRequestMagicLinkExistingEmailSendsOneMessageWithoutDuplicatingUser
// covers AC1's "known email" half: a second request for the same address
// sends exactly one more message and does not create a second user (no
// apperr.ErrConflict surfaces to the caller).
func TestRequestMagicLinkExistingEmailSendsOneMessageWithoutDuplicatingUser(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestService(t, mailer, nil)
	email := uniqueEmail(t)

	require.NoError(t, svc.RequestMagicLink(t.Context(), email))
	require.NoError(t, svc.RequestMagicLink(t.Context(), email))

	require.Equal(t, 2, mailer.count(), "one message per request, not more")
	require.Equal(t, email, mailer.sent[0].To)
	require.Equal(t, email, mailer.sent[1].To)
	require.NotEqual(t, mailer.sent[0].Link, mailer.sent[1].Link, "each request issues a fresh token")
}

// TestRequestMagicLinkResponseIdenticalForNewAndExistingEmail is AC1's core
// assertion: RequestMagicLink's return value (which internal/routes turns
// directly into the HTTP response) never distinguishes "this address
// already existed" from "this address is new" — both are nil error, same
// shape, on the happy path. An enumeration attack would need some
// observable difference; there is none here.
func TestRequestMagicLinkResponseIdenticalForNewAndExistingEmail(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestService(t, mailer, nil)

	newEmail := uniqueEmail(t)
	errNew := svc.RequestMagicLink(t.Context(), newEmail)

	existingEmail := uniqueEmail(t)
	require.NoError(t, svc.RequestMagicLink(t.Context(), existingEmail)) // first request creates it
	errExisting := svc.RequestMagicLink(t.Context(), existingEmail)      // second request: now "existing"

	require.NoError(t, errNew)
	require.NoError(t, errExisting)
	require.Equal(t, errNew, errExisting, "both outcomes must be identically nil")
}

func TestAllowedEmailsSuppressesUnauthorizedMagicLinks(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestServiceWithOptions(t, mailer, nil, auth.WithAllowedEmails([]string{"operator@example.com"}))

	require.NoError(t, svc.RequestMagicLink(t.Context(), "other@example.com"))
	require.Zero(t, mailer.count())

	require.NoError(t, svc.RequestMagicLink(t.Context(), "operator@example.com"))
	require.Equal(t, 1, mailer.count())
	require.Equal(t, "operator@example.com", mailer.last().To)
}

// A refused request is indistinguishable from a successful one to the caller,
// and that is deliberate — see RequestMagicLink's doc comment. The log is the
// only place the refusal exists at all, which makes it the difference between
// an operator who mistyped their own address debugging it in a minute and
// finding nothing anywhere: no error, no mail, no trace.
//
// Assert the signal exists, names the address (a refusal that won't say which
// address it refused leaves the operator exactly where they started), and
// does not fire on the allowed path.
func TestAllowedEmailsRefusalIsVisibleInTheLog(t *testing.T) {
	var logs bytes.Buffer
	mailer := &capturingMailer{}
	svc := newTestServiceWithOptions(t, mailer, nil,
		auth.WithAllowedEmails([]string{"operator@example.com"}),
		auth.WithLogger(slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn}))),
	)

	require.NoError(t, svc.RequestMagicLink(t.Context(), "other@example.com"))
	require.Zero(t, mailer.count())
	require.Contains(t, logs.String(), "AUTH_ALLOWED_EMAILS")
	require.Contains(t, logs.String(), "other@example.com")

	logs.Reset()
	require.NoError(t, svc.RequestMagicLink(t.Context(), "operator@example.com"))
	require.Equal(t, 1, mailer.count())
	require.Empty(t, logs.String(), "an allowed request must not log a refusal")
}

// The logger is optional, and every other test in this file builds a Service
// without one. Pin that explicitly rather than leaving it to be discovered by
// a nil dereference: observation must never be load-bearing.
func TestRequestMagicLinkWithoutALoggerBehavesIdentically(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestServiceWithOptions(t, mailer, nil, auth.WithAllowedEmails([]string{"operator@example.com"}))

	require.NoError(t, svc.RequestMagicLink(t.Context(), "other@example.com"))
	require.Zero(t, mailer.count())
}

func TestAllowedEmailsRevokesExistingTokensAndSessions(t *testing.T) {
	dbClient := newTestDBClient(t)
	tenantID := "tenant-" + hex.EncodeToString(mustRandBytes(t, 4))
	openMailer := &capturingMailer{}
	openService := auth.NewService(dbClient, openMailer, tenantID, "http://localhost:21587")

	require.NoError(t, openService.RequestMagicLink(t.Context(), "other@example.com"))
	firstToken, err := tokenFromLink(openMailer.last().Link)
	require.NoError(t, err)
	_, sessionToken, err := openService.VerifyMagicLink(t.Context(), firstToken)
	require.NoError(t, err)

	require.NoError(t, openService.RequestMagicLink(t.Context(), "other@example.com"))
	secondToken, err := tokenFromLink(openMailer.last().Link)
	require.NoError(t, err)

	restrictedService := auth.NewService(dbClient, &capturingMailer{}, tenantID, "http://localhost:21587", auth.WithAllowedEmails([]string{"operator@example.com"}))
	_, _, err = restrictedService.VerifyMagicLink(t.Context(), secondToken)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	_, err = restrictedService.Authenticate(t.Context(), sessionToken)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// TestVerifyMagicLinkSecondUseReturnsUnauthorized covers AC2's "cannot be
// reused" half: redeeming a token twice fails the second time with
// apperr.ErrUnauthorized (mapped to HTTP 401 by internal/routes).
func TestVerifyMagicLinkSecondUseReturnsUnauthorized(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestService(t, mailer, nil)
	email := uniqueEmail(t)

	require.NoError(t, svc.RequestMagicLink(t.Context(), email))
	token, err := tokenFromLink(mailer.last().Link)
	require.NoError(t, err)

	_, _, err = svc.VerifyMagicLink(t.Context(), token)
	require.NoError(t, err)

	_, _, err = svc.VerifyMagicLink(t.Context(), token)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// TestVerifyMagicLinkExpiredTokenReturnsUnauthorized covers AC2's "TTL
// bounded" half: a token verified after its expiry fails with
// apperr.ErrUnauthorized, using a fake clock rather than sleeping past a
// real TTL.
func TestVerifyMagicLinkExpiredTokenReturnsUnauthorized(t *testing.T) {
	mailer := &capturingMailer{}
	now := time.Date(2026, 8, 6, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	svc := newTestService(t, mailer, clock)
	email := uniqueEmail(t)

	require.NoError(t, svc.RequestMagicLink(t.Context(), email))
	token, err := tokenFromLink(mailer.last().Link)
	require.NoError(t, err)

	// Jump the fake clock forward past the default 15-minute TTL.
	now = now.Add(16 * time.Minute)

	_, _, err = svc.VerifyMagicLink(t.Context(), token)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// TestVerifyMagicLinkUnknownTokenReturnsUnauthorized is a sanity check that
// a token this process never issued is rejected the same way a
// reused/expired one is, never apperr.ErrNotFound (which would leak that
// distinction to a client).
func TestVerifyMagicLinkUnknownTokenReturnsUnauthorized(t *testing.T) {
	svc := newTestService(t, &capturingMailer{}, nil)

	_, _, err := svc.VerifyMagicLink(t.Context(), "not-a-real-token")

	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// All three rejections above answer with the same sentence, and it is the one
// a person standing on the sign-in page can act on. The class default for
// apperr.ErrUnauthorized is "You need to be signed in to do that." — true of
// the request, useless to a reader whose whole problem is that they are
// trying to sign in and the link they were sent did not work.
//
// Identical text across all three matters as much as the text itself:
// internal/db reports reused, expired and never-issued as one error on
// purpose, so that a probe cannot learn which tokens exist, and a message
// that distinguished them here would give away exactly what that hides.
func TestVerifyMagicLinkTellsTheReaderWhatToDoAndNotWhichCauseItWas(t *testing.T) {
	const want = "That sign-in link has already been used or has expired. Request a new one."

	reused := func(t *testing.T) error {
		mailer := &capturingMailer{}
		svc := newTestService(t, mailer, nil)
		require.NoError(t, svc.RequestMagicLink(t.Context(), uniqueEmail(t)))
		token, err := tokenFromLink(mailer.last().Link)
		require.NoError(t, err)
		_, _, err = svc.VerifyMagicLink(t.Context(), token)
		require.NoError(t, err)
		_, _, err = svc.VerifyMagicLink(t.Context(), token)
		return err
	}

	expired := func(t *testing.T) error {
		mailer := &capturingMailer{}
		now := time.Date(2026, 8, 6, 12, 0, 0, 0, time.UTC)
		svc := newTestService(t, mailer, func() time.Time { return now })
		require.NoError(t, svc.RequestMagicLink(t.Context(), uniqueEmail(t)))
		token, err := tokenFromLink(mailer.last().Link)
		require.NoError(t, err)
		now = now.Add(16 * time.Minute)
		_, _, err = svc.VerifyMagicLink(t.Context(), token)
		return err
	}

	unknown := func(t *testing.T) error {
		svc := newTestService(t, &capturingMailer{}, nil)
		_, _, err := svc.VerifyMagicLink(t.Context(), "not-a-real-token")
		return err
	}

	for name, produce := range map[string]func(*testing.T) error{
		"reused":  reused,
		"expired": expired,
		"unknown": unknown,
	} {
		t.Run(name, func(t *testing.T) {
			err := produce(t)
			require.ErrorIs(t, err, apperr.ErrUnauthorized)

			message, ok := apperr.Message(err)
			require.True(t, ok, "no client message attached, so the reader gets the class default")
			require.Equal(t, want, message)
			// The chain is still there for the log; it is only the client's
			// copy that is trimmed.
			require.Contains(t, err.Error(), "auth: VerifyMagicLink")
		})
	}
}

// TestAuthenticateResolvesSessionToUser is a supporting check for AC3: a
// session minted by VerifyMagicLink resolves back to the same user via
// Authenticate — the exact call RequireSession makes per request.
func TestAuthenticateResolvesSessionToUser(t *testing.T) {
	mailer := &capturingMailer{}
	svc := newTestService(t, mailer, nil)
	email := uniqueEmail(t)

	require.NoError(t, svc.RequestMagicLink(t.Context(), email))
	token, err := tokenFromLink(mailer.last().Link)
	require.NoError(t, err)

	user, sessionToken, err := svc.VerifyMagicLink(t.Context(), token)
	require.NoError(t, err)
	require.NotEmpty(t, sessionToken)

	resolved, err := svc.Authenticate(t.Context(), sessionToken)
	require.NoError(t, err)
	require.Equal(t, user.UserID, resolved.UserID)
	require.Equal(t, email, resolved.Email)
}

// TestAuthenticateRejectsUnknownOrMissingToken covers the middleware-facing
// half of AC3 at the service layer.
func TestAuthenticateRejectsUnknownOrMissingToken(t *testing.T) {
	svc := newTestService(t, &capturingMailer{}, nil)

	_, err := svc.Authenticate(t.Context(), "")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)

	_, err = svc.Authenticate(t.Context(), "not-a-real-session")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}
