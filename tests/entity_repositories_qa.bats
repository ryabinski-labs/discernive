#!/usr/bin/env bats
# QA-added regression coverage for entity-repositories (harness/f338b5c8),
# on top of tests/entity_repositories.bats. Each check here targets a gap
# in the original acceptance-criteria coverage rather than re-testing what
# tests/entity_repositories.bats already verifies:
#
#   - AC4 ("run claim is atomic") was only ever exercised with exactly two
#     concurrent claimers. That is the literal wording of the criterion,
#     but it under-tests "atomic": a conditional-write bug could still let
#     a third or later racer slip a second win through while two
#     concurrent callers happen to serialize correctly by luck of request
#     timing. TestRun_ClaimRunHighConcurrency (backend/internal/db/run_test.go)
#     races ten claimers against the same queued run instead of two.
#   - AC5 ("findings ... cannot be persisted with an empty evidence list")
#     was only tested at the repository layer with Evidence left unset
#     (a nil slice in Go). TestFindingRepository_EmptyNonNilEvidenceSliceIsRejected
#     (backend/internal/repository/repository_test.go) covers the same rule
#     for an explicitly-constructed, non-nil, zero-length slice — a
#     realistic shape for a caller that builds evidence by filtering.
#   - AC3 ("a history query returns versions newest-first with actor and
#     timestamp") was verified against internal/db directly for a single
#     capability's own history not leaking, but never through
#     internal/repository's models-typed CapabilityRepository.History with
#     two capabilities in the same project. TestCapabilityRepository_HistoryScopedToOneCapability
#     (backend/internal/repository/repository_test.go) covers that through
#     the public repository API.
#
# Same reachability contract as tests/entity_repositories.bats: DynamoDB
# Local is read from DYNAMODB_ENDPOINT (default http://localhost:26208,
# this repo's own docker-compose.yml port), and every live check skips
# rather than fails when it isn't reachable. No absolute paths, no
# host-specific address.
#
# Run with: bats tests/entity_repositories_qa.bats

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

@test "ten concurrent ClaimRun callers on the same queued run yield exactly one success (AC4, stress)" {
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\` to run this check"
  fi
  run bash -c "cd backend && DYNAMODB_ENDPOINT='$DYNAMODB_ENDPOINT' go test ./internal/db/... -run TestRun_ClaimRunHighConcurrency -race -count=3 -v"
  [ "$status" -eq 0 ]
  # A loop, not two `! echo ... | grep` lines: a negated pipeline is exempt
  # from `set -e`, and neither of these was the last line of the body, so a
  # skipped or failed subtest would have gone unnoticed.
  for marker in SKIP FAIL; do
    if echo "$output" | grep -q -- "--- $marker"; then
      echo "TestRun_ClaimRunHighConcurrency reported --- $marker" >&2
      return 1
    fi
  done
  [ "$(echo "$output" | grep -c -- '--- PASS: TestRun_ClaimRunHighConcurrency')" -eq 3 ]
}

@test "a finding with an explicit non-nil, empty evidence slice is rejected by the repository (AC5)" {
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\` to run this check"
  fi
  run bash -c "cd backend && DYNAMODB_ENDPOINT='$DYNAMODB_ENDPOINT' go test ./internal/repository/... -run TestFindingRepository_EmptyNonNilEvidenceSliceIsRejected -race -count=1 -v"
  [ "$status" -eq 0 ]
  echo "$output" | grep -q -- '--- PASS: TestFindingRepository_EmptyNonNilEvidenceSliceIsRejected'
}

@test "CapabilityRepository.History for one capability never includes another capability's versions (AC3)" {
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\` to run this check"
  fi
  run bash -c "cd backend && DYNAMODB_ENDPOINT='$DYNAMODB_ENDPOINT' go test ./internal/repository/... -run TestCapabilityRepository_HistoryScopedToOneCapability -race -count=1 -v"
  [ "$status" -eq 0 ]
  echo "$output" | grep -q -- '--- PASS: TestCapabilityRepository_HistoryScopedToOneCapability'
}
