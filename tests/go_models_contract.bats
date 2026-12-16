#!/usr/bin/env bats
# Verifies the contract-go-models acceptance criteria at the repository
# level, as a check independent of backend/internal/models/conformance_test.go
# itself:
#   1. Marshalling every committed fixture struct validates against its
#      schema, and a deliberately invalid fixture fails validation with an
#      asserted message (already exercised inside the Go suite; here we only
#      confirm the Go suite that proves it actually runs and passes).
#   2. A required schema property with no corresponding Go field fails the
#      build (exercised directly against the schema-walking test below).
#   3. Every json tag in internal/models is snake_case or "-" — checked here
#      by scanning every file in the package directory with grep, not by
#      calling into a hardcoded list of Go types. The package's own
#      TestAllJSONTagsAreSnakeCaseOrDash iterates an explicit slice of
#      reflect.Type values; a new struct added to the package but omitted
#      from that slice would carry a bad tag undetected by that test alone.
#      This bats check has no such blind spot: it greps the whole directory.
#   4. Enum constants exist for confidence (including blocked), dimension,
#      severity and criticality (checked here by grepping for the constant
#      identifiers directly in source, independent of the Go test binary).
#
# Run with: bats tests/go_models_contract.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `grep`, `go` — same convention as
# tests/repo_scaffold.bats, tests/backend_dockerfile.bats and
# tests/backend_lint_target.bats.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1 & 2 & 4. the Go conformance suite exists and passes ---------------

@test "backend/internal/models/conformance_test.go exists" {
  [ -f backend/internal/models/conformance_test.go ]
}

@test "go test ./internal/models/... passes (fixture round-trip, schema-field mirror, enum unmarshal)" {
  run bash -c 'cd backend && go test ./internal/models/... -v'
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'TestGoFieldsMirrorEveryCapabilityMapSchemaProperty'
  echo "$output" | grep -q 'TestGoFieldsMirrorEveryFindingSchemaProperty'
  echo "$output" | grep -q 'TestGoFieldsMirrorEveryDimensionResultSchemaProperty'
  echo "$output" | grep -q 'TestDeliberatelyInvalidFixturesFailValidation'
  echo "$output" | grep -q 'TestEnumUnmarshalRejectsOutOfEnumValues'
}

# --- 3. every json tag in the package is snake_case or "-", scanned over --
# the whole directory rather than a hardcoded list of struct types --------

@test "no json tag anywhere in backend/internal/models contains an uppercase letter" {
  run bash -c "! grep -rEn 'json:\"[a-z0-9_]*[A-Z]' backend/internal/models --include='*.go'"
  [ "$status" -eq 0 ]
}

@test "every non-dash json tag in backend/internal/models is snake_case: lowercase/digits, single underscores, no leading/trailing underscore" {
  # Pull every json:"..." tag value out of the package's .go files (skipping
  # "-") and assert each one matches ^[a-z0-9]+(_[a-z0-9]+)*$ — the same
  # rule backend/internal/models/conformance_test.go's snakeCaseTag encodes
  # in Go, checked here against literally every file in the directory.
  tags=$(grep -rhoE 'json:"[^"]*"' backend/internal/models --include='*.go' \
    | sed -E 's/json:"([^",]*).*/\1/' \
    | sort -u)
  [ -n "$tags" ]
  bad=0
  while IFS= read -r tag; do
    [ "$tag" = "-" ] && continue
    [ -z "$tag" ] && continue
    if ! echo "$tag" | grep -qE '^[a-z0-9]+(_[a-z0-9]+)*$'; then
      echo "non-snake_case json tag: $tag" >&2
      bad=1
    fi
  done <<< "$tags"
  [ "$bad" -eq 0 ]
}

# --- 4. required enum constants exist, independent of the test binary ----

@test "Confidence enum constants exist, including ConfidenceBlocked" {
  for const in ConfidenceTested ConfidencePartial ConfidenceInferred ConfidenceBlocked; do
    grep -qE "\\b${const}\\b +Confidence +=" backend/internal/models/enums.go \
      || { echo "missing constant: ${const}" >&2; return 1; }
  done
}

@test "Dimension enum constants exist" {
  for const in DimensionFunctional DimensionReliability DimensionUsability DimensionDocumentation DimensionVisual DimensionPerformance DimensionSecurity; do
    grep -qE "\\b${const}\\b +Dimension +=" backend/internal/models/enums.go \
      || { echo "missing constant: ${const}" >&2; return 1; }
  done
}

@test "Severity enum constants exist" {
  for const in SeverityCritical SeverityHigh SeverityMedium SeverityLow; do
    grep -qE "\\b${const}\\b +Severity +=" backend/internal/models/enums.go \
      || { echo "missing constant: ${const}" >&2; return 1; }
  done
}

@test "Criticality enum constants exist" {
  for const in CriticalityCritical CriticalityHigh CriticalityMedium CriticalityLow; do
    grep -qE "\\b${const}\\b +Criticality +=" backend/internal/models/enums.go \
      || { echo "missing constant: ${const}" >&2; return 1; }
  done
}

@test "Confidence, Dimension, Severity and Criticality each define an UnmarshalJSON method rejecting out-of-enum values" {
  for type in Confidence Dimension Severity Criticality; do
    grep -qE "func \\(\\w+ \\*${type}\\) UnmarshalJSON" backend/internal/models/enums.go \
      || { echo "missing UnmarshalJSON for ${type}" >&2; return 1; }
  done
}
