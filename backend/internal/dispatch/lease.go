package dispatch

import "time"

// DefaultLeaseDuration is how far past "now" a claimed run's lease deadline
// is set, and reset to, on every successful heartbeat. It must comfortably
// exceed DefaultHeartbeatInterval so ordinary heartbeat jitter (a slow
// DynamoDB round trip, GC pause, scheduler delay) never lets a live
// dispatcher's own lease lapse — see ADR 0010.
const DefaultLeaseDuration = 90 * time.Second

// DefaultHeartbeatInterval is how often Dispatcher refreshes a claimed
// run's lease while its executor is running.
const DefaultHeartbeatInterval = 30 * time.Second

// leaseTimeFormat is the wire format Run.LeaseExpiresAt is stored and
// parsed in — RFC3339Nano, matching every other timestamp this package
// persists (EnqueuedAt, AttestedAt, ...).
const leaseTimeFormat = time.RFC3339Nano

// formatLeaseDeadline renders deadline for storage in Run.LeaseExpiresAt.
func formatLeaseDeadline(deadline time.Time) string {
	return deadline.UTC().Format(leaseTimeFormat)
}

// parseLeaseDeadline is the inverse of formatLeaseDeadline. ok is false if
// raw is empty or not a validly formatted deadline — the only two cases a
// run's LeaseExpiresAt is unusable, both of which leaseDecision treats as
// "no lease recorded, leave it alone" (see leaseDecision's doc comment).
func parseLeaseDeadline(raw string) (deadline time.Time, ok bool) {
	if raw == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(leaseTimeFormat, raw)
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}
