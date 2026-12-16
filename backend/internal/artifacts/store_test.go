package artifacts_test

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
)

// The key is the tenant-isolation boundary for stored objects, so its shape
// is a contract, not an implementation detail: tenant first, so a bucket
// policy or lifecycle rule can be written against the prefix.
func TestObjectKey_PlacesTheTenantFirst(t *testing.T) {
	key := artifacts.ObjectKey("tenant-a", "run-1", "abc123")
	require.Equal(t, "tenants/tenant-a/runs/run-1/evidence/abc123", key)
	require.True(t, strings.HasPrefix(key, "tenants/tenant-a/"))

	// Two tenants can hold identical bytes — the ids are content hashes —
	// and must still land in separate prefixes.
	require.NotEqual(t, key, artifacts.ObjectKey("tenant-b", "run-1", "abc123"))
}

func TestMemoryStore_RoundTripsBytes(t *testing.T) {
	store := artifacts.NewMemoryStore()
	ctx := context.Background()

	require.NoError(t, store.Put(ctx, "k", "application/json", []byte(`{"a":1}`)))
	body, contentType, err := store.Get(ctx, "k")
	require.NoError(t, err)
	require.Equal(t, `{"a":1}`, string(body))
	require.Equal(t, "application/json", contentType)
}

func TestMemoryStore_MissingKeyIsNotFound(t *testing.T) {
	_, _, err := artifacts.NewMemoryStore().Get(context.Background(), "nope")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// The ceiling is enforced at the store, not only at capture: an oversized
// object is refused rather than silently truncated, because a truncated
// artifact still looks like a complete one to whoever opens it.
func TestMemoryStore_RefusesAnOversizedArtifact(t *testing.T) {
	oversized := make([]byte, artifacts.MaxArtifactBytes+1)
	err := artifacts.NewMemoryStore().Put(context.Background(), "k", "text/plain", oversized)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// Keys is what lets the ingestion tests in internal/runs assert *where* an
// artifact landed rather than merely that something was stored, so it earns
// a test of its own — a Keys that quietly returned nothing would make those
// assertions vacuous.
func TestMemoryStore_KeysReportsEveryKeyWritten(t *testing.T) {
	store := artifacts.NewMemoryStore()
	ctx := context.Background()
	require.Empty(t, store.Keys())

	require.NoError(t, store.Put(ctx, artifacts.ObjectKey("tenant-a", "run-1", "aaa"), "text/plain", []byte("a")))
	require.NoError(t, store.Put(ctx, artifacts.ObjectKey("tenant-b", "run-1", "bbb"), "text/plain", []byte("b")))

	require.ElementsMatch(t, []string{
		"tenants/tenant-a/runs/run-1/evidence/aaa",
		"tenants/tenant-b/runs/run-1/evidence/bbb",
	}, store.Keys())

	// Content-addressed keys overwrite rather than accumulate: the same key
	// always names the same bytes.
	require.NoError(t, store.Put(ctx, artifacts.ObjectKey("tenant-a", "run-1", "aaa"), "text/plain", []byte("a")))
	require.Len(t, store.Keys(), 2)
}
