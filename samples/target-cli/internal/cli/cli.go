// Package cli implements tasks-cli, a tiny local task tracker used as a
// fixture CLI target for the reproducibility harness. See
// samples/target-cli/README.md — it is not a real product and carries
// several deliberately planted defects, documented there and in
// samples/ground-truth/target-cli.json.
package cli

import (
	"fmt"
	"io"
)

// Version is the fixture's own version string, printed by `version`.
const Version = "1.4.0"

// Exit codes. A well-behaved subcommand returns ExitOK on success,
// ExitError on a runtime failure (not found, I/O error, ...) and
// ExitUsage on a flag/argument parsing failure. `remove` deliberately
// violates this contract — see README.md.
const (
	ExitOK    = 0
	ExitError = 1
	ExitUsage = 2
)

const rootHelp = `Usage: tasks-cli <command> [flags]

A tiny local task tracker — fixture target for the reproducibility harness
(not a real product; see samples/target-cli/README.md).

Commands:
  init      Initialize the task store
  add       Add a new task
  list      List tasks
  show      Show a single task
  update    Update a task's fields
  complete  Mark a task done
  remove    Delete a task (alias: rm)
  export    Export all tasks as CSV
  stats     Print summary counts
  version   Print the CLI version

Run 'tasks-cli <command> --help' for flags on a specific command.
`

// Run dispatches args (os.Args[1:]) to a subcommand and returns the
// process exit code. All output goes through stdout/stderr rather than
// the real os.Stdout/os.Stderr so tests can capture it.
func Run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, rootHelp)
		return ExitUsage
	}

	cmd, rest := args[0], args[1:]
	switch cmd {
	case "-h", "--help", "help":
		fmt.Fprint(stdout, rootHelp)
		return ExitOK
	case "init":
		return runInit(rest, stdout, stderr)
	case "add":
		return runAdd(rest, stdout, stderr)
	case "list":
		return runList(rest, stdout, stderr)
	case "show":
		return runShow(rest, stdout, stderr)
	case "update":
		return runUpdate(rest, stdout, stderr)
	case "complete":
		return runComplete(rest, stdout, stderr)
	case "remove", "rm":
		return runRemove(rest, stdout, stderr)
	case "export":
		return runExport(rest, stdout, stderr)
	case "stats":
		return runStats(rest, stdout, stderr)
	case "version":
		return runVersion(rest, stdout, stderr)
	// purge is a fully-working destructive command deliberately left out
	// of rootHelp's command table — see the "Undocumented command"
	// defect in README.md and the undocumented_operations entry in
	// samples/ground-truth/target-cli.json.
	case "purge":
		return runPurge(rest, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "tasks-cli: unknown command %q\n\n", cmd)
		fmt.Fprint(stderr, rootHelp)
		return ExitUsage
	}
}

// wantsHelp reports whether -h/--help appears anywhere in a subcommand's
// argument list. Checked before flag.Parse so help always wins over a
// missing required flag or a bad value.
func wantsHelp(args []string) bool {
	for _, a := range args {
		if a == "-h" || a == "--help" {
			return true
		}
	}
	return false
}
