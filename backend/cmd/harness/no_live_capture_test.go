package main

// This file is this task's acceptance criterion 7, made mechanical: it
// proves — by parsing the actual Go source, not by trusting a doc comment
// — that no file in this package can read ANTHROPIC_API_KEY, exec a
// subprocess, or open a network connection. Those are the three
// ingredients a live SDK capture needs; ruling all three out for this
// entire package is a stronger guarantee than asserting "the runner is
// never invoked in live mode" against any one call site, because it holds
// even after this package grows more files.

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/stretchr/testify/require"
)

// forbiddenImports are packages a fully-offline CLI has no legitimate
// reason to import: os/exec (subprocess execution — the only way this
// package could shell out to `runner`/`npm`/`node`), and the network
// packages a live SDK call or a control-plane POST would need.
var forbiddenImports = map[string]string{
	"os/exec":   "would let this package exec a subprocess (e.g. the runner CLI) instead of running fully offline",
	"net":       "would let this package open a raw network connection",
	"net/http":  "would let this package make an HTTP call (e.g. to the Anthropic API or a control plane)",
	"net/rpc":   "would let this package make an RPC call",
	"os/signal": "not forbidden for safety reasons, but a fully-offline batch CLI has no legitimate use for it either — a stray dependency worth questioning if this ever fires",
}

// getenvModelCredentialPattern matches os.Getenv/os.LookupEnv (or a bare
// Getenv/LookupEnv after a dot-import, though this codebase doesn't
// dot-import) called with an argument that mentions ANTHROPIC or GEMINI —
// the pattern any code path reading a real or placeholder model credential
// out of the environment would have to match.
//
// ANTHROPIC is still matched even though the runner no longer has an
// Anthropic runtime: this test's job is to keep a live-capture path from
// appearing in a package that must stay fully offline, and the cheapest way
// for one to reappear is against whichever provider someone adds next.
var getenvModelCredentialPattern = regexp.MustCompile(`(?i)(Getenv|LookupEnv)\s*\(\s*"[^"]*(ANTHROPIC|GEMINI)`)

func harnessGoFiles(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(".")
	require.NoError(t, err)
	var files []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if filepath.Ext(e.Name()) == ".go" {
			files = append(files, e.Name())
		}
	}
	require.NotEmpty(t, files, "expected at least one .go file in backend/cmd/harness")
	return files
}

// TestNoForbiddenImports parses every .go file in this package and asserts
// none of them imports os/exec or a network package. Skips
// os/signal deliberately at "not forbidden" severity — see the map comment
// — by only failing on the network/exec entries.
func TestNoForbiddenImports(t *testing.T) {
	fset := token.NewFileSet()
	for _, name := range harnessGoFiles(t) {
		file, err := parser.ParseFile(fset, name, nil, parser.ImportsOnly)
		require.NoError(t, err, "parsing %s", name)

		for _, imp := range file.Imports {
			path := importPath(imp)
			if path == "os/exec" || path == "net" || path == "net/http" || path == "net/rpc" {
				t.Errorf("%s imports %q: %s — cmd/harness must run fully offline and must never invoke the runner in live mode", name, path, forbiddenImports[path])
			}
		}
	}
}

func importPath(imp *ast.ImportSpec) string {
	// imp.Path.Value is the quoted string literal, e.g. `"os/exec"`.
	v := imp.Path.Value
	if len(v) >= 2 {
		return v[1 : len(v)-1]
	}
	return v
}

// TestNoModelCredentialEnvRead asserts no file in this package calls
// os.Getenv/os.LookupEnv with a model-credential-named key. gates.go's
// rendered doc text legitimately mentions those variable names (telling a
// human what to supply to get a real measurement) — that's fine and this
// test does not forbid it; what it forbids is this package ever reading such
// a variable's value out of its own environment.
func TestNoModelCredentialEnvRead(t *testing.T) {
	for _, name := range harnessGoFiles(t) {
		raw, err := os.ReadFile(name)
		require.NoError(t, err)
		require.False(t, getenvModelCredentialPattern.Match(raw),
			"%s calls Getenv/LookupEnv with a model-credential-named key — cmd/harness must never read one", name)
	}
}
