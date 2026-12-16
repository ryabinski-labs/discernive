package routes

import "net/http"

func init() {
	Register(http.MethodGet, "/healthz", handleHealthz)
}

// handleHealthz reports that the process is up and serving. It deliberately
// does not check downstream dependencies (DynamoDB, etc.) — this is a
// liveness probe, not a readiness probe.
func handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
