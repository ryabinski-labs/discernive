package monitor

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// DefaultUnreadyThreshold is how many consecutive failed probes it takes
// before the API is declared unready. One is too few: a rolling deploy,
// a single dropped connection, or a probe that lands between a pod's
// termination and its replacement's readiness all produce one failure and
// no incident. Two consecutive failures at the default tick is under two
// minutes, which leaves room inside the five-minute detection target.
const DefaultUnreadyThreshold = 2

// DefaultProbeTimeout bounds one readiness probe. A readiness endpoint
// that takes longer than this to answer is not healthy in any sense the
// caller of the API would recognise.
const DefaultProbeTimeout = 5 * time.Second

// APIUnreadyCheck probes the API's own dependency-aware readiness endpoint
// from outside the API process.
//
// Outside matters. /readyz already exists and Kubernetes already reads it,
// but a readiness failure only removes a replica from the Service — it is
// a routing decision, not a page. When every replica fails it, the service
// has no endpoints and the outage is total and silent. This check is the
// thing that turns that into a message, and it runs in a different pod for
// the plain reason that a watcher sharing a process with the thing it
// watches reports nothing at exactly the moment it matters.
type APIUnreadyCheck struct {
	url       string
	client    *http.Client
	threshold int

	// consecutive is the run of failed probes so far. It is the only
	// mutable state in any check, and it is here rather than in Monitor
	// because "unready" is defined over consecutive probes, which is a
	// property of this condition and not of alerting in general.
	consecutive int
	lastErr     string
}

// APIUnreadyOption configures an APIUnreadyCheck.
type APIUnreadyOption func(*APIUnreadyCheck)

// WithProbeClient overrides the default HTTP client — tests pass one with
// a stub transport so no test opens a socket.
func WithProbeClient(client *http.Client) APIUnreadyOption {
	return func(c *APIUnreadyCheck) { c.client = client }
}

// WithUnreadyThreshold overrides DefaultUnreadyThreshold.
func WithUnreadyThreshold(n int) APIUnreadyOption {
	return func(c *APIUnreadyCheck) {
		if n > 0 {
			c.threshold = n
		}
	}
}

// NewAPIUnreadyCheck probes readyzURL, which should be the API's
// in-cluster Service address — not its public hostname. Probing the public
// name tests DNS, the load balancer and the ingress as well, which sounds
// stricter and is in fact the mistake that caused the 2026-08-10 outage in
// the first place (b078941 pointed an in-cluster client at the cluster's
// own ingress IP). A check that reproduces the incident's own bug cannot
// be trusted to report on it.
func NewAPIUnreadyCheck(readyzURL string, opts ...APIUnreadyOption) *APIUnreadyCheck {
	c := &APIUnreadyCheck{
		url:       readyzURL,
		client:    &http.Client{Timeout: DefaultProbeTimeout},
		threshold: DefaultUnreadyThreshold,
	}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// ID implements Check.
func (c *APIUnreadyCheck) ID() AlertID { return AlertAPIUnready }

// Evaluate implements Check. It never returns an error: a probe that
// cannot be made is the condition, not an obstacle to observing it.
func (c *APIUnreadyCheck) Evaluate(ctx context.Context, now time.Time) ([]Alert, error) {
	if failure := c.probe(ctx); failure != "" {
		c.consecutive++
		c.lastErr = failure
	} else {
		c.consecutive = 0
		c.lastErr = ""
	}

	if c.consecutive < c.threshold {
		return nil, nil
	}
	return []Alert{{
		ID:      AlertAPIUnready,
		Summary: fmt.Sprintf("API readiness has failed %d consecutive probes", c.consecutive),
		Detail: fmt.Sprintf(
			"probe url:    %s\nconsecutive:  %d (threshold %d)\nlast failure: %s\n\n"+
				"/readyz is dependency-aware: it fails when the API cannot reach its table.\n"+
				"Every replica failing it means the Service has no endpoints and the product\n"+
				"is down for every caller, not degraded.",
			c.url, c.consecutive, c.threshold, c.lastErr),
		FiredAt: now,
	}}, nil
}

// probe returns "" when the API is ready, or a human-readable reason it is
// not.
func (c *APIUnreadyCheck) probe(ctx context.Context) string {
	probeCtx, cancel := context.WithTimeout(ctx, DefaultProbeTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, c.url, nil)
	if err != nil {
		return fmt.Sprintf("building request: %v", err)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return fmt.Sprintf("unreachable: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	// /readyz names the dependency that failed in its body. Carrying that
	// into the alert is the difference between "the API is down" and "the
	// API cannot reach DynamoDB", which is the whole first step of the
	// runbook.
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	if resp.StatusCode == http.StatusOK {
		return ""
	}
	return fmt.Sprintf("status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
}
