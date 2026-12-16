package web

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"
	"time"
)

// User is a signed-up account. PasswordHash is a salted SHA-256 digest —
// good enough for a fixture, never use this scheme for anything real.
type User struct {
	ID           string    `json:"id"`
	Email        string    `json:"email"`
	Name         string    `json:"name"`
	Bio          string    `json:"bio"`
	PasswordHash string    `json:"-"`
	CreatedAt    time.Time `json:"created_at"`
}

// Note is a single note owned by a user.
type Note struct {
	ID        string    `json:"id"`
	UserID    string    `json:"-"`
	Title     string    `json:"title"`
	Body      string    `json:"body"`
	Excerpt   string    `json:"excerpt"`
	Icon      string    `json:"icon"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// resetToken is one outstanding (or, thanks to the planted defect, one
// *ever-issued*) password-reset token.
type resetToken struct {
	Token     string
	UserID    string
	CreatedAt time.Time
}

// outboxEmail is a "sent" email captured for dev/QA inspection instead of
// actually being delivered — see /api/dev/outbox in server.go.
type outboxEmail struct {
	To      string    `json:"to"`
	Subject string    `json:"subject"`
	Body    string    `json:"body"`
	SentAt  time.Time `json:"sent_at"`
}

// store is the whole application's state: a single mutex-guarded set of
// maps. Fine for a fixture target that always runs as one process with no
// persistence requirement — restart the container to reset to the seed.
type store struct {
	mu sync.Mutex

	users        map[string]*User  // by id
	usersByEmail map[string]*User  // by lowercased email
	sessions     map[string]string // session token -> user id
	resetTokens  map[string]*resetToken
	notes        map[string]*Note
	noteOrder    []string // insertion order, per user filtered at read time
	outbox       []outboxEmail

	nextUserID int
	nextNoteID int

	// searchCalls counts every call to GET /api/notes/search across the
	// process lifetime; used by the planted "fails 1 in 5" defect.
	searchCalls int64
}

func newStore() *store {
	s := &store{
		users:        map[string]*User{},
		usersByEmail: map[string]*User{},
		sessions:     map[string]string{},
		resetTokens:  map[string]*resetToken{},
		notes:        map[string]*Note{},
	}
	s.seed()
	return s
}

// SampleUserEmail / SampleUserPassword are the seeded demo account's
// credentials. Obviously non-production: a fake domain, a password that is
// only ever meaningful inside this fixture, both committed in source and
// printed in README.md. Never reuse them anywhere real.
const (
	SampleUserEmail    = "demo@example.com"
	SampleUserPassword = "Notes-Demo-Only-Not-Real-123!"
)

func (s *store) seed() {
	demo := s.createUserLocked(SampleUserEmail, "Demo User", SampleUserPassword)

	seedNotes := []struct{ title, body string }{
		{"Welcome to Notewell", "This is your first note. Edit it, delete it, or create a new one."},
		{"Grocery list", "Oat milk, coffee, sourdough, tomatoes."},
		{"Sprint planning", "Review backlog Monday. Estimate the top 5 tickets before standup."},
		{"Book recommendations", "The Left Hand of Darkness, Piranesi, Klara and the Sun."},
		{"Trip packing list", "Passport, charger, headphones, the good pillow."},
		{"1:1 notes — Jamie", "Discussed Q3 goals. Follow up on the roadmap doc by Friday."},
		{"Recipe: weeknight dal", "Red lentils, cumin, ginger, tomato. 25 minutes start to finish."},
		{"Last one", "If pagination is working, this note is still reachable on page 2."},
	}
	for _, n := range seedNotes {
		s.createNoteLocked(demo.ID, n.title, n.body)
	}
}

func hashPassword(password string) string {
	// Static salt is intentional here: this is a fixture app with a single
	// seeded, publicly-documented account, not a security-sensitive
	// service. Do not copy this pattern into anything real.
	sum := sha256.Sum256([]byte("target-web-fixture-salt:" + password))
	return hex.EncodeToString(sum[:])
}

func (s *store) createUserLocked(email, name, password string) *User {
	s.nextUserID++
	u := &User{
		ID:           fmt.Sprintf("usr_%d", s.nextUserID),
		Email:        email,
		Name:         name,
		PasswordHash: hashPassword(password),
		CreatedAt:    time.Now().UTC(),
	}
	s.users[u.ID] = u
	s.usersByEmail[normalizeEmail(email)] = u
	return u
}

func (s *store) createNoteLocked(userID, title, body string) *Note {
	s.nextNoteID++
	now := time.Now().UTC()
	n := &Note{
		ID:        fmt.Sprintf("note_%d", s.nextNoteID),
		UserID:    userID,
		Title:     title,
		Body:      body,
		Excerpt:   excerpt(body),
		Icon:      iconFor(title),
		CreatedAt: now,
		UpdatedAt: now,
	}
	s.notes[n.ID] = n
	s.noteOrder = append(s.noteOrder, n.ID)
	return n
}

func normalizeEmail(email string) string {
	out := make([]byte, len(email))
	for i := 0; i < len(email); i++ {
		c := email[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		out[i] = c
	}
	return string(out)
}

// excerpt builds a short preview of a note body.
//
// PLANTED DEFECT (reliability, unhandled unicode): it caps the preview at
// 40 *runes* but derives the cap from len(body), which is a *byte* count.
// For an all-ASCII body those are the same number, so the bug never shows
// there. A body made up of multi-byte UTF-8 characters (emoji, CJK, most
// accented Latin) has more bytes than runes, so cap can come out larger
// than the actual rune count — and runes[:cap] then panics with a
// slice-bounds-out-of-range instead of returning a truncated string. A
// recovery middleware keeps the process up, but the client gets a raw 500
// where a plain string truncation should have worked.
func excerpt(body string) string {
	runes := []rune(body)
	cap := len(body)
	if cap > 40 {
		cap = 40
	}
	return string(runes[:cap])
}

// iconFor derives a single-character "icon" from a note's title, shown
// next to it in the notes list.
//
// PLANTED DEFECT (reliability, 500 on empty title): there is no length
// check before indexing — title[0] on an empty string panics with an
// index-out-of-range instead of the handler rejecting the request with a
// 400. A recovery middleware keeps the process alive, but the client gets
// a raw 500 for what should be ordinary input validation.
func iconFor(title string) string {
	first := title[0]
	return strings.ToUpper(string(first))
}
