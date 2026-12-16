package routes

import (
	"net/http"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

const (
	// defaultMaxBodyBytes bounds ordinary JSON API requests (projects,
	// integrations, capabilities, passkeys) so a handler can never read an
	// unbounded body into memory.
	defaultMaxBodyBytes int64 = 1 << 20 // 1 MiB
	// authMaxBodyBytes bounds public unauthenticated auth endpoints.
	authMaxBodyBytes int64 = 64 << 10 // 64 KiB
	// internalEventsMaxBodyBytes bounds signed event envelopes.
	internalEventsMaxBodyBytes int64 = 1 << 20 // 1 MiB
	// internalResultsMaxBodyBytes bounds the final hand-off payload. The
	// committed fixtures are well under 1 MiB; 32 MiB leaves room for large
	// real reports without allowing an unbounded allocation.
	internalResultsMaxBodyBytes int64 = 32 << 20 // 32 MiB
)

// requestBodyLimit returns the maximum accepted request body for path.
func requestBodyLimit(path string) int64 {
	switch {
	case path == "/auth/verify" || strings.HasPrefix(path, "/auth/"):
		return authMaxBodyBytes
	case strings.HasPrefix(path, "/internal/runs/") && strings.HasSuffix(path, "/events"):
		return internalEventsMaxBodyBytes
	case strings.HasPrefix(path, "/internal/runs/") && strings.HasSuffix(path, "/results"):
		return internalResultsMaxBodyBytes
	default:
		return defaultMaxBodyBytes
	}
}

// withBodyLimit caps every request body before a handler can read it.
//
// Without this, handlers that call io.ReadAll or json.Decoder.Decode on
// unauthenticated routes (the internal ingest endpoints, which read the body
// before checking the HMAC signature, and the public auth endpoints) have no
// upper bound on memory use per request. MaxBytesReader also bounds bodies
// with no Content-Length (chunked encoding); a declared Content-Length above
// the limit is rejected immediately with 413.
func withBodyLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		limit := requestBodyLimit(r.URL.Path)
		if r.ContentLength > limit {
			WriteError(w, apperr.ErrRequestTooLarge)
			return
		}
		if r.Body != nil {
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		}
		next.ServeHTTP(w, r)
	})
}
