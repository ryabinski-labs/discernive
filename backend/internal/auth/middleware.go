package auth

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// contextKey namespaces this package's context values so they can never
// collide with a key some other package stores under the same underlying
// string or int.
type contextKey struct{ name string }

var userContextKey = contextKey{name: "auth.user"}

// RequireSession returns middleware that resolves the bearer session token
// in a request's Authorization header via svc.Authenticate, storing the
// authenticated user in the request context (retrieve it with
// UserFromContext) before calling next. A missing/malformed Authorization
// header, or a token svc.Authenticate rejects, never reaches next —
// writeUnauthorized runs instead and the chain stops there (AC3).
//
// writeUnauthorized is injected — its signature matches
// internal/routes.WriteError exactly — rather than this package importing
// internal/routes and calling WriteError directly, because
// internal/routes imports internal/auth (to wire handlers to a Service);
// the reverse import would cycle.
func RequireSession(svc *Service, writeUnauthorized func(http.ResponseWriter, error)) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			token, ok := BearerToken(r)
			if !ok {
				writeUnauthorized(w, fmt.Errorf("auth: %w: missing or malformed Authorization header", apperr.ErrUnauthorized))
				return
			}

			user, err := svc.Authenticate(r.Context(), token)
			if err != nil {
				writeUnauthorized(w, err)
				return
			}

			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), userContextKey, user)))
		})
	}
}

// BearerToken extracts the token from an "Authorization: Bearer <token>"
// header. ok is false if the header is absent, doesn't use the Bearer
// scheme, or the token portion is empty/whitespace-only.
func BearerToken(r *http.Request) (string, bool) {
	const prefix = "Bearer "
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, prefix) {
		return "", false
	}
	token := strings.TrimSpace(strings.TrimPrefix(h, prefix))
	if token == "" {
		return "", false
	}
	return token, true
}

// UserFromContext retrieves the user RequireSession authenticated and
// stored in the request context. ok is false only if called on a request
// that never passed through RequireSession — every handler wrapped by it
// always has a user in context by the time it runs.
func UserFromContext(ctx context.Context) (db.User, bool) {
	u, ok := ctx.Value(userContextKey).(db.User)
	return u, ok
}
