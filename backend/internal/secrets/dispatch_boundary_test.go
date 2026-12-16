package secrets_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/stretchr/testify/require"
)

// secretsImportPath is this package's own import path, as it would appear
// in another package's import block.
const secretsImportPath = "github.com/ryabinski-labs/discernive/backend/internal/secrets"

// decryptEntryPoint is the one exported function this test forbids a route
// handler package from calling. Kept as a named constant so the intent
// ("this specific name, not decryption in general") is legible at the call
// site below.
const decryptEntryPoint = "DecryptForRunDispatch"

// routeHandlerPackageDirs lists every directory, relative to this package,
// that AC2 ("no route handler package calls
// [secrets.Manager.DecryptForRunDispatch]") applies to. backend/internal/routes
// is the control plane's only HTTP handler package today (see
// internal/routes/router.go's doc comment on the registry pattern every
// feature file — auth.go, runs.go, healthz.go, and any future
// projects.go — registers into); add a directory here if a second handler
// package is ever introduced.
var routeHandlerPackageDirs = []string{"../routes"}

// TestNoRouteHandlerCallsDecryptForRunDispatch is AC2: it statically parses
// every non-test .go file in each of routeHandlerPackageDirs and fails if
// any of them both (a) imports this package and (b) calls
// DecryptForRunDispatch as a method on anything reached through that
// import's alias. It is a compile-free, dependency-free AST walk — it does
// not require internal/routes to actually depend on internal/secrets today
// (it doesn't yet; nothing in this milestone dispatches a run against a
// sandbox), only that if and when it starts importing this package, this
// one function stays off limits.
func TestNoRouteHandlerCallsDecryptForRunDispatch(t *testing.T) {
	for _, dir := range routeHandlerPackageDirs {
		dir := dir
		t.Run(dir, func(t *testing.T) {
			entries, err := os.ReadDir(dir)
			require.NoError(t, err, "route handler package directory must exist and be readable")

			checked := 0
			for _, entry := range entries {
				if entry.IsDir() || filepath.Ext(entry.Name()) != ".go" || isTestFile(entry.Name()) {
					continue
				}
				checked++
				assertFileDoesNotCallDecryptForRunDispatch(t, filepath.Join(dir, entry.Name()))
			}
			require.Greater(t, checked, 0, "expected at least one production .go file in %s — an empty scan would make this test vacuous", dir)
		})
	}
}

func isTestFile(name string) bool {
	return len(name) > len("_test.go") && name[len(name)-len("_test.go"):] == "_test.go"
}

func assertFileDoesNotCallDecryptForRunDispatch(t *testing.T, path string) {
	t.Helper()

	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
	require.NoErrorf(t, err, "parsing %s", path)

	// Find the local alias this file imports internal/secrets under, if
	// any. No import of this package at all means trivially no call.
	secretsAlias := ""
	imported := false
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		require.NoError(t, err)
		if importPath != secretsImportPath {
			continue
		}
		imported = true
		if imp.Name != nil {
			secretsAlias = imp.Name.Name // explicit alias, including "_" or "."
		} else {
			secretsAlias = "secrets" // package's own declared name
		}
	}
	if !imported {
		return
	}

	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != decryptEntryPoint {
			return true
		}
		// Whatever DecryptForRunDispatch is being called on — a package
		// selector (secrets.DecryptForRunDispatch, unlikely since it's a
		// method) or a value selector (mgr.DecryptForRunDispatch) — a
		// route handler file that imports this package under this alias
		// and calls a method/function of this exact name is what AC2
		// forbids, regardless of the receiver's static type (a handler
		// could hold a *secrets.Manager under any local variable name).
		t.Errorf("%s: forbidden call to %s — the run-dispatch-only decrypt entry point must not be called from a route handler package (imports %q as %q); see internal/secrets/doc.go", path, decryptEntryPoint, secretsImportPath, secretsAlias)
		return true
	})
}
