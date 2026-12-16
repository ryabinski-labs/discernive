package transport

import (
	"context"
	"fmt"
)

const implNameMTLS = "mtls"

// MTLS documents the production transport named in PRD §8.2's architecture
// diagram: "signed job / event ingest (mTLS)". In production, the control
// plane and the runner sidecar authenticate each other with mutual TLS
// client certificates; the channel itself is authenticated and encrypted, so
// envelope signing there is defense in depth rather than the sole guarantee
// hmac-http relies on.
//
// This type fixes the Transport interface's production shape today —
// callers build against Transport, not against HMACHTTP directly — without
// pretending a certificate-backed client/server pair exists yet. Every
// method returns ErrNotImplemented, naming "mtls" as the production channel,
// so a caller that reaches for this before it's built fails loudly at the
// call site instead of silently no-op'ing or falling back to an insecure
// path.
//
// Wiring the real implementation (certificate provisioning, rotation, and
// the client/server TLS config) is a later task; record its shape as an ADR
// when it lands, since it's a decision a later agent could reasonably
// revisit.
type MTLS struct{}

// NewMTLS returns the "mtls" Transport seam.
func NewMTLS() *MTLS { return &MTLS{} }

// Name implements Transport.
func (m *MTLS) Name() string { return implNameMTLS }

// Sign implements Transport. Always returns ErrNotImplemented.
func (m *MTLS) Sign(_ context.Context, _ Envelope) (signature string, timestamp string, err error) {
	return "", "", fmt.Errorf("%s transport: %w", implNameMTLS, ErrNotImplemented)
}

// Verify implements Transport. Always returns ErrNotImplemented.
func (m *MTLS) Verify(_ context.Context, _ Envelope, _ string, _ string) error {
	return fmt.Errorf("%s transport: %w", implNameMTLS, ErrNotImplemented)
}
