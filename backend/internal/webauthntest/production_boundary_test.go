package webauthntest_test

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const webAuthnTestImportPath = "github.com/ryabinski-labs/discernive/backend/internal/webauthntest"

// This package is test support that imports "testing", which registers test
// flags on the global flag set the moment it is linked in. It is an ordinary
// package rather than a _test.go file because two packages need it
// (internal/auth and internal/routes), and that is exactly what makes this
// guard necessary: nothing in the type system stops a production file from
// importing it, and the cost of doing so is a binary that grows test flags
// and a mail-order authenticator that can mint credentials.
//
// So: only _test.go files may import it. Follows the same compile-free AST
// walk as internal/secrets' TestNoRouteHandlerCallsDecryptForRunDispatch.
func TestOnlyTestFilesImportThisPackage(t *testing.T) {
	root, err := filepath.Abs("../..")
	require.NoError(t, err)

	var offenders []string

	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			// Vendored and build output carry no first-party imports.
			if name := d.Name(); name == "vendor" || name == "testdata" || strings.HasPrefix(name, ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}

		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		file, parseErr := parser.ParseFile(token.NewFileSet(), path, src, parser.ImportsOnly)
		if parseErr != nil {
			return parseErr
		}
		for _, imp := range file.Imports {
			literal, unquoteErr := strconv.Unquote(imp.Path.Value)
			if unquoteErr != nil {
				continue
			}
			if literal == webAuthnTestImportPath {
				rel, _ := filepath.Rel(root, path)
				offenders = append(offenders, rel)
			}
		}
		return nil
	})
	require.NoError(t, err)

	require.Empty(t, offenders,
		"internal/webauthntest is test support and imports \"testing\"; only _test.go files may import it")
}
