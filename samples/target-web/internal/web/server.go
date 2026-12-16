// Package web implements target-web: a small, deliberately imperfect
// notes app (signup, login, password reset, profile, notes CRUD) used as
// a fixture target for the reproducibility harness. See ../../README.md
// for the product surface and the full planted-defect catalogue.
package web

import (
	"log/slog"
	"net/http"
)

type handlers struct {
	store  *store
	logger *slog.Logger
}

// NewServer builds target-web's HTTP handler: the JSON API under /api and
// GET /healthz, plus (when staticDir is non-empty) the built Vue frontend
// served for everything else with an SPA fallback to index.html.
//
// Route inventory:
//
//	GET    /healthz                          health check, no auth
//	POST   /api/auth/signup                  create account + auto-login
//	POST   /api/auth/login                    log in
//	POST   /api/auth/logout                   log out (session leak — defect)
//	POST   /api/auth/password-reset/request   request a reset email
//	POST   /api/auth/password-reset/confirm   apply a reset token (reusable — defect)
//	GET    /api/dev/outbox                    dev-only: read "sent" emails
//	GET    /api/profile                       view own profile
//	PUT    /api/profile                       update own profile
//	GET    /api/notes                          list notes, paginated (drops last item — defect)
//	POST   /api/notes                          create note (500 on empty title / unicode — defects)
//	GET    /api/notes/search                   search notes (fails 1 in 5 — defect)
//	GET    /api/notes/{id}                     get one note (200/null instead of 404 — defect)
//	PUT    /api/notes/{id}                     update note
//	DELETE /api/notes/{id}                     delete note
func NewServer(logger *slog.Logger, staticDir string) http.Handler {
	h := &handlers{store: newStore(), logger: logger}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", h.health)

	mux.HandleFunc("POST /api/auth/signup", h.signup)
	mux.HandleFunc("POST /api/auth/login", h.login)
	mux.HandleFunc("POST /api/auth/logout", h.logout)
	mux.HandleFunc("POST /api/auth/password-reset/request", h.requestPasswordReset)
	mux.HandleFunc("POST /api/auth/password-reset/confirm", h.confirmPasswordReset)
	mux.HandleFunc("GET /api/dev/outbox", h.devOutbox)

	mux.HandleFunc("GET /api/profile", requireAuth(h.store, h.getProfile))
	mux.HandleFunc("PUT /api/profile", requireAuth(h.store, h.updateProfile))

	// Registered before /api/notes/{id} so the fixed "search" segment
	// wins over the {id} wildcard for GET /api/notes/search.
	mux.HandleFunc("GET /api/notes/search", requireAuth(h.store, h.searchNotes))
	mux.HandleFunc("GET /api/notes", requireAuth(h.store, h.listNotes))
	mux.HandleFunc("POST /api/notes", requireAuth(h.store, h.createNote))
	mux.HandleFunc("GET /api/notes/{id}", requireAuth(h.store, h.getNote))
	mux.HandleFunc("PUT /api/notes/{id}", requireAuth(h.store, h.updateNote))
	mux.HandleFunc("DELETE /api/notes/{id}", requireAuth(h.store, h.deleteNote))

	if staticDir != "" {
		mux.Handle("/", spaHandler(staticDir))
	}

	return withRequestLogging(logger, recoverMiddleware(logger, mux))
}

func (h *handlers) health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
