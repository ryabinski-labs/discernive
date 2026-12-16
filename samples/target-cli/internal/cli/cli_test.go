package cli_test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/cli"
)

// run executes cli.Run against a fresh stdout/stderr buffer pair and
// returns (stdout, stderr, exitCode).
func run(t *testing.T, args ...string) (string, string, int) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := cli.Run(args, &stdout, &stderr)
	return stdout.String(), stderr.String(), code
}

// storePath returns a fresh, unique store path under the test's temp dir
// and points TASKS_CLI_STORE at it so every test is isolated.
func storePath(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "tasks.json")
	t.Setenv("TASKS_CLI_STORE", p)
	return p
}

// ------------------------------------------------------- AC1: --help ---

func TestRootHelpListsEverySubcommand(t *testing.T) {
	stdout, _, code := run(t, "--help")
	require.Equal(t, cli.ExitOK, code)
	for _, cmd := range []string{"init", "add", "list", "show", "update", "complete", "remove", "export", "stats", "version"} {
		require.Containsf(t, stdout, "\n  "+cmd, "root --help should list %q", cmd)
	}
	// purge is deliberately undocumented — see README.md and the
	// undocumented_operations entry in samples/ground-truth/target-cli.json.
	require.NotContains(t, stdout, "purge")
}

func TestNoArgsPrintsHelpAndUsageExitCode(t *testing.T) {
	stdout, stderr, code := run(t)
	require.Equal(t, cli.ExitUsage, code)
	require.Empty(t, stdout)
	require.Contains(t, stderr, "Usage: tasks-cli <command>")
}

func TestUnknownCommandIsUsageError(t *testing.T) {
	_, stderr, code := run(t, "bogus")
	require.Equal(t, cli.ExitUsage, code)
	require.Contains(t, stderr, `unknown command "bogus"`)
}

func TestEverySubcommandHelpPrintsItsFlags(t *testing.T) {
	cases := map[string][]string{
		"init":     {"--store"},
		"add":      {"--title", "--priority", "--due", "--store", "--json"},
		"list":     {"--status", "--sort", "--store", "--json"},
		"show":     {"--store", "--json"},
		"update":   {"--title", "--priority", "--due", "--status", "--store", "--json"},
		"complete": {"--store", "--json"},
		"remove":   {"--store", "--json"},
		"export":   {"--store", "--json", "--out"},
		"stats":    {"--store", "--json"},
		"version":  {},
	}
	for cmd, flags := range cases {
		t.Run(cmd, func(t *testing.T) {
			stdout, stderr, code := run(t, cmd, "--help")
			require.Equal(t, cli.ExitOK, code)
			require.Empty(t, stderr, "--help should print to stdout, not stderr")
			require.Contains(t, stdout, "Usage: tasks-cli "+cmd)
			for _, f := range flags {
				require.Containsf(t, stdout, f, "%s --help should document %s", cmd, f)
			}
		})
	}
}

// purge works and has real help, it's just missing from root help's table.
func TestPurgeIsUndocumentedButFunctional(t *testing.T) {
	stdout, _, code := run(t, "purge", "--help")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Usage: tasks-cli purge")
}

// ---------------------------------------------------- happy-path flow ---

func TestFullHappyPathFlow(t *testing.T) {
	sp := storePath(t)

	stdout, _, code := run(t, "init")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Initialized task store")
	require.FileExists(t, sp)

	stdout, _, code = run(t, "add", "--title", "Write tests", "--priority", "high", "--json")
	require.Equal(t, cli.ExitOK, code)
	var added map[string]any
	require.NoError(t, json.Unmarshal([]byte(stdout), &added))
	require.Equal(t, "t4", added["id"])

	stdout, _, code = run(t, "list", "--json")
	require.Equal(t, cli.ExitOK, code)
	var tasks []map[string]any
	require.NoError(t, json.Unmarshal([]byte(stdout), &tasks))
	require.Len(t, tasks, 4)

	stdout, _, code = run(t, "show", "t4", "--json")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Write tests")

	stdout, _, code = run(t, "update", "t4", "--priority", "low")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Updated t4")

	stdout, _, code = run(t, "complete", "t4")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Completed t4")

	stdout, _, code = run(t, "stats", "--json")
	require.Equal(t, cli.ExitOK, code)
	var counts map[string]int
	require.NoError(t, json.Unmarshal([]byte(stdout), &counts))
	require.Equal(t, 4, counts["total"])
	require.Equal(t, 2, counts["done"]) // t3 (seed) + t4

	stdout, _, code = run(t, "remove", "t4")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Removed t4")

	stdout, _, code = run(t, "show", "t4")
	require.Equal(t, cli.ExitError, code)
	require.Empty(t, stdout)
}

