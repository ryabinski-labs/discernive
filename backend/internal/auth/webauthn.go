package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// DefaultWebAuthnChallengeTTL bounds how long an in-flight ceremony stays
// valid. Long enough for a user to find a security key in a drawer, short
// enough that an abandoned challenge is not sitting around to be replayed.
const DefaultWebAuthnChallengeTTL = 5 * time.Minute

// maxPasskeyNameLen bounds the operator-supplied credential label.
const maxPasskeyNameLen = 64

// webAuthnUser adapts a db.User (and its stored credentials) to the
// webauthn.User interface the library requires.
//
// WebAuthnID is the user id, not the email: §5.4.3 requires authentication
// decisions be made on the user handle, and an email is mutable. Changing an
// address must not silently invalidate every passkey, nor let a reassigned
// address inherit one.
type webAuthnUser struct {
	user  db.User
	creds []webauthn.Credential
}

func (u webAuthnUser) WebAuthnID() []byte                         { return []byte(u.user.UserID) }
func (u webAuthnUser) WebAuthnName() string                       { return u.user.Email }
func (u webAuthnUser) WebAuthnDisplayName() string                { return u.user.Email }
func (u webAuthnUser) WebAuthnCredentials() []webauthn.Credential { return u.creds }

// hashChallenge is how an in-flight ceremony is addressed in storage. The
// challenge itself is never written down, only its digest — the same
// reasoning as hashToken: a table dump cannot be replayed into a ceremony.
func hashChallenge(challenge string) string {
	sum := sha256.Sum256([]byte(challenge))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func encodeCredentialID(raw []byte) string {
	return base64.RawURLEncoding.EncodeToString(raw)
}

// toStoredCredential converts a library credential to its storage shape.
func (s *Service) toStoredCredential(user db.User, c *webauthn.Credential, name string, now time.Time) db.WebAuthnCredential {
	transports := make([]string, 0, len(c.Transport))
	for _, t := range c.Transport {
		if trimmed := strings.TrimSpace(string(t)); trimmed != "" {
			transports = append(transports, trimmed)
		}
	}
	return db.WebAuthnCredential{
		TenantID:        user.TenantID,
		UserID:          user.UserID,
		CredentialID:    encodeCredentialID(c.ID),
		PublicKey:       c.PublicKey,
		AttestationType: c.AttestationType,
		AAGUID:          c.Authenticator.AAGUID,
		Transports:      transports,
		SignCount:       c.Authenticator.SignCount,
		BackupEligible:  c.Flags.BackupEligible,
		BackupState:     c.Flags.BackupState,
		Name:            name,
		CreatedAt:       now.UTC().Format(time.RFC3339),
	}
}

// toLibraryCredential converts a stored credential back to the library shape.
func toLibraryCredential(stored db.WebAuthnCredential) (webauthn.Credential, error) {
	rawID, err := base64.RawURLEncoding.DecodeString(stored.CredentialID)
	if err != nil {
		return webauthn.Credential{}, fmt.Errorf("decoding credential id %q: %w", stored.CredentialID, err)
	}
	transports := make([]protocol.AuthenticatorTransport, 0, len(stored.Transports))
	for _, t := range stored.Transports {
		transports = append(transports, protocol.AuthenticatorTransport(t))
	}
	return webauthn.Credential{
		ID:              rawID,
		PublicKey:       stored.PublicKey,
		AttestationType: stored.AttestationType,
		Transport:       transports,
		Flags: webauthn.CredentialFlags{
			BackupEligible: stored.BackupEligible,
			BackupState:    stored.BackupState,
		},
		Authenticator: webauthn.Authenticator{
			AAGUID:    stored.AAGUID,
			SignCount: stored.SignCount,
		},
	}, nil
}

// webAuthnUserFor loads a user's stored credentials into the library shape.
func (s *Service) webAuthnUserFor(ctx context.Context, user db.User) (webAuthnUser, error) {
	stored, err := s.db.ListWebAuthnCredentials(ctx, user.TenantID, user.UserID)
	if err != nil {
		return webAuthnUser{}, fmt.Errorf("auth: loading passkeys for %s: %w", user.UserID, err)
	}
	creds := make([]webauthn.Credential, 0, len(stored))
	for _, item := range stored {
		c, convErr := toLibraryCredential(item)
		if convErr != nil {
			// One unreadable row must not lock a user out of every other
			// passkey they own, so it is skipped rather than fatal.
			s.logAttempt(ctx, "auth: skipping unreadable passkey", "user_id", user.UserID, "credential_id", item.CredentialID)
			continue
		}
		creds = append(creds, c)
	}
	return webAuthnUser{user: user, creds: creds}, nil
}

func webAuthnNotConfigured() error {
	return fmt.Errorf("auth: %w", apperr.WithMessage(
		apperr.ErrFeatureNotConfigured,
		"Passkeys are not enabled on this deployment. An operator enables them by setting WEBAUTHN_RP_ID and WEBAUTHN_RP_ORIGINS.",
	))
}

// PasskeysEnabled reports whether this deployment has a relying party at all,
// i.e. whether WEBAUTHN_RP_ID / WEBAUTHN_RP_ORIGINS were set at startup.
//
// The sign-in page asks before it renders the passkey button, so a deployment
// with the feature off never offers a control that can only answer
// not_configured. This is a hint for the UI, not an authorization decision:
// the ceremony endpoints remain the authority on whether a ceremony can run.
func (s *Service) PasskeysEnabled() bool {
	return s.webAuthn != nil
}

// storeChallenge writes an in-flight ceremony keyed by its challenge hash.
func (s *Service) storeChallenge(ctx context.Context, session *webauthn.SessionData, ceremony string, user db.User) error {
	encoded, err := json.Marshal(session)
	if err != nil {
		return fmt.Errorf("auth: encoding %s session: %w", ceremony, err)
	}
	now := s.clock()
	return s.db.PutWebAuthnChallenge(ctx, hashChallenge(session.Challenge), db.WebAuthnChallenge{
		SessionData: encoded,
		UserID:      user.UserID,
		TenantID:    user.TenantID,
		Ceremony:    ceremony,
		ExpiresAt:   now.Add(s.webAuthnChallengeTTL).Unix(),
		CreatedAt:   now.UTC().Format(time.RFC3339),
	})
}

// consumeChallenge fetches and deletes a ceremony, enforcing single use, the
// expected ceremony type, and expiry.
//
// The ceremony check is what stops a registration challenge being replayed to
// complete a login: both are random strings of the same shape, and without
// this the only thing separating them would be the caller's own claim.
func (s *Service) consumeChallenge(ctx context.Context, challenge, wantCeremony string) (webauthn.SessionData, db.WebAuthnChallenge, error) {
	stored, err := s.db.ConsumeWebAuthnChallenge(ctx, hashChallenge(challenge))
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			return webauthn.SessionData{}, db.WebAuthnChallenge{}, fmt.Errorf("auth: challenge not found: %w",
				apperr.WithMessage(apperr.ErrUnauthorized, "That sign-in attempt expired or was already used. Start again."))
		}
		return webauthn.SessionData{}, db.WebAuthnChallenge{}, fmt.Errorf("auth: consuming challenge: %w", err)
	}
	if stored.Ceremony != wantCeremony {
		return webauthn.SessionData{}, db.WebAuthnChallenge{}, fmt.Errorf("auth: challenge ceremony %q used as %q: %w",
			stored.Ceremony, wantCeremony,
			apperr.WithMessage(apperr.ErrUnauthorized, "That sign-in attempt is not valid. Start again."))
	}
	if stored.ExpiresAt > 0 && s.clock().Unix() > stored.ExpiresAt {
		return webauthn.SessionData{}, db.WebAuthnChallenge{}, fmt.Errorf("auth: challenge expired: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That sign-in attempt expired. Start again."))
	}

	var session webauthn.SessionData
	if err := json.Unmarshal(stored.SessionData, &session); err != nil {
		return webauthn.SessionData{}, db.WebAuthnChallenge{}, fmt.Errorf("auth: decoding stored session: %w", err)
	}
	return session, stored, nil
}

