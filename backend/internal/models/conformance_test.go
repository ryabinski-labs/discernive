// Package models_test is the conformance boundary between the Go structs in
// internal/models and the wire schemas the runner emits against
// (runner/src/schemas/*.json). It exists so the two representations cannot
// silently drift: every committed runner fixture must round-trip through
// the matching Go struct and re-validate against the schema, and every
// schema property (walked from the schema itself, not the struct) must have
// a corresponding Go field.
package models_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v5"
	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// schemasDir and samplesDir point at the runner package's committed schemas
// and fixtures — the single source of truth this test validates against.
// Tests run with the package directory as the working directory, so these
// are relative to backend/internal/models.
const (
	schemasDir = "../../../runner/src/schemas"
	samplesDir = "../../../runner/src/schemas/samples"
)

func compileSchema(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	c := jsonschema.NewCompiler()
	c.Draft = jsonschema.Draft2020
	sch, err := c.Compile(filepath.Join(schemasDir, name))
	require.NoError(t, err, "compiling schema %s", name)
	return sch
}

// rawSchemaDoc loads the schema file as a plain JSON document (as opposed to
// the compiled *jsonschema.Schema above) so requireFieldsMirrorSchema can
// walk "properties"/"required"/"$ref" by hand.
func rawSchemaDoc(t *testing.T, name string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(schemasDir, name))
	require.NoError(t, err, "reading schema %s", name)
	var doc map[string]any
	require.NoError(t, json.Unmarshal(data, &doc), "parsing schema %s", name)
	return doc
}

// asAny decodes a Go value through a JSON round-trip into the
// map[string]interface{}/[]interface{} shape jsonschema.Validate expects.
func asAny(t *testing.T, v any) any {
	t.Helper()
	data, err := json.Marshal(v)
	require.NoError(t, err)
	var out any
	require.NoError(t, json.Unmarshal(data, &out))
	return out
}

func loadSample(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(samplesDir, name))
	require.NoError(t, err, "reading sample %s", name)
	return data
}

// -----------------------------------------------------------------------
// Criterion 1: committed fixtures round-trip and validate; a deliberately
// invalid fixture fails validation with an asserted message.
// -----------------------------------------------------------------------

func TestCapabilityMapFixtureRoundTripsAndValidates(t *testing.T) {
	sch := compileSchema(t, "capability_map.schema.json")
	raw := loadSample(t, "capability_map.sample.json")

	var cm models.CapabilityMap
	require.NoError(t, json.Unmarshal(raw, &cm), "unmarshalling committed fixture into models.CapabilityMap")

	require.NoError(t, sch.Validate(asAny(t, cm)), "marshalled models.CapabilityMap must validate against capability_map.schema.json")

	// The marshalled struct must carry the same data as the committed
	// fixture, not just "a" valid document — otherwise Go and the runner
	// could each silently drift to their own interpretation of the schema.
	var original any
	require.NoError(t, json.Unmarshal(raw, &original))
	require.Equal(t, original, asAny(t, cm), "re-marshalled fixture must equal the committed runner sample byte-for-value")
}

func TestFindingFixtureRoundTripsAndValidates(t *testing.T) {
	sch := compileSchema(t, "finding.schema.json")
	raw := loadSample(t, "finding.sample.json")

	var f models.Finding
	require.NoError(t, json.Unmarshal(raw, &f), "unmarshalling committed fixture into models.Finding")

	require.NoError(t, sch.Validate(asAny(t, f)), "marshalled models.Finding must validate against finding.schema.json")

	var original any
	require.NoError(t, json.Unmarshal(raw, &original))
	require.Equal(t, original, asAny(t, f), "re-marshalled fixture must equal the committed runner sample byte-for-value")
}

func TestDimensionResultFixtureRoundTripsAndValidates(t *testing.T) {
	sch := compileSchema(t, "dimension_result.schema.json")
	raw := loadSample(t, "dimension_result.sample.json")

	var dr models.DimensionResult
	require.NoError(t, json.Unmarshal(raw, &dr), "unmarshalling committed fixture into models.DimensionResult")

	require.NoError(t, sch.Validate(asAny(t, dr)), "marshalled models.DimensionResult must validate against dimension_result.schema.json")

	var original any
	require.NoError(t, json.Unmarshal(raw, &original))
	require.Equal(t, original, asAny(t, dr), "re-marshalled fixture must equal the committed runner sample byte-for-value")
}

