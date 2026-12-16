package transport_test

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// goldenVector mirrors the on-disk shape documented in
// testdata/README.md — kept in sync deliberately, not shared with the
// generator command, so a drift between "what gentransportvectors writes"
// and "what this test reads" fails loudly instead of hiding behind a shared
// type.
type goldenVector struct {
	Description string             `json:"description"`
	Secret      string             `json:"secret"`
	Envelope    transport.Envelope `json:"envelope"`
	Signature   string             `json:"signature"`
	Timestamp   string             `json:"timestamp"`
}

// TestGoldenVectors asserts every fixture under testdata/ round-trips
// through the real HMACHTTP implementation: signing the vector's envelope
// with its secret reproduces the committed signature/timestamp byte for
// byte, and verifying that signature succeeds. This is what makes the
// vectors usable by another implementation (the runner's TypeScript client)
// as a conformance check, not just documentation.
func TestGoldenVectors(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "vector-*.json"))
	require.NoError(t, err)
	require.GreaterOrEqual(t, len(files), 3, "expected at least 3 golden vectors under testdata/")

	for _, path := range files {
		path := path
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path) //nolint:gosec // fixed test-fixture path under testdata/
			require.NoError(t, err)

			var vec goldenVector
			require.NoError(t, json.Unmarshal(raw, &vec))
			require.NotEmpty(t, vec.Description)

			secret, err := hex.DecodeString(vec.Secret)
			require.NoError(t, err, "secret must be valid hex")

			issuedAt := time.Unix(vec.Envelope.IssuedAt, 0)
			tr := transport.NewHMACHTTP(secret, transport.WithClock(func() time.Time { return issuedAt }))

			gotSig, gotTS, err := tr.Sign(context.Background(), vec.Envelope)
			require.NoError(t, err)
			require.Equal(t, vec.Signature, gotSig, "signature must reproduce byte-for-byte")
			require.Equal(t, vec.Timestamp, gotTS)

			require.NoError(t, tr.Verify(context.Background(), vec.Envelope, vec.Signature, vec.Timestamp))
		})
	}
}

// TestGoldenVectorsDetectMutation double-checks each vector is actually
// sensitive to tampering — a golden file that "verifies" regardless of its
// contents would be worthless as a conformance fixture.
func TestGoldenVectorsDetectMutation(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "vector-*.json"))
	require.NoError(t, err)
	require.NotEmpty(t, files)

	for _, path := range files {
		path := path
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path) //nolint:gosec // fixed test-fixture path under testdata/
			require.NoError(t, err)

			var vec goldenVector
			require.NoError(t, json.Unmarshal(raw, &vec))

			secret, err := hex.DecodeString(vec.Secret)
			require.NoError(t, err)

			issuedAt := time.Unix(vec.Envelope.IssuedAt, 0)
			tr := transport.NewHMACHTTP(secret, transport.WithClock(func() time.Time { return issuedAt }))

			tampered := vec.Envelope
			payload := append([]byte(nil), vec.Envelope.Payload...)
			payload[0] ^= 0xFF
			tampered.Payload = payload

			err = tr.Verify(context.Background(), tampered, vec.Signature, vec.Timestamp)
			require.ErrorIs(t, err, transport.ErrInvalidSignature)
		})
	}
}
