package transport

import "context"

// Transport is the seam through which envelopes are signed for outgoing
// traffic and verified on incoming traffic. Per docs/CONVENTIONS.md ("one
// interface per seam ... Mode A and the GitHub App are future
// implementations, not rewrites"), there are exactly two named
// implementations:
//
//   - "hmac-http" (New / HMACHTTP): signs with HMAC-SHA256 over plain HTTP.
//     Used locally, in CI, and anywhere an mTLS terminator isn't available.
//   - "mtls" (NewMTLS): the production channel described in PRD §8.2 ("signed
//     job / event ingest (mTLS)"). Documented here as a seam — see mtls.go —
//     so the production shape is fixed in the interface today even though the
//     certificate-backed implementation lands in a later task.
//
// Both implementations sign and verify the same Envelope, so a caller can
// swap one for the other (e.g. hmac-http in dev, mtls in prod) without any
// change on either side of the call.
type Transport interface {
	// Name identifies the implementation, e.g. for logging or metrics
	// labels: "hmac-http" or "mtls".
	Name() string

	// Sign produces the header values a sender attaches to the outgoing
	// envelope: the X-Tp-Signature and X-Tp-Timestamp header values,
	// respectively. It does not mutate env.
	Sign(ctx context.Context, env Envelope) (signature string, timestamp string, err error)

	// Verify checks an inbound envelope against the signature and timestamp
	// carried in its X-Tp-Signature / X-Tp-Timestamp headers. It returns nil
	// only if all of the following hold:
	//   - signature matches the envelope's canonical bytes (else
	//     ErrInvalidSignature)
	//   - the timestamp is within the allowed clock-skew window of now (else
	//     ErrTimestampOutOfWindow)
	//   - the envelope's nonce has not been seen before within the replay
	//     window (else ErrNonceReplayed)
	Verify(ctx context.Context, env Envelope, signature string, timestamp string) error
}

// Implementations names every Transport implementation that exists today.
// It exists so that count and naming are enforced by a test
// (TestExactlyTwoNamedImplementations in transport_test.go) rather than by
// convention alone — adding a third implementation, or renaming one of
// these, must be a deliberate edit here, not a side effect of adding a new
// type that happens to satisfy the interface.
var Implementations = []string{implNameHMACHTTP, implNameMTLS}

var (
	_ Transport = (*HMACHTTP)(nil)
	_ Transport = (*MTLS)(nil)
)
