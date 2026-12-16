package transport

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"time"
)

const (
	// DefaultClockSkew is the ± window an envelope's issued_at must fall
	// within, relative to the verifier's clock, for Verify to accept it.
	DefaultClockSkew = 300 * time.Second

	// DefaultNonceWindow is how long a nonce is remembered for replay
	// detection. It matches DefaultClockSkew: an envelope can never verify
	// once its timestamp has aged out of the skew window anyway, so
	// remembering nonces any longer buys nothing.
	DefaultNonceWindow = DefaultClockSkew

	implNameHMACHTTP = "hmac-http"
)

// HMACHTTP is the "hmac-http" Transport: it signs the envelope's canonical
// bytes with HMAC-SHA256 under a shared secret, and carries the hex-encoded
// signature plus the envelope's issued_at in the X-Tp-Signature /
// X-Tp-Timestamp headers. It is used wherever an mTLS terminator isn't
// available — local dev, CI, tests — and is the implementation the golden
// vectors under testdata/ were generated with.
type HMACHTTP struct {
	secret      []byte
	nonces      NonceStore
	clockSkew   time.Duration
	nonceWindow time.Duration
	now         func() time.Time
}

// HMACHTTPOption configures an HMACHTTP transport beyond its required
// secret.
type HMACHTTPOption func(*HMACHTTP)

// WithNonceStore overrides the default in-memory NonceStore, e.g. with a
// shared Steada/Redis-backed store for a multi-instance deployment.
func WithNonceStore(store NonceStore) HMACHTTPOption {
	return func(h *HMACHTTP) { h.nonces = store }
}

// WithClockSkew overrides the default ±300s timestamp window.
func WithClockSkew(d time.Duration) HMACHTTPOption {
	return func(h *HMACHTTP) { h.clockSkew = d }
}

// WithNonceWindow overrides how long a nonce is remembered for replay
// detection. Defaults to the clock skew window.
func WithNonceWindow(d time.Duration) HMACHTTPOption {
	return func(h *HMACHTTP) { h.nonceWindow = d }
}

// WithClock overrides the notion of "now" used for the timestamp check.
// Tests use this to exercise the ±300s boundary deterministically instead of
// racing the real clock.
func WithClock(now func() time.Time) HMACHTTPOption {
	return func(h *HMACHTTP) { h.now = now }
}

// NewHMACHTTP returns the "hmac-http" Transport implementation, signing and
// verifying with the given shared secret. secret must be kept confidential
// between the control plane and the runner sidecar; it is never logged and
// must be scrubbed by internal/redact if it ever ends up in a string that
// could be.
func NewHMACHTTP(secret []byte, opts ...HMACHTTPOption) *HMACHTTP {
	h := &HMACHTTP{
		secret:      secret,
		nonces:      NewMemoryNonceStore(),
		clockSkew:   DefaultClockSkew,
		nonceWindow: DefaultNonceWindow,
		now:         time.Now,
	}
	for _, opt := range opts {
		opt(h)
	}
	return h
}

// Name implements Transport.
func (h *HMACHTTP) Name() string { return implNameHMACHTTP }

// Sign implements Transport.
func (h *HMACHTTP) Sign(_ context.Context, env Envelope) (signature string, timestamp string, err error) {
	return h.sign(env), formatInt64(env.IssuedAt), nil
}

func (h *HMACHTTP) sign(env Envelope) string {
	mac := hmac.New(sha256.New, h.secret)
	mac.Write(canonicalSigningBytes(env))
	return hex.EncodeToString(mac.Sum(nil))
}

// Verify implements Transport. It checks, in order: that the X-Tp-Timestamp
// header agrees with the envelope's own issued_at, that issued_at is within
// the allowed clock-skew window of now, that the signature matches the
// envelope's canonical bytes, and finally that the envelope's nonce has not
// been seen before within the replay window. Each failure mode returns a
// distinct sentinel (see ErrInvalidSignature, ErrTimestampOutOfWindow,
// ErrNonceReplayed) so a caller can tell "forged" apart from "late" apart
// from "replayed".
func (h *HMACHTTP) Verify(ctx context.Context, env Envelope, signature string, timestamp string) error {
	ts, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil || ts != env.IssuedAt {
		// The header must echo the envelope's own issued_at exactly. A
		// mismatch here is indistinguishable, from the verifier's point of
		// view, from a forged signature: either the header was tampered
		// with in isolation (which the signature, computed over issued_at,
		// would also reject) or the caller built the request incorrectly.
		// Surface the same error rather than invent a third failure mode
		// for what is the same class of problem at the boundary.
		return ErrInvalidSignature
	}

	now := h.now().Unix()
	delta := now - ts
	if delta > int64(h.clockSkew.Seconds()) || delta < -int64(h.clockSkew.Seconds()) {
		return ErrTimestampOutOfWindow
	}

	expected := h.sign(env)
	if !hmac.Equal([]byte(expected), []byte(signature)) {
		return ErrInvalidSignature
	}

	seen, err := h.nonces.CheckAndRemember(ctx, nonceKey(env), h.nonceWindow)
	if err != nil {
		return fmt.Errorf("checking nonce replay: %w", err)
	}
	if seen {
		return ErrNonceReplayed
	}
	return nil
}

// nonceKey builds the NonceStore key that scopes replay detection to a
// single (RunID, Nonce) pair. It must not join the two fields with a bare
// delimiter (e.g. RunID+"#"+Nonce): this system's own RunIDs are
// "RUN#<ulid>" (see Envelope.RunID's doc comment and every golden vector
// under testdata/), so a bare "#" join lets two different, individually
// valid (RunID, Nonce) pairs from two different runs produce the identical
// key string — e.g. RunID="RUN#A", Nonce="X" and RunID="RUN", Nonce="A#X"
// both join to "RUN#A#X". That would make Verify reject a genuinely
// first-seen envelope from one run as a replay purely because of a
// different run's traffic, contradicting the very guarantee RunID scoping
// exists to provide. Length-prefixing each field the same way
// canonicalSigningBytes does removes the ambiguity: the key depends only on
// each field's explicit byte length, never on where a delimiter character
// happens to appear inside it.
func nonceKey(env Envelope) string {
	buf := appendLengthPrefixed(nil, []byte(env.RunID))
	buf = appendLengthPrefixed(buf, []byte(env.Nonce))
	return hex.EncodeToString(buf)
}
