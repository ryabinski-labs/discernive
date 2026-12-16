package runs

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
)

// A minimal but real PNG signature plus payload. What matters is that it is
// not valid UTF-8 — that is the property which makes it impossible to carry
// in a JSON string, and therefore the property every assertion here rests on.
var pngBytes = append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte{0xff, 0xfe, 0x00, 0x01, 0x02}...)

// capturedScreenshot builds a hand-off item the way runner/src/tools/browser.ts
// does: base64 on the wire, digest and size over the *decoded* bytes.
func capturedScreenshot(raw []byte) map[string]any {
	digest := sha256.Sum256(raw)
	hexDigest := hex.EncodeToString(digest[:])
	return map[string]any{
		"evidence_id":  hexDigest[:32],
		"kind":         "screenshot",
		"sha256":       hexDigest,
		"content_type": "image/png",
		"size_bytes":   len(raw),
		"captured_at":  "2026-08-11T00:00:00.000Z",
		"summary":      "Checkout with promo code applied — /checkout",
		"body":         base64.StdEncoding.EncodeToString(raw),
		"encoding":     "base64",
	}
}

// The bytes stored must be the image, not its transport encoding. Storing the
// base64 text under an image/png content type would produce an artifact that
// renders as nothing and whose digest disagrees with the one displayed.
func TestIngestResults_DecodesABinaryArtifactBeforeStoringIt(t *testing.T) {
	item := capturedScreenshot(pngBytes)
	svc, store, runID := ingestWithEvidence(t, []map[string]any{item})

	got, stored, err := svc.GetEvidence(testCtx(t), testTenantID, runID, item["evidence_id"].(string))
	require.NoError(t, err)

	require.Equal(t, pngBytes, stored, "the served bytes must be the decoded image")
	require.Equal(t, "screenshot", got.Kind)
	require.Equal(t, "image/png", got.ContentType)
	require.Equal(t, len(pngBytes), got.SizeBytes, "size describes the image, not its base64")

	// Recomputed over what was stored, exactly as for text. This is the
	// assertion that would fail if the digest were taken over the encoding:
	// both would be internally consistent, but only one matches the artifact
	// a reader can download and hash themselves.
	digest := sha256.Sum256(stored)
	require.Equal(t, hex.EncodeToString(digest[:]), got.SHA256)

	require.Equal(t, []string{artifacts.ObjectKey(testTenantID, runID, got.EvidenceID)}, store.Keys())
}

// An older runner sends no `encoding` at all. That must keep meaning utf8,
// or every hand-off predating binary evidence would start being rejected.
func TestIngestResults_TreatsAMissingEncodingAsText(t *testing.T) {
	item := capturedArtifact(`{"orders":[]}`)
	_, ok := item["encoding"]
	require.False(t, ok, "the text fixture must not declare an encoding, or this proves nothing")

	svc, _, runID := ingestWithEvidence(t, []map[string]any{item})
	_, stored, err := svc.GetEvidence(testCtx(t), testTenantID, runID, item["evidence_id"].(string))
	require.NoError(t, err)
	require.Equal(t, `{"orders":[]}`, string(stored))
}

// A body that claims base64 and is not gets refused rather than stored as its
// own literal text: the runner said these were image bytes, and an artifact
// containing the string "not-base64!!" under image/png is not a smaller
// screenshot, it is a broken one a finding will still cite.
func TestIngestResults_RefusesABinaryBodyThatDoesNotDecode(t *testing.T) {
	item := capturedScreenshot(pngBytes)
	item["body"] = "!!! not valid base64 !!!"

	svc, store, runID := ingestWithEvidence(t, []map[string]any{item})

	require.Empty(t, store.Keys(), "nothing may be stored")
	_, _, err := svc.GetEvidence(testCtx(t), testTenantID, runID, item["evidence_id"].(string))
	require.Error(t, err, "and no pointer may survive to promise it")
}

// The digest is recomputed over the decoded bytes, so swapping the image while
// keeping the claimed digest must fail — the same guarantee text artifacts
// already have, verified through the encoding path where it could regress
// silently.
func TestIngestResults_RefusesABinaryArtifactThatDoesNotHashToItsID(t *testing.T) {
	item := capturedScreenshot(pngBytes)
	item["body"] = base64.StdEncoding.EncodeToString([]byte{0x89, 'P', 'N', 'G', 0x00, 0xde, 0xad})

	svc, store, runID := ingestWithEvidence(t, []map[string]any{item})

	require.Empty(t, store.Keys())
	_, _, err := svc.GetEvidence(testCtx(t), testTenantID, runID, item["evidence_id"].(string))
	require.Error(t, err)
}

// The runner caps a screenshot at 1MB, but the runner is the party this check
// does not trust. Dropping an oversized artifact is the same degradation as a
// failed PUT: the run keeps its results and the artifact reads as not
// retrievable, rather than as a stored object nobody can serve.
func TestIngestResults_RefusesAnArtifactOverTheCeiling(t *testing.T) {
	huge := make([]byte, artifacts.MaxArtifactBytes+1)
	// Not all zeroes: a run of identical bytes compresses in ways that could
	// mask a size check applied to the wrong buffer.
	for i := range huge {
		huge[i] = byte(i % 251)
	}
	item := capturedScreenshot(huge)

	svc, store, runID := ingestWithEvidence(t, []map[string]any{item})

	require.Empty(t, store.Keys())
	_, _, err := svc.GetEvidence(testCtx(t), testTenantID, runID, item["evidence_id"].(string))
	require.Error(t, err)
}
