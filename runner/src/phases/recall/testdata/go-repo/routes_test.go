package main

import (
	"net/http"
	"testing"
)

// A test's own fixture server. These registrations are real Go route
// registrations by every syntactic measure — the only thing separating them
// from a product entry point is the file they live in. `/slow` is taken from
// a real report: Example's run counted this exact shape (a handler defined
// inside server/internal/httpx/httpx_test.go) as a missed product entry
// point, inflating the denominator of the recall figure used to argue their
// Capability Map was incomplete.
func TestServerHandlesSlowUpstream(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("POST /test-only-fixture", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	_ = mux
}
