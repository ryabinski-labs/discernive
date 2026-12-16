package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/mail"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// DefaultMagicLinkTTL bounds how long an issued magic-link token can still
// be verified: long enough that a slow mail provider doesn't strand a
// legitimate user, short enough that a forwarded or leaked link stops
// working quickly.
const DefaultMagicLinkTTL = 15 * time.Minute

// DefaultSessionTTL bounds how long an issued session stays valid. A
// bearer session is the platform's only credential in this milestone (no
// refresh token), so it is long-lived rather than forcing a relogin every
// few hours.
const DefaultSessionTTL = 30 * 24 * time.Hour

// Clock abstracts time.Now so tests can exercise expiry deterministically
// instead of sleeping — see AC2 (expired token returns 401).
type Clock func() time.Time

// Service is the magic-link and session authentication service: the one
// place an email address becomes a signed-in user, and a bearer token
// resolves back to the user it authenticates. See package doc for the full
// flow.
type Service struct {
	db     *db.Client
	mailer Mailer
	clock  Clock

	// tenantID is the single tenant every user this process creates or
	// authenticates belongs to — see package doc's Scope section and
	// docs/adr/0004-auth-token-session-keys.md.
	tenantID string

	// linkBaseURL is the origin the magic-link URL is built against (e.g.
	// "http://localhost:21587" locally). The token always rides as the
	// "token" query parameter — see
	// docs/adr/0005-console-mailer-bypasses-redaction.md for why that
	// specific shape matters.
	linkBaseURL string

	magicLinkTTL  time.Duration
	sessionTTL    time.Duration
	allowedEmails map[string]struct{}

	// webAuthn is the passkey relying party. Nil when the deployment has not
	// configured WEBAUTHN_RP_ID / WEBAUTHN_RP_ORIGINS, in which case the
	// passkey endpoints answer ErrFeatureNotConfigured and magic link
	// remains the whole sign-in surface.
	webAuthn             *webauthn.WebAuthn
	webAuthnChallengeTTL time.Duration

	// logger records the things this Service deliberately refuses to put in
	// an API response. Optional, and nil in most tests: see logAttempt for
	// why nothing observable depends on it.
	logger *slog.Logger
}

// Option configures optional Service behavior beyond NewService's required
// arguments.
type Option func(*Service)

// WithWebAuthn enables passkey sign-in against a configured relying party.
func WithWebAuthn(w *webauthn.WebAuthn) Option {
	return func(s *Service) { s.webAuthn = w }
}

// WithWebAuthnChallengeTTL overrides DefaultWebAuthnChallengeTTL.
func WithWebAuthnChallengeTTL(d time.Duration) Option {
	return func(s *Service) {
		if d > 0 {
			s.webAuthnChallengeTTL = d
		}
	}
}

// WithClock overrides Service's clock. Tests use this to make token/session
// expiry deterministic; production code never needs it (NewService defaults
// to time.Now).
func WithClock(c Clock) Option { return func(s *Service) { s.clock = c } }

// WithMagicLinkTTL overrides DefaultMagicLinkTTL.
func WithMagicLinkTTL(d time.Duration) Option { return func(s *Service) { s.magicLinkTTL = d } }

// WithSessionTTL overrides DefaultSessionTTL.
func WithSessionTTL(d time.Duration) Option { return func(s *Service) { s.sessionTTL = d } }

// WithAllowedEmails limits access to an operator-managed list. An empty list
// retains the unrestricted behavior required by local development and tests.
func WithAllowedEmails(emails []string) Option {
	return func(s *Service) {
		s.allowedEmails = make(map[string]struct{}, len(emails))
		for _, rawEmail := range emails {
			if email, err := normalizeEmail(rawEmail); err == nil {
				s.allowedEmails[email] = struct{}{}
			}
		}
	}
}

// WithLogger gives Service somewhere to record refusals that are, by design,
// invisible to the caller. Optional: with no logger the Service behaves
// identically in every respect a caller can observe, so tests that don't care
// about the log can leave it unset.
func WithLogger(l *slog.Logger) Option { return func(s *Service) { s.logger = l } }

