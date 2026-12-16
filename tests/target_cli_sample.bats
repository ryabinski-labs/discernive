#!/usr/bin/env bats
# Verifies the sample-target-cli acceptance criteria at the repository
# level (independent of samples/target-cli/internal/*/*_test.go, which
# only proves the Go code behaves correctly in-process — it never proves
# the committed Dockerfile builds, that the shim actually listens on 7103,
# or that samples/ground-truth/target-cli.json and
# samples/target-cli/README.md exist and are correctly shaped):
#   1. `target-cli --help` lists every subcommand and each subcommand's
#      `--help` prints its flags.
#   2. samples/ground-truth/target-cli.json validates against
#      capability_map.schema.json, lists each subcommand as a capability
#      with provenance, and records each planted defect with dimension
#      and expected severity.
#   3. `docker build` succeeds and the shim on 7103 executes a named
#      subcommand and returns its stdout, stderr and exit code as JSON.
#   4. samples/target-cli/README.md states in its first paragraph that the
#      HTTP shim is a Mode B test harness and not a capability of the CLI,
#      and the ground truth does not list shim endpoints as capabilities.
#   5. Reproduction steps for every defect are documented and reproduce.
#
# Run with: bats tests/target_cli_sample.bats
# Static checks (schema/file greps, go build+run) always run, no network
# required beyond what `go build` already needs (module cache). The check
# that builds/runs the container is opt-in via TARGET_CLI_QA_LIVE=1, same
# convention as tests/target_api_sample.bats, because it pulls a base
# image over the network.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "samples/target-cli/Dockerfile exists and EXPOSEs 7103" {
  [ -f samples/target-cli/Dockerfile ]
  grep -qE '^EXPOSE\s+7103\s*$' samples/target-cli/Dockerfile
}