// BeginPasskeyRegistration starts adding a passkey to an already
// authenticated user's account.
//
// Registration deliberately requires an existing session: a passkey is a
// credential that can sign in on its own, so anything that could add one
// without proving who you are would be an account takeover primitive.
func (s *Service) BeginPasskeyRegistration(ctx context.Context, user db.User) (*protocol.CredentialCreation, error) {
	if s.webAuthn == nil {
		return nil, webAuthnNotConfigured()
	}
	waUser, err := s.webAuthnUserFor(ctx, user)
	if err != nil {
		return nil, err
	}

	// Excluding already-registered credentials makes the authenticator
	// refuse to enrol the same key twice, so the user gets "you already
	// registered this" from their own device rather than a duplicate.
	exclusions := make([]protocol.CredentialDescriptor, 0, len(waUser.creds))
	for _, c := range waUser.creds {
		exclusions = append(exclusions, c.Descriptor())
	}

	creation, session, err := s.webAuthn.BeginRegistration(
		waUser,
		webauthn.WithExclusions(exclusions),
		webauthn.WithResidentKeyRequirement(protocol.ResidentKeyRequirementRequired),
	)
	if err != nil {
		return nil, fmt.Errorf("auth: BeginPasskeyRegistration: %w", err)
	}
	if err := s.storeChallenge(ctx, session, ceremonyRegistration, user); err != nil {
		return nil, fmt.Errorf("auth: BeginPasskeyRegistration: %w", err)
	}
	return creation, nil
}

