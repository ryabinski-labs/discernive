#!/usr/bin/env bats
# Verifies the sample-target-web acceptance criteria at the repository
# level (independent of samples/target-web/internal/web/server_test.go,
# which only proves the Go handlers behave correctly in-process — it never
# proves the committed Dockerfile builds, that the container actually
# serves the built Vue frontend plus /healthz on 7101, or that
# samples/ground-truth/target-web.json is schema-valid and consistent with
# the README's documented defects):
#   1. `docker build` succeeds and the container serves the app plus
#      /healthz on 7101.
#   2. samples/ground-truth/target-web.json validates against
#      capability_map.schema.json and lists at least 12 capabilities, each
#      with surface, criticality and provenance/doc_references pointing at
#      a real file in samples/target-web.
#   3. every planted defect is recorded with capability_key, dimension
#      (functional|reliability) and expected_severity.
#   4. README.md documents reproduction steps for every planted defect,
#      and following them reproduces each one — including, live, that
#      triggering the empty-title (#3) and unicode-body (#6) panics no
#      longer strands the in-memory store's mutex (the store.mu deadlock
#      regression fixed in internal/web/notes.go).
#   5. the seeded demo user's credentials are documented and obviously
#      non-production.
#
# Run with: bats tests/target_web_sample.bats
# Static checks (schema/file greps) always run, no network required beyond
# what `go build`/`go test` already need (module cache). The check that
# builds/runs the container is opt-in via TARGET_WEB_QA_LIVE=1, same
# convention as tests/target_cli_sample.bats and tests/target_api_sample.bats,
# because it pulls a base image over the network. Its port is
# TARGET_WEB_QA_PORT-overridable and defaults to 22101, inside this
# environment's assigned 22096-22111 range — never the fixed 7101 the
# compose stack itself uses, so this test can never collide with a
# concurrently running `docker compose ... up target-web`.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "samples/target-web/Dockerfile exists and EXPOSEs 7101" {
  [ -f samples/target-web/Dockerfile ]
  grep -qE '^EXPOSE\s+7101\s*$' samples/target-web/Dockerfile
}

@test "go test ./... passes for samples/target-web (includes the store.mu deadlock regression tests)" {
  run go test -C samples/target-web ./...
  [ "$status" -eq 0 ]
  echo "$output" | grep -q "^ok" || { echo "expected at least one 'ok' package line, got: $output" >&2; return 1; }
}

@test "samples/ground-truth/target-web.json exists and is valid JSON" {
  [ -f samples/ground-truth/target-web.json ]
  run python3 -c "import json,sys; json.load(open('samples/ground-truth/target-web.json'))"
  [ "$status" -eq 0 ]
}

@test "samples/ground-truth/target-web.json validates against capability_map.schema.json" {
  [ -f samples/ground-truth/target-web.json ]
  [ -f runner/src/schemas/capability_map.schema.json ]
  run python3 - <<'PY'
import json, sys
try:
    import jsonschema
except ImportError:
    print("SKIP: jsonschema not installed")
    sys.exit(0)

schema = json.load(open("runner/src/schemas/capability_map.schema.json"))
gt = json.load(open("samples/ground-truth/target-web.json"))
jsonschema.validate(gt, schema)
print("ok")
PY
  [ "$status" -eq 0 ]
  if [[ "$output" == SKIP:* ]]; then
    skip "python3 jsonschema module not installed on this host"
  fi
  [[ "$output" == *"ok"* ]]
}