func TestDeliberatelyInvalidFixturesFailValidation(t *testing.T) {
	t.Run("finding with empty evidence fails minItems", func(t *testing.T) {
		sch := compileSchema(t, "finding.schema.json")
		raw := loadSample(t, "finding.sample.json")

		var f models.Finding
		require.NoError(t, json.Unmarshal(raw, &f))
		f.Evidence = []models.EvidenceItem{} // valid Go value, invalid per schema: minItems 1

		err := sch.Validate(asAny(t, f))
		require.Error(t, err)
		require.Contains(t, err.Error(), "evidence")
		require.Contains(t, err.Error(), "minimum 1 items required")
	})

	t.Run("finding missing recommendation fails required", func(t *testing.T) {
		sch := compileSchema(t, "finding.schema.json")
		raw := loadSample(t, "finding.sample.json")

		doc := asAny(t, mustUnmarshalFinding(t, raw)).(map[string]any)
		delete(doc, "recommendation")

		err := sch.Validate(doc)
		require.Error(t, err)
		require.Contains(t, err.Error(), "missing properties")
		require.Contains(t, err.Error(), "recommendation")
	})

	t.Run("dimension result with out-of-range score fails maximum", func(t *testing.T) {
		sch := compileSchema(t, "dimension_result.schema.json")
		raw := loadSample(t, "dimension_result.sample.json")

		var dr models.DimensionResult
		require.NoError(t, json.Unmarshal(raw, &dr))
		dr.Score = 9 // valid Go int, invalid per schema: maximum 5

		err := sch.Validate(asAny(t, dr))
		require.Error(t, err)
		require.Contains(t, err.Error(), "score")
		require.Contains(t, err.Error(), "must be <= 5")
	})

	t.Run("dimension result blocked without blocked_reason fails the if/then rule", func(t *testing.T) {
		sch := compileSchema(t, "dimension_result.schema.json")
		raw := loadSample(t, "dimension_result.sample.json")

		var dr models.DimensionResult
		require.NoError(t, json.Unmarshal(raw, &dr))
		dr.Confidence = models.ConfidenceBlocked
		dr.BlockedReason = "" // schema requires blocked_reason when confidence == blocked

		err := sch.Validate(asAny(t, dr))
		require.Error(t, err)
		require.Contains(t, err.Error(), "blocked_reason")
	})

	t.Run("capability map with user_removed capability missing exclusion_reason fails the if/then rule", func(t *testing.T) {
		sch := compileSchema(t, "capability_map.schema.json")
		raw := loadSample(t, "capability_map.sample.json")

		var cm models.CapabilityMap
		require.NoError(t, json.Unmarshal(raw, &cm))
		require.NotEmpty(t, cm.Capabilities)
		// The committed fixture's second capability is already
		// provenance=user_removed with an exclusion_reason set — strip it
		// to deliberately break the if/then rule.
		idx := -1
		for i, c := range cm.Capabilities {
			if c.Provenance == models.ProvenanceUserRemoved {
				idx = i
				break
			}
		}
		require.GreaterOrEqualf(t, idx, 0, "fixture must contain a user_removed capability to exercise this rule")
		cm.Capabilities[idx].ExclusionReason = ""

		err := sch.Validate(asAny(t, cm))
		require.Error(t, err)
		require.Contains(t, err.Error(), "exclusion_reason")
	})
}

func mustUnmarshalFinding(t *testing.T, raw []byte) models.Finding {
	t.Helper()
	var f models.Finding
	require.NoError(t, json.Unmarshal(raw, &f))
	return f
}

// -----------------------------------------------------------------------
// Criterion 2: every schema property, walked from the schema (not the
// struct), has a corresponding Go field.
// -----------------------------------------------------------------------

var timeType = reflect.TypeOf(time.Time{})

// resolveRef follows a "$ref": "#/$defs/name" pointer within root. Schemas
// in runner/src/schemas only ever ref into their own $defs, so a single
// hop against root is sufficient.
func resolveRef(root, node map[string]any) map[string]any {
	ref, ok := node["$ref"].(string)
	if !ok {
		return node
	}
	cur := root
	for _, part := range strings.Split(strings.TrimPrefix(ref, "#/"), "/") {
		next, ok := cur[part].(map[string]any)
		if !ok {
			return node
		}
		cur = next
	}
	return cur
}