const (
	ceremonyRegistration = "registration"
	ceremonyLogin        = "login"
)

// FinishPasskeyRegistration completes enrolment and stores the new credential.
func (s *Service) FinishPasskeyRegistration(ctx context.Context, user db.User, name string, r *http.Request) (db.WebAuthnCredential, error) {
	if s.webAuthn == nil {
		return db.WebAuthnCredential{}, webAuthnNotConfigured()
	}

	parsed, err := protocol.ParseCredentialCreationResponseBody(r.Body)
	if err != nil {
		return db.WebAuthnCredential{}, fmt.Errorf("auth: parsing registration response: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "That passkey response could not be read. Try registering again."))
	}

	session, stored, err := s.consumeChallenge(ctx, parsed.Response.CollectedClientData.Challenge, ceremonyRegistration)
	if err != nil {
		return db.WebAuthnCredential{}, err
	}
	// The ceremony must finish as the same user it began as. Without this a
	// signed-in user could complete someone else's registration challenge
	// and attach their own authenticator to that account.
	if stored.UserID != user.UserID || stored.TenantID != user.TenantID {
		return db.WebAuthnCredential{}, fmt.Errorf("auth: registration challenge belongs to another user: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That registration attempt is not valid. Start again."))
	}

	waUser, err := s.webAuthnUserFor(ctx, user)
	if err != nil {
		return db.WebAuthnCredential{}, err
	}

	credential, err := s.webAuthn.CreateCredential(waUser, session, parsed)
	if err != nil {
		return db.WebAuthnCredential{}, fmt.Errorf("auth: verifying registration: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That passkey could not be verified. Try registering again."))
	}

	record := s.toStoredCredential(user, credential, normalizePasskeyName(name), s.clock())
	if err := s.db.PutWebAuthnCredential(ctx, record); err != nil {
		return db.WebAuthnCredential{}, fmt.Errorf("auth: storing passkey: %w", err)
	}
	return record, nil
}

func normalizePasskeyName(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "Passkey"
	}
	if len(trimmed) > maxPasskeyNameLen {
		return trimmed[:maxPasskeyNameLen]
	}
	return trimmed
}

// BeginPasskeyLogin starts a discoverable (usernameless) login.
//
// No email is taken, and that is deliberate: a per-email ceremony would
// answer "does this account exist" to anyone who asked, which is the same
// enumeration leak POST /auth/magic-link is careful to avoid. The
// authenticator names the user at the end instead.
func (s *Service) BeginPasskeyLogin(ctx context.Context) (*protocol.CredentialAssertion, error) {
	if s.webAuthn == nil {
		return nil, webAuthnNotConfigured()
	}
	assertion, session, err := s.webAuthn.BeginDiscoverableLogin()
	if err != nil {
		return nil, fmt.Errorf("auth: BeginPasskeyLogin: %w", err)
	}
	if err := s.storeChallenge(ctx, session, ceremonyLogin, db.User{}); err != nil {
		return nil, fmt.Errorf("auth: BeginPasskeyLogin: %w", err)
	}
	return assertion, nil
}

