package api

import (
	"log/slog"
	"net/http"
)

// SampleAPIKey is the default API key this fixture accepts when the API_KEY
// environment variable is unset. It is committed in this repository's
// source and printed in README.md — obviously not a production secret.
// Never reuse it outside this fixture.
const SampleAPIKey = "sk_test_target_api_do_not_use_in_prod_12345"

// requireAPIKey is the only auth this service has: a single static key
// compared against the X-API-Key request header. GET /healthz is the one
// route that skips it (see server.go).
func requireAPIKey(apiKey string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		got := r.Header.Get("X-API-Key")
		if got == "" || got != apiKey {
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid X-API-Key header")
			return
		}
		next(w, r)
	}
}

// recoverMiddleware turns a handler panic into a 500 using this service's
// standard error envelope instead of crashing the process. It's what keeps
// the "500 on malformed date" defect (reports.go) a per-request bug instead
// of an outage — the process survives, the response is still wrong.
func recoverMiddleware(logger *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				logger.Error("panic recovered", "panic", rec, "method", r.Method, "path", r.URL.Path)
				writeError(w, http.StatusInternalServerError, "internal_error", "internal server error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func withRequestLogging(logger *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		logger.Info("request", "method", r.Method, "path", r.URL.Path)
		next.ServeHTTP(w, r)
	})
}
