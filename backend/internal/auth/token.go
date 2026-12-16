package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
)

// rawTokenBytes is the entropy behind every opaque credential this package
// issues — magic-link tokens and session tokens alike. 32 bytes (256 bits)
// is far beyond brute-forceable within any plausible TTL.
const rawTokenBytes = 32

// idBytes backs generateID: shorter than a credential, since a user id only
// needs to be unguessable enough to not collide, not resistant to being
// used as an authentication secret.
const idBytes = 16

// generateRawToken returns a fresh, URL-safe opaque credential — the value
// handed to the caller once (embedded in the magic-link URL, or returned as
// a bearer session token). It is never itself persisted or logged; see
// hashToken and docs/adr/0005-console-mailer-bypasses-redaction.md.
func generateRawToken() (string, error) {
	b := make([]byte, rawTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("auth: generating token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// hashToken returns the hex-encoded SHA-256 hash of a raw token — the only
// form of a magic-link or session token this package ever writes to
// storage. A reader of the database (or, per AC4, a log line) cannot use
// this hash to complete a login: SHA-256 is one-way, and the input space
// (32 random bytes) makes it infeasible to invert.
func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// generateID returns a short random hex identifier for a newly created
// user. Unlike generateRawToken, this value is never a secret — it is
// returned to the caller in GET /auth/me and used as the User's stored,
// visible primary key — so it uses less entropy and a different (hex, not
// base64) alphabet to make the two kinds of value visually distinct in
// logs and responses.
func generateID() (string, error) {
	b := make([]byte, idBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("auth: generating id: %w", err)
	}
	return hex.EncodeToString(b), nil
}
