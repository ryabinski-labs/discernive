package projects

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
)

// projectIDBytes: 16 bytes (128 bits) of entropy, matching
// internal/runs.generateRunID — collision odds are astronomically low, and
// db.PutProject's write is idempotent-by-id (a genuine collision would
// silently overwrite, but is never expected to occur in practice).
const projectIDBytes = 16

// generateProjectID returns a fresh, URL-safe, unguessable project id. It
// is never itself a secret (it appears in URLs and API responses), so —
// like internal/runs.generateRunID — it uses hex, not base64.
func generateProjectID() (string, error) {
	b := make([]byte, projectIDBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("projects: generating project id: %w", err)
	}
	return "proj_" + hex.EncodeToString(b), nil
}
