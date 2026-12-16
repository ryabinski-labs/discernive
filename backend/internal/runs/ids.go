package runs

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
)

// runIDBytes backs generateRunID: 16 bytes (128 bits) of entropy makes a
// collision between two independently generated run ids astronomically
// unlikely — EnqueueRun's transactional, existence-conditioned write is the
// actual backstop, but this is why it is never expected to fire in
// practice.
const runIDBytes = 16

// generateRunID returns a fresh, URL-safe, unguessable run id. It is never
// itself a secret (it appears in URLs, logs and the SSE stream), so — like
// internal/auth's generateID — it uses hex, not base64.
func generateRunID() (string, error) {
	b := make([]byte, runIDBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("runs: generating run id: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// envelopeRunID builds the transport.Envelope.RunID value a caller must
// present to post events for runID. This mirrors internal/db's own
// PK/prefixRun convention for a Run's partition (see transport's golden
// vectors and its nonceKey collision-safety doc comment) — duplicated
// rather than imported from internal/db, since a wire-format naming
// convention and a DynamoDB partition-key scheme are two different
// concerns that happen to agree, not one the other should depend on.
func envelopeRunID(runID string) string {
	return "RUN#" + runID
}
