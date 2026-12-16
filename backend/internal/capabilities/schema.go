// Package capabilities is the capability-map read/write service backing
// GET/POST /projects/{id}/capabilities, PATCH/DELETE /capabilities/{capId},
// POST /capabilities/{capId}/restore and GET /capabilities/{capId}/history
// (internal/routes/capabilities.go).
package capabilities

import (
	"bytes"
	_ "embed"
	"errors"
	"fmt"

	"github.com/santhosh-tekuri/jsonschema/v5"
)

// jsonschemaValidator wraps a compiled *jsonschema.Schema with the
// string-list violation shape AC5 requires ("returns 400 listing the
// schema violations on failure") instead of leaning on jsonschema.
// ValidationError's own (much noisier, nested) error formatting.
type jsonschemaValidator struct {
	schema *jsonschema.Schema
}

// validate returns one human-readable string per schema violation found in
// doc (the result of json.Unmarshal into `any`), in the order the
// underlying library reports them. A nil/empty return means doc is valid.
func (v *jsonschemaValidator) validate(doc any) []string {
	err := v.schema.Validate(doc)
	if err == nil {
		return nil
	}

	var valErr *jsonschema.ValidationError
	if !errors.As(err, &valErr) {
		return []string{err.Error()}
	}

	var violations []string
	var walk func(e *jsonschema.ValidationError)
	walk = func(e *jsonschema.ValidationError) {
		if len(e.Causes) == 0 {
			violations = append(violations, fmt.Sprintf("%s: %s", e.InstanceLocation, e.Message))
			return
		}
		for _, cause := range e.Causes {
			walk(cause)
		}
	}
	walk(valErr)
	return violations
}

// capabilityMapSchemaJSON is a byte-for-byte copy of
// runner/src/schemas/capability_map.schema.json, embedded so the compiled
// API binary can validate a run-produced map (AC5) without depending on the
// runner package's source tree being present at deploy time (the backend
// Docker image's build context is backend/ alone — see backend/Dockerfile).
// internal/capabilities/schema_conformance_test.go asserts this copy never
// drifts from the canonical file in runner/src/schemas — that file remains
// the single source of truth; this is a synced mirror, not a fork.
//
//go:embed schema/capability_map.schema.json
var capabilityMapSchemaJSON []byte

// compileCapabilityMapSchema compiles the embedded copy once, at Service
// construction — see NewService.
func compileCapabilityMapSchema() (*jsonschema.Schema, error) {
	c := jsonschema.NewCompiler()
	c.Draft = jsonschema.Draft2020
	if err := c.AddResource("capability_map.schema.json", bytes.NewReader(capabilityMapSchemaJSON)); err != nil {
		return nil, fmt.Errorf("capabilities: adding embedded capability_map.schema.json: %w", err)
	}
	sch, err := c.Compile("capability_map.schema.json")
	if err != nil {
		return nil, fmt.Errorf("capabilities: compiling embedded capability_map.schema.json: %w", err)
	}
	return sch, nil
}
