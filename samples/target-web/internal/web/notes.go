package web

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	defaultPageSize = 5
	maxPageSize     = 50
)

type notesPage struct {
	Notes []*Note  `json:"notes"`
	Meta  pageMeta `json:"meta"`
}

type pageMeta struct {
	Page       int `json:"page"`
	PageSize   int `json:"page_size"`
	TotalCount int `json:"total_count"`
	TotalPages int `json:"total_pages"`
}

func (h *handlers) userNotesLocked(userID string) []*Note {
	notes := make([]*Note, 0, len(h.store.noteOrder))
	for _, id := range h.store.noteOrder {
		if n := h.store.notes[id]; n != nil && n.UserID == userID {
			notes = append(notes, n)
		}
	}
	return notes
}

func parsePageParam(v string, fallback int) int {
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 {
		return fallback
	}
	return n
}

// listNotes returns one page of the caller's notes, oldest first.
//
// PLANTED DEFECT (functional, pagination drops the last item): the upper
// bound of the final page is computed as len(notes)-1 instead of
// len(notes) whenever the naive start+page_size overshoots the slice.
// meta.total_count and meta.total_pages both come out correct — only the
// slice itself is short by one — so the very last note a user ever
// created becomes permanently unreachable through this endpoint no matter
// what page is requested. See README.md's reproduction (seeded demo
// account, 8 notes, page_size=5: page 2 should hold 3 notes and holds 2).
func (h *handlers) listNotes(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	page := parsePageParam(r.URL.Query().Get("page"), 1)
	pageSize := parsePageParam(r.URL.Query().Get("page_size"), defaultPageSize)
	if pageSize > maxPageSize {
		pageSize = maxPageSize
	}

	h.store.mu.Lock()
	all := h.userNotesLocked(user.ID)
	h.store.mu.Unlock()

	start := (page - 1) * pageSize
	if start > len(all) {
		start = len(all)
	}
	end := start + pageSize
	if end > len(all) {
		end = len(all) - 1 // BUG: should be len(all) — see doc comment above.
	}
	if end < start {
		end = start
	}

	totalPages := (len(all) + pageSize - 1) / pageSize
	if totalPages == 0 {
		totalPages = 1
	}

	writeJSON(w, http.StatusOK, notesPage{
		Notes: all[start:end],
		Meta: pageMeta{
			Page:       page,
			PageSize:   pageSize,
			TotalCount: len(all),
			TotalPages: totalPages,
		},
	})
}

type createNoteRequest struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

// createNote adds a note for the caller. See store.go's iconFor (empty
// title) and excerpt (unicode body) for the two planted defects reachable
// from this handler.
func (h *handlers) createNote(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	var req createNoteRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}

	// defer, not a bare Unlock() after the call: createNoteLocked calls
	// excerpt()/iconFor(), which carry the planted empty-title and
	// unicode-body panics (defects #3, #6). Without defer here, either
	// panic unwinds past the matching Unlock() and leaves store.mu
	// permanently held — recoverMiddleware turns the panic into a 500 for
	// *this* request, but every subsequent store-locking request
	// (login, notes, profile, password reset) then hangs forever. This
	// was a real, reproducible bug (not host flakiness) caught in QA
	// review; see server_test.go's TestPanicInCreateNoteDoesNotDeadlockStore.
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	note := h.store.createNoteLocked(user.ID, req.Title, req.Body)

	writeJSON(w, http.StatusCreated, note)
}

func (h *handlers) getNote(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	id := r.PathValue("id")

	h.store.mu.Lock()
	note, ok := h.store.notes[id]
	h.store.mu.Unlock()

	if !ok || note.UserID != user.ID {
		// PLANTED DEFECT (functional, wrong status on missing note): the
		// intended behavior is 404 with the standard error envelope, same
		// as every other "not found" in this service. This path instead
		// answers 200 with a JSON `null` body, so a client that only
		// checks the status code renders an empty note screen instead of
		// a "not found" one.
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("null"))
		return
	}
	writeJSON(w, http.StatusOK, note)
}

type updateNoteRequest struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

func (h *handlers) updateNote(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	id := r.PathValue("id")
	var req updateNoteRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}

	// defer, not the early Unlock()-then-return this used to have: the
	// success path below calls excerpt()/iconFor(), the same
	// panic-carrying functions createNote uses (see its comment). A
	// non-deferred Unlock() after those calls would leave store.mu
	// permanently held on panic, same bug, different handler.
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	note, ok := h.store.notes[id]
	if !ok || note.UserID != user.ID {
		writeError(w, http.StatusNotFound, "not_found", "note not found")
		return
	}
	note.Title = req.Title
	note.Body = req.Body
	note.Excerpt = excerpt(req.Body)
	note.Icon = iconFor(req.Title)
	note.UpdatedAt = time.Now().UTC()

	writeJSON(w, http.StatusOK, note)
}

func (h *handlers) deleteNote(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	id := r.PathValue("id")

	h.store.mu.Lock()
	note, ok := h.store.notes[id]
	if !ok || note.UserID != user.ID {
		h.store.mu.Unlock()
		writeError(w, http.StatusNotFound, "not_found", "note not found")
		return
	}
	delete(h.store.notes, id)
	for i, nid := range h.store.noteOrder {
		if nid == id {
			h.store.noteOrder = append(h.store.noteOrder[:i], h.store.noteOrder[i+1:]...)
			break
		}
	}
	h.store.mu.Unlock()

	w.WriteHeader(http.StatusNoContent)
}

// searchNotes finds notes whose title or body contains q, case-insensitive.
//
// PLANTED DEFECT (reliability, flaky 1-in-5 failure): a call counter
// shared across every request to this endpoint fails outright on every
// 5th call, regardless of the query or which user is calling. Nothing
// about the request itself is wrong — a retry a moment later succeeds —
// which is exactly what makes it a reliability defect and not a
// functional one. See README.md's reproduction (call it 5 times in a
// row).
func (h *handlers) searchNotes(w http.ResponseWriter, r *http.Request) {
	n := atomic.AddInt64(&h.store.searchCalls, 1)
	if n%5 == 0 {
		writeError(w, http.StatusInternalServerError, "internal_error", "search index temporarily unavailable")
		return
	}

	user := userFromContext(r)
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))

	h.store.mu.Lock()
	all := h.userNotesLocked(user.ID)
	h.store.mu.Unlock()

	results := make([]*Note, 0)
	for _, note := range all {
		if q == "" || strings.Contains(strings.ToLower(note.Title), q) || strings.Contains(strings.ToLower(note.Body), q) {
			results = append(results, note)
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{"notes": results, "query": r.URL.Query().Get("q")})
}
