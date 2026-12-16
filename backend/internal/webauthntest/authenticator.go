// Package webauthntest provides a software WebAuthn authenticator, so the
// ceremony tests exercise the real go-webauthn verification path rather than
// a stub of it.
//
// The browser E2E suite (scripts/qa-e2e.mjs, S24-S30) already drives a CDP
// virtual authenticator through the happy path. What it cannot do is produce
// the responses a *misbehaving* authenticator would: a sign counter that goes
// backwards, an assertion for a credential registered to someone else, a
// challenge replayed across ceremonies. Those are the branches that decide
// whether a passkey is refused, so they are the ones worth signing for real.
//
// Everything here is WebAuthn L2 §6.1 (authenticator data) and §6.5.2
// (attestation object) with the "none" attestation format — the same bytes a
// platform authenticator emits, minus the attestation statement nobody
// verifies for a passkey.
//
// This is an ordinary package rather than a _test.go file because two
// packages need it (internal/auth at the service level, internal/routes at
// the wire level). It imports "testing", so nothing outside a test may import
// it — production_boundary_test.go enforces that.
package webauthntest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"testing"

	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

// Authenticator holds one credential on a synthetic authenticator: its
// signing key, its credential id, and the sign counter a relying party uses
// to detect a clone.
type Authenticator struct {
	t         *testing.T
	rpID      string
	origin    string
	key       *ecdsa.PrivateKey
	credID    []byte
	aaguid    []byte
	signCount uint32
}

// Authenticator data flag bits (§6.1).
const (
	flagUserPresent    byte = 0x01
	flagUserVerified   byte = 0x04
	flagBackupEligible byte = 0x08
	flagBackupState    byte = 0x10
	flagAttestedData   byte = 0x40
)

// credentialIDLen is how many bytes of credential id this authenticator
// mints. Any length is legal on the wire; a constant keeps the length prefix
// and the id itself from ever disagreeing.
const credentialIDLen = 32

// New builds an authenticator bound to one relying party and origin.
func New(t *testing.T, rpID, origin string) *Authenticator {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	credID := make([]byte, credentialIDLen)
	_, err = rand.Read(credID)
	require.NoError(t, err)

	return &Authenticator{
		t:      t,
		rpID:   rpID,
		origin: origin,
		key:    key,
		credID: credID,
		// A fixed, obviously-synthetic AAGUID: real ones identify an
		// authenticator model, and inventing a plausible vendor id would
		// make a test failure read like a device compatibility problem.
		aaguid:    make([]byte, 16),
		signCount: 1,
	}
}

// coseKey is the credential public key in COSE_Key form (RFC 8152). The
// negative labels are how EC2 keys name their curve and coordinates; cbor
// encodes an int-keyed map to exactly the major type the spec requires.
func (a *Authenticator) coseKey() []byte {
	a.t.Helper()
	// SEC 1 uncompressed point: 0x04 || X (32) || Y (32). Reading the
	// coordinates off this rather than off PublicKey.X/.Y, which Go 1.26
	// deprecated for exactly the kind of raw-coordinate handling a COSE key
	// needs.
	point, err := a.key.PublicKey.Bytes()
	require.NoError(a.t, err)
	require.Len(a.t, point, 65, "expected an uncompressed P-256 point")
	x, y := point[1:33], point[33:65]

	enc, encErr := cbor.CTAP2EncOptions().EncMode()
	require.NoError(a.t, encErr)
	encoded, marshalErr := enc.Marshal(map[int]any{
		1:  2,  // kty: EC2
		3:  -7, // alg: ES256
		-1: 1,  // crv: P-256
		-2: x,
		-3: y,
	})
	require.NoError(a.t, marshalErr)
	return encoded
}

// authenticatorData assembles §6.1's byte string. attested credential data is
// present only for a registration.
func (a *Authenticator) authenticatorData(flags byte, includeAttestedData bool) []byte {
	a.t.Helper()
	rpIDHash := sha256.Sum256([]byte(a.rpID))

	data := make([]byte, 0, 128)
	data = append(data, rpIDHash[:]...)
	data = append(data, flags)

	counter := make([]byte, 4)
	binary.BigEndian.PutUint32(counter, a.signCount)
	data = append(data, counter...)

	if includeAttestedData {
		data = append(data, a.aaguid...)
		// §6.5.2's credentialIdLength. Written from the constant rather than
		// from len(), so the 2-byte prefix cannot silently disagree with the
		// id that follows it and there is no width conversion to get wrong.
		require.Len(a.t, a.credID, credentialIDLen)
		credIDLen := make([]byte, 2)
		binary.BigEndian.PutUint16(credIDLen, credentialIDLen)
		data = append(data, credIDLen...)
		data = append(data, a.credID...)
		data = append(data, a.coseKey()...)
	}
	return data
}

