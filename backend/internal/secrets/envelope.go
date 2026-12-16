package secrets

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"
)

// dataKeySize is 32 bytes: AES-256.
const dataKeySize = 32

// Sealed is a secret at rest: a plaintext that has been envelope-encrypted
// and is now safe to store in DynamoDB, a log line, or an error message.
//
// Sealed deliberately has no exported fields. Every field it needs
// (provider name, wrapped data key, nonce, ciphertext) is reachable only
// through [Manager.DecryptForRunDispatch] or [Describe] — never through
// direct field access, reflection-based marshaling, or a copy. See
// MarshalJSON below for the enforcement of that for the one serialization
// path Go reaches for by default.
type Sealed struct {
	providerName   string
	wrappedDataKey []byte
	nonce          []byte
	ciphertext     []byte
}

// ErrSealedNotSerializable is returned by [Sealed.MarshalJSON]. A Sealed
// value must never cross a JSON boundary — not into an API response, not
// into a log field, not into a test fixture committed to the repo. Any
// read model that needs to say "this project has a credential" uses
// [Describe] to get a [Descriptor] instead of marshaling a Sealed value.
var ErrSealedNotSerializable = errors.New("secrets: Sealed must never be JSON-marshaled directly — use secrets.Describe for a read model")

// MarshalJSON always fails. It exists so that a Sealed value accidentally
// embedded in an API response struct or logged via a JSON handler fails
// loudly at encode time instead of silently emitting ciphertext bytes.
func (Sealed) MarshalJSON() ([]byte, error) {
	return nil, ErrSealedNotSerializable
}

// IsZero reports whether s holds no sealed secret (the zero value — e.g. a
// credential field that was never set). Used by [Describe] to derive
// has_credentials.
func (s *Sealed) IsZero() bool {
	return s == nil || len(s.ciphertext) == 0
}

// Manager seals and unseals secrets via envelope encryption (see doc.go).
// It holds a [KeyProvider] and nothing else — no plaintext, no master key
// material of its own.
type Manager struct {
	provider KeyProvider
}

// NewManager builds a Manager over the given KeyProvider.
func NewManager(provider KeyProvider) (*Manager, error) {
	if provider == nil {
		return nil, errors.New("secrets: NewManager: provider must not be nil")
	}
	return &Manager{provider: provider}, nil
}

// Seal envelope-encrypts plaintext: a fresh random 256-bit data key
// encrypts plaintext with AES-256-GCM, then the KeyProvider wraps that data
// key. Two calls with identical plaintext always produce different Sealed
// values — see doc.go.
//
// The caller's plaintext slice is not retained by the returned Sealed value
// or by Manager; callers should still zero it themselves once done (Go has
// no way to guarantee that for a caller who doesn't).
func (m *Manager) Seal(ctx context.Context, plaintext []byte) (*Sealed, error) {
	dataKey := make([]byte, dataKeySize)
	if _, err := rand.Read(dataKey); err != nil {
		return nil, fmt.Errorf("secrets: Manager.Seal: generating data key: %w", err)
	}
	defer zero(dataKey)

	block, err := aes.NewCipher(dataKey)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.Seal: building AES cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.Seal: building GCM AEAD: %w", err)
	}

	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, fmt.Errorf("secrets: Manager.Seal: generating nonce: %w", err)
	}

	ciphertext := aead.Seal(nil, nonce, plaintext, nil)

	wrappedDataKey, err := m.provider.WrapDataKey(ctx, dataKey)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.Seal: wrapping data key via %q provider: %w", m.provider.Name(), err)
	}

	return &Sealed{
		providerName:   m.provider.Name(),
		wrappedDataKey: wrappedDataKey,
		nonce:          nonce,
		ciphertext:     ciphertext,
	}, nil
}

// DecryptForRunDispatch is the only exported function in this package that
// recovers plaintext from a Sealed value. It exists exclusively for the
// run-dispatch path — the point where a sandbox/runner invocation is about
// to start and needs a real env var or credential value to inject
// (docs/PRD.md FR-2.1). See doc.go's "Run-dispatch-only decryption"
// section for the invariant this name commits to and
// dispatch_boundary_test.go for the test that enforces it against
// backend/internal/routes.
//
// Do not call this from a route handler, a repository read path, a list/get
// endpoint, a log statement, or a test that isn't specifically testing this
// package's round trip. If you are writing code that displays or exports a
// credential, you want [Describe], not this.
func (m *Manager) DecryptForRunDispatch(ctx context.Context, s *Sealed) ([]byte, error) {
	if s.IsZero() {
		return nil, errors.New("secrets: Manager.DecryptForRunDispatch: sealed value is empty")
	}
	if s.providerName != m.provider.Name() {
		return nil, fmt.Errorf("secrets: Manager.DecryptForRunDispatch: sealed value was wrapped by provider %q, this Manager holds %q", s.providerName, m.provider.Name())
	}

	dataKey, err := m.provider.UnwrapDataKey(ctx, s.wrappedDataKey)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.DecryptForRunDispatch: unwrapping data key via %q provider: %w", m.provider.Name(), err)
	}
	defer zero(dataKey)

	block, err := aes.NewCipher(dataKey)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.DecryptForRunDispatch: building AES cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.DecryptForRunDispatch: building GCM AEAD: %w", err)
	}

	plaintext, err := aead.Open(nil, s.nonce, s.ciphertext, nil)
	if err != nil {
		return nil, fmt.Errorf("secrets: Manager.DecryptForRunDispatch: %w", err)
	}
	return plaintext, nil
}

func zero(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