// jsonFieldsByTag maps the snake_case json tag name of every field on t to
// that field. t must be a struct type.
func jsonFieldsByTag(t reflect.Type) map[string]reflect.StructField {
	out := make(map[string]reflect.StructField, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		tag := f.Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		name := strings.Split(tag, ",")[0]
		if name == "" {
			continue
		}
		out[name] = f
	}
	return out
}

// deref strips pointer indirection down to the underlying type.
func deref(t reflect.Type) reflect.Type {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	return t
}

// requireFieldsMirrorSchema walks node's "properties" (resolving $ref
// against root) and asserts every schema property — required or optional —
// has a same-named Go field on goType, recursing into nested objects and
// array-of-object items. This is driven by the schema, not by goType's own
// field list, so a schema property with no Go field is caught even though
// nothing in Go's reflection would ever surface it on its own.
func requireFieldsMirrorSchema(t *testing.T, root, node map[string]any, goType reflect.Type, path string) {
	t.Helper()
	node = resolveRef(root, node)
	goType = deref(goType)

	props, hasProps := node["properties"].(map[string]any)
	if !hasProps {
		return
	}
	if goType.Kind() != reflect.Struct {
		t.Errorf("%s: schema declares object properties but Go type %s is not a struct", path, goType)
		return
	}

	fields := jsonFieldsByTag(goType)

	// required is a subset of properties' keys here, but check it
	// explicitly and by name so a required property that is missing reads
	// as a clear failure even if the property-loop below changes shape.
	if required, ok := node["required"].([]any); ok {
		for _, r := range required {
			name, _ := r.(string)
			if _, found := fields[name]; !found {
				t.Errorf("%s: schema requires property %q but %s has no json tag for it", path, name, goType)
			}
		}
	}

	for name, propRaw := range props {
		field, found := fields[name]
		if !found {
			t.Errorf("%s: schema property %q has no corresponding field (json tag) on %s", path, name, goType)
			continue
		}

		propSchema, ok := propRaw.(map[string]any)
		if !ok {
			continue
		}
		propSchema = resolveRef(root, propSchema)
		ft := deref(field.Type)

		if ft == timeType {
			continue // leaf: {"type":"string","format":"date-time"}
		}

		if itemsRaw, ok := propSchema["items"]; ok {
			itemsSchema, ok := itemsRaw.(map[string]any)
			if !ok {
				continue
			}
			itemsSchema = resolveRef(root, itemsSchema)
			if _, hasNestedProps := itemsSchema["properties"]; !hasNestedProps {
				continue // array of scalars, nothing to recurse into
			}
			if ft.Kind() != reflect.Slice {
				t.Errorf("%s.%s: schema is an array of objects but Go field %s is %s, not a slice", path, name, field.Name, ft)
				continue
			}
			requireFieldsMirrorSchema(t, root, itemsSchema, deref(ft.Elem()), path+"."+name+"[]")
			continue
		}

		if _, hasNestedProps := propSchema["properties"]; hasNestedProps {
			requireFieldsMirrorSchema(t, root, propSchema, ft, path+"."+name)
		}
	}
}

func TestGoFieldsMirrorEveryCapabilityMapSchemaProperty(t *testing.T) {
	doc := rawSchemaDoc(t, "capability_map.schema.json")
	requireFieldsMirrorSchema(t, doc, doc, reflect.TypeOf(models.CapabilityMap{}), "CapabilityMap")
}

func TestGoFieldsMirrorEveryFindingSchemaProperty(t *testing.T) {
	doc := rawSchemaDoc(t, "finding.schema.json")
	requireFieldsMirrorSchema(t, doc, doc, reflect.TypeOf(models.Finding{}), "Finding")
}

func TestGoFieldsMirrorEveryDimensionResultSchemaProperty(t *testing.T) {
	doc := rawSchemaDoc(t, "dimension_result.schema.json")
	requireFieldsMirrorSchema(t, doc, doc, reflect.TypeOf(models.DimensionResult{}), "DimensionResult")
}

// -----------------------------------------------------------------------
// Criterion 3: every json tag in internal/models is snake_case or "-".
// -----------------------------------------------------------------------

var snakeCaseTag = mustCompileSnakeCase()

func mustCompileSnakeCase() func(string) bool {
	// Deliberately hand-rolled instead of importing regexp for a
	// three-line check: lowercase ASCII letters and digits, words
	// separated by single underscores, no leading/trailing/doubled
	// underscore.
	return func(s string) bool {
		if s == "" {
			return false
		}
		prevUnderscore := true // disallow leading underscore
		for i := 0; i < len(s); i++ {
			c := s[i]
			switch {
			case c >= 'a' && c <= 'z', c >= '0' && c <= '9':
				prevUnderscore = false
			case c == '_':
				if prevUnderscore {
					return false
				}
				prevUnderscore = true
			default:
				return false
			}
		}
		return !prevUnderscore // disallow trailing underscore
	}
}

