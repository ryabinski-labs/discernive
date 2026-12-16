package transport_test

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

func TestMemoryNonceStoreFirstSeenIsFalse(t *testing.T) {
	store := transport.NewMemoryNonceStore()

	seen, err := store.CheckAndRemember(context.Background(), "n-1", time.Minute)
	require.NoError(t, err)
	require.False(t, seen)
}

func TestMemoryNonceStoreSecondCallWithinWindowIsSeen(t *testing.T) {
	store := transport.NewMemoryNonceStore()
	ctx := context.Background()

	_, err := store.CheckAndRemember(ctx, "n-1", time.Minute)
	require.NoError(t, err)

	seen, err := store.CheckAndRemember(ctx, "n-1", time.Minute)
	require.NoError(t, err)
	require.True(t, seen)
}

func TestMemoryNonceStoreDifferentKeysAreIndependent(t *testing.T) {
	store := transport.NewMemoryNonceStore()
	ctx := context.Background()

	_, err := store.CheckAndRemember(ctx, "n-1", time.Minute)
	require.NoError(t, err)

	seen, err := store.CheckAndRemember(ctx, "n-2", time.Minute)
	require.NoError(t, err)
	require.False(t, seen, "a different nonce key must not be treated as seen")
}

func TestMemoryNonceStoreExpiresOutsideWindow(t *testing.T) {
	store := transport.NewMemoryNonceStore()
	ctx := context.Background()

	_, err := store.CheckAndRemember(ctx, "n-1", 10*time.Millisecond)
	require.NoError(t, err)

	time.Sleep(30 * time.Millisecond)

	seen, err := store.CheckAndRemember(ctx, "n-1", 10*time.Millisecond)
	require.NoError(t, err)
	require.False(t, seen, "a nonce older than the window must not read as seen")
}

// TestMemoryNonceStoreConcurrentAccess exercises CheckAndRemember from many
// goroutines at once. Run with -race: the point of this test is to catch a
// data race in the map access, not to assert a particular interleaving.
func TestMemoryNonceStoreConcurrentAccess(t *testing.T) {
	store := transport.NewMemoryNonceStore()
	ctx := context.Background()

	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			key := fmt.Sprintf("n-%d", i%10)
			_, err := store.CheckAndRemember(ctx, key, time.Minute)
			require.NoError(t, err)
		}()
	}
	wg.Wait()
}
