// Command harness is the reproducibility harness CLI (docs/PRD.md §11
// NFR-9, NFR-14, NFR-15, NFR-16; docs/PRD.md §13's M0 exit criteria).
//
// It runs fully offline: it reads only files already committed to this
// repository, never reads ANTHROPIC_API_KEY, never execs a subprocess,
// never opens a network connection, and never invokes the runner (runner/)
// in live mode. no_live_capture_test.go statically asserts this package
// contains no code path that could do any of those things.
//
// Today it has one command, "gates" — which is also what running the
// binary with no arguments does, because the root Makefile's `gates`
// target runs `go run ./cmd/harness` with no positional argument (see
// docs/adr/0007-fix-makefile-gates-cwd.md; the Makefile is otherwise
// frozen). `gates` writes docs/m0-gates.md and prints the same content to
// stdout: every one of the four M0 gates as the literal word UNMEASURED,
// because every fixture committed to this repository is
// capture:"synthetic" and computing a gate over a synthetic fixture would
// be circular. See gates.go for the reasoning and corpus.go for how the
// fixture corpus is inventoried.
package main

import (
	"fmt"
	"io"
	"os"
)

func main() {
	os.Exit(runMain(os.Args[1:], os.Stdout, os.Stderr))
}

// runMain is main's testable core: it never calls os.Exit itself, so tests
// can assert on the returned exit code directly instead of forking a
// subprocess.
func runMain(args []string, stdout, stderr io.Writer) int {
	cmd, strict, err := parseArgs(args)
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "harness:", err)
		return 2
	}

	switch cmd {
	case "gates":
		return runGates(strict, stdout, stderr)
	default:
		// parseArgs never returns a cmd other than "gates" today; this
		// branch exists so adding a second command later can't silently
		// fall through to gates behavior by mistake.
		_, _ = fmt.Fprintf(stderr, "harness: unknown command %q\n", cmd)
		return 2
	}
}

// runGates builds the M0 gates report, writes docs/m0-gates.md, prints the
// identical content to stdout (so the file and the CLI output can never
// drift from each other — criterion 2 checks both), and returns the
// process exit code.
//
// --strict does not change what's computed or printed. It exists so a
// future CI pipeline can treat "no gate is backed by live data yet" as a
// hard failure once that's supposed to be different, without changing
// `make gates`'s own contract of exiting 0 offline today (docs/adr/0007;
// this task's acceptance criterion 1).
func runGates(strict bool, stdout, stderr io.Writer) int {
	root, err := repoRoot()
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "harness gates:", err)
		return 1
	}
	return runGatesForRoot(root, strict, stdout, stderr)
}

// runGatesForRoot is runGates' testable core: it takes repoRoot as a
// parameter instead of resolving the real repository, so tests can assert
// --strict's exit-code contract (fails while any gate is UNMEASURED,
// succeeds once every gate is a computed number) against a corpus built
// specifically to be in one state or the other — not against this
// repository's own real fixture corpus, whose measured/unmeasured mix
// changes independently of this package (more live capture, a fixed
// scoring bug, a new pricing.json) and must never be a hidden precondition
// a test silently depends on. runGates (used by main.go and by every other
// test in this package that intentionally exercises the real repository,
// e.g. TestDocsM0GatesMdMatchesGeneratedText) is a thin wrapper around
// this that always resolves the real root.
func runGatesForRoot(root string, strict bool, stdout, stderr io.Writer) int {
	report, err := BuildGatesReport(root)
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "harness gates:", err)
		return 1
	}

	if err := report.WriteDoc(root); err != nil {
		_, _ = fmt.Fprintln(stderr, "harness gates:", err)
		return 1
	}

	_, _ = fmt.Fprint(stdout, report.Text())

	if strict && !report.AllMeasured() {
		_, _ = fmt.Fprintln(stderr, "harness gates --strict: not every M0 gate is backed by live capture data yet — see docs/m0-gates.md")
		return 1
	}
	return 0
}

// parseArgs resolves argv into a command name (defaulting to "gates" when
// no positional argument is given at all, matching `go run ./cmd/harness`
// with no arguments) and whether --strict was passed.
func parseArgs(args []string) (cmd string, strict bool, err error) {
	cmd = "gates"
	for _, a := range args {
		switch a {
		case "--strict":
			strict = true
		case "gates":
			cmd = "gates"
		default:
			return "", false, fmt.Errorf("unrecognized argument %q (want \"gates\" and/or \"--strict\")", a)
		}
	}
	return cmd, strict, nil
}
