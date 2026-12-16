package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/store"
)

func printJSON(w io.Writer, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(w, string(b))
	return err
}

func loadStoreOrError(path string, stderr io.Writer, cmd string) (store.Store, bool) {
	if !store.Exists(path) {
		fmt.Fprintf(stderr, "tasks-cli: %s: no store at %s — run 'tasks-cli init' first\n", cmd, path)
		return store.Store{}, false
	}
	s, err := store.Load(path)
	if err != nil {
		fmt.Fprintf(stderr, "tasks-cli: %s: %v\n", cmd, err)
		return store.Store{}, false
	}
	return s, true
}

func validPriority(p string) bool {
	switch p {
	case "low", "medium", "high":
		return true
	}
	return false
}

func validStatus(s string) bool {
	switch s {
	case "open", "done":
		return true
	}
	return false
}

func isOverdue(t store.Task, asOf time.Time) bool {
	if t.Status == "done" || t.Due == "" {
		return false
	}
	due, err := time.Parse("2006-01-02", t.Due)
	if err != nil {
		return false
	}
	return due.Before(asOf)
}
