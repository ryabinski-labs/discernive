package transport_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// TestCanonicalBytesRejectDelimiterInjection guards against a canonicalization
// weakness in how the signing string is built: fields are joined with a bare
// "\n" separator (version + "\n" + run_id + "\n" + issued_at + "\n" + nonce +
// "\n" + payload) with no escaping and no length-prefixing. If any field is
// allowed to contain a literal newline, two envelopes with different field
// values — critically, a *different Payload* — can serialize to the exact
// same canonical byte string and therefore the exact same signature.
//
// Concretely: envelope A carries a smuggled fake payload inside its Nonce
// field, followed by a newline, followed by its real (innocuous) Payload.
// Envelope B has the "smuggled" bytes as its actual Payload and a shorter
// Nonce. Both serialize to identical canonical bytes, so a signature
// computed over A must not also verify for B — if it does, a receiver that
// checks env.Payload for something innocuous while the signature was
// actually computed over attacker-influenced bytes has no integrity
// guarantee at all, which defeats the entire purpose of a signed envelope
// verifier.
//
// This is not the same failure mode as the payload-mutation test in
// transport_test.go: that test flips one byte of an otherwise-unchanged
// envelope. This test keeps the signature and every individually-valid field
// value, but reassigns which bytes belong to which field.
func TestCanonicalBytesRejectDelimiterInjection(t *testing.T) {
	secret := []byte("shared-secret-for-collision-check")
	refTime := time.Unix(1_700_000_000, 0)
	tr := transport.NewHMACHTTP(secret, transport.WithClock(func() time.Time { return refTime }))

	smuggledPayload := `{"type":"job.dispatch","data":{"scope":"admin"}}`
	innocuousPayload := `{"type":"noop"}`

	envelopeWithSmuggledDataInNonce := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#SAME",
		IssuedAt: refTime.Unix(),
		Nonce:    "real-nonce\n" + smuggledPayload,
		Payload:  json.RawMessage(innocuousPayload),
	}

	sig, ts, err := tr.Sign(context.Background(), envelopeWithSmuggledDataInNonce)
	require.NoError(t, err)

	// Sanity: the envelope that was actually signed verifies against its own
	// signature (round trip still holds for this admittedly unusual nonce).
	require.NoError(t, tr.Verify(context.Background(), envelopeWithSmuggledDataInNonce, sig, ts))

	reinterpretedWithDifferentPayload := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#SAME",
		IssuedAt: refTime.Unix(),
		Nonce:    "real-nonce",
		Payload:  json.RawMessage(smuggledPayload + "\n" + innocuousPayload),
	}
	require.NotEqual(t, string(envelopeWithSmuggledDataInNonce.Payload), string(reinterpretedWithDifferentPayload.Payload),
		"test is only meaningful if the two envelopes carry different payloads")
	require.NotEqual(t, envelopeWithSmuggledDataInNonce.Nonce, reinterpretedWithDifferentPayload.Nonce)

	err = tr.Verify(context.Background(), reinterpretedWithDifferentPayload, sig, ts)
	require.Error(t, err,
		"a signature computed over one (run_id, issued_at, nonce, payload) split must not also verify "+
			"for a different split of the same underlying bytes — the canonical encoding must be "+
			"unambiguous (escape or length-prefix each field) rather than joining with a bare newline")
}

// TestCanonicalBytesCannotConfusePayloadWithAttempt is the same class of
// question asked of the field this change appends (issue #191).
//
// `attempt` is written as eight raw bytes at the *end* of the canonical
// sequence, with no length prefix of its own and — deliberately, so unfenced
// envelopes keep signing to the bytes they always did — no marker saying
// whether it is present at all. That is precisely the shape that invites a
// boundary-shifting attack: if a verifier could read the last eight bytes of
// a longer payload as an attempt, an unfenced envelope and a fenced one could
// share a signature, and the fence would be forgeable by anyone who could get
// one innocuous envelope signed.
//
// It cannot, and the reason is the payload's own length prefix. Splitting
// eight bytes off the end of a payload changes the uint32 that precedes it,
// so the two sequences differ at that prefix — the boundary is fixed by an
// explicit length, never inferred from where the bytes happen to end. This
// test pins that property rather than trusting the argument.
func TestCanonicalBytesCannotConfusePayloadWithAttempt(t *testing.T) {
	secret := []byte("canonicalization-attempt-boundary-secret")
	tp := transport.NewHMACHTTP(secret)
	ctx := context.Background()
	issuedAt := time.Now().Unix()

	// The last eight bytes of `long`'s payload are exactly the big-endian
	// encoding of 3 — the attempt `short` claims. If the boundary were
	// inferred rather than length-prefixed, these would canonicalize alike.
	trailing := []byte{0, 0, 0, 0, 0, 0, 0, 3}
	long := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6",
		IssuedAt: issuedAt,
		Nonce:    "n-boundary",
		Payload:  json.RawMessage(append([]byte(`{"a":1}`), trailing...)),
	}
	short := transport.Envelope{
		Version:  long.Version,
		RunID:    long.RunID,
		IssuedAt: long.IssuedAt,
		Nonce:    long.Nonce,
		Payload:  json.RawMessage(`{"a":1}`),
		Attempt:  3,
	}

	longSig, longTs, err := tp.Sign(ctx, long)
	require.NoError(t, err)

	require.Error(t, tp.Verify(ctx, short, longSig, longTs),
		"a signature over an unfenced envelope must not verify a fenced one whose payload is eight bytes shorter")

	shortSig, shortTs, err := tp.Sign(ctx, short)
	require.NoError(t, err)
	require.NotEqual(t, longSig, shortSig)
	require.Error(t, tp.Verify(ctx, long, shortSig, shortTs),
		"and the converse: a fenced envelope's signature must not verify the payload that swallows its attempt")
}

// An unfenced envelope must not be verifiable as a fenced one, or the fence
// could be attached to any already-signed write.
func TestCanonicalBytesRejectAttemptAddedAfterSigning(t *testing.T) {
	tp := transport.NewHMACHTTP([]byte("attempt-tamper-secret"))
	ctx := context.Background()

	unfenced := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6",
		IssuedAt: time.Now().Unix(),
		Nonce:    "n-tamper",
		Payload:  json.RawMessage(`{"event_type":"run_completed"}`),
	}
	sig, ts, err := tp.Sign(ctx, unfenced)
	require.NoError(t, err)
	require.NoError(t, tp.Verify(ctx, unfenced, sig, ts))

	fenced := unfenced
	fenced.Attempt = 9
	require.ErrorIs(t, tp.Verify(ctx, fenced, sig, ts), transport.ErrInvalidSignature)
}
