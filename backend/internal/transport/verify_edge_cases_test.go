package transport_test

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// --- Additional adversarial coverage written during QA review, on top of
// the worker's own suite. These target edge cases the acceptance criteria
// imply but that weren't independently exercised: a malformed/garbage
// X-Tp-Timestamp header, a header that disagrees with the envelope's own
// issued_at (a distinct tampering vector from mutating the payload or the
// signature), and race-free replay detection under real concurrent Verify
// calls against HMACHTTP (not just the underlying NonceStore in isolation).

// TestVerifyRejectsNonNumericTimestampHeader guards the header-parsing path:
// a X-Tp-Timestamp that isn't a base-10 integer at all must be rejected as
// an invalid signature, the same way a mismatched-but-numeric header is,
// rather than panicking or falling through to a different error.
func TestVerifyRejectsNonNumericTimestampHeader(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))
	env := testEnvelope()
	env.IssuedAt = refTime.Unix()

	sig, _, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	err = tr.Verify(context.Background(), env, sig, "not-a-number")
	require.ErrorIs(t, err, transport.ErrInvalidSignature)
	require.NotErrorIs(t, err, transport.ErrTimestampOutOfWindow)
	require.NotErrorIs(t, err, transport.ErrNonceReplayed)
}

// TestVerifyRejectsEmptyTimestampHeader is the same class of malformed
// input as above, isolated to the empty-string case, since that's the
// value a caller that forgot to set the header (rather than one that set it
// to a genuinely wrong value) would actually send.
func TestVerifyRejectsEmptyTimestampHeader(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))
	env := testEnvelope()
	env.IssuedAt = refTime.Unix()

	sig, _, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	err = tr.Verify(context.Background(), env, sig, "")
	require.ErrorIs(t, err, transport.ErrInvalidSignature)
}

// TestVerifyRejectsTimestampHeaderDisagreeingWithIssuedAt exercises a
// tampering vector distinct from every other test in this package: the
// X-Tp-Timestamp header is changed to a value that is still numeric and
// still within the ±300s clock-skew window, but no longer equal to the
// envelope's own issued_at. Per hmac_http.go's documented contract, the
// header must echo issued_at exactly; a caller who could desynchronize the
// two (e.g. a proxy that rewrites the header) must not be able to walk the
// clock-skew boundary independently of what was actually signed.
func TestVerifyRejectsTimestampHeaderDisagreeingWithIssuedAt(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))
	env := testEnvelope()
	env.IssuedAt = refTime.Unix()

	sig, ts, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	// Still within the ±300s window of "now" and still a valid int64, but
	// no longer what was actually signed.
	tamperedTS := "1700000001"
	require.NotEqual(t, ts, tamperedTS)

	err = tr.Verify(context.Background(), env, sig, tamperedTS)
	require.ErrorIs(t, err, transport.ErrInvalidSignature)
}

// TestVerifyConcurrentSameNonceOnlyOneSucceeds drives real concurrent
// Verify calls (not just the underlying NonceStore in isolation, which
// nonce_test.go already covers) against the exact same, validly signed
// envelope. Replay detection is the entire reason CheckAndRemember folds
// "check" and "record" into one atomic operation; this asserts that
// property actually holds through HMACHTTP.Verify end to end: out of N
// concurrent, identical requests, exactly one may succeed.
func TestVerifyConcurrentSameNonceOnlyOneSucceeds(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))
	env := testEnvelope()
	env.IssuedAt = refTime.Unix()

	sig, ts, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	const n = 50
	var successes int64
	var wg sync.WaitGroup
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func() {
			defer wg.Done()
			if err := tr.Verify(context.Background(), env, sig, ts); err == nil {
				atomic.AddInt64(&successes, 1)
			}
		}()
	}
	wg.Wait()

	require.EqualValues(t, 1, successes, "exactly one of %d concurrent, identical, validly-signed requests must be accepted", n)
}

// TestVerifyRejectsReplayWithDifferentEnvelopeSameRunIDAndNonce checks that
// replay detection is keyed on (RunID, Nonce) as documented — not on the
// envelope's full contents — so an attacker cannot dodge the replay
// sentinel by pairing a previously-used (RunID, Nonce) with a different
// payload and a freshly (and validly, if they had the secret) computed
// signature. Without the secret this can't produce a valid signature, but
// this test uses the same signer to isolate the replay check itself from
// the signature check: even a "genuinely" resigned envelope must still be
// rejected as a replay if it reuses (RunID, Nonce).
func TestVerifyRejectsReplayWithDifferentEnvelopeSameRunIDAndNonce(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))

	first := testEnvelope()
	sig1, ts1, err := tr.Sign(context.Background(), first)
	require.NoError(t, err)
	require.NoError(t, tr.Verify(context.Background(), first, sig1, ts1))

	second := testEnvelope()
	second.Payload = json.RawMessage(`{"type":"different.event"}`)
	// Same RunID and Nonce as `first`.
	require.Equal(t, first.RunID, second.RunID)
	require.Equal(t, first.Nonce, second.Nonce)

	sig2, ts2, err := tr.Sign(context.Background(), second)
	require.NoError(t, err)

	err = tr.Verify(context.Background(), second, sig2, ts2)
	require.ErrorIs(t, err, transport.ErrNonceReplayed)
}

// TestVerifyDoesNotFalsePositiveReplayWithEmptyRunIDOrNonce is a boundary
// case for nonceKey's length-prefixed encoding: an empty RunID or empty
// Nonce must still produce a key that's distinct from a non-empty
// counterpart's key (e.g. RunID="", Nonce="AX" must not collide with
// RunID="A", Nonce="X" the way a naive delimiter join might around an
// empty field).
func TestVerifyDoesNotFalsePositiveReplayWithEmptyRunIDOrNonce(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))

	first := transport.Envelope{
		Version:  transport.Version,
		RunID:    "",
		IssuedAt: refTime.Unix(),
		Nonce:    "AX",
		Payload:  json.RawMessage(`{"type":"a"}`),
	}
	second := transport.Envelope{
		Version:  transport.Version,
		RunID:    "A",
		IssuedAt: refTime.Unix(),
		Nonce:    "X",
		Payload:  json.RawMessage(`{"type":"b"}`),
	}

	sig1, ts1, err := tr.Sign(context.Background(), first)
	require.NoError(t, err)
	sig2, ts2, err := tr.Sign(context.Background(), second)
	require.NoError(t, err)

	require.NoError(t, tr.Verify(context.Background(), first, sig1, ts1))
	require.NoError(t, tr.Verify(context.Background(), second, sig2, ts2),
		"an empty RunID or Nonce field must not create a delimiter-free collision with a non-empty counterpart")
}
