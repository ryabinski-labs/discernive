package secrets_test

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// AC4: KeyProvider has exactly two named implementations.
func TestExactlyTwoNamedImplementations(t *testing.T) {
	names := secrets.ImplementationNames()
	require.Equal(t, []string{"local", "kms"}, names, "the closed set of KeyProvider implementations must be exactly local and kms")
}

func TestLocalProviderName(t *testing.T) {
	p, err := secrets.NewLocalKeyProvider(testMasterKey(t))
	require.NoError(t, err)
	require.Equal(t, "local", p.Name())
}

func TestLocalProviderWrapUnwrapRoundTrip(t *testing.T) {
	p, err := secrets.NewLocalKeyProvider(testMasterKey(t))
	require.NoError(t, err)
	ctx := context.Background()

	dataKey := []byte("0123456789abcdef0123456789abcdef") // 33 bytes, arbitrary payload
	wrapped, err := p.WrapDataKey(ctx, dataKey)
	require.NoError(t, err)
	require.NotEqual(t, dataKey, wrapped, "wrapped data key must not equal the plaintext data key")

	unwrapped, err := p.UnwrapDataKey(ctx, wrapped)
	require.NoError(t, err)
	require.Equal(t, dataKey, unwrapped)
}

func TestLocalProviderWrapTwiceProducesDifferentOutput(t *testing.T) {
	p, err := secrets.NewLocalKeyProvider(testMasterKey(t))
	require.NoError(t, err)
	ctx := context.Background()
	dataKey := []byte("same-data-key-content-every-time")

	a, err := p.WrapDataKey(ctx, dataKey)
	require.NoError(t, err)
	b, err := p.WrapDataKey(ctx, dataKey)
	require.NoError(t, err)
	require.NotEqual(t, a, b, "wrapping the same data key twice must not produce identical output")
}

// AC4: kms returns a NotImplemented error naming the production path.
func TestKMSProviderNotImplemented(t *testing.T) {
	p := secrets.NewKMSKeyProvider("arn:aws:kms:us-east-1:000000000000:key/example")
	require.Equal(t, "kms", p.Name())
	ctx := context.Background()

	_, wrapErr := p.WrapDataKey(ctx, []byte("data-key"))
	require.Error(t, wrapErr)
	require.True(t, errors.Is(wrapErr, secrets.ErrKeyProviderNotImplemented))
	require.Contains(t, wrapErr.Error(), "AWS KMS", "the error must name the production path")

	_, unwrapErr := p.UnwrapDataKey(ctx, []byte("wrapped"))
	require.Error(t, unwrapErr)
	require.True(t, errors.Is(unwrapErr, secrets.ErrKeyProviderNotImplemented))
	require.Contains(t, unwrapErr.Error(), "AWS KMS")
}

func TestNewKeyProviderFactory(t *testing.T) {
	local, err := secrets.NewKeyProvider("local", testMasterKey(t), "")
	require.NoError(t, err)
	require.Equal(t, "local", local.Name())

	kms, err := secrets.NewKeyProvider("kms", nil, "some-key-id")
	require.NoError(t, err)
	require.Equal(t, "kms", kms.Name())

	_, err = secrets.NewKeyProvider("azure-keyvault", nil, "")
	require.Error(t, err, "an unknown provider name must be rejected, not silently defaulted")
}

// A KMS-sealed round trip cannot succeed today (the provider is
// unimplemented) — this documents that Manager.Seal itself fails fast
// rather than pretending to encrypt.
func TestManagerSealFailsFastOverKMSProvider(t *testing.T) {
	kms := secrets.NewKMSKeyProvider("some-key-id")
	mgr, err := secrets.NewManager(kms)
	require.NoError(t, err)

	_, err = mgr.Seal(context.Background(), []byte("secret"))
	require.Error(t, err)
	require.True(t, errors.Is(err, secrets.ErrKeyProviderNotImplemented))
}
