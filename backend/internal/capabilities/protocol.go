package capabilities

import (
	"fmt"
	"strings"
)

// Protocol values a capability may carry. Empty is ProtocolHTTP.
const (
	// ProtocolHTTP is the default and covers every capability the runner has
	// ever been able to probe: an HTTP(S) request against an origin.
	ProtocolHTTP = "http"

	// ProtocolNonHTTP marks a service that is genuinely not reachable over
	// HTTP — a raw TCP listener, an event-driven function with no endpoint,
	// a queue consumer. Not "the runner has no probe for it": a fact about
	// the product that stays true however capable the runner gets.
	ProtocolNonHTTP = "non_http"
)

// ClassifyProtocol decides whether a capability can be probed over HTTP at
// all, before a testing batch is built for it.
//
// This is the cost half of
// docs/adr/0051-a-capability-is-served-somewhere-in-particular.md. A
// capability that cannot be reached still costs a full producer turn per
// dimension today, and spends it inventing a failure: run e315b7bb filed
// three High findings against Example's relay (a raw TCP listener whose only
// HTTP surfaces are /metrics and /healthz) and their invite service (an SES
// Lambda with no endpoint). Deciding this before the batch is built makes
// those turns cost nothing.
//
// probeOverHTTP false means the capability is blocked with blockedReason.
// demoted reports that the protocol value was not one this function knows —
// model-authored, so an unrecognized value is measured as HTTP and disclosed
// rather than allowed to fail a run or silently drop a capability.
func ClassifyProtocol(protocol string) (probeOverHTTP bool, blockedReason string, demoted bool) {
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case "", ProtocolHTTP:
		return true, "", false

	case ProtocolNonHTTP:
		return false, "This capability's service is not served over HTTP, so there is no request that could exercise it.", false

	default:
		return true, fmt.Sprintf("capability protocol %q is not a protocol this runner recognizes; measured over HTTP", protocol), true
	}
}