func TestAllJSONTagsAreSnakeCaseOrDash(t *testing.T) {
	for _, typ := range []reflect.Type{
		reflect.TypeOf(models.CapabilityMap{}),
		reflect.TypeOf(models.DetectedStack{}),
		reflect.TypeOf(models.Capability{}),
		reflect.TypeOf(models.UndocumentedOperation{}),
		reflect.TypeOf(models.PlantedDefect{}),
		reflect.TypeOf(models.Finding{}),
		reflect.TypeOf(models.Location{}),
		reflect.TypeOf(models.EvidenceItem{}),
		reflect.TypeOf(models.Recommendation{}),
		reflect.TypeOf(models.DimensionResult{}),
	} {
		t.Run(typ.Name(), func(t *testing.T) {
			for i := 0; i < typ.NumField(); i++ {
				f := typ.Field(i)
				tag, hasTag := f.Tag.Lookup("json")
				require.True(t, hasTag, "field %s.%s has no json tag", typ.Name(), f.Name)

				name := strings.Split(tag, ",")[0]
				if name == "-" {
					continue
				}
				require.True(t, snakeCaseTag(name), "field %s.%s has json tag %q, want snake_case or \"-\"", typ.Name(), f.Name, name)
			}
		})
	}
}

// -----------------------------------------------------------------------
// Criterion 4: enum constants exist for confidence (including blocked),
// dimension, severity and criticality, and an out-of-enum value fails to
// unmarshal.
// -----------------------------------------------------------------------

func TestEnumConstantsExist(t *testing.T) {
	// This is a compile-time assertion as much as a runtime one: if any of
	// these identifiers are renamed or removed, the package fails to build.
	require.Equal(t, models.Confidence("blocked"), models.ConfidenceBlocked)
	require.Equal(t, models.Confidence("tested"), models.ConfidenceTested)
	require.Equal(t, models.Confidence("partial"), models.ConfidencePartial)
	require.Equal(t, models.Confidence("inferred"), models.ConfidenceInferred)

	require.Equal(t, models.Dimension("functional"), models.DimensionFunctional)
	require.Equal(t, models.Dimension("reliability"), models.DimensionReliability)
	require.Equal(t, models.Dimension("usability"), models.DimensionUsability)
	require.Equal(t, models.Dimension("documentation"), models.DimensionDocumentation)
	require.Equal(t, models.Dimension("visual"), models.DimensionVisual)
	require.Equal(t, models.Dimension("performance"), models.DimensionPerformance)
	require.Equal(t, models.Dimension("security"), models.DimensionSecurity)

	require.Equal(t, models.Severity("critical"), models.SeverityCritical)
	require.Equal(t, models.Severity("high"), models.SeverityHigh)
	require.Equal(t, models.Severity("medium"), models.SeverityMedium)
	require.Equal(t, models.Severity("low"), models.SeverityLow)

	require.Equal(t, models.Criticality("critical"), models.CriticalityCritical)
	require.Equal(t, models.Criticality("high"), models.CriticalityHigh)
	require.Equal(t, models.Criticality("medium"), models.CriticalityMedium)
	require.Equal(t, models.Criticality("low"), models.CriticalityLow)
}

func TestEnumUnmarshalRejectsOutOfEnumValues(t *testing.T) {
	t.Run("confidence", func(t *testing.T) {
		var c models.Confidence
		err := json.Unmarshal([]byte(`"maybe"`), &c)
		require.Error(t, err)
		require.Contains(t, err.Error(), "maybe")
	})

	t.Run("dimension", func(t *testing.T) {
		var d models.Dimension
		err := json.Unmarshal([]byte(`"speed"`), &d)
		require.Error(t, err)
		require.Contains(t, err.Error(), "speed")
	})

	t.Run("severity", func(t *testing.T) {
		var s models.Severity
		err := json.Unmarshal([]byte(`"catastrophic"`), &s)
		require.Error(t, err)
		require.Contains(t, err.Error(), "catastrophic")
	})

	t.Run("criticality", func(t *testing.T) {
		var c models.Criticality
		err := json.Unmarshal([]byte(`"urgent"`), &c)
		require.Error(t, err)
		require.Contains(t, err.Error(), "urgent")
	})

	t.Run("finding rejects an out-of-enum dimension end to end", func(t *testing.T) {
		raw := loadSample(t, "finding.sample.json")
		var doc map[string]any
		require.NoError(t, json.Unmarshal(raw, &doc))
		doc["dimension"] = "not-a-real-dimension"
		mutated, err := json.Marshal(doc)
		require.NoError(t, err)

		var f models.Finding
		err = json.Unmarshal(mutated, &f)
		require.Error(t, err)
		require.Contains(t, err.Error(), "not-a-real-dimension")
	})
}

