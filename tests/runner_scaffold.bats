#!/usr/bin/env bats
# Verifies the runner-scaffold acceptance criteria that the runner's own
# `npm test` (vitest) suite does not — and cannot — cover on its own:
#   directory layout, tsconfig strictness flags, and the Dockerfile's
#   non-root user. These are static/structural checks with no network access,
#   no absolute paths and no dependency on this host beyond `bats`, `grep`
#   and `node`.
#
# The one check that builds the real image is opt-in behind
# RUNNER_IMAGE_QA_LIVE=1, the same convention as tests/backend_dockerfile.bats
# and tests/target_api_sample.bats: it pulls base images over the network and
# needs a working container engine, which is not something the contract-test
# step can assume of every runner (see .github/workflows/ci.yml). The image
# it builds is also built by the integration step's compose stack on every
# run, so the default path loses no coverage.
#
# Run with: bats tests/runner_scaffold.bats
# Live:     RUNNER_IMAGE_QA_LIVE=1 bats tests/runner_scaffold.bats

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. required src/ subdirectories exist (AC 5) ------------------------

@test "runner/src/phases exists" {
  [ -d runner/src/phases ]
}

@test "runner/src/schemas exists" {
  [ -d runner/src/schemas ]
}

@test "runner/src/transport exists" {
  [ -d runner/src/transport ]
}

@test "runner/src/record exists" {
  [ -d runner/src/record ]
}

@test "runner/src/prompts exists" {
  [ -d runner/src/prompts ]
}

@test "empty required src/ subdirectories carry a .gitkeep so git tracks them" {
  for dir in runner/src/phases runner/src/schemas runner/src/transport runner/src/prompts; do
    # "empty" here means it holds no real source files (only .gitkeep, if any
    # file at all). If it is genuinely empty, git would not track it without
    # a placeholder.
    non_gitkeep=$(find "$dir" -maxdepth 1 -type f ! -name '.gitkeep' | wc -l | xargs)
    if [ "$non_gitkeep" -eq 0 ]; then
      [ -f "$dir/.gitkeep" ] || { echo "$dir is empty but has no .gitkeep" >&2; return 1; }
    fi
  done
}

# --- 2. tsconfig.json strictness (AC 3) -----------------------------------

@test "runner/tsconfig.json sets strict: true" {
  run node -e "process.exit(require('./runner/tsconfig.json').compilerOptions.strict === true ? 0 : 1)"
  [ "$status" -eq 0 ]
}

@test "runner/tsconfig.json sets noUncheckedIndexedAccess: true" {
  run node -e "process.exit(require('./runner/tsconfig.json').compilerOptions.noUncheckedIndexedAccess === true ? 0 : 1)"
  [ "$status" -eq 0 ]
}

# --- 3. Dockerfile runs as non-root (AC 4) --------------------------------
#
# These assert the image a dispatched run actually executes inside, which
# ADR-0008 made the combined dispatcher+runner image. They used to name
# runner/Dockerfile, and kept passing after nothing built that file any more —
# so the non-root guarantee below was being made about an image that never
# ran, while the one that did run was unasserted. Naming the built artifact is
# what keeps AC 4 a real guarantee rather than a statement about a dead file.
RUNNER_IMAGE_DOCKERFILE=backend/cmd/dispatcher/Dockerfile

@test "the runner image's Dockerfile exists" {
  [ -f "$RUNNER_IMAGE_DOCKERFILE" ]
}

@test "the runner image declares a non-root USER before its entrypoint" {
  # The last USER instruction in the file governs the final runtime image.
  last_user=$(grep -E '^\s*USER\s+' "$RUNNER_IMAGE_DOCKERFILE" | tail -n1 | awk '{print $2}')
  [ -n "$last_user" ]
  [ "$last_user" != "root" ]
  [ "$last_user" != "0" ]
}

@test "the runner image's final USER instruction comes after its last FROM (applies to the runtime stage, not just an intermediate build stage)" {
  last_from_line=$(grep -n -E '^\s*FROM\s+' "$RUNNER_IMAGE_DOCKERFILE" | tail -n1 | cut -d: -f1)
  last_user_line=$(grep -n -E '^\s*USER\s+' "$RUNNER_IMAGE_DOCKERFILE" | tail -n1 | cut -d: -f1)
  [ -n "$last_from_line" ]
  [ -n "$last_user_line" ]
  [ "$last_user_line" -gt "$last_from_line" ]
}

# --- 4. `--help` actually lists all three subcommands with their flags (AC 2) ---

@test "node dist/index.js --help lists run, record and replay with their flags (skips if runner deps are not installed)" {
  if [ ! -d runner/node_modules ]; then
    skip "runner/node_modules not installed — run 'cd runner && npm ci' first"
  fi

  ( cd runner && npm run build >/dev/null 2>&1 )
  [ -f runner/dist/index.js ] || { echo "build did not produce runner/dist/index.js" >&2; return 1; }

  run node runner/dist/index.js --help
  [ "$status" -eq 0 ]

  for needle in \
    'run' 'record' 'replay' \
    '--project' '--run-id' '--max-budget-usd' '--scope' \
    '--fixture' '--verbose' '--help' '--version'; do
    echo "$output" | grep -qF -- "$needle" \
      || { echo "missing \"$needle\" from --help output" >&2; return 1; }
  done
}

# Full container build + `id` check — opt-in, because it needs the network and
# a container engine that can actually build, which the contract-test step's
# runner pool does not guarantee. The same combined image is built by
# `make test-bats`' compose stack on every CI run.
@test "the built runner image actually runs as a non-root uid (opt-in, network required)" {
  if [ "${RUNNER_IMAGE_QA_LIVE:-0}" != "1" ]; then
    skip "set RUNNER_IMAGE_QA_LIVE=1 to build+run the real image (pulls base images over the network)"
  fi

  # On PATH is not the same as usable: podman in particular is often installed
  # with no machine/socket running, and every command then fails with exit 125.
  # Probe each candidate and take the first that can actually answer.
  engine=""
  for candidate in podman docker; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" info >/dev/null 2>&1; then
      engine="$candidate"
      break
    fi
  done
  if [ -z "$engine" ]; then
    skip "no working podman or docker on this machine"
  fi

  tag="runner-scaffold-bats-test:latest"
  # Repo root is the build context: the combined image copies both the Go
  # dispatcher and the Node runner, so a runner/-scoped context cannot build it.
  run "$engine" build -t "$tag" -f "$RUNNER_IMAGE_DOCKERFILE" .
  if [ "$status" -ne 0 ]; then
    echo "$engine build failed (exit $status):" >&2
    echo "$output" >&2
    return 1
  fi

  run "$engine" run --rm --entrypoint "" "$tag" id -u
  if [ "$status" -ne 0 ]; then
    echo "$engine run failed (exit $status):" >&2
    echo "$output" >&2
    "$engine" rmi "$tag" >/dev/null 2>&1 || true
    return 1
  fi
  "$engine" rmi "$tag" >/dev/null 2>&1 || true
  [ "$output" != "0" ] || { echo "container ran as root (id -u printed 0)" >&2; return 1; }
}