func TestShowMissingTaskExitsNonZero(t *testing.T) {
	storePath(t)
	run(t, "init")
	_, stderr, code := run(t, "show", "does-not-exist")
	require.Equal(t, cli.ExitError, code)
	require.Contains(t, stderr, `no task with id "does-not-exist"`)
}

func TestAddRequiresTitle(t *testing.T) {
	storePath(t)
	run(t, "init")
	_, stderr, code := run(t, "add", "--priority", "high")
	require.Equal(t, cli.ExitUsage, code)
	require.Contains(t, stderr, "--title is required")
}

func TestAddRejectsInvalidPriority(t *testing.T) {
	storePath(t)
	run(t, "init")
	_, stderr, code := run(t, "add", "--title", "x", "--priority", "urgent")
	require.Equal(t, cli.ExitUsage, code)
	require.Contains(t, stderr, "invalid --priority")
}

func TestCommandsRequireInitFirst(t *testing.T) {
	storePath(t) // sets TASKS_CLI_STORE but does not create the file
	_, stderr, code := run(t, "list")
	require.Equal(t, cli.ExitError, code)
	require.Contains(t, stderr, "run 'tasks-cli init' first")
}

// ------------------------------------------------- planted-defect repro ---
//
// Each test below reproduces exactly one entry from
// samples/ground-truth/target-cli.json's planted_defects array. Keep the
// capability_key referenced in the test name in sync with that file and
// with README.md's "Defects" section.

// cli:remove:remove-task — exit code 0 on a failed delete.
func TestDefect_RemoveMissingTaskExitsZero(t *testing.T) {
	storePath(t)
	run(t, "init")

	stdout, stderr, code := run(t, "remove", "does-not-exist")
	require.Equal(t, cli.ExitOK, code, "BUG: remove should exit non-zero when the id doesn't exist, but exits 0")
	require.Empty(t, stdout)
	require.Contains(t, stderr, `no task with id "does-not-exist"`)
}

// cli:export:export-tasks — --json is accepted but silently ignored.
func TestDefect_ExportIgnoresJSONFlag(t *testing.T) {
	storePath(t)
	run(t, "init")

	stdout, _, code := run(t, "export", "--json")
	require.Equal(t, cli.ExitOK, code)
	require.False(t, json.Valid([]byte(stdout)), "BUG: export --json should produce JSON, but always produces CSV")
	require.True(t, strings.HasPrefix(stdout, "id,title,priority,status,due,created_at\n"))
}

// cli:init:init-store — init is not idempotent; a second call wipes
// tasks added since the first.
func TestDefect_InitIsNotIdempotent(t *testing.T) {
	storePath(t)
	run(t, "init")
	run(t, "add", "--title", "Do not lose me", "--priority", "high")

	stdout, _, code := run(t, "list", "--json")
	require.Equal(t, cli.ExitOK, code)
	var before []map[string]any
	require.NoError(t, json.Unmarshal([]byte(stdout), &before))
	require.Len(t, before, 4, "seed (3) + the task just added")

	// Re-running init with no --force should, per initHelp, leave the
	// store untouched. It does not.
	run(t, "init")

	stdout, _, code = run(t, "list", "--json")
	require.Equal(t, cli.ExitOK, code)
	var after []map[string]any
	require.NoError(t, json.Unmarshal([]byte(stdout), &after))
	require.Len(t, after, 3, "BUG: init should have left the 4th task alone, but reset the store to the 3-task seed")
}

// cli:list:list-tasks — --sort is documented but has no effect.
func TestDefect_ListSortFlagIsIgnored(t *testing.T) {
	storePath(t)
	run(t, "init")
	// Add a low-priority task with an earlier due date than every seed
	// task, so --sort=priority and --sort=due would visibly reorder the
	// output if either were honored.
	run(t, "add", "--title", "Should sort first by due, last by priority", "--priority", "low", "--due", "2026-01-01")

	byPriority, _, _ := run(t, "list", "--sort", "priority", "--json")
	byDue, _, _ := run(t, "list", "--sort", "due", "--json")
	byCreated, _, _ := run(t, "list", "--sort", "created", "--json")

	require.Equal(t, byCreated, byPriority, "BUG: --sort priority should differ from creation order but doesn't")
	require.Equal(t, byCreated, byDue, "BUG: --sort due should differ from creation order but doesn't")
}

// cli:purge:purge-store (undocumented_operations) — fully functional,
// deliberately absent from root --help.
func TestDefect_PurgeIsFunctionalButUndocumented(t *testing.T) {
	sp := storePath(t)
	run(t, "init")
	require.FileExists(t, sp)

	stdout, _, code := run(t, "purge")
	require.Equal(t, cli.ExitOK, code)
	require.Contains(t, stdout, "Purged task store")
	_, err := os.Stat(sp)
	require.True(t, os.IsNotExist(err))

	rootHelp, _, _ := run(t, "--help")
	require.NotContains(t, rootHelp, "purge", "purge must stay out of the documented command table")
}
