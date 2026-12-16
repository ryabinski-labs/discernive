package transport_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// TestVerifyDoesNotFalsePositiveReplayAcrossDifferentRuns guards against a
// second instance of the exact delimiter-ambiguity bug class that
// canonicalization_security_test.go already regression-tests for the signed
// bytes themselves: HMACHTTP.Verify's replay check keys the NonceStore with
// a bare "#"-joined string, env.RunID+"#"+env.Nonce (see hmac_http.go). That
// join is just as ambiguous as the old "\n"-joined signing string was — two
// different (RunID, Nonce) pairs can produce the identical key string
// whenever one field's content can shift the "#" boundary.
//
// This is not hypothetical for this system: RunID's own documented format
// is "RUN#<ulid>" (see testEnvelope in transport_test.go and every vector
// under testdata/), i.e. production RunIDs already contain a literal "#".
// Two genuinely distinct, independently and correctly signed envelopes for
// different runs can therefore collide on the same NonceStore key and the
// second (a legitimate, never-before-seen envelope) is wrongly rejected as
// ErrNonceReplayed — even though its signature is valid and its nonce, for
// its own run, has never been seen. That directly contradicts the
// guarantee documented on Envelope.RunID: "a signature valid for one run's
// traffic must never verify against another run's channel" — here it does
// worse than verify against the wrong channel, it blocks the right one.
func TestVerifyDoesNotFalsePositiveReplayAcrossDifferentRuns(t *testing.T) {
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP([]byte("collision-regression-secret"),
		transport.WithClock(func() time.Time { return refTime }))

	// RunID contains the literal "#" this system's RunIDs always carry
	// (RUN#<ulid>), with a Nonce that on its own is unremarkable.
	first := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#A",
		IssuedAt: refTime.Unix(),
		Nonce:    "X",
		Payload:  json.RawMessage(`{"type":"run.started"}`),
	}
	// A different run, with a different nonce, whose RunID+"#"+Nonce join
	// happens to reproduce the exact same key string as `first` above
	// ("RUN#A#X" either way) purely because of where the "#" falls.
	second := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN",
		IssuedAt: refTime.Unix(),
		Nonce:    "A#X",
		Payload:  json.RawMessage(`{"type":"job.dispatch"}`),
	}
	require.NotEqual(t, first.RunID, second.RunID)
	require.NotEqual(t, first.Nonce, second.Nonce,
		"test is only meaningful if the two envelopes carry different nonces")

	sig1, ts1, err := tr.Sign(context.Background(), first)
	require.NoError(t, err)
	sig2, ts2, err := tr.Sign(context.Background(), second)
	require.NoError(t, err)

	require.NoError(t, tr.Verify(context.Background(), first, sig1, ts1),
		"the first (correctly signed, first-seen) envelope must verify")

	err = tr.Verify(context.Background(), second, sig2, ts2)
	require.NoError(t, err,
		"a second envelope from a genuinely different run, with its own "+
			"never-before-seen nonce and a valid signature over its own "+
			"canonical bytes, must not be rejected as a nonce replay just "+
			"because RunID+\"#\"+Nonce happens to collide as a string with a "+
			"different envelope's key — the NonceStore key must be built the "+
			"same unambiguous (length-prefixed, or equivalent) way "+
			"canonicalSigningBytes now is, not with a bare delimiter join")
}