func (a *Authenticator) clientDataJSON(ceremonyType, challenge string) []byte {
	a.t.Helper()
	raw, err := json.Marshal(map[string]any{
		"type":        ceremonyType,
		"challenge":   challenge,
		"origin":      a.origin,
		"crossOrigin": false,
	})
	require.NoError(a.t, err)
	return raw
}

// B64 is the base64url-without-padding encoding every WebAuthn field uses.
func B64(raw []byte) string { return base64.RawURLEncoding.EncodeToString(raw) }

// AttestationResponse produces the body POST /auth/webauthn/register/verify
// expects, for the challenge BeginPasskeyRegistration handed out.
func (a *Authenticator) AttestationResponse(challenge string) []byte {
	a.t.Helper()

	clientData := a.clientDataJSON("webauthn.create", challenge)
	authData := a.authenticatorData(
		flagUserPresent|flagUserVerified|flagBackupEligible|flagBackupState|flagAttestedData,
		true,
	)

	enc, err := cbor.CTAP2EncOptions().EncMode()
	require.NoError(a.t, err)
	attestationObject, err := enc.Marshal(map[string]any{
		"fmt":      "none",
		"attStmt":  map[string]any{},
		"authData": authData,
	})
	require.NoError(a.t, err)

	body, err := json.Marshal(map[string]any{
		"id":    B64(a.credID),
		"rawId": B64(a.credID),
		"type":  "public-key",
		"response": map[string]any{
			"clientDataJSON":    B64(clientData),
			"attestationObject": B64(attestationObject),
			"transports":        []string{"internal", "hybrid"},
		},
	})
	require.NoError(a.t, err)
	return body
}

// AssertionResponse produces the body POST /auth/webauthn/login/verify
// expects. userHandle is what the RP resolves the account from, so it is the
// user id — the same value webAuthnUser.WebAuthnID returns.
func (a *Authenticator) AssertionResponse(challenge, userHandle string) []byte {
	a.t.Helper()
	return a.assertionWithAuthData(
		challenge,
		userHandle,
		a.authenticatorData(flagUserPresent|flagUserVerified|flagBackupEligible|flagBackupState, false),
	)
}

// AssertionResponseWithSignCount signs an assertion claiming an explicit
// counter value. A value at or below the stored one is the clone signal
// (§6.1.1) and is the only way to reach that branch from outside.
func (a *Authenticator) AssertionResponseWithSignCount(challenge, userHandle string, count uint32) []byte {
	a.t.Helper()
	restore := a.signCount
	a.signCount = count
	defer func() { a.signCount = restore }()
	return a.assertionWithAuthData(
		challenge,
		userHandle,
		a.authenticatorData(flagUserPresent|flagUserVerified|flagBackupEligible|flagBackupState, false),
	)
}

func (a *Authenticator) assertionWithAuthData(challenge, userHandle string, authData []byte) []byte {
	a.t.Helper()

	clientData := a.clientDataJSON("webauthn.get", challenge)
	clientDataHash := sha256.Sum256(clientData)

	// §6.3.3: the signature is over authenticatorData || hash(clientDataJSON).
	signed := append(append([]byte{}, authData...), clientDataHash[:]...)
	digest := sha256.Sum256(signed)
	// SignASN1 emits the ASN.1 DER SEQUENCE{r, s} WebAuthn expects; hand
	// rolling that encoding in a test helper only creates a second thing
	// that can be wrong when a ceremony test fails.
	signature, err := ecdsa.SignASN1(rand.Reader, a.key, digest[:])
	require.NoError(a.t, err)

	body, err := json.Marshal(map[string]any{
		"id":    B64(a.credID),
		"rawId": B64(a.credID),
		"type":  "public-key",
		"response": map[string]any{
			"clientDataJSON":    B64(clientData),
			"authenticatorData": B64(authData),
			"signature":         B64(signature),
			"userHandle":        B64([]byte(userHandle)),
		},
	})
	require.NoError(a.t, err)
	return body
}

// Advance moves the sign counter the way a real authenticator does between
// assertions, so a well-behaved second login is distinguishable from a clone.
func (a *Authenticator) Advance() { a.signCount++ }
