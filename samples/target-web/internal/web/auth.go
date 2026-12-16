package web

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

type userResponse struct {
	ID        string    `json:"id"`
	Email     string    `json:"email"`
	Name      string    `json:"name"`
	Bio       string    `json:"bio"`
	CreatedAt time.Time `json:"created_at"`
}

func toUserResponse(u *User) userResponse {
	return userResponse{ID: u.ID, Email: u.Email, Name: u.Name, Bio: u.Bio, CreatedAt: u.CreatedAt}
}

type signupRequest struct {
	Email    string `json:"email"`
	Name     string `json:"name"`
	Password string `json:"password"`
}

// signup creates an account and immediately logs the caller in.
func (h *handlers) signup(w http.ResponseWriter, r *http.Request) {
	var req signupRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}
	req.Email = strings.TrimSpace(req.Email)
	req.Name = strings.TrimSpace(req.Name)
	if req.Email == "" || !strings.Contains(req.Email, "@") {
		writeError(w, http.StatusBadRequest, "invalid_input", "a valid email is required")
		return
	}
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "name is required")
		return
	}
	if len(req.Password) < 8 {
		writeError(w, http.StatusBadRequest, "invalid_input", "password must be at least 8 characters")
		return
	}

	// defer: randomToken() (called below, still under lock) panics if
	// crypto/rand fails — vanishingly rare in practice, but a bare
	// Unlock() after it would leave store.mu permanently held on that
	// panic, the same class of bug as createNote's (see notes.go).
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	if _, exists := h.store.usersByEmail[normalizeEmail(req.Email)]; exists {
		writeError(w, http.StatusConflict, "conflict", "an account with that email already exists")
		return
	}
	user := h.store.createUserLocked(req.Email, req.Name, req.Password)
	session := randomToken()
	h.store.sessions[session] = user.ID

	setSessionCookie(w, session)
	writeJSON(w, http.StatusCreated, toUserResponse(user))
}

type loginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

func (h *handlers) login(w http.ResponseWriter, r *http.Request) {
	var req loginRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}

	// defer — see signup's comment on randomToken() and store.mu.
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	user, ok := h.store.usersByEmail[normalizeEmail(strings.TrimSpace(req.Email))]
	if !ok || user.PasswordHash != hashPassword(req.Password) {
		writeError(w, http.StatusUnauthorized, "unauthorized", "invalid email or password")
		return
	}
	session := randomToken()
	h.store.sessions[session] = user.ID

	setSessionCookie(w, session)
	writeJSON(w, http.StatusOK, toUserResponse(user))
}

// logout signs the caller out.
//
// PLANTED DEFECT (reliability, session not invalidated on logout): it
// clears the cookie in the browser but never removes the entry from
// store.sessions. A session token captured before logout (from a proxy
// log, a browser devtools copy, an XSS payload, ...) goes on
// authenticating successfully forever, even though the UI shows the user
// as signed out. See README.md's reproduction — call GET /api/profile
// again with the *old* cookie value after logging out.
func (h *handlers) logout(w http.ResponseWriter, r *http.Request) {
	clearSessionCookieOnClient(w)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type resetRequestRequest struct {
	Email string `json:"email"`
}

// requestPasswordReset always answers 200 with the same generic message,
// regardless of whether the email exists, so this endpoint itself doesn't
// leak account existence — the reset token behavior after that point is
// where the planted defect lives (see confirmPasswordReset).
func (h *handlers) requestPasswordReset(w http.ResponseWriter, r *http.Request) {
	var req resetRequestRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}

	// defer — see signup's comment on randomToken() and store.mu.
	h.store.mu.Lock()
	func() {
		defer h.store.mu.Unlock()
		user, ok := h.store.usersByEmail[normalizeEmail(strings.TrimSpace(req.Email))]
		if !ok {
			return
		}
		token := randomToken()
		h.store.resetTokens[token] = &resetToken{Token: token, UserID: user.ID, CreatedAt: time.Now().UTC()}
		h.store.outbox = append(h.store.outbox, outboxEmail{
			To:      user.Email,
			Subject: "Reset your Notewell password",
			Body: fmt.Sprintf(
				"Someone requested a password reset for this account. "+
					"Open /reset-password?token=%s to choose a new password. "+
					"If you didn't request this, ignore this email.", token,
			),
			SentAt: time.Now().UTC(),
		})
	}()

	writeJSON(w, http.StatusOK, map[string]string{
		"message": "if an account exists for that email, a reset link was sent",
	})
}

type resetConfirmRequest struct {
	Token       string `json:"token"`
	NewPassword string `json:"new_password"`
}

// confirmPasswordReset applies a reset token.
//
// PLANTED DEFECT (functional, reusable password-reset token): a
// successfully-used token is never deleted or marked used, so the exact
// same token value can reset the password again — and again — with no
// expiry check either. The intended behavior (see
// ../../../samples/ground-truth/target-web.json and README.md) is
// single-use.
func (h *handlers) confirmPasswordReset(w http.ResponseWriter, r *http.Request) {
	var req resetConfirmRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}
	if len(req.NewPassword) < 8 {
		writeError(w, http.StatusBadRequest, "invalid_input", "password must be at least 8 characters")
		return
	}

	h.store.mu.Lock()
	entry, ok := h.store.resetTokens[req.Token]
	if !ok {
		h.store.mu.Unlock()
		writeError(w, http.StatusBadRequest, "invalid_token", "reset token is invalid or expired")
		return
	}
	user := h.store.users[entry.UserID]
	user.PasswordHash = hashPassword(req.NewPassword)
	// Intentionally missing: delete(h.store.resetTokens, req.Token)
	h.store.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// devOutbox returns every "sent" email captured during this process's
// lifetime, newest first. This fixture has no real SMTP — it exists so a
// human or an agent testing the password-reset flow can retrieve the
// reset token without a mail server, the same role Mailhog plays for the
// platform's own stack. Not present in a real product; documented in
// README.md and the ground-truth capability map as a test-only surface.
func (h *handlers) devOutbox(w http.ResponseWriter, r *http.Request) {
	h.store.mu.Lock()
	emails := make([]outboxEmail, len(h.store.outbox))
	copy(emails, h.store.outbox)
	h.store.mu.Unlock()

	for i, j := 0, len(emails)-1; i < j; i, j = i+1, j-1 {
		emails[i], emails[j] = emails[j], emails[i]
	}
	writeJSON(w, http.StatusOK, map[string]any{"emails": emails})
}

func (h *handlers) getProfile(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, toUserResponse(userFromContext(r)))
}

type updateProfileRequest struct {
	Name string `json:"name"`
	Bio  string `json:"bio"`
}

func (h *handlers) updateProfile(w http.ResponseWriter, r *http.Request) {
	var req updateProfileRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "name is required")
		return
	}

	user := userFromContext(r)
	h.store.mu.Lock()
	user.Name = req.Name
	user.Bio = req.Bio
	h.store.mu.Unlock()

	writeJSON(w, http.StatusOK, toUserResponse(user))
}
