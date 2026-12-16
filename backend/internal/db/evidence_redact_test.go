package db

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// TestEvidence_PutEvidenceRedactsCaptionAgainstRealDynamoDB is acceptance
// criterion 2 ("a project's stored test credential does not appear in a
// persisted evidence record ... after passing through
// MustRedactBeforeWrite"), exercised against a real DynamoDB Local instance
// rather than a struct-and-json.Marshal stand-in: PutEvidence is the actual
// evidence writer named in docs/CONVENTIONS.md invariant 8, so this proves
// the credential is gone from what is genuinely persisted and read back,
// not merely from an in-memory value that never touched the store.
//
// Uses newTestClient, which skips (rather than fails) when DynamoDB Local
// isn't reachable — same as every other test in this package.
func TestEvidence_PutEvidenceRedactsCaptionAgainstRealDynamoDB(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	runID := fmtID("run", t)
	const testCredential = "sk_test_51EvidenceRedactCredAbc0000000000"

	require.NoError(t, c.PutEvidence(ctx, Evidence{
		RunID:       runID,
		EvidenceID:  "evid_caption_secret",
		Kind:        "log",
		S3Key:       "demo/run/evid_caption_secret.log",
		ContentType: "text/plain",
		CapturedAt:  "2026-08-01T00:00:00Z",
		Caption:     "response included Authorization header value " + testCredential + " in plaintext",
	}, testCredential))

	// Real read back from DynamoDB Local — not the value passed to
	// PutEvidence, and not a mock: whatever DynamoDB Local actually stored.
	got, err := c.GetEvidence(ctx, runID, "evid_caption_secret")
	require.NoError(t, err)
	require.NotContains(t, got.Caption, testCredential,
		"persisted evidence record's caption must not contain the stored test credential")
	require.Contains(t, got.Caption, "[redacted:known_secret]")

	list, err := c.ListEvidenceByRun(ctx, runID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.NotContains(t, list[0].Caption, testCredential,
		"persisted evidence record's caption must not contain the stored test credential when listed")
}

// TestEvidence_PutEvidenceWithoutKnownSecretsStillAppliesShapePatterns
// proves the redaction gate on PutEvidence isn't limited to the caller's
// explicit knownSecrets list: a caption containing a generically
// secret-shaped value (an AWS access key ID here) is still scrubbed even
// when PutEvidence is called with no knownSecrets at all, because
// MustRedactBeforeWrite always runs Redact's static shape patterns first.
func TestEvidence_PutEvidenceWithoutKnownSecretsStillAppliesShapePatterns(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	runID := fmtID("run", t)

	require.NoError(t, c.PutEvidence(ctx, Evidence{
		RunID:       runID,
		EvidenceID:  "evid_caption_shape",
		Kind:        "log",
		S3Key:       "demo/run/evid_caption_shape.log",
		ContentType: "text/plain",
		CapturedAt:  "2026-08-01T00:00:00Z",
		Caption:     "sandbox exec logged AKIAIOSFODNN7EXAMPLE while syncing",
	}))

	got, err := c.GetEvidence(ctx, runID, "evid_caption_shape")
	require.NoError(t, err)
	require.NotContains(t, got.Caption, "AKIAIOSFODNN7EXAMPLE")
	require.Contains(t, got.Caption, "[redacted:aws_access_key_id]")
}
