package capabilities

import (
	"os"
	"testing"

	"github.com/stretchr/testify/require"
)

// canonicalSchemaPath points at runner/src/schemas/capability_map.schema.json
// — the single source of truth (docs/CONVENTIONS.md) — relative to this
// package's directory, the working directory `go test` uses.
const canonicalSchemaPath = "../../../runner/src/schemas/capability_map.schema.json"

// TestEmbeddedSchemaMatchesCanonical guards against schema/capability_map.
// schema.json (embedded into the API binary, see schema.go's doc comment)
// silently drifting from the canonical runner/src/schemas copy this
// package's embedded copy is supposed to mirror byte-for-byte.
func TestEmbeddedSchemaMatchesCanonical(t *testing.T) {
	canonical, err := os.ReadFile(canonicalSchemaPath)
	require.NoError(t, err, "reading canonical schema")
	require.Equal(t, string(canonical), string(capabilityMapSchemaJSON),
		"backend/internal/capabilities/schema/capability_map.schema.json has drifted from "+
			"runner/src/schemas/capability_map.schema.json — copy the canonical file over the embedded one")
}

func TestCompileCapabilityMapSchemaSucceeds(t *testing.T) {
	_, err := compileCapabilityMapSchema()
	require.NoError(t, err)
}
