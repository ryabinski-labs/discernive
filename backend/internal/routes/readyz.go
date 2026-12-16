package routes

import (
	"context"
	"log/slog"
	"net/http"
	"time"
)

// ReadinessChecker reports whether one dependency this process needs in
// order to serve real traffic is currently usable. *db.Client satisfies it
// through Ping.
type ReadinessChecker interface {
	Ping(ctx context.Context) error
}

// readinessTimeout bounds a single readiness probe. Kubernetes' own probe
// timeout is the outer bound; this one exists so a hung dependency reports
// "not ready" promptly instead of holding the request open until the probe
// times out with no response body to explain itself.
const readinessTimeout = 2 * time.Second

// readinessDeps are the dependencies /readyz checks, keyed by the name
// reported in the response. ConfigureReadiness sets them at startup.
var readinessDeps map[string]ReadinessChecker

// ConfigureReadiness registers the dependencies GET /readyz verifies. With
// none registered, /readyz reports ready — a process with no declared
// dependencies has nothing to be un-ready about, and a deployment that
// forgets to call this gets the same behavior /healthz already had rather
// than a permanently failing probe.
func ConfigureReadiness(deps map[string]ReadinessChecker) {
	readinessDeps = deps
}

func init() {
	Register(http.MethodGet, "/readyz", handleReadyz)
}

// handleReadyz reports whether this process can actually serve requests,
// as opposed to merely being alive.
//
// /healthz deliberately checks nothing (it is the liveness probe — a
// process that cannot reach DynamoDB should not be restarted, since
// restarting fixes nothing). Readiness is the other half of that pair and
// was missing: production pointed both the readiness and liveness probes at
// /healthz, so a replica that had lost its database still reported Ready
// and kept receiving traffic, and a rollout whose new pods could not reach
// DynamoDB still went green.
//
// Each dependency's result is named in the body so an operator reading a
// failing probe learns which one is down without opening a shell — and each
// failure is also logged, because kubelet discards the body it just read.
// Without the log line, a pod stuck at 0/1 shows nothing but a wall of
// `"path":"/readyz","status":503`, and the one fact needed to fix it — which
// dependency failed, and why — is the only fact not recorded anywhere.
func handleReadyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), readinessTimeout)
	defer cancel()

	checks := make(map[string]string, len(readinessDeps))
	ready := true
	for name, dep := range readinessDeps {
		if err := dep.Ping(ctx); err != nil {
			checks[name] = "unavailable: " + err.Error()
			ready = false
			slog.Warn("routes: readiness check failed", "dependency", name, "error", err)
			continue
		}
		checks[name] = "ok"
	}

	status := http.StatusOK
	body := map[string]any{"status": "ready", "checks": checks}
	if !ready {
		status = http.StatusServiceUnavailable
		body["status"] = "not_ready"
	}
	writeJSON(w, status, body)
}