@test "go build produces a tasks-cli binary whose --help lists every subcommand and whose subcommand --help prints flags" {
  run go build -C samples/target-cli -o "${BATS_TEST_TMPDIR}/tasks-cli" ./cmd/tasks-cli
  [ "$status" -eq 0 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" --help
  [ "$status" -eq 0 ]
  for cmd in init add list show update complete remove export stats version; do
    echo "$output" | grep -qw "$cmd" || { echo "root --help is missing subcommand: $cmd" >&2; return 1; }
  done

  # Every documented subcommand's own --help must exit 0 and mention at
  # least one flag (a line starting with "  --").
  for cmd in init add list show update complete remove export stats; do
    run "${BATS_TEST_TMPDIR}/tasks-cli" "$cmd" --help
    [ "$status" -eq 0 ]
    echo "$output" | grep -qE '^\s+--' || { echo "'$cmd --help' printed no flags" >&2; return 1; }
  done
}

@test "samples/ground-truth/target-cli.json exists and is valid JSON" {
  [ -f samples/ground-truth/target-cli.json ]
  run python3 -c "import json,sys; json.load(open('samples/ground-truth/target-cli.json'))"
  [ "$status" -eq 0 ]
}

@test "samples/ground-truth/target-cli.json validates against capability_map.schema.json" {
  [ -f samples/ground-truth/target-cli.json ]
  [ -f runner/src/schemas/capability_map.schema.json ]
  run python3 - <<'PY'
import json, sys
try:
    import jsonschema
except ImportError:
    print("SKIP: jsonschema not installed")
    sys.exit(0)

schema = json.load(open("runner/src/schemas/capability_map.schema.json"))
gt = json.load(open("samples/ground-truth/target-cli.json"))
jsonschema.validate(gt, schema)
print("ok")
PY
  [ "$status" -eq 0 ]
  if [[ "$output" == SKIP:* ]]; then
    skip "python3 jsonschema module not installed on this host"
  fi
  [[ "$output" == *"ok"* ]]
}

@test "samples/ground-truth/target-cli.json lists every documented tasks-cli subcommand as a cli capability with provenance" {
  [ -f samples/ground-truth/target-cli.json ]
  run python3 - <<'PY'
import json, sys

gt = json.load(open("samples/ground-truth/target-cli.json"))
caps = gt.get("capabilities", [])
if not caps:
    print("capabilities is missing or empty")
    sys.exit(1)

cli_caps = [c for c in caps if c.get("surface") == "cli"]
if not cli_caps:
    print("no capability has surface == 'cli'")
    sys.exit(1)

subcommands = {"init", "add", "list", "show", "update", "complete", "remove",
               "export", "stats", "version"}
found = set()
for c in cli_caps:
    for field in ("provenance", "provenance_actor", "provenance_at"):
        if not c.get(field):
            print(f"cli capability {c.get('capability_key')} missing {field}")
            sys.exit(1)
    key = (c.get("capability_key") or "") + " " + (c.get("name") or "")
    for sc in subcommands:
        if sc in key.lower():
            found.add(sc)

missing = subcommands - found
if missing:
    print(f"subcommands not represented as capabilities: {sorted(missing)}")
    sys.exit(1)

print("ok")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok"* ]]
}

@test "every planted_defect in the ground-truth fixture carries dimension and expected_severity and references a real capability" {
  [ -f samples/ground-truth/target-cli.json ]
  run python3 - <<'PY'
import json, sys

gt = json.load(open("samples/ground-truth/target-cli.json"))
defects = gt.get("planted_defects")
if not defects:
    print("planted_defects is missing or empty")
    sys.exit(1)

cap_keys = {c["capability_key"] for c in gt["capabilities"]}
dims = {"functional", "reliability", "usability", "documentation", "visual", "performance", "security"}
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
        print(f"defect has out-of-enum dimension: {d['dimension']}")
        sys.exit(1)
    if d["expected_severity"] not in sevs:
        print(f"defect has out-of-enum expected_severity: {d['expected_severity']}")
        sys.exit(1)

print(f"ok: {len(defects)} planted defects, all well-formed")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok:"* ]]
}

@test "samples/ground-truth/target-cli.json does not list shim endpoints (/exec, /healthz) as capabilities" {
  [ -f samples/ground-truth/target-cli.json ]
  run python3 - <<'PY'
import json, sys

gt = json.load(open("samples/ground-truth/target-cli.json"))
for c in gt.get("capabilities", []):
    blob = json.dumps(c).lower()
    if "/exec" in blob or "/healthz" in blob or "shim" in blob:
        print(f"capability appears to describe the HTTP shim itself, not the CLI: {c.get('capability_key')}")
        sys.exit(1)
print("ok")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok"* ]]
}

@test "samples/target-cli/README.md's first paragraph states the HTTP shim is a Mode B test harness, not a CLI capability" {
  [ -f samples/target-cli/README.md ]
  run python3 - <<'PY'
import re, sys

text = open("samples/target-cli/README.md").read()
# First paragraph: text up to the first blank line, skipping a leading
# "# Title" heading line if present.
lines = text.splitlines()
if lines and lines[0].startswith("#"):
    lines = lines[1:]
body = "\n".join(lines).strip()
first_para = body.split("\n\n", 1)[0]

lowered = first_para.lower()
if "mode b" not in lowered:
    print(f"first paragraph does not mention 'Mode B': {first_para!r}")
    sys.exit(1)
if "shim" not in lowered:
    print(f"first paragraph does not mention the shim: {first_para!r}")
    sys.exit(1)
if not re.search(r"not a capabilit|not a\s+.*capability", lowered):
    print(f"first paragraph does not state the shim is not a capability of the CLI: {first_para!r}")
    sys.exit(1)
print("ok")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok"* ]]
}

@test "README.md documents a reproduction for every planted defect in the ground-truth fixture" {
  [ -f samples/target-cli/README.md ]
  [ -f samples/ground-truth/target-cli.json ]
  run python3 - <<'PY'
import json, sys

gt = json.load(open("samples/ground-truth/target-cli.json"))
defects = gt.get("planted_defects", [])
readme = open("samples/target-cli/README.md").read().lower()

missing = []
for d in defects:
    key = (d.get("capability_key") or "").lower()
    summary_words = [w for w in (d.get("summary") or "").lower().split() if len(w) > 4]
    hit = key and key in readme
    if not hit:
        hit = any(w in readme for w in summary_words[:3])
    if not hit:
        missing.append(d.get("capability_key"))

if missing:
    print(f"README.md has no reproduction section referencing: {missing}")
    sys.exit(1)
print("ok")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok"* ]]
}

# --- behavioural regression: the 'remove' planted defect must reproduce --
# through the CLI directly, independent of README prose. This locks in the
# actual observed behaviour so a future "fix" that silently changes the
# defect's shape is caught here rather than only in prose.

@test "planted defect reproduces: 'remove' on a nonexistent id prints an error but exits 0" {
  run go build -C samples/target-cli -o "${BATS_TEST_TMPDIR}/tasks-cli" ./cmd/tasks-cli
  [ "$status" -eq 0 ]

  export TASKS_CLI_STORE="${BATS_TEST_TMPDIR}/tasks.json"
  run "${BATS_TEST_TMPDIR}/tasks-cli" init
  [ "$status" -eq 0 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" remove does-not-exist-id
  [ "$status" -eq 0 ]
  echo "$output" | grep -qi "no task with id" || { echo "expected an error message about the missing id, got: $output" >&2; return 1; }
}

@test "planted defect reproduces: 'export --json' still emits CSV" {
  run go build -C samples/target-cli -o "${BATS_TEST_TMPDIR}/tasks-cli" ./cmd/tasks-cli
  [ "$status" -eq 0 ]

  export TASKS_CLI_STORE="${BATS_TEST_TMPDIR}/tasks-export.json"
  run "${BATS_TEST_TMPDIR}/tasks-cli" init
  [ "$status" -eq 0 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" export --json
  [ "$status" -eq 0 ]
  first_line="$(echo "$output" | head -1)"
  [[ "$first_line" == "id,title,priority,status,due,created_at" ]] || { echo "expected the CSV header (defect: --json ignored), got: $first_line" >&2; return 1; }
}

@test "planted defect reproduces: 'init' overwrites an existing store instead of being idempotent" {
  run go build -C samples/target-cli -o "${BATS_TEST_TMPDIR}/tasks-cli" ./cmd/tasks-cli
  [ "$status" -eq 0 ]

  export TASKS_CLI_STORE="${BATS_TEST_TMPDIR}/tasks-init.json"
  run "${BATS_TEST_TMPDIR}/tasks-cli" init
  [ "$status" -eq 0 ]
  run "${BATS_TEST_TMPDIR}/tasks-cli" add --title "do not lose me" --priority high
  [ "$status" -eq 0 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" list --json
  [ "$status" -eq 0 ]
  before=$(echo "$output" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')
  [ "$before" -eq 4 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" init
  [ "$status" -eq 0 ]
  run "${BATS_TEST_TMPDIR}/tasks-cli" list --json
  [ "$status" -eq 0 ]
  after=$(echo "$output" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')
  [ "$after" -eq 3 ] || { echo "expected re-init to silently discard the added task (defect), but got $after tasks" >&2; return 1; }
}

@test "planted defect reproduces: 'list --sort' has no effect on output order" {
  run go build -C samples/target-cli -o "${BATS_TEST_TMPDIR}/tasks-cli" ./cmd/tasks-cli
  [ "$status" -eq 0 ]

  export TASKS_CLI_STORE="${BATS_TEST_TMPDIR}/tasks-sort.json"
  run "${BATS_TEST_TMPDIR}/tasks-cli" init
  [ "$status" -eq 0 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" list --sort priority --json
  [ "$status" -eq 0 ]
  by_priority="$output"

  run "${BATS_TEST_TMPDIR}/tasks-cli" list --sort due --json
  [ "$status" -eq 0 ]
  by_due="$output"

  [[ "$by_priority" == "$by_due" ]] || { echo "expected --sort to have no effect (defect), but priority and due orderings differed" >&2; return 1; }
}

@test "planted defect reproduces: 'purge' is absent from root --help but its own --help works and it deletes the store" {
  run go build -C samples/target-cli -o "${BATS_TEST_TMPDIR}/tasks-cli" ./cmd/tasks-cli
  [ "$status" -eq 0 ]

  run "${BATS_TEST_TMPDIR}/tasks-cli" --help
  [ "$status" -eq 0 ]
  echo "$output" | grep -qw "purge" && { echo "expected root --help to omit 'purge' (defect), but it was listed" >&2; return 1; }

  run "${BATS_TEST_TMPDIR}/tasks-cli" purge --help
  [ "$status" -eq 0 ]
  echo "$output" | grep -qE '^\s+--' || { echo "'purge --help' printed no flags despite being fully implemented" >&2; return 1; }

  export TASKS_CLI_STORE="${BATS_TEST_TMPDIR}/tasks-purge.json"
  run "${BATS_TEST_TMPDIR}/tasks-cli" init
  [ "$status" -eq 0 ]
  run "${BATS_TEST_TMPDIR}/tasks-cli" purge
  [ "$status" -eq 0 ]
  run "${BATS_TEST_TMPDIR}/tasks-cli" list
  [ "$status" -ne 0 ] || { echo "expected 'list' to fail after purge deleted the store" >&2; return 1; }
}

# --- live check: build the image, run it, exec a subcommand over HTTP ----

@test "docker build succeeds, the shim serves on 7103, and POST /exec returns stdout/stderr/exit_code for a real subcommand (opt-in, network required)" {
  if [ "${TARGET_CLI_QA_LIVE:-0}" != "1" ]; then
    skip "set TARGET_CLI_QA_LIVE=1 to build+run the real image"
  fi

  engine=""
  if command -v podman >/dev/null 2>&1; then
    engine="podman"
  elif command -v docker >/dev/null 2>&1; then
    engine="docker"
  else
    skip "neither podman nor docker is available on this host"
  fi

  tag="target-cli-bats-test:latest"
  container="target-cli-bats-test"
  port="${TARGET_CLI_QA_PORT:-21010}"

  run "$engine" build -t "$tag" samples/target-cli
  [ "$status" -eq 0 ]

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  run "$engine" run -d --name "$container" -p "${port}:7103" "$tag"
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

  resp=$(curl -s -X POST "${base}/exec" -H 'Content-Type: application/json' -d '{"command":"version","args":[]}')

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  "$engine" rmi -f "$tag" >/dev/null 2>&1 || true

  echo "$resp" | python3 -c '
import json, sys
d = json.load(sys.stdin)
for field in ("command", "args", "exit_code", "stdout", "stderr"):
    assert field in d, f"missing field: {field}"
assert d["exit_code"] == 0, d
assert "version" in d["stdout"].lower(), d
'
}
