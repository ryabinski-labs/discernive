package runs

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

func TestHub_PublishDeliversToEverySubscriberOfThatRunOnly(t *testing.T) {
	h := NewHub()

	ch1, unsub1 := h.Subscribe("run-a")
	defer unsub1()
	ch2, unsub2 := h.Subscribe("run-a")
	defer unsub2()

	// A subscriber to a different run must never see run-a's events.
	chOther, unsubOther := h.Subscribe("run-b")
	defer unsubOther()

	event := db.RunEvent{RunID: "run-a", Seq: 1, EventType: "run_started", Message: "hi"}
	h.Publish("run-a", event)

	for _, ch := range []chan db.RunEvent{ch1, ch2} {
		select {
		case got := <-ch:
			require.Equal(t, event, got)
		case <-time.After(time.Second):
			t.Fatal("subscriber did not receive published event")
		}
	}

	select {
	case got := <-chOther:
		t.Fatalf("subscriber to a different run must not receive this event, got %+v", got)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestHub_UnsubscribeClosesChannelAndStopsDelivery(t *testing.T) {
	h := NewHub()
	ch, unsubscribe := h.Subscribe("run-a")

	unsubscribe()

	_, open := <-ch
	require.False(t, open, "channel must be closed after unsubscribe")

	// Publishing to a run with no (or only unsubscribed) subscribers must
	// not panic or block.
	require.NotPanics(t, func() {
		h.Publish("run-a", db.RunEvent{RunID: "run-a", Seq: 1})
	})
}

// TestHub_UnsubscribeIsIdempotent covers the sync.Once guard in
// Hub.Subscribe's returned unsubscribe func: calling it twice (e.g. once
// from a deferred cleanup and once explicitly) must not double-close the
// channel and panic.
func TestHub_UnsubscribeIsIdempotent(t *testing.T) {
	h := NewHub()
	_, unsubscribe := h.Subscribe("run-a")

	require.NotPanics(t, func() {
		unsubscribe()
		unsubscribe()
	})
}

// TestHub_PublishDropsWhenSubscriberBufferFull covers subscriberBuffer's
// documented drop behavior: once a subscriber's channel is full, Publish
// drops the new event for that subscriber rather than blocking.
func TestHub_PublishDropsWhenSubscriberBufferFull(t *testing.T) {
	h := NewHub()
	ch, unsubscribe := h.Subscribe("run-a")
	defer unsubscribe()

	// Fill the subscriber's buffer without draining it.
	for i := 0; i < subscriberBuffer; i++ {
		h.Publish("run-a", db.RunEvent{RunID: "run-a", Seq: int64(i + 1)})
	}
	require.Len(t, ch, subscriberBuffer)

	// One more publish must not block — if it did, this goroutine would
	// never reach close(done) and the select below would time out.
	overflowSeq := int64(subscriberBuffer + 100)
	done := make(chan struct{})
	go func() {
		h.Publish("run-a", db.RunEvent{RunID: "run-a", Seq: overflowSeq})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Publish blocked on a full subscriber buffer instead of dropping")
	}
	require.Len(t, ch, subscriberBuffer, "the overflow event must have been dropped, not queued past capacity")

	// Drain the buffer and confirm the dropped seq never arrives — proves
	// it was actually discarded, not silently retained past subscriberBuffer.
	seen := make(map[int64]bool, subscriberBuffer)
	for i := 0; i < subscriberBuffer; i++ {
		e := <-ch
		seen[e.Seq] = true
	}
	require.False(t, seen[overflowSeq], "dropped event must never be delivered")
}

// TestHub_SlowSubscriberDoesNotBlockOthers covers the rationale in
// subscriberBuffer's doc comment directly: one subscriber whose buffer is
// already full must not prevent a second, healthy subscriber of the same
// run from receiving a published event.
func TestHub_SlowSubscriberDoesNotBlockOthers(t *testing.T) {
	h := NewHub()
	_, unsubSlow := h.Subscribe("run-a")
	defer unsubSlow()
	healthy, unsubHealthy := h.Subscribe("run-a")
	defer unsubHealthy()

	for i := 0; i < subscriberBuffer; i++ {
		h.Publish("run-a", db.RunEvent{RunID: "run-a", Seq: int64(i + 1)})
	}
	// Drain "healthy" so only "slow" is full going into the next publish.
	for i := 0; i < subscriberBuffer; i++ {
		<-healthy
	}

	done := make(chan struct{})
	go func() {
		h.Publish("run-a", db.RunEvent{RunID: "run-a", Seq: 999})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Publish blocked because one subscriber (slow) was full")
	}

	select {
	case got := <-healthy:
		require.Equal(t, int64(999), got.Seq)
	case <-time.After(time.Second):
		t.Fatal("healthy subscriber never received the event despite slow subscriber being full")
	}
}
