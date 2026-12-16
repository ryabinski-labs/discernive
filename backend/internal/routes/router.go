// Package routes builds the API mux from a package-level registry.
//
// A feature file registers its routes from its own init(), by calling
// Register(). router.go never needs to be edited to add a route — it only
// ranges over whatever init() has appended to the registry by the time
// NewRouter() runs. This keeps parallel feature tasks off a shared file: two
// tasks adding unrelated endpoints touch two unrelated files and never
// conflict on router.go.
//
// Example feature file (backend/internal/routes/widgets.go):
//
//	func init() {
//		Register(http.MethodGet, "/widgets", handleListWidgets)
//	}
//
// Handlers report failures by returning to a wrapper that calls WriteError
// (see errors.go) — they never format their own error response bodies.
package routes

import "net/http"

// Route is one method+pattern+handler registered against the mux.
type Route struct {
	Method  string
	Pattern string
	Handler http.HandlerFunc
}

// registry accumulates every Route registered by a feature file's init().
// Order of registration does not matter: each entry is a distinct
// method+pattern pair understood by the Go 1.22+ enhanced http.ServeMux.
var registry []Route

// Register appends a route to the package-level registry. Call this from an
// init() in a feature file — never from router.go.
func Register(method, pattern string, handler http.HandlerFunc) {
	registry = append(registry, Route{Method: method, Pattern: pattern, Handler: handler})
}

// NewRouter builds an http.Handler serving every route registered so far,
// wrapped in the response headers that hold for all of them
// (withSecurityHeaders — see security_headers.go for why they belong here
// and not in each handler).
func NewRouter() http.Handler {
	mux := http.NewServeMux()
	for _, route := range registry {
		mux.HandleFunc(route.Method+" "+route.Pattern, route.Handler)
	}
	return withSecurityHeaders(withBodyLimit(mux))
}