// evidenceKindEnumFromSchema reads the evidence kind enum out of a schema
// document by walking to it, rather than restating it — the whole point is to
// compare the schema against Go, so a hand-copied list here would compare Go
// against Go.
func evidenceKindEnumFromSchema(t *testing.T, schemaName string, path ...string) []string {
	t.Helper()
	node := any(rawSchemaDoc(t, schemaName))
	for _, key := range path {
		obj, ok := node.(map[string]any)
		require.True(t, ok, "walking %s: %q is not an object", schemaName, key)
		node, ok = obj[key]
		require.True(t, ok, "walking %s: no key %q", schemaName, key)
	}
	raw, ok := node.([]any)
	require.True(t, ok, "%s: enum at %v is not an array", schemaName, path)
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		s, ok := v.(string)
		require.True(t, ok, "%s: enum member %v is not a string", schemaName, v)
		out = append(out, s)
	}
	return out
}

// The evidence vocabulary is shared state between three places — the schema a
// model is told to cite against, the Go enum that ingests what it cited, and
// the runner's producers — and drift between the first two is silent in the
// worst direction. A kind the schema admits but Go rejects does not surface as
// a validation error a reader sees; the finding carrying it simply fails to
// unmarshal and is gone, so a run reports fewer defects than it found and the
// dimension those findings belonged to scores *higher* for it.
//
// That is not hypothetical. `email` left the vocabulary in #212 and came back
// with `runner/src/tools/mail-capture.ts`, and `doc` arrived the same way with
// `doc-capture.ts`; each of those changes had to touch two files that nothing
// held together.
func TestEvidenceKindVocabularyMatchesTheSchema(t *testing.T) {
	citable := evidenceKindEnumFromSchema(t, "finding.schema.json", "$defs", "evidence_item", "properties", "kind", "enum")
	require.NotEmpty(t, citable)

	t.Run("every kind a finding may cite is one Go accepts", func(t *testing.T) {
		for _, kind := range citable {
			var got models.EvidenceKind
			require.NoErrorf(t, json.Unmarshal([]byte(`"`+kind+`"`), &got),
				"finding.schema.json admits evidence kind %q but models.EvidenceKind rejects it: every finding citing it would be dropped on ingest", kind)
			require.Equal(t, models.EvidenceKind(kind), got)
		}
	})

	t.Run("every kind Go accepts is one the schema admits", func(t *testing.T) {
		admitted := make(map[string]bool, len(citable))
		for _, kind := range citable {
			admitted[kind] = true
		}
		for _, kind := range []models.EvidenceKind{
			models.EvidenceKindScreenshot,
			models.EvidenceKindLog,
			models.EvidenceKindAPIResponse,
			models.EvidenceKindTestOutput,
			models.EvidenceKindDoc,
			models.EvidenceKindEmail,
		} {
			require.Truef(t, admitted[string(kind)],
				"models.EvidenceKind carries %q but finding.schema.json does not admit it: nothing can ever emit it", kind)
		}
	})

	// The hand-off's list is what the runner can actually *produce*. It is
	// permitted to be narrower than what a model may cite and is not, any more:
	// `log` was the last citable kind with no producer, and
	// runner/src/tools/console-capture.ts gave it one. Narrower stays the only
	// direction a gap may open — a kind the runner emits and no finding may
	// cite is an artifact nothing can reference.
	t.Run("every kind the runner can produce is one a finding may cite", func(t *testing.T) {
		producible := evidenceKindEnumFromSchema(t, "handoff.schema.json", "properties", "evidence", "items", "properties", "kind", "enum")
		require.NotEmpty(t, producible)
		for _, kind := range producible {
			require.Containsf(t, citable, kind,
				"handoff.schema.json can produce evidence kind %q but finding.schema.json does not admit it: the artifact would exist and nothing could cite it", kind)
		}
	})
}
