package main

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

// Ordinary Get calls that are not route registrations. Every one of these was
// enumerated as a route before route-table.ts anchored the path literal on a
// leading slash — the shapes are copied from samples/target-api, where a real
// graded run fabricated five endpoints out of exactly this.
func listHandler(w http.ResponseWriter, r *http.Request) {
	page := r.URL.Query().Get("page")
	size := r.URL.Query().Get("page_size")
	key := r.Header.Get("X-API-Key")
	// r.Header.Get("Idempotency-Key") is not read anywhere yet.
	_, _, _ = page, size, key
}

func routes(r chi.Router) {
	r.Get("/healthz", healthHandler)
	r.Route("/tasks", func(r chi.Router) {
		r.Get("/", listTasks)
		r.Post("/", createTask)
		r.Route("/{id}", func(r chi.Router) {
			r.Get("/", getTask)
			r.Delete("/", deleteTask)
		})
	})
}
