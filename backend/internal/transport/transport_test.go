package transport_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

func testEnvelope() transport.Envelope {
	return transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#01TESTRUN000000000000000",
		IssuedAt: 1_700_000_000,
		Nonce:    "n-test-0001",
		Payload:  json.RawMessage(`{"type":"test.event","data":{"ok":true}}`),
	}
}

func fixedSecret() []byte {
	return []byte("unit-test-shared-secret-do-not-use-in-prod")
}

// --- Acceptance criterion 1: sign/verify round-trips; a single-byte payload
// mutation fails verification. ---

func TestSignVerifyRoundTrips(t *testing.T) {
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time {
		return time.Unix(1_700_000_000, 0)
	}))
	env := testEnvelope()

	sig, ts, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)
	require.NotEmpty(t, sig)
	require.Equal(t, "1700000000", ts)

	err = tr.Verify(context.Background(), env, sig, ts)
	require.NoError(t, err)
}

func TestVerifyFailsOnSingleBytePayloadMutation(t *testing.T) {
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time {
		return time.Unix(1_700_000_000, 0)
	}))
	env := testEnvelope()

	sig, ts, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	mutated := env
	mutatedPayload := append([]byte(nil), env.Payload...)
	// Flip one byte (the boolean value) so the JSON stays syntactically
	// plausible but the bytes differ from what was signed.
	mutatedPayload[len(mutatedPayload)-6] = 'f' // "ok":t -> "ok":f (still invalid JSON is fine; we only sign bytes)
	mutated.Payload = mutatedPayload

	err = tr.Verify(context.Background(), mutated, sig, ts)
	require.ErrorIs(t, err, transport.ErrInvalidSignature)
}

func TestVerifyFailsOnMutatedSignature(t *testing.T) {
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time {
		return time.Unix(1_700_000_000, 0)
	}))
	env := testEnvelope()

	sig, ts, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	mutatedSig := []byte(sig)
	mutatedSig[0] ^= 1
	if mutatedSig[0] == sig[0] {
		mutatedSig[0]++
	}

	err = tr.Verify(context.Background(), env, string(mutatedSig), ts)
	require.ErrorIs(t, err, transport.ErrInvalidSignature)
}

func TestVerifyFailsWithWrongSecret(t *testing.T) {
	env := testEnvelope()
	signer := transport.NewHMACHTTP(fixedSecret())
	sig, ts, err := signer.Sign(context.Background(), env)
	require.NoError(t, err)

	verifier := transport.NewHMACHTTP([]byte("a-completely-different-secret"), transport.WithClock(func() time.Time {
		return time.Unix(1_700_000_000, 0)
	}))
	err = verifier.Verify(context.Background(), env, sig, ts)
	require.ErrorIs(t, err, transport.ErrInvalidSignature)
}

// --- Acceptance criterion 2: a timestamp outside ±300s is rejected with a
// distinct error; a replayed nonce within the window is rejected with a
// distinct error. ---

func TestVerifyRejectsTimestampOutsideWindow(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)

	cases := []struct {
		name    string
		skew    time.Duration
		wantErr error
	}{
		{"301s in the past is rejected", -301 * time.Second, transport.ErrTimestampOutOfWindow},
		{"301s in the future is rejected", 301 * time.Second, transport.ErrTimestampOutOfWindow},
		{"299s in the past is accepted", -299 * time.Second, nil},
		{"exactly 300s in the past is accepted (inclusive boundary)", -300 * time.Second, nil},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := testEnvelope()
			env.IssuedAt = refTime.Add(tc.skew).Unix()

			tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))
			sig, ts, err := tr.Sign(context.Background(), env)
			require.NoError(t, err)

			err = tr.Verify(context.Background(), env, sig, ts)
			if tc.wantErr == nil {
				require.NoError(t, err)
			} else {
				require.ErrorIs(t, err, tc.wantErr)
			}
		})
	}
}

func TestVerifyRejectsReplayedNonceWithinWindow(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))
	env := testEnvelope()

	sig, ts, err := tr.Sign(context.Background(), env)
	require.NoError(t, err)

	// First verification succeeds and remembers the nonce.
	require.NoError(t, tr.Verify(context.Background(), env, sig, ts))

	// The exact same envelope, signature and timestamp replayed again must
	// fail — even though signature and timestamp are each still valid on
	// their own — with a distinct error from ErrInvalidSignature /
	// ErrTimestampOutOfWindow.
	err = tr.Verify(context.Background(), env, sig, ts)
	require.ErrorIs(t, err, transport.ErrNonceReplayed)
	require.NotErrorIs(t, err, transport.ErrInvalidSignature)
	require.NotErrorIs(t, err, transport.ErrTimestampOutOfWindow)
}

