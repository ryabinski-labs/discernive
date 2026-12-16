package runs

import (
	"sync"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// subscriberBuffer is how many not-yet-delivered events a single SSE
// subscriber's channel holds before Publish starts dropping for it. A
// dropped live event is not a lost event, though: AC4 (reconnect with
// Last-Event-ID replays with no duplicates and no gaps) is satisfied
// against durable storage, not against this channel — a subscriber that
// falls behind and gets dropped simply reconnects and replays from its
// last-seen seq.
const subscriberBuffer = 32

// Hub fans out run events to every subscriber currently connected to that
// run's SSE stream, in-process.
//
// This is the M0/M1 shape: cmd/api runs as a single replica (see
// docker-compose.yml), so in-process pub/sub is sufficient and adds no
// infrastructure dependency. PRD §8.2 names Steada (Redis) as the
// production fan-out — required once the control plane runs more than one
// replica, since a subscriber connected to replica A would otherwise never
// see an event ingested via replica B. Swap this seam (a Hub-shaped
// interface backed by Redis pub/sub) when that lands; call sites in
// Service and internal/routes do not need to change. See
// docs/adr/0006-in-process-sse-fanout.md.
type Hub struct {
	mu   sync.Mutex
	subs map[string]map[chan db.RunEvent]struct{}
}

// NewHub returns an empty Hub.
func NewHub() *Hub {
	return &Hub{subs: make(map[string]map[chan db.RunEvent]struct{})}
}

// Subscribe registers a new subscriber for runID's event stream. The
// caller must call unsubscribe exactly once (typically deferred) when it
// stops reading from ch, or the subscriber map leaks.
func (h *Hub) Subscribe(runID string) (ch chan db.RunEvent, unsubscribe func()) {
	ch = make(chan db.RunEvent, subscriberBuffer)

	h.mu.Lock()
	if h.subs[runID] == nil {
		h.subs[runID] = make(map[chan db.RunEvent]struct{})
	}
	h.subs[runID][ch] = struct{}{}
	h.mu.Unlock()

	var once sync.Once
	unsubscribe = func() {
		once.Do(func() {
			h.mu.Lock()
			delete(h.subs[runID], ch)
			if len(h.subs[runID]) == 0 {
				delete(h.subs, runID)
			}
			h.mu.Unlock()
			close(ch)
		})
	}
	return ch, unsubscribe
}

// Publish delivers e to every current subscriber of runID's stream. It
// never blocks on a slow subscriber: a subscriber whose buffer is full has
// this event dropped for it rather than stalling the ingest request that
// called Publish (see subscriberBuffer's doc comment for why that's safe).
func (h *Hub) Publish(runID string, e db.RunEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs[runID] {
		select {
		case ch <- e:
		default:
		}
	}
}
