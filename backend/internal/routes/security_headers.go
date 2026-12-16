package routes

import "net/http"

// withSecurityHeaders sets the response headers that must hold for every
// route this API serves, whatever the handler does or does not do.
//
// Only X-Content-Type-Options today. Every response body this package
// produces declares a Content-Type (writeJSON and WriteError set
// "application/json; charset=utf-8"; handleOpenSource sets
// "application/gzip"), and nosniff is what makes that declaration binding
// on the browser instead of advisory. Without it a JSON error body that
// echoes attacker-influenced input can be re-interpreted as HTML or a
// script by content sniffing, which turns a reflected value into a
// same-origin script execution.
//
// This lives at the router rather than in writeJSON for two reasons. The
// smaller one is that a per-writer header is a rule each new handler has to
// remember, and the one that gets forgotten is the one that matters. The
// larger one is that some responses have no handler at all: ServeMux
// answers an unregistered path with its own 404 and a wrong method with its
// own 405, and neither ever reaches writeJSON. Wrapping the mux is the only
// layer that sees all three.
//
// Set (not Add) and set *before* delegating, so a handler that sets the
// same header itself — handleOpenSource does, because a served tarball
// wants it independently of this wrapper — overwrites one value with the
// identical one rather than appending a duplicate.
func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// API responses (including session tokens returned by /auth/verify
		// and WebAuthn login) must never be stored by browsers or
		// intermediary caches.
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}
