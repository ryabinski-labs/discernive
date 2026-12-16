#!/usr/bin/env bats
# AC6 (task "run-execution-wiring"): the run path end to end, offline, with
# ANTHROPIC_API_KEY unset — queued -> running -> completed via the real
# docker-compose stack (the dispatcher/runner worker service actually
# claiming and executing a run, not a mock), then asserting the report,
# findings and events surfaces it produces.
#
# Static checks (grep/config-parse) always run, no daemon required — same
# convention as tests/samples_compose.bats. The live scenario (build+run
# the real stack, drive it over HTTP) is opt-in via E2E_RUN_QA_LIVE=1
# because it builds images and runs containers.
#
# Run with: bats tests/e2e_offline_run.bats
# Live:     E2E_RUN_QA_LIVE=1 bats tests/e2e_offline_run.bats

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  source tests/lib/compose_cleanup.bash
}

# bats-core installs its own EXIT trap around each test process and
# reinstalls it right after the test function returns on the ordinary
# pass/fail path, silently clobbering any `trap ... EXIT` a test sets
# itself (verified directly while building this: a trap set inside the
# live test below never fired). teardown() is what bats-core itself always
# calls after a test — pass, fail, or skipped — so cleanup lives here.
# $engine/$target_container are only set (as globals, not `local`) by the
# live scenario below; compose_cleanup_teardown no-ops for the other,
# static tests in this file. See tests/lib/compose_cleanup.bash and
# tests/bats_teardown_reliability.bats (which demonstrates this fires on a
# non-zero exit without needing docker).
teardown() {
  compose_cleanup_teardown "${engine:-}" "${target_container:-}" "${network:-}"
}

# `run cmd...` followed by a bare `[ "$status" -eq 0 ]` reports only which line
# failed and throws the command's own output away — which is how this suite's
# first failure on the self-hosted pool arrived: `docker compose up -d --build`
# died after two minutes and the log said nothing but "line 109". Whatever the
# builder or the daemon printed is the entire diagnosis, and on a runner we
# cannot attach to it is the only copy.
assert_ok() {
  local what="$1"
  if [ "$status" -ne 0 ]; then
    echo "$what failed (exit $status):" >&2
    echo "$output" >&2
    return 1
  fi
}

# --- static: no NotImplementedError left in run-command.ts ---------------

@test "run-command.ts contains no NotImplementedError and calls runPipeline" {
  # if/return rather than `! grep ...`: a negated command is exempt from
  # `set -e`, so as a non-final line this asserted nothing.
  if grep -q 'NotImplementedError' runner/src/cli/commands/run-command.ts; then
    echo "run-command.ts still contains a NotImplementedError" >&2
    return 1
  fi
  grep -q 'runPipeline(' runner/src/cli/commands/run-command.ts
}

# --- static: docker-compose.yml's runner service is the long-lived worker -

