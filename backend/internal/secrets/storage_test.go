package secrets_test

import (
	"bytes"
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// TestMarshalBinaryUnmarshalSealedRoundTrip covers the storage path
// backend/internal/db needs: seal a credential, serialize it for storage,
// reconstruct it from those bytes, and decrypt — the plaintext must survive
// the round trip unchanged.
func TestMarshalBinaryUnmarshalSealedRoundTrip(t *testing.T) {
	mgr := newTestManager(t)
	ctx := context.Background()
	plaintext := []byte(`{"API_TOKEN":"sk_test_abc123"}`)

	sealed, err := mgr.Seal(ctx, plaintext)
	require.NoError(t, err)

	stored, err := sealed.MarshalBinary()
	require.NoError(t, err)
	require.NotEmpty(t, stored)

	// Defense in depth: the stored bytes must never contain the plaintext
	// verbatim — they are supposed to be the encrypted envelope, not a
	// wrapper around the original value.
	require.False(t, bytes.Contains(stored, plaintext), "stored bytes must not contain plaintext")

	restored, err := secrets.UnmarshalSealed(stored)
	require.NoError(t, err)

	got, err := mgr.DecryptForRunDispatch(ctx, restored)
	require.NoError(t, err)
	require.Equal(t, plaintext, got)
}

// TestMarshalBinaryRejectsEmptySealed: a zero-value Sealed (no credential
// was ever set) has nothing to store — MarshalBinary must fail loudly
// rather than emit a value UnmarshalSealed / DecryptForRunDispatch might
// later mistake for a real one.
func TestMarshalBinaryRejectsEmptySealed(t *testing.T) {
	var s secrets.Sealed
	_, err := s.MarshalBinary()
	require.Error(t, err)
}

func TestUnmarshalSealedRejectsEmptyAndBadVersion(t *testing.T) {
	_, err := secrets.UnmarshalSealed(nil)
	require.Error(t, err)

	_, err = secrets.UnmarshalSealed([]byte{99, 0, 0, 0, 0})
	require.Error(t, err, "an unrecognized storage format version must not be silently parsed")
}

// TestMarshalBinaryTwiceProducesDifferentBytes mirrors
// TestSealTwiceProducesDifferentCiphertextBothDecryptCorrectly at the
// storage layer: two seals of the same plaintext must not collapse into
// identical stored bytes either.
func TestMarshalBinaryTwiceProducesDifferentBytes(t *testing.T) {
	mgr := newTestManager(t)
	ctx := context.Background()
	plaintext := []byte("same-value")

	sealedA, err := mgr.Seal(ctx, plaintext)
	require.NoError(t, err)
	sealedB, err := mgr.Seal(ctx, plaintext)
	require.NoError(t, err)

	storedA, err := sealedA.MarshalBinary()
	require.NoError(t, err)
	storedB, err := sealedB.MarshalBinary()
	require.NoError(t, err)

	require.NotEqual(t, storedA, storedB)
}