// NewService builds a Service. dbClient and mailer must be non-nil;
// tenantID must be non-empty (single tenant for this milestone — cmd/api
// names it once via config rather than this package guessing one).
// linkBaseURL is the origin magic-link URLs are built against.
func NewService(dbClient *db.Client, mailer Mailer, tenantID, linkBaseURL string, opts ...Option) *Service {
	s := &Service{
		db:                   dbClient,
		mailer:               mailer,
		tenantID:             tenantID,
		linkBaseURL:          strings.TrimRight(linkBaseURL, "/"),
		magicLinkTTL:         DefaultMagicLinkTTL,
		sessionTTL:           DefaultSessionTTL,
		webAuthnChallengeTTL: DefaultWebAuthnChallengeTTL,
		clock:                time.Now,
	}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// LinkBaseURL returns the origin magic-link URLs are built against (see
// linkBaseURL's doc comment) — internal/routes' handleVerifyMagicLink uses
// this to build the redirect target for a browser navigating straight to
// GET /auth/verify, so that target always matches the origin this Service
// actually emailed rather than drifting from it.
func (s *Service) LinkBaseURL() string {
	return s.linkBaseURL
}

// RequestMagicLink issues a fresh magic-link token for email — creating the
// user first if this is their first request — and sends exactly one email
// through Service's Mailer (AC1). It returns the identical nil-or-error
// outcome whether or not the address was already registered, so
// internal/routes can return the identical response body either way: a
// caller can never distinguish "this address exists" from "this address
// doesn't" by watching the API. The one exception is a malformed address,
// rejected by validation before any user lookup — that reveals only that
// the *input* was malformed, not anything about who is registered.
func (s *Service) RequestMagicLink(ctx context.Context, rawEmail string) error {
	email, err := normalizeEmail(rawEmail)
	if err != nil {
		return err
	}
	if !s.emailAllowed(email) {
		// A bare nil, not an error, and that is the point: the response body
		// has to be byte-identical to a real send or the allowlist becomes an
		// oracle for who can sign in (see this function's doc comment).
		//
		// The cost is that an operator who mistypes their own address is
		// indistinguishable from the stranger this silence is aimed at. They
		// get a green "check your email" and, until this line existed, no
		// signal anywhere at all — no error, no log, no mail, nothing to
		// search for. This log is the whole signal, and the only place it
		// exists. It stays out of the response deliberately; the operator
		// reads it in the process's logs, where a stranger can't.
		s.logAttempt(ctx, "auth: magic link not sent: address is not in AUTH_ALLOWED_EMAILS", "email", email)
		return nil
	}

	user, err := s.db.GetUserByEmail(ctx, s.tenantID, email)
	switch {
	case errors.Is(err, apperr.ErrNotFound):
		user, err = s.createUser(ctx, email)
		if err != nil {
			return err
		}
	case err != nil:
		return fmt.Errorf("auth: RequestMagicLink: looking up %s: %w", email, err)
	}

	raw, err := generateRawToken()
	if err != nil {
		return fmt.Errorf("auth: RequestMagicLink: %w", err)
	}

	now := s.clock()
	tok := db.MagicLinkToken{
		TenantID:  s.tenantID,
		UserID:    user.UserID,
		TokenHash: hashToken(raw),
		ExpiresAt: now.Add(s.magicLinkTTL).Unix(),
		CreatedAt: now.UTC().Format(time.RFC3339),
	}
	if err := s.db.CreateMagicLinkToken(ctx, tok); err != nil {
		return fmt.Errorf("auth: RequestMagicLink: storing token for %s: %w", user.UserID, err)
	}

	link := fmt.Sprintf("%s/auth/verify?token=%s", s.linkBaseURL, raw)
	if err := s.mailer.SendMagicLink(ctx, email, link); err != nil {
		return fmt.Errorf("auth: RequestMagicLink: sending to %s: %w", email, err)
	}
	return nil
}

// createUser creates a new user for email. If a concurrent request for the
// same email won the race — CreateUser's own conditional write reports
// apperr.ErrConflict — that other request's user now exists, and this call
// fetches and returns it rather than failing: RequestMagicLink's caller
// gets a token for the (now single, race-resolved) user either way.
func (s *Service) createUser(ctx context.Context, email string) (db.User, error) {
	id, err := generateID()
	if err != nil {
		return db.User{}, fmt.Errorf("auth: creating user: %w", err)
	}

	u := db.User{
		TenantID:  s.tenantID,
		UserID:    id,
		Email:     email,
		CreatedAt: s.clock().UTC().Format(time.RFC3339),
	}
	if err := s.db.CreateUser(ctx, u); err != nil {
		if errors.Is(err, apperr.ErrConflict) {
			existing, getErr := s.db.GetUserByEmail(ctx, s.tenantID, email)
			if getErr != nil {
				return db.User{}, fmt.Errorf("auth: creating user for %s: lost race, then: %w", email, getErr)
			}
			return existing, nil
		}
		return db.User{}, fmt.Errorf("auth: creating user for %s: %w", email, err)
	}
	return u, nil
}

// VerifyMagicLink redeems a raw magic-link token: consumes it (single-use,
// TTL-bounded — AC2) and, only if that succeeds, mints a fresh opaque
// session. Returns the authenticated user and the raw session token to
// return to the caller as a bearer credential. Returns
// apperr.ErrUnauthorized if the token is unknown, already used, or
// expired; apperr.ErrInvalidInput if rawToken is empty.
func (s *Service) VerifyMagicLink(ctx context.Context, rawToken string) (db.User, string, error) {
	if strings.TrimSpace(rawToken) == "" {
		return db.User{}, "", fmt.Errorf("auth: VerifyMagicLink: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "That sign-in link is incomplete. Request a new one."))
	}

	now := s.clock()
	tok, err := s.db.ConsumeMagicLinkToken(ctx, hashToken(rawToken), now.Unix())
	if err != nil {
		// The single most common dead end in the whole product: a link that
		// was already clicked, or clicked after its TTL. db reports all three
		// causes as one ErrUnauthorized on purpose (it must not confirm which
		// tokens exist), and the class default — "You need to be signed in to
		// do that." — is exactly the wrong thing to tell someone who is
		// standing on the sign-in page trying to do that. Naming the cause
		// discloses nothing: the person holding the link already knows they
		// clicked it.
		if errors.Is(err, apperr.ErrUnauthorized) {
			err = apperr.WithMessage(err, "That sign-in link has already been used or has expired. Request a new one.")
		}
		return db.User{}, "", fmt.Errorf("auth: VerifyMagicLink: %w", err)
	}

	user, err := s.db.GetUser(ctx, tok.TenantID, tok.UserID)
	if err != nil {
		return db.User{}, "", fmt.Errorf("auth: VerifyMagicLink: loading user %s: %w", tok.UserID, err)
	}
	if !s.emailAllowed(user.Email) {
		// Whoever is holding this link has already proved they control the
		// mailbox, so "not on the allowlist" tells them nothing they could not
		// establish anyway, and it is the only message that stops them
		// retrying a link that will never work.
		return db.User{}, "", fmt.Errorf("auth: VerifyMagicLink: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That email address is not allowed to sign in to this instance."))
	}

	rawSession, err := generateRawToken()
	if err != nil {
		return db.User{}, "", fmt.Errorf("auth: VerifyMagicLink: %w", err)
	}

	session := db.Session{
		TenantID:  tok.TenantID,
		UserID:    tok.UserID,
		TokenHash: hashToken(rawSession),
		ExpiresAt: now.Add(s.sessionTTL).Unix(),
		CreatedAt: now.UTC().Format(time.RFC3339),
	}
	if err := s.db.CreateSession(ctx, session); err != nil {
		return db.User{}, "", fmt.Errorf("auth: VerifyMagicLink: creating session for %s: %w", tok.UserID, err)
	}

	return user, rawSession, nil
}

// Authenticate resolves a bearer session token to the user it belongs to.
// Returns apperr.ErrUnauthorized if the token is missing, unknown, or its
// session has expired — RequireSession maps that straight to a 401 in the
// standard error envelope (AC3).
func (s *Service) Authenticate(ctx context.Context, rawSessionToken string) (db.User, error) {
	if strings.TrimSpace(rawSessionToken) == "" {
		// No message: the class default ("You need to be signed in to do
		// that.") is already the whole truth for a request that arrived with
		// no credential at all.
		return db.User{}, fmt.Errorf("auth: Authenticate: %w: token is required", apperr.ErrUnauthorized)
	}

	session, err := s.db.GetSession(ctx, hashToken(rawSessionToken))
	if err != nil {
		if errors.Is(err, apperr.ErrUnauthorized) {
			err = apperr.WithMessage(err, "Your session is no longer valid. Sign in again.")
		}
		return db.User{}, fmt.Errorf("auth: Authenticate: %w", err)
	}
	if s.clock().Unix() >= session.ExpiresAt {
		return db.User{}, fmt.Errorf("auth: Authenticate: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "Your session has expired. Sign in again."))
	}

	user, err := s.db.GetUser(ctx, session.TenantID, session.UserID)
	if err != nil {
		return db.User{}, fmt.Errorf("auth: Authenticate: loading user %s: %w", session.UserID, err)
	}
	if !s.emailAllowed(user.Email) {
		return db.User{}, fmt.Errorf("auth: Authenticate: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That email address is not allowed to sign in to this instance."))
	}
	return user, nil
}

// Logout revokes the session identified by rawSessionToken by deleting its
// stored hash. The session row is removed rather than flagged, so the token
// can never authenticate again (GetSession returns ErrUnauthorized). The
// caller (routes) has already authenticated the token via RequireSession.
func (s *Service) Logout(ctx context.Context, rawSessionToken string) error {
	if strings.TrimSpace(rawSessionToken) == "" {
		return fmt.Errorf("auth: Logout: %w: token is required", apperr.ErrUnauthorized)
	}
	if err := s.db.DeleteSession(ctx, hashToken(rawSessionToken)); err != nil {
		return fmt.Errorf("auth: Logout: %w", err)
	}
	return nil
}

func (s *Service) emailAllowed(email string) bool {
	if len(s.allowedEmails) == 0 {
		return true
	}
	_, ok := s.allowedEmails[email]
	return ok
}

// logAttempt records a sign-in attempt this Service answered with deliberate
// silence. It is a no-op without a logger, so every caller can treat it as
// pure observation: nothing a client can see may ever depend on whether this
// wrote anything.
//
// The address is logged in full and on purpose. Redacting it would leave the
// operator exactly where they started — knowing a request was refused, but
// not which address to correct — and the address in question is one the
// caller just typed into a public form, not a secret the platform holds. The
// process-wide redact.Handler still scrubs anything secret-shaped that ends
// up alongside it (see docs/CONVENTIONS.md invariant 8).
//
// Warn rather than Info: on a deployment where the allowlist is a handful of
// operators, a refusal is either someone locked out who shouldn't be or
// someone probing who should be noticed. Neither belongs below the level a
// log search defaults to.
func (s *Service) logAttempt(ctx context.Context, msg string, args ...any) {
	if s.logger == nil {
		return
	}
	s.logger.WarnContext(ctx, msg, args...)
}

// normalizeEmail trims and lowercases raw, then validates it parses as an
// RFC 5322 address. Returns apperr.ErrInvalidInput if raw is empty or
// malformed. Lowercasing the whole address (not just the domain, which is
// the only part RFC 5321 formally treats as case-insensitive) is a
// deliberate simplification: in practice no mainstream mail provider
// distinguishes local-part case, and treating "User@x.com" and
// "user@x.com" as the same account is the behavior every user of this
// system will expect.
func normalizeEmail(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("auth: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "Enter an email address."))
	}
	addr, err := mail.ParseAddress(trimmed)
	if err != nil {
		// Deliberately not echoing `trimmed` back the way the log line does.
		// The person reading this is looking at the field they just typed it
		// into, so quoting it adds nothing, and a message that reflects
		// arbitrary request content is a habit worth not forming.
		return "", fmt.Errorf("auth: %w: %q is not a valid email address",
			apperr.WithMessage(apperr.ErrInvalidInput, "That is not a valid email address."), trimmed)
	}
	return strings.ToLower(addr.Address), nil
}