@test "docker-compose.yml's runner service builds the dispatcher entrypoint, not heartbeat, with restart: unless-stopped" {
  block=$(awk '/^  runner:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.yml)
  echo "$block" | grep -q 'backend/cmd/dispatcher/Dockerfile' \
    || { echo "runner service does not build backend/cmd/dispatcher/Dockerfile" >&2; return 1; }
  echo "$block" | grep -qE 'restart:\s*unless-stopped' \
    || { echo "runner service does not carry restart: unless-stopped" >&2; return 1; }
  ! echo "$block" | grep -q 'heartbeat' \
    || { echo "runner service still references the old heartbeat command" >&2; return 1; }
}

@test "no platform service in docker-compose.yml references a sample target" {
  refs=$(grep -vE '^\s*#' docker-compose.yml | grep -E 'target-web|target-api|target-cli' || true)
  [ -z "$refs" ] || { echo "docker-compose.yml references a target outside of comments: $refs" >&2; return 1; }
}

@test "backend/cmd/dispatcher/Dockerfile's build-runner stage COPYs runner/fixtures before the runtime stage COPYs --from it" {
  f=backend/cmd/dispatcher/Dockerfile
  [ -f "$f" ]
  build_runner_block=$(awk '/^FROM deps-runner AS build-runner/{f=1} f{print} /^FROM node:22-alpine AS runtime/{exit}' "$f")
  echo "$build_runner_block" | grep -qE '^COPY runner/fixtures ' \
    || { echo "build-runner stage never COPYs runner/fixtures — the runtime stage's COPY --from=build-runner .../fixtures would fail" >&2; return 1; }
}

# --- static: README/env docs -----------------------------------------------

@test "README.md documents the replay-mode run command and the worker service" {
  grep -q -- '--max-budget-usd' README.md
  grep -q -- '--scope' README.md
  grep -qi 'runner run' README.md
  grep -qi 'worker' README.md
}

@test ".env.example's runner section documents the dispatcher/worker, not the old heartbeat smoke test" {
  ! grep -qi 'heartbeat' .env.example \
    || { echo ".env.example still references the old heartbeat smoke test" >&2; return 1; }
}

# --- live: bring the real stack up and drive one run through it ----------

@test "offline end-to-end: POST /projects/{id}/runs -> queued->running->completed, report/findings/events all populated" {
  if [ "${E2E_RUN_QA_LIVE:-0}" != "1" ]; then
    skip "set E2E_RUN_QA_LIVE=1 to build+run the real stack (builds images, runs containers)"
  fi

  engine=""
  if command -v docker >/dev/null 2>&1; then
    engine="docker"
  elif command -v podman >/dev/null 2>&1; then
    engine="podman"
  else
    skip "neither podman nor docker is available on this host"
  fi

  work="$BATS_TEST_TMPDIR"
  target_container="e2e-offline-run-target-api-$$"
  # engine/target_container are globals (no `local`) so teardown() (defined
  # above) can see them and actually clean up — see tests/lib/compose_cleanup.bash.

  # Clear every active provider credential so a developer/CI shell that has
  # GEMINI_API_KEY or ANTHROPIC_API_KEY exported cannot turn this offline test
  # into a live (billable) run. The runner treats an empty value as unset.
  run ./scripts/ensure-sample-targets-network.sh
  assert_ok "ensure-sample-targets-network.sh"
  # Named services, not a bare `up`. `backend` and `runner` pull in
  # dynamodb-local, mailhog and db-init through depends_on, which is the whole
  # stack this test drives — and leaves out `frontend`, which it never touches.
  #
  # Excluding it is not just economy. frontend is the only service that
  # bind-mounts host paths (./frontend/src, ./index.html, ./vite.config.ts),
  # and a bind mount is resolved by whichever daemon runs the container. On
  # this pool that is the *outer* docker daemon, so those paths are looked up
  # on the outer host, where the job's checkout does not exist. Docker then
  # creates a directory where a file was expected and the run dies:
  #
  #   error mounting ".../frontend/index.html" to rootfs at "/app/index.html":
  #   not a directory: Are you trying to mount a directory onto a file?
  #
  # Same root cause as the published ports this file already works around —
  # paths, like ports, belong to the daemon's host and not to this job.
  run env -u GEMINI_API_KEY -u ANTHROPIC_API_KEY $engine compose up -d --build backend runner
  assert_ok "$engine compose up -d --build backend runner"

  # Discover the actual bound ports/network rather than assuming a fixed
  # range — this must pass under whatever port range .env currently maps
  # to, not just this session's assigned one.
  backend_port=$($engine compose port backend 8080 2>/dev/null | tail -1 | cut -d: -f2)
  mailhog_port=$($engine compose port mailhog 8025 2>/dev/null | tail -1 | cut -d: -f2)
  network=$($engine inspect "$($engine compose ps -q backend)" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')
  [ -n "$backend_port" ]
  [ -n "$mailhog_port" ]
  [ -n "$network" ]

  # On a containerised runner (CI's pool mounts the host docker socket) the
  # ports discovered above are published on the *outer* host, so
  # localhost:<published> is not this stack and never answers. Joining the
  # compose network gives the service names instead, which need no published
  # port at all. A no-op off CI, where localhost is already right — so which
  # of the two addresses works is discovered below, not assumed.
  run ./scripts/ci/join-compose-network.sh join "$network"
  assert_ok "join-compose-network.sh join $network"

  # Wait for backend to answer, on whichever address is the real one here.
  base=""
  for _ in $(seq 1 60); do
    for candidate in "http://backend:8080" "http://localhost:${backend_port}"; do
      if curl -s -f --max-time 2 "${candidate}/healthz" >/dev/null 2>&1; then
        base="$candidate"
        break 2
      fi
    done
    sleep 1
  done
  [ -n "$base" ]

  # Reached the backend by service name => on the compose network, so mailhog
  # is reachable the same way. Reached it on localhost => published ports work
  # here and mailhog's does too. Pairing them keeps one address family per run
  # instead of probing twice.
  if [ "$base" = "http://backend:8080" ]; then
    mailhog_base="http://mailhog:8025"
  else
    mailhog_base="http://localhost:${mailhog_port}"
  fi

  # A throwaway target-api on the platform's own compose network (not the
  # shared docker-compose.samples.yml stack, whose network name collides
  # across concurrently-running tasks on this host) — this is the pattern
  # docker-compose.samples.yml's own header comment describes: "A runner
  # container joins this network only when something explicitly attaches
  # it." No platform service declares this dependency in compose itself.
  run $engine build -t e2e-offline-run-target-api ./samples/target-api
  assert_ok "$engine build ./samples/target-api"
  run $engine run -d --name "$target_container" --network "$network" e2e-offline-run-target-api
  assert_ok "$engine run --network $network e2e-offline-run-target-api"

  # --- auth: magic-link -----------------------------------------------
  email="e2e-$$@testing-platform.local"
  curl -s -X POST "${base}/auth/magic-link" -H 'Content-Type: application/json' -d "{\"email\":\"$email\"}" >/dev/null

  body=""
  for _ in $(seq 1 20); do
    body=$(curl -s "${mailhog_base}/api/v2/messages" \
      | python3 -c "import json,sys
d=json.load(sys.stdin)
for m in d.get('items', []):
    if '$email' in m.get('Content', {}).get('Headers', {}).get('To', [''])[0]:
        print(m['Content']['Body']); break
" 2>/dev/null)
    [ -n "$body" ] && break
    sleep 0.5
  done
  [ -n "$body" ]

  token=$(echo "$body" | grep -oE 'token=[^&"[:space:]]+' | head -1 | cut -d= -f2)
  [ -n "$token" ]

  session=$(curl -s -X POST "${base}/auth/verify" -H 'Content-Type: application/json' -d "{\"token\":\"$token\"}" \
    | python3 -c "import json,sys;print(json.load(sys.stdin)['session_token'])")
  [ -n "$session" ]
  auth=(-H "Authorization: Bearer $session")

  # --- project: repo baked into the runner image, base_url the throwaway
  # target-api on the shared compose network. /healthz (not the bare root,
  # which target-api does not serve) so Mode B's readiness check gets a
  # 2xx — only the literal base_url is probed; capability paths resolve as
  # absolute paths against it regardless (WHATWG URL resolution), and in
  # replay mode the actual per-capability HTTP calls are faked anyway.
  project=$(curl -s -X POST "${base}/projects" "${auth[@]}" -H 'Content-Type: application/json' -d "{
    \"name\": \"e2e offline run\",
    \"repo\": {\"local_path\": \"/app/samples/target-api\"},
    \"base_url\": \"http://${target_container}:7102/healthz\",
    \"non_production_attestation\": true,
    \"scope_preset\": \"quick\"
  }")
  project_id=$(echo "$project" | python3 -c "import json,sys;print(json.load(sys.stdin)['project_id'])")
  [ -n "$project_id" ]

  # --- run: enqueue, then poll for the dispatcher to claim+execute it ---
  run_resp=$(curl -s -X POST "${base}/projects/${project_id}/runs" "${auth[@]}")
  run_id=$(echo "$run_resp" | python3 -c "import json,sys;print(json.load(sys.stdin)['run_id'])")
  [ -n "$run_id" ]
  echo "$run_resp" | grep -q '"status":"queued"'

  # Keep the whole run object, not just the status string. The two ways this
  # loop ends without reaching `completed` — a terminal `failed`, and a run
  # still `queued`/`running` at the deadline — need different fixes and are
  # indistinguishable from the assertion line alone, which is precisely how
  # this test failed on CI with nothing to go on. `error`/`failure_reason`
  # (whatever the run carries) is the backend's own account of why.
  # 5 minutes, not the 60s this waited originally. That 60s was not a
  # considered budget, and it was already spent: the last passing run of this
  # test on the self-hosted pool (PR #161) took ~55s inside this loop — five
  # seconds of headroom on a shared runner. A replayed run does no model call
  # but still snapshots the repo, drives both phases through the fixture and
  # posts the hand-off, and on a slower or busier host that is minutes: the
  # same run takes ~200s under podman on macOS. The loop exits the moment the
  # run reaches a terminal state, so a generous ceiling costs nothing on the
  # passing path and only bounds a genuinely stuck run.
  status="queued"
  run_body=""
  for _ in $(seq 1 150); do
    run_body=$(curl -s "${base}/runs/${run_id}" "${auth[@]}")
    status=$(echo "$run_body" | python3 -c "import json,sys;print(json.load(sys.stdin)['status'])")
    [ "$status" = "completed" ] && break
    [ "$status" = "failed" ] && break
    sleep 2
  done
  if [ "$status" != "completed" ]; then
    echo "run $run_id never reached 'completed' (last status: '$status')" >&2
    echo "last GET /runs/${run_id} body:" >&2
    echo "$run_body" >&2
    echo "run events:" >&2
    curl -s -N --max-time 5 "${base}/runs/${run_id}/events" "${auth[@]}" >&2 || true
  fi
  [ "$status" = "completed" ]

  # --- report: non-zero product_score, coverage_pct, recall_estimate and
  # strategy id (AC4: "a report carrying coverage, recall and strategy id")
  report=$(curl -s "${base}/runs/${run_id}/report" "${auth[@]}")
  score=$(echo "$report" | python3 -c "import json,sys;print(json.load(sys.stdin)['product_score'])")
  python3 -c "import sys; sys.exit(0 if float('$score') > 0 else 1)"
  echo "$report" | grep -q '"coverage_percent"'
  echo "$report" | grep -q '"recall_estimate_percent"'

  strategy=$(echo "$report" | python3 -c "import json,sys;print(json.load(sys.stdin)['scoring_strategy'])")
  [ -n "$strategy" ]
  strategy_integrity=$(echo "$report" | python3 -c "import json,sys;print(json.load(sys.stdin)['score_integrity']['scoring_strategy_id'])")
  [ -n "$strategy_integrity" ]
  echo "$report" | grep -q '"scoring_strategy"'
  echo "$report" | grep -q '"scoring_strategy_id"'

  # --- findings: non-empty ------------------------------------------
  findings=$(curl -s "${base}/runs/${run_id}/findings" "${auth[@]}")
  finding_count=$(echo "$findings" | python3 -c "import json,sys;print(len(json.load(sys.stdin)['findings']))")
  [ "$finding_count" -gt 0 ]

  # --- events: human-readable phase lines, no raw tool_use/tool_result -
  events=$(curl -s -N --max-time 5 "${base}/runs/${run_id}/events" "${auth[@]}" || true)
  echo "$events" | grep -q 'event: phase_started'
  echo "$events" | grep -q 'event: phase_completed'
  # A loop, not two `! echo ... | grep` lines: the first of those was a
  # non-final negated pipeline and so was exempt from `set -e` — raw
  # tool_use frames could leak into the stream and only tool_result would
  # ever be caught.
  for raw in tool_use tool_result; do
    if echo "$events" | grep -qi "$raw"; then
      echo "the run event stream leaks raw $raw frames instead of human-readable phase lines" >&2
      return 1
    fi
  done
}
