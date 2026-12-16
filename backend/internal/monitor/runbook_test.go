package monitor

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// repoRoot walks up from this package to the repository root, so the
// runbook assertions below are about the real files an operator opens at
// 03:00 rather than a fixture that agrees with the code by construction.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	require.NoError(t, err)
	for range 6 {
		if _, err := os.Stat(filepath.Join(dir, "go.work")); err == nil {
			return dir
		}
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			return dir
		}
		dir = filepath.Dir(dir)
	}
	t.Fatalf("monitor: could not find the repository root from %s", dir)
	return ""
}

// TestEveryAlertHasARunbook is the structural half of the issue's AC2:
// "every alert links to a runbook that says what to check and what to do."
// A link generated from the alert's own ID cannot be forgotten for one
// alert while present on three — but the file it points at can simply not
// exist, and nothing at runtime would say so. This is what says so.
func TestEveryAlertHasARunbook(t *testing.T) {
	root := repoRoot(t)
	for _, id := range AllAlertIDs() {
		path := filepath.Join(root, id.RunbookPath())
		info, err := os.Stat(path)
		require.NoErrorf(t, err, "alert %q has no runbook at %s", id, id.RunbookPath())
		require.NotZerof(t, info.Size(), "runbook %s is empty", id.RunbookPath())
	}
}

// TestNoRunbookIsOrphaned catches the other direction: a runbook left
// behind for an alert that was renamed or removed. An operator who finds
// it will follow it, and following instructions for a condition that can
// no longer occur is worse than having none.
func TestNoRunbookIsOrphaned(t *testing.T) {
	root := repoRoot(t)
	entries, err := os.ReadDir(filepath.Join(root, "docs", "runbooks"))
	require.NoError(t, err)

	known := map[string]bool{"README.md": true}
	for _, id := range AllAlertIDs() {
		known[string(id)+".md"] = true
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		require.Truef(t, known[entry.Name()],
			"docs/runbooks/%s names no alert — either it is stale, or the alert that owns it is missing from AllAlertIDs", entry.Name())
	}
}

// TestEveryRunbookAnswersTheThreeQuestions pins the shape docs/runbooks/README.md
// promises. A runbook that says what an alert means and stops is a
// glossary entry — the two sections that make it a runbook are the ones
// that tell a responder what to type and what they are allowed to do
// without waking anyone.
func TestEveryRunbookAnswersTheThreeQuestions(t *testing.T) {
	root := repoRoot(t)
	required := []string{"## What this means", "## What to check", "## What to do"}
	for _, id := range AllAlertIDs() {
		body, err := os.ReadFile(filepath.Join(root, id.RunbookPath()))
		require.NoError(t, err)
		text := string(body)
		for _, heading := range required {
			require.Containsf(t, text, heading,
				"runbook %s is missing the %q section", id.RunbookPath(), heading)
		}
		require.Containsf(t, text, "**What it does not mean.**",
			"runbook %s does not say what the alert does NOT mean — the cheapest thing a runbook can do at 03:00 is stop someone chasing the wrong cause", id.RunbookPath())
		require.Containsf(t, text, "Wake someone if:",
			"runbook %s never says when to escalate", id.RunbookPath())
	}
}

// TestRunbookIndexListsEveryAlert keeps docs/runbooks/README.md's table
// honest — it is the page a responder lands on when the alert mail is
// truncated, and a table missing a row is a runbook that cannot be found.
func TestRunbookIndexListsEveryAlert(t *testing.T) {
	root := repoRoot(t)
	body, err := os.ReadFile(filepath.Join(root, "docs", "runbooks", "README.md"))
	require.NoError(t, err)
	index := string(body)
	for _, id := range AllAlertIDs() {
		require.Containsf(t, index, "`"+string(id)+"`",
			"docs/runbooks/README.md does not list alert %q", id)
		require.Containsf(t, index, "("+string(id)+".md)",
			"docs/runbooks/README.md does not link to %s.md", id)
	}
}

// TestAlertIDsAreUniqueAndFilenameSafe: the ID is both a deduplication key
// and a path segment, so a duplicate silently merges two conditions into
// one alert and a slash silently writes the runbook somewhere else.
func TestAlertIDsAreUniqueAndFilenameSafe(t *testing.T) {
	ids := AllAlertIDs()
	seen := map[AlertID]bool{}
	for _, id := range ids {
		require.Falsef(t, seen[id], "alert id %q is declared twice", id)
		seen[id] = true
		require.NotEmpty(t, string(id))
		require.Equalf(t, string(id), filepath.Base(string(id)),
			"alert id %q is not usable as a filename", id)
		require.Falsef(t, strings.ContainsAny(string(id), " \t/\\"),
			"alert id %q contains a character that breaks its runbook path", id)
	}
	sorted := append([]AlertID(nil), ids...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	require.Len(t, ids, len(seen))
}