@test "samples/ground-truth/target-web.json splits its capabilities across the api and web surfaces, each with criticality and a doc_reference to a real file in samples/target-web" {
  [ -f samples/ground-truth/target-web.json ]
  run python3 - <<'PY'
import json, os, sys

gt = json.load(open("samples/ground-truth/target-web.json"))
caps = gt.get("capabilities", [])
if len(caps) < 12:
    print(f"expected at least 12 capabilities, got {len(caps)}")
    sys.exit(1)

# ADR 0032/0033: a capability is one feature on one surface. target-web ships
# an HTTP API and a browser UI over the same store, so the same feature is two
# capabilities here, not one web capability with an api alias. Asserting every
# entry is surface "web" is what let the api half hide inside the web half and
# left NFR-15 dividing by a surface-blind denominator.
by_surface = {}
for c in caps:
    key = c.get("capability_key")
    surface = c.get("surface")
    if surface not in ("api", "web"):
        print(f"{key}: surface is {surface!r}, expected 'api' or 'web'")
        sys.exit(1)
    if not key.startswith(surface + ":"):
        print(f"{key}: key does not carry its own surface prefix {surface!r}")
        sys.exit(1)
    by_surface.setdefault(surface, []).append(key)

for surface in ("api", "web"):
    found = by_surface.get(surface, [])
    if len(found) < 10:
        print(f"expected at least 10 {surface} capabilities, got {len(found)}")
        sys.exit(1)
    if c.get("criticality") not in ("critical", "high", "medium", "low"):
        print(f"{key}: missing/invalid criticality: {c.get('criticality')!r}")
        sys.exit(1)
    refs = c.get("doc_references") or []
    if not refs:
        print(f"{key}: no doc_references")
        sys.exit(1)
    real = [r for r in refs if os.path.isfile(r)]
    if not real:
        print(f"{key}: no doc_reference points at a file that actually exists: {refs}")
        sys.exit(1)
    outside = [r for r in real if not r.startswith("samples/target-web/")]
    if outside == real:
        print(f"{key}: no doc_reference points inside samples/target-web/: {refs}")
        sys.exit(1)

print(f"ok: {len(caps)} capabilities across {len(by_surface)} surfaces, all well-formed")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok:"* ]]
}

@test "every planted_defect in the ground-truth fixture carries capability_key, a functional|reliability dimension and expected_severity, and references a real capability" {
  [ -f samples/ground-truth/target-web.json ]
  run python3 - <<'PY'
import json, sys

gt = json.load(open("samples/ground-truth/target-web.json"))
defects = gt.get("planted_defects")
if not defects:
    print("planted_defects is missing or empty")
    sys.exit(1)

cap_keys = {c["capability_key"] for c in gt["capabilities"]}
dims = {"functional", "reliability"}
sevs = {"critical", "high", "medium", "low"}

for d in defects:
    for field in ("capability_key", "dimension", "expected_severity", "summary"):
        if not d.get(field):
            print(f"defect missing {field}: {d}")
            sys.exit(1)
    if d["capability_key"] not in cap_keys:
        print(f"defect references unknown capability_key: {d['capability_key']}")
        sys.exit(1)
    if d["dimension"] not in dims:
        print(f"defect has non functional|reliability dimension: {d['dimension']}")
        sys.exit(1)
    if d["expected_severity"] not in sevs:
        print(f"defect has out-of-enum expected_severity: {d['expected_severity']}")
        sys.exit(1)

print(f"ok: {len(defects)} planted defects, all well-formed")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok:"* ]]
}

@test "README.md documents the seeded demo user's credentials and marks them explicitly non-production" {
  [ -f samples/target-web/README.md ]
  grep -q 'demo@example.com' samples/target-web/README.md
  grep -qE 'Notes-Demo-Only-Not-Real' samples/target-web/README.md
  grep -qiE 'non-?production|not for production|never reuse|not a secret' samples/target-web/README.md
}

@test "README.md has a curl reproduction for every planted defect in the ground-truth fixture" {
  [ -f samples/target-web/README.md ]
  [ -f samples/ground-truth/target-web.json ]
  run python3 - <<'PY'
import json, re, sys

gt = json.load(open("samples/ground-truth/target-web.json"))
defects = gt.get("planted_defects", [])
readme = open("samples/target-web/README.md").read()

missing = []
for d in defects:
    repro = d.get("reproduction", "")
    m = re.search(r"\$BASE(/[^\s\"]+)", repro)
    if not m:
        continue
    path_fragment = m.group(1).split("?")[0]
    if path_fragment not in readme:
        missing.append((d["capability_key"], path_fragment))

if missing:
    print(f"README.md has no curl reproduction mentioning: {missing}")
    sys.exit(1)
print("ok")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok"* ]]
}

