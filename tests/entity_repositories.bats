#!/usr/bin/env bats
# Verifies the entity-repositories acceptance criteria at the repository
# level, independent of backend/internal/db and backend/internal/repository's
# own test suites:
#   1. Every repository method takes context.Context and returns apperr
#      sentinels rather than raw AWS errors.
#   2. Soft-removing a capability retains the item, sets removed and
#      excluded_from_scoring, stores reason/actor, and stays listed.
#   3. Each capability mutation writes a new GSI1 version; history is
#      newest-first with actor and timestamp.
#   4. Run claim is atomic: two concurrent claims of the same queued run
#      yield exactly one success and one ErrConflict.
#   5. Findings store their evidence references and cannot be persisted
#      with an empty evidence list.
#
# Structural checks (imports, signatures) always run. The live-DynamoDB
# checks run the actual Go tests against DynamoDB Local when it is
# reachable at DYNAMODB_ENDPOINT (default http://localhost:26208, the
# fixed port this repo's own docker-compose.yml assigns to it — see the
# comment there); when it is not reachable they skip, not fail, the same
# way backend/internal/db and backend/internal/repository's own suites do
# (`make up` starts it). No absolute paths, no host-specific address.
#
# Run with: bats tests/entity_repositories.bats

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  DYNAMODB_ENDPOINT="${DYNAMODB_ENDPOINT:-http://localhost:26208}"
}

dynamodb_reachable() {
  local hostport="${DYNAMODB_ENDPOINT#http://}"
  hostport="${hostport%%/*}"
  local host="${hostport%%:*}"
  local port="${hostport##*:}"
  (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null
}

# --- structural checks: no live dependency --------------------------------

@test "internal/repository never imports the AWS SDK directly (AC1: raw AWS errors cannot leak past internal/db)" {
  run bash -c "grep -rl 'aws-sdk-go-v2' backend/internal/repository/*.go"
  [ "$status" -ne 0 ]
  [ -z "$output" ]
}

@test "every repository method with parameters takes ctx context.Context as its first argument (AC1)" {
  # Every "func (r *XRepository) Name(" line in a non-test file is either a
  # zero-arg-besides-ctx method (ctx context.Context is the first thing
  # after the paren) — scanned across the whole package, not a hardcoded
  # list of methods.
  files=$(find backend/internal/repository -maxdepth 1 -name '*.go' ! -name '*_test.go')
  [ -n "$files" ]
  bad=0
  for f in $files; do
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      echo "$line" | grep -q 'ctx context.Context' || { echo "missing ctx context.Context: $f: $line" >&2; bad=1; }
    done < <(grep -E '^func \(r \*[A-Za-z]+Repository\) [A-Za-z]+\(' "$f")
  done
  [ "$bad" -eq 0 ]
}

@test "internal/db/transact.go maps DynamoDB conditional-check failures to apperr.ErrConflict (AC1, AC4)" {
  [ -f backend/internal/db/transact.go ]
  grep -q 'isConditionalCheckFailed' backend/internal/db/transact.go
  grep -rq 'apperr.ErrConflict' backend/internal/db/run.go
}

@test "PutFinding rejects an empty evidence list before any network call (AC5)" {
  grep -q 'len(f.Evidence) == 0' backend/internal/db/finding.go
  grep -q 'apperr.ErrInvalidInput' backend/internal/db/finding.go
}

@test "RemoveCapability sets removed, excluded_from_scoring and stores reason/actor without deleting the item (AC2)" {
  grep -q 'cap.Removed = true' backend/internal/db/capability.go
  grep -q 'cap.ExcludedFromScoring = true' backend/internal/db/capability.go
  grep -q 'cap.ExclusionReason = reason' backend/internal/db/capability.go
  # ListCapabilitiesByProject applies no filter, so a removed item stays listed.
  ! grep -q 'Removed' <(sed -n '/func (c \*Client) ListCapabilitiesByProject/,/^}/p' backend/internal/db/capability.go | grep -v '^//')
}

@test "PutCapability and RemoveCapability both write the capability item and a GSI1 version in one transaction (AC3)" {
  grep -q 'writeCapabilityAndVersion' backend/internal/db/capability.go
  grep -q 'TransactWriteItems' backend/internal/db/capability.go
  grep -q 'GSI1PK' backend/internal/db/capability.go
}

# --- live-DynamoDB checks: run the real Go tests --------------------------

@test "go test ./internal/db/... covers AC2/AC3/AC4/AC5 by name and passes against DynamoDB Local" {
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\` to run this check"
  fi
  run bash -c "cd backend && DYNAMODB_ENDPOINT='$DYNAMODB_ENDPOINT' go test ./internal/db/... -race -count=1 -v"
  [ "$status" -eq 0 ]
  echo "$output" | grep -q -- '--- PASS: TestCapability_RemoveIsSoftAndStaysListed'
  echo "$output" | grep -q -- '--- PASS: TestCapability_VersionHistory_NewestFirst'
  echo "$output" | grep -q -- '--- PASS: TestRun_ClaimRunConcurrent'
  echo "$output" | grep -q -- '--- PASS: TestPutFinding_RequiresNonEmptyEvidence'
  echo "$output" | grep -q -- '--- PASS: TestFinding_EvidenceRoundTrips'
  ! echo "$output" | grep -q -- '--- FAIL'
}

@test "go test ./internal/repository/... covers AC1-AC5 through the repository API and passes against DynamoDB Local" {
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\` to run this check"
  fi
  run bash -c "cd backend && DYNAMODB_ENDPOINT='$DYNAMODB_ENDPOINT' go test ./internal/repository/... -race -count=1 -v"
  [ "$status" -eq 0 ]
  echo "$output" | grep -q -- '--- PASS: TestCapabilityRepository_SoftRemoveStaysListedAndVersioned'
  echo "$output" | grep -q -- '--- PASS: TestCapabilityRepository_RemoveMissingIsNotFound'
  echo "$output" | grep -q -- '--- PASS: TestRunRepository_ClaimIsAtomic'
  echo "$output" | grep -q -- '--- PASS: TestFindingRepository_RequiresEvidence'
  echo "$output" | grep -q -- '--- PASS: TestTenantProjectEvidenceEventRepositories_NotFoundIsSentinel'
  ! echo "$output" | grep -q -- '--- FAIL'
}

@test "the two concurrent ClaimRun calls in TestRun_ClaimRunConcurrent actually run against a live table (not both skipped)" {
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\` to run this check"
  fi
  run bash -c "cd backend && DYNAMODB_ENDPOINT='$DYNAMODB_ENDPOINT' go test ./internal/db/... -run TestRun_ClaimRunConcurrent -race -count=5 -v"
  [ "$status" -eq 0 ]
  # if/return rather than `! echo ... | grep`: a negated pipeline is exempt
  # from `set -e`, and this one is not the last line, so it asserted nothing
  # — precisely the "both skipped" case the test name promises to catch.
  if echo "$output" | grep -q -- '--- SKIP'; then
    echo "TestRun_ClaimRunConcurrent skipped instead of running against the live table" >&2
    return 1
  fi
  [ "$(echo "$output" | grep -c -- '--- PASS: TestRun_ClaimRunConcurrent')" -eq 5 ]
}
