package transport

import (
	"context"
	"sync"
	"time"
)

// NonceStore records nonces that have already been verified, so that a
// replayed envelope (same run, same nonce, resubmitted before it would
// otherwise expire) is rejected even though its signature and timestamp are
// both still individually valid. Implementations must be safe for
// concurrent use.
//
// This is the seam a multi-instance deployment swaps: MemoryNonceStore below
// is correct for a single process (tests, local dev, one control-plane
// instance) but is not shared across instances. A production deployment with
// more than one control-plane process needs a shared store (e.g. Steada /
// Redis) behind this same interface.
type NonceStore interface {
	// CheckAndRemember reports whether key has already been recorded within
	// the last window, and records it (refreshing its expiry to window from
	// now) regardless of the result. There is deliberately no separate
	// Remember call: folding "check" and "record" into one operation is what
	// makes replay detection race-free under concurrent verification of the
	// same nonce.
	CheckAndRemember(ctx context.Context, key string, window time.Duration) (seen bool, err error)
}

// MemoryNonceStore is an in-process NonceStore backed by a map guarded by a
// mutex. It is the default used by NewHMACHTTP.
type MemoryNonceStore struct {
	mu      sync.Mutex
	seenAt  map[string]time.Time
	nowFunc func() time.Time
}

// NewMemoryNonceStore returns an empty, ready-to-use MemoryNonceStore.
func NewMemoryNonceStore() *MemoryNonceStore {
	return &MemoryNonceStore{
		seenAt:  make(map[string]time.Time),
		nowFunc: time.Now,
	}
}

// CheckAndRemember implements NonceStore.
func (s *MemoryNonceStore) CheckAndRemember(_ context.Context, key string, window time.Duration) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowFunc()

	// Opportunistic GC: drop anything past its window so a long-running
	// process's map doesn't grow without bound. Correctness doesn't depend
	// on this running every call — a stale, unexpired entry is still
	// evaluated correctly below.
	for k, seenAt := range s.seenAt {
		if now.Sub(seenAt) > window {
			delete(s.seenAt, k)
		}
	}

	seenAt, wasRecorded := s.seenAt[key]
	seen := wasRecorded && now.Sub(seenAt) <= window
	s.seenAt[key] = now
	return seen, nil
}
