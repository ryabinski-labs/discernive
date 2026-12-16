package secrets

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"
)

// ErrKeyProviderNotImplemented is returned by every method of the "kms"
// KeyProvider. It is a distinct sentinel (rather than a bare fmt.Errorf) so
// callers — and tests — can assert on it with errors.Is without matching
// error text.
var ErrKeyProviderNotImplemented = errors.New("secrets: key provider not implemented")

// KeyProvider wraps and unwraps a per-secret data key under a master/root
// key it alone knows how to reach. [Manager] never sees a master key
// directly — it only ever holds a provider and calls these two methods.
//
// A KeyProvider implementation must:
//   - Return a distinct WrapDataKey result for repeated calls with the same
//     plaintext data key wherever the underlying primitive supports it (the
//     "local" implementation does, via a random per-call nonce).
//   - Never log, wrap in a non-sentinel error, or otherwise leak the
//     plaintext data key or master key.
type KeyProvider interface {
	// Name identifies the implementation, e.g. "local" or "kms". Sealed
	// values record the provider name that wrapped their data key so a
	// mixed-provider deployment (mid-migration to KMS, say) can still
	// unwrap old secrets with the provider that originally sealed them.
	Name() string

	// WrapDataKey encrypts a plaintext data key for storage. The returned
	// bytes are opaque to the caller — only this same provider's
	// UnwrapDataKey can reverse them.
	WrapDataKey(ctx context.Context, plaintextDataKey []byte) (wrapped []byte, err error)

	// UnwrapDataKey decrypts a data key previously produced by
	// WrapDataKey on this same provider.
	UnwrapDataKey(ctx context.Context, wrapped []byte) (plaintextDataKey []byte, err error)
}

// implementationNames is the exhaustive, closed set of KeyProvider names
// this package knows how to construct. It exists so a test
// (TestExactlyTwoNamedImplementations in provider_test.go) can assert the
// set never silently grows or shrinks — adding a third provider is a
// deliberate act that must update this slice, this doc comment, and
// doc.go's KeyProvider seam section together.
var implementationNames = []string{"local", "kms"}

// ImplementationNames returns the closed set of KeyProvider names this
// package supports, in the fixed order ["local", "kms"]. It exists for
// tests and for any future config-validation code that wants to reject an
// unknown SECRETS_KEY_PROVIDER value before startup.
func ImplementationNames() []string {
	out := make([]string, len(implementationNames))
	copy(out, implementationNames)
	return out
}

// localKeyProvider is the "local" KeyProvider: a static AES-256-GCM master
// key held in process memory. It is the only implementation this package
// performs real cryptography with — see doc.go.
type localKeyProvider struct {
	aead cipher.AEAD
}

// NewLocalKeyProvider builds the "local" KeyProvider from a 32-byte
// (AES-256) master key. Callers get this key from config (see
// backend/internal/config's SecretsMasterKey /
// DefaultSecretsMasterKeyLocal) — this package never reads the environment
// itself.
func NewLocalKeyProvider(masterKey []byte) (KeyProvider, error) {
	if len(masterKey) != 32 {
		return nil, fmt.Errorf("secrets: NewLocalKeyProvider: master key must be 32 bytes (AES-256), got %d", len(masterKey))
	}
	block, err := aes.NewCipher(masterKey)
	if err != nil {
		return nil, fmt.Errorf("secrets: NewLocalKeyProvider: building AES cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("secrets: NewLocalKeyProvider: building GCM AEAD: %w", err)
	}
	return &localKeyProvider{aead: aead}, nil
}

func (p *localKeyProvider) Name() string { return "local" }

func (p *localKeyProvider) WrapDataKey(_ context.Context, plaintextDataKey []byte) ([]byte, error) {
	nonce := make([]byte, p.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, fmt.Errorf("secrets: localKeyProvider.WrapDataKey: generating nonce: %w", err)
	}
	// Nonce is prepended to the sealed output — GCM's standard convention —
	// so UnwrapDataKey can recover it without a second stored field.
	sealed := p.aead.Seal(nonce, nonce, plaintextDataKey, nil)
	return sealed, nil
}

func (p *localKeyProvider) UnwrapDataKey(_ context.Context, wrapped []byte) ([]byte, error) {
	ns := p.aead.NonceSize()
	if len(wrapped) < ns {
		return nil, fmt.Errorf("secrets: localKeyProvider.UnwrapDataKey: wrapped data key is shorter than a nonce")
	}
	nonce, ciphertext := wrapped[:ns], wrapped[ns:]
	plaintext, err := p.aead.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return nil, fmt.Errorf("secrets: localKeyProvider.UnwrapDataKey: %w", err)
	}
	return plaintext, nil
}

// kmsKeyProvider is the documented, unimplemented production seam: AWS KMS.
// See doc.go's KeyProvider seam section and NewKMSKeyProvider's doc comment.
type kmsKeyProvider struct {
	keyID string
}

// NewKMSKeyProvider constructs the "kms" KeyProvider. It always builds
// successfully (so config that names "kms" as the provider fails loudly at
// first use, not at startup, matching how a real KMS client would only
// fail once it actually calls AWS) but every method it exposes returns
// ErrKeyProviderNotImplemented.
//
// The production path this stands in for: AWS KMS generates and wraps a
// per-secret data key via GenerateDataKey/Decrypt against a
// customer-managed CMK, one per tenant, addressed by keyID (an SSM
// parameter path or KMS key ARN — see docs/PRD.md §10.2, "SSM Parameter
// Store as SecureString under per-tenant paths with a customer-managed KMS
// key"). Implementing it needs an AWS SDK KMS client and IAM wiring that
// does not exist in this milestone; when it lands, it replaces this type's
// body without changing the KeyProvider interface or any caller.
func NewKMSKeyProvider(keyID string) KeyProvider {
	return &kmsKeyProvider{keyID: keyID}
}

func (p *kmsKeyProvider) Name() string { return "kms" }

func (p *kmsKeyProvider) WrapDataKey(context.Context, []byte) ([]byte, error) {
	return nil, p.notImplemented("WrapDataKey")
}

func (p *kmsKeyProvider) UnwrapDataKey(context.Context, []byte) ([]byte, error) {
	return nil, p.notImplemented("UnwrapDataKey")
}

func (p *kmsKeyProvider) notImplemented(method string) error {
	return fmt.Errorf(
		"secrets: kmsKeyProvider.%s: %w — production path is AWS KMS "+
			"(customer-managed CMK, key id/path %q) wrapping data keys stored "+
			"as SSM Parameter Store SecureString under a per-tenant path, per "+
			"docs/PRD.md §10.2; use secrets.NewLocalKeyProvider for local dev and CI",
		method, ErrKeyProviderNotImplemented, p.keyID,
	)
}

// NewKeyProvider constructs the named provider ("local" or "kms"). It is
// the single factory callers (cmd/api's wiring) should use instead of
// calling NewLocalKeyProvider/NewKMSKeyProvider directly, so the set of
// valid names is enforced in exactly one place.
func NewKeyProvider(name string, localMasterKey []byte, kmsKeyID string) (KeyProvider, error) {
	switch name {
	case "local":
		return NewLocalKeyProvider(localMasterKey)
	case "kms":
		return NewKMSKeyProvider(kmsKeyID), nil
	default:
		return nil, fmt.Errorf("secrets: NewKeyProvider: unknown key provider %q, want one of %v", name, implementationNames)
	}
}