// FinishPasskeyLogin verifies the assertion and mints a session.
func (s *Service) FinishPasskeyLogin(ctx context.Context, r *http.Request) (db.User, string, error) {
	if s.webAuthn == nil {
		return db.User{}, "", webAuthnNotConfigured()
	}

	parsed, err := protocol.ParseCredentialRequestResponseBody(r.Body)
	if err != nil {
		return db.User{}, "", fmt.Errorf("auth: parsing assertion: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "That passkey response could not be read. Try signing in again."))
	}

	session, _, err := s.consumeChallenge(ctx, parsed.Response.CollectedClientData.Challenge, ceremonyLogin)
	if err != nil {
		return db.User{}, "", err
	}

	// The handler resolves the user handle the authenticator returned. It is
	// the only place the account is chosen, and it is chosen from signed
	// ceremony data rather than from anything the caller sent alongside it.
	var resolved db.User
	handler := func(_, userHandle []byte) (webauthn.User, error) {
		userID := string(userHandle)
		user, lookupErr := s.db.GetUser(ctx, s.tenantID, userID)
		if lookupErr != nil {
			return nil, fmt.Errorf("auth: resolving passkey user %s: %w", userID, lookupErr)
		}
		if !s.emailAllowed(user.Email) {
			s.logAttempt(ctx, "auth: passkey login not allowed: address is not in AUTH_ALLOWED_EMAILS", "email", user.Email)
			return nil, fmt.Errorf("auth: passkey user not allowed: %w", apperr.ErrUnauthorized)
		}
		waUser, buildErr := s.webAuthnUserFor(ctx, user)
		if buildErr != nil {
			return nil, buildErr
		}
		resolved = user
		return waUser, nil
	}

	credential, err := s.webAuthn.ValidateDiscoverableLogin(handler, session, parsed)
	if err != nil {
		// Deliberately one generic message for every failure — unknown
		// credential, bad signature, disallowed address. Distinguishing them
		// would tell an attacker which passkeys exist.
		return db.User{}, "", fmt.Errorf("auth: validating passkey login: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That passkey could not be verified. Try again, or sign in with an email link."))
	}

	// A counter that goes backwards means two authenticators are answering
	// for one credential — the standard clone signal (§6.1.1). Refusing is
	// the conservative reading, and the user still has the magic link.
	if credential.Authenticator.CloneWarning {
		s.logAttempt(ctx, "auth: passkey clone warning: sign count did not increase",
			"user_id", resolved.UserID, "credential_id", encodeCredentialID(credential.ID))
		return db.User{}, "", fmt.Errorf("auth: passkey clone warning: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "That passkey could not be verified. Sign in with an email link and re-register it."))
	}

	if err := s.recordPasskeyUse(ctx, resolved, credential); err != nil {
		return db.User{}, "", err
	}

	rawSession, err := s.newSessionFor(ctx, resolved)
	if err != nil {
		return db.User{}, "", err
	}
	return resolved, rawSession, nil
}

// recordPasskeyUse persists the advanced sign counter and last-used time.
// The counter must be written for the clone check above to mean anything on
// the next login.
func (s *Service) recordPasskeyUse(ctx context.Context, user db.User, credential *webauthn.Credential) error {
	credID := encodeCredentialID(credential.ID)
	stored, err := s.db.GetWebAuthnCredential(ctx, user.TenantID, user.UserID, credID)
	if err != nil {
		return fmt.Errorf("auth: reading passkey %s: %w", credID, err)
	}
	stored.SignCount = credential.Authenticator.SignCount
	stored.BackupState = credential.Flags.BackupState
	stored.LastUsedAt = s.clock().UTC().Format(time.RFC3339)
	if err := s.db.PutWebAuthnCredential(ctx, stored); err != nil {
		return fmt.Errorf("auth: updating passkey %s: %w", credID, err)
	}
	return nil
}

// newSessionFor mints a bearer session for an authenticated user. Shared by
// the magic-link and passkey paths so both produce the same session.
func (s *Service) newSessionFor(ctx context.Context, user db.User) (string, error) {
	rawSession, err := generateRawToken()
	if err != nil {
		return "", fmt.Errorf("auth: creating session: %w", err)
	}
	now := s.clock()
	if err := s.db.CreateSession(ctx, db.Session{
		TenantID:  user.TenantID,
		UserID:    user.UserID,
		TokenHash: hashToken(rawSession),
		ExpiresAt: now.Add(s.sessionTTL).Unix(),
		CreatedAt: now.UTC().Format(time.RFC3339),
	}); err != nil {
		return "", fmt.Errorf("auth: creating session for %s: %w", user.UserID, err)
	}
	return rawSession, nil
}

// ListPasskeys returns a user's registered passkeys.
func (s *Service) ListPasskeys(ctx context.Context, user db.User) ([]db.WebAuthnCredential, error) {
	creds, err := s.db.ListWebAuthnCredentials(ctx, user.TenantID, user.UserID)
	if err != nil {
		return nil, fmt.Errorf("auth: ListPasskeys: %w", err)
	}
	return creds, nil
}

// DeletePasskey removes one of a user's passkeys.
//
// Removing the last one is allowed: the magic link is always available as a
// recovery path, so a user is never locked out by this. What is refused is
// deleting a credential that is not yours, which the tenant+user scoping in
// the key makes structural rather than a check.
func (s *Service) DeletePasskey(ctx context.Context, user db.User, credentialID string) error {
	trimmed := strings.TrimSpace(credentialID)
	if trimmed == "" {
		return fmt.Errorf("auth: DeletePasskey: %w",
			apperr.WithMessage(apperr.ErrInvalidInput, "Name the passkey to remove."))
	}
	if _, err := s.db.GetWebAuthnCredential(ctx, user.TenantID, user.UserID, trimmed); err != nil {
		return fmt.Errorf("auth: DeletePasskey: %w", err)
	}
	if err := s.db.DeleteWebAuthnCredential(ctx, user.TenantID, user.UserID, trimmed); err != nil {
		return fmt.Errorf("auth: DeletePasskey: %w", err)
	}
	return nil
}
