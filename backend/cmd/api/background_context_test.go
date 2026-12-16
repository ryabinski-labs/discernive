package main

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// The idle reaper was started with `go reaper.Run(ctx)` where ctx was the
// 30-second startup context. It compiled, it type-checked, it logged a
// cheerful "ephemeral sandbox provisioning enabled" line at every boot — and
// it returned from its first select before the process had finished starting.
// Nothing tore the sandbox down for as long as the feature existed; the only
// symptom was a DigitalOcean node pool that stayed up and a bill.
//
// No runtime test can catch that: the goroutine's death is silent and the
// wiring that kills it is in main. So this reads the source. The rule is
// narrow and mechanical — a goroutine started in this package may not be
// handed the startup context, and may not be handed a context so vaguely
// named that the next person cannot tell which one it is.
func TestNoGoroutineTakesTheStartupContext(t *testing.T) {
	const startupCtxName = "startupCtx"

	// A bare "ctx" is banned in a `go` statement rather than merely
	// discouraged: the original bug was exactly a `ctx` that read like the
	// right one at the call site and was the wrong one two frames up.
	banned := map[string]string{
		startupCtxName: "the startup context is cancelled as soon as wiring returns",
		"ctx":          "an unqualified name hides which lifetime it has; say startupCtx or processCtx",
	}

	entries, err := os.ReadDir(".")
	require.NoError(t, err)

	var offenders []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}

		src, readErr := os.ReadFile(name) //nolint:gosec // G304: fixed to this package's own directory listing
		require.NoError(t, readErr)
		fset := token.NewFileSet()
		file, parseErr := parser.ParseFile(fset, name, src, 0)
		require.NoError(t, parseErr)

		ast.Inspect(file, func(n ast.Node) bool {
			goStmt, ok := n.(*ast.GoStmt)
			if !ok {
				return true
			}
			for _, arg := range goStmt.Call.Args {
				ident, isIdent := arg.(*ast.Ident)
				if !isIdent {
					continue
				}
				if reason, isBanned := banned[ident.Name]; isBanned {
					offenders = append(offenders, filepath.Join(".", name)+":"+
						fset.Position(arg.Pos()).String()[strings.LastIndex(fset.Position(arg.Pos()).String(), ":")+1:]+
						" passes "+ident.Name+" to a goroutine — "+reason)
				}
			}
			return true
		})
	}

	require.Empty(t, offenders,
		"a background goroutine outlives startup and must be given processCtx:\n%s",
		strings.Join(offenders, "\n"))
}

// And the positive half: the reaper is actually started, on the context that
// lives as long as the process. A guard that only forbids the wrong context
// still passes on a build where nobody starts a reaper at all.
func TestIdleReaperIsStartedOnTheProcessContext(t *testing.T) {
	src, err := os.ReadFile("main.go")
	require.NoError(t, err)

	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "main.go", src, 0)
	require.NoError(t, err)

	var started bool
	ast.Inspect(file, func(n ast.Node) bool {
		goStmt, ok := n.(*ast.GoStmt)
		if !ok {
			return true
		}
		sel, ok := goStmt.Call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Run" {
			return true
		}
		recv, ok := sel.X.(*ast.Ident)
		if !ok || recv.Name != "reaper" {
			return true
		}
		require.Len(t, goStmt.Call.Args, 1, "reaper.Run takes exactly one context")
		arg, ok := goStmt.Call.Args[0].(*ast.Ident)
		require.True(t, ok, "reaper.Run's context should be a plainly named variable")
		require.Equal(t, "processCtx", arg.Name,
			"the idle reaper must outlive startup or the sandbox is never torn down")
		started = true
		return true
	})

	require.True(t, started, "no `go reaper.Run(...)` found: nothing reaps the ephemeral sandbox")
}

// The invariant the reaper needed and did not have: the startup deadline
// must not reach anything started for the life of the process. This is the
// bug expressed as an assertion — with the old wiring the two were one
// context, so cancelling construction cancelled the reaper too.
func TestRunContexts_StartupDeadlineDoesNotReachTheProcessContext(t *testing.T) {
	parent, cancelParent := context.WithCancel(context.Background())
	defer cancelParent()

	startupCtx, processCtx, stop := runContexts(parent)
	defer stop()

	deadline, ok := startupCtx.Deadline()
	require.True(t, ok, "construction must be bounded, or a hung dial hangs the boot")
	require.WithinDuration(t, time.Now().Add(startupTimeout), deadline, time.Second)

	_, hasDeadline := processCtx.Deadline()
	require.False(t, hasDeadline,
		"the process context must outlive every timeout; a deadline here is a background worker with an expiry date")

	require.NoError(t, processCtx.Err(), "nothing has asked the process to stop")
}

// Wiring finishing must not stop the reaper, and shutdown must.
func TestRunContexts_StopEndsBothAndParentCancellationPropagates(t *testing.T) {
	parent, cancelParent := context.WithCancel(context.Background())
	startupCtx, processCtx, stop := runContexts(parent)

	stop()
	require.Error(t, startupCtx.Err())
	require.Error(t, processCtx.Err(), "stop() is shutdown: both contexts end")

	// And a parent that goes away takes them with it, so a caller cannot end
	// up holding a live process context after its own has been cancelled.
	cancelParent()
	nestedStartup, nestedProcess, nestedStop := runContexts(parent)
	defer nestedStop()
	require.Error(t, nestedStartup.Err())
	require.Error(t, nestedProcess.Err())
}
