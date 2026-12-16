package secrets_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

func testMasterKey(t *testing.T) []byte {
	t.Helper()
	// Fixed, obviously-fake 32-byte key — this is a test fixture, not a
	// credential; nothing this key wraps is ever persisted outside this
	// process.
	return []byte("test-master-key-32-bytes-long!!!")
}

func newTestManager(t *testing.T) *secrets.Manager {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider(testMasterKey(t))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(provider)
	require.NoError(t, err)
	return mgr
}

// AC1: two encryptions of the same plaintext produce different ciphertexts
// and both decrypt correctly.
func TestSealTwiceProducesDifferentCiphertextBothDecryptCorrectly(t *testing.T) {
	mgr := newTestManager(t)
	ctx := context.Background()
	plaintext := []byte("sk_test_super_secret_value_12345")

	sealedA, err := mgr.Seal(ctx, plaintext)
	require.NoError(t, err)
	sealedB, err := mgr.Seal(ctx, plaintext)
	require.NoError(t, err)

	// Different Sealed values: prove it via their serialized-for-comparison
	// form, since Sealed has no exported fields. json.Marshal itself always
	// errors (by design — see TestSealedRefusesJSONMarshal), so compare via
	// %#v instead, which reflection-prints unexported fields too.
	require.NotEqual(t, fmt.Sprintf("%#v", sealedA), fmt.Sprintf("%#v", sealedB), "two seals of the same plaintext must not be identical")

	gotA, err := mgr.DecryptForRunDispatch(ctx, sealedA)
	require.NoError(t, err)
	require.Equal(t, plaintext, gotA)

	gotB, err := mgr.DecryptForRunDispatch(ctx, sealedB)
	require.NoError(t, err)
	require.Equal(t, plaintext, gotB)
}

func TestSealEmptyAndNonASCIIPlaintext(t *testing.T) {
	mgr := newTestManager(t)
	ctx := context.Background()

	for _, plaintext := range [][]byte{
		[]byte(""),
		[]byte("simple"),
		[]byte("unicode: \xE2\x9C\x93 \xF0\x9F\x94\x92"),
		make([]byte, 4096), // large
	} {
		sealed, err := mgr.Seal(ctx, plaintext)
		require.NoError(t, err)
		got, err := mgr.DecryptForRunDispatch(ctx, sealed)
		require.NoError(t, err)
		// bytes.Equal (via require.True) rather than require.Equal: the
		// empty-plaintext case round-trips to a nil slice, not an
		// empty-but-non-nil one, which is a correct and immaterial AEAD
		// implementation detail, not a defect.
		require.True(t, bytes.Equal(plaintext, got), "plaintext %q round-tripped to %q", plaintext, got)
	}
}

func TestDecryptForRunDispatchRejectsEmptySealed(t *testing.T) {
	mgr := newTestManager(t)
	_, err := mgr.DecryptForRunDispatch(context.Background(), &secrets.Sealed{})
	require.Error(t, err)
}

func TestDecryptForRunDispatchRejectsWrongProviderKey(t *testing.T) {
	ctx := context.Background()
	providerA, err := secrets.NewLocalKeyProvider([]byte("key-a-32-bytes-aaaaaaaaaaaaaaaaa"))
	require.NoError(t, err)
	providerB, err := secrets.NewLocalKeyProvider([]byte("key-b-32-bytes-bbbbbbbbbbbbbbbbb"))
	require.NoError(t, err)

	mgrA, err := secrets.NewManager(providerA)
	require.NoError(t, err)
	mgrB, err := secrets.NewManager(providerB)
	require.NoError(t, err)

	sealed, err := mgrA.Seal(ctx, []byte("secret"))
	require.NoError(t, err)

	_, err = mgrB.DecryptForRunDispatch(ctx, sealed)
	require.Error(t, err, "a different master key must not be able to unwrap another provider instance's data key")
}

func TestNewManagerRejectsNilProvider(t *testing.T) {
	_, err := secrets.NewManager(nil)
	require.Error(t, err)
}

func TestNewLocalKeyProviderRejectsWrongKeyLength(t *testing.T) {
	_, err := secrets.NewLocalKeyProvider([]byte("too-short"))
	require.Error(t, err)
}

// AC3 (partial — the plaintext half): a Sealed value refuses to be
// JSON-marshaled at all, so it structurally cannot leak plaintext or
// ciphertext through an accidental json.Marshal call on a struct that
// embeds it.
func TestSealedRefusesJSONMarshal(t *testing.T) {
	mgr := newTestManager(t)
	sealed, err := mgr.Seal(context.Background(), []byte("secret-value"))
	require.NoError(t, err)

	_, err = json.Marshal(sealed)
	require.Error(t, err)
	var merr *json.MarshalerError
	require.ErrorAs(t, err, &merr)
	require.ErrorIs(t, merr.Err, secrets.ErrSealedNotSerializable)

	type wrapper struct {
		Credential *secrets.Sealed `json:"credential"`
	}
	_, err = json.Marshal(wrapper{Credential: sealed})
	require.Error(t, err, "embedding a Sealed value in a response struct must fail to marshal, not silently succeed")
}