func TestVerifyAllowsDifferentNoncesFromSameRun(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(fixedSecret(), transport.WithClock(func() time.Time { return refTime }))

	first := testEnvelope()
	first.Nonce = "n-first"
	sig1, ts1, err := tr.Sign(context.Background(), first)
	require.NoError(t, err)
	require.NoError(t, tr.Verify(context.Background(), first, sig1, ts1))

	second := testEnvelope()
	second.Nonce = "n-second"
	sig2, ts2, err := tr.Sign(context.Background(), second)
	require.NoError(t, err)
	require.NoError(t, tr.Verify(context.Background(), second, sig2, ts2))
}

func TestSentinelErrorsAreDistinct(t *testing.T) {
	sentinels := []error{
		transport.ErrInvalidSignature,
		transport.ErrTimestampOutOfWindow,
		transport.ErrNonceReplayed,
		transport.ErrNotImplemented,
	}
	for i, a := range sentinels {
		for j, b := range sentinels {
			if i == j {
				continue
			}
			require.False(t, errors.Is(a, b), "sentinel %d must not match sentinel %d", i, j)
		}
	}
}

// --- Acceptance criterion 4: the Transport interface has exactly two named
// implementations; mtls returns NotImplemented naming the production
// channel. ---

func TestExactlyTwoNamedImplementations(t *testing.T) {
	require.Len(t, transport.Implementations, 2)
	require.ElementsMatch(t, []string{"hmac-http", "mtls"}, transport.Implementations)

	hmacHTTP := transport.NewHMACHTTP(fixedSecret())
	require.Equal(t, "hmac-http", hmacHTTP.Name())
	require.Contains(t, transport.Implementations, hmacHTTP.Name())

	mtls := transport.NewMTLS()
	require.Equal(t, "mtls", mtls.Name())
	require.Contains(t, transport.Implementations, mtls.Name())
}

func TestMTLSReturnsNotImplementedNamingTheChannel(t *testing.T) {
	mtls := transport.NewMTLS()
	env := testEnvelope()

	_, _, err := mtls.Sign(context.Background(), env)
	require.ErrorIs(t, err, transport.ErrNotImplemented)
	require.ErrorContains(t, err, "mtls")

	err = mtls.Verify(context.Background(), env, "sig", "1700000000")
	require.ErrorIs(t, err, transport.ErrNotImplemented)
	require.ErrorContains(t, err, "mtls")
}

// A Transport is assignable through the interface, not just the concrete
// type — this is what call sites actually build against.
func TestBothImplementationsSatisfyTheInterface(t *testing.T) {
	var impls []transport.Transport
	impls = append(impls, transport.NewHMACHTTP(fixedSecret()))
	impls = append(impls, transport.NewMTLS())
	require.Len(t, impls, 2)
}

// --- End-to-end over a real net/http request/response, exercising the
// X-Tp-Signature / X-Tp-Timestamp headers as they'd actually be carried. ---

func TestEndToEndOverHTTPHeaders(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	secret := fixedSecret()
	env := testEnvelope()
	env.IssuedAt = refTime.Unix()

	signer := transport.NewHMACHTTP(secret)
	sig, ts, err := signer.Sign(context.Background(), env)
	require.NoError(t, err)

	body, err := json.Marshal(env)
	require.NoError(t, err)

	req := httptest.NewRequest(http.MethodPost, "/internal/runs/RUN123/events", nil)
	req.Body = http.NoBody
	transport.SetHeaders(req.Header, sig, ts)
	require.Equal(t, sig, req.Header.Get("X-Tp-Signature"))
	require.Equal(t, ts, req.Header.Get("X-Tp-Timestamp"))

	var received transport.Envelope
	require.NoError(t, json.Unmarshal(body, &received))

	gotSig, gotTS := transport.HeadersFrom(req.Header)
	verifier := transport.NewHMACHTTP(secret, transport.WithClock(func() time.Time { return refTime }))
	require.NoError(t, verifier.Verify(context.Background(), received, gotSig, gotTS))
}