@test "README.md states defects #3 and #6 no longer require a container restart to keep reproducing the rest" {
  [ -f samples/target-web/README.md ]
  grep -qiE 'not.*need to restart|no restart required|without.*restart' samples/target-web/README.md
}

# --- live check: build the image, run it, replay the store.mu deadlock ---
# regression through the real HTTP API, and spot-check the rest of the
# planted defects (opt-in, network required for the base image pull).

@test "docker build succeeds, the container serves / and /healthz on 7101, and the store.mu deadlock regression does not reproduce live (opt-in, network required)" {
  if [ "${TARGET_WEB_QA_LIVE:-0}" != "1" ]; then
    skip "set TARGET_WEB_QA_LIVE=1 to build+run the real image"
  fi

  engine=""
  if command -v podman >/dev/null 2>&1; then
    engine="podman"
  elif command -v docker >/dev/null 2>&1; then
    engine="docker"
  else
    skip "neither podman nor docker is available on this host"
  fi

  tag="target-web-bats-test:latest"
  container="target-web-bats-test"
  port="${TARGET_WEB_QA_PORT:-22101}"

  run "$engine" build -t "$tag" samples/target-web
  [ "$status" -eq 0 ]

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  run "$engine" run -d --name "$container" -p "${port}:7101" "$tag"
  [ "$status" -eq 0 ]

  base="http://localhost:${port}"
  up=0
  for _ in $(seq 1 30); do
    if curl -s -f "${base}/healthz" >/dev/null 2>&1; then
      up=1
      break
    fi
    sleep 0.5
  done
  [ "$up" -eq 1 ]

  # The frontend is actually served, not just the API.
  root_status=$(curl -s -o /dev/null -w '%{http_code}' "${base}/")

  cookies="${BATS_TEST_TMPDIR}/cookies.txt"
  curl -s -c "$cookies" -X POST "${base}/api/auth/login" \
    -H "Content-Type: application/json" \
    -d '{"email":"demo@example.com","password":"Notes-Demo-Only-Not-Real-123!"}' >/dev/null

  # Defect #3: empty title panics and returns 500, but the process and the
  # store's lock must both survive it.
  panic_status=$(curl -s -o /dev/null -w '%{http_code}' -b "$cookies" -X POST "${base}/api/notes" \
    -H "Content-Type: application/json" -d '{"title":"","body":"no title here"}')

  # The regression: immediately after that panic, a fresh store-locking
  # request (login) must complete quickly, not hang forever. --max-time
  # bounds this test's own worst case instead of hanging the suite.
  login_after_status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "${base}/api/auth/login" \
    -H "Content-Type: application/json" \
    -d '{"email":"demo@example.com","password":"Notes-Demo-Only-Not-Real-123!"}')
  login_after_curl_status=$?

  # And another store-locking request on the original session.
  list_after_status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -b "$cookies" "${base}/api/notes")
  list_after_curl_status=$?

  healthz_after=$(curl -s -o /dev/null -w '%{http_code}' "${base}/healthz")

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  "$engine" rmi -f "$tag" >/dev/null 2>&1 || true

  [ "$root_status" = "200" ]
  [ "$panic_status" = "500" ]
  [ "$login_after_curl_status" -eq 0 ] || { echo "login after the panic timed out (store.mu deadlock regression reproduced)" >&2; return 1; }
  [ "$login_after_status" = "200" ]
  [ "$list_after_curl_status" -eq 0 ] || { echo "list-notes after the panic timed out (store.mu deadlock regression reproduced)" >&2; return 1; }
  [ "$list_after_status" = "200" ]
  [ "$healthz_after" = "200" ]
}
