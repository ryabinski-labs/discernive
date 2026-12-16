// Package store implements the flat-file JSON store tasks-cli reads and
// writes. It exists only to give the CLI something stateful to operate on
// (fixture only — see samples/target-cli/README.md).
package store

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Task is a single to-do item.
type Task struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Priority  string    `json:"priority"` // low|medium|high
	Status    string    `json:"status"`   // open|done
	Due       string    `json:"due,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// Store is the on-disk shape of the store file.
type Store struct {
	Tasks  []Task `json:"tasks"`
	NextID int    `json:"next_id"`
}

// seedBaseline matches samples/target-api's fixed seed timestamp
// (2026-01-05) so both sample archetypes reset to the same known instant.
var seedBaseline = time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC)

// DefaultPath returns the store path: $TASKS_CLI_STORE if set, else
// ./tasks.json in the current working directory.
func DefaultPath() string {
	if p := os.Getenv("TASKS_CLI_STORE"); p != "" {
		return p
	}
	return "tasks.json"
}

// Exists reports whether a store file is already present at path.
func Exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// Seed returns the fixed 3-task seed data every fresh `init` writes.
func Seed() Store {
	return Store{
		NextID: 4,
		Tasks: []Task{
			{ID: "t1", Title: "Write project README", Priority: "high", Status: "open", Due: "2026-01-10", CreatedAt: seedBaseline, UpdatedAt: seedBaseline},
			{ID: "t2", Title: "Review pull requests", Priority: "medium", Status: "open", Due: "2026-01-07", CreatedAt: seedBaseline.Add(time.Minute), UpdatedAt: seedBaseline.Add(time.Minute)},
			{ID: "t3", Title: "Pay hosting invoice", Priority: "low", Status: "done", CreatedAt: seedBaseline.Add(2 * time.Minute), UpdatedAt: seedBaseline.Add(2 * time.Minute)},
		},
	}
}

// Load reads and parses the store file at path.
func Load(path string) (Store, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return Store{}, fmt.Errorf("reading store %s: %w", path, err)
	}
	var s Store
	if err := json.Unmarshal(b, &s); err != nil {
		return Store{}, fmt.Errorf("parsing store %s: %w", path, err)
	}
	return s, nil
}

// Save writes the store atomically (write-temp-then-rename) so a crash
// mid-write never leaves a truncated store file.
func Save(path string, s Store) error {
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return fmt.Errorf("encoding store: %w", err)
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".tasks-cli-*.tmp")
	if err != nil {
		return fmt.Errorf("creating temp file: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("writing temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("closing temp file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("renaming temp file into place: %w", err)
	}
	return nil
}

// Find returns the index of the task with the given id, or -1.
func (s Store) Find(id string) int {
	for i, t := range s.Tasks {
		if t.ID == id {
			return i
		}
	}
	return -1
}
