#!/usr/bin/env bats
# Verifies the sample-target-api acceptance criteria at the repository
# level (independent of samples/target-api/internal/api/server_test.go,
# which only proves the Go handlers behave correctly in-process — it never
# proves the committed Dockerfile builds, that the container actually
# listens on 7102, or that openapi.yaml / the ground-truth fixture are
# schema-valid):
#   1. `docker build` succeeds, the service serves on 7102, and
#      openapi.yaml validates with a standard OpenAPI validator.
#   2. samples/ground-truth/target-api.json validates against
#      capability_map.schema.json and names undocumented operations.
#   3. every planted defect is recorded with capability_key, dimension and
#      expected_severity.
#   5. the sample API key is documented and obviously non-production.
#
# Run with: bats tests/target_api_sample.bats
# Static checks (schema/file greps) always run, no network required. The
# checks that build/run the container or shell out to `npx` are opt-in via
# TARGET_API_QA_LIVE=1, same convention as tests/backend_dockerfile.bats,
# because they pull a base image / npm package over the network.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "samples/target-api/Dockerfile exists and EXPOSEs 7102" {
  [ -f samples/target-api/Dockerfile ]
  grep -qE '^EXPOSE\s+7102\s*$' samples/target-api/Dockerfile
}

@test "samples/target-api/openapi.yaml exists and declares port 7102 as its server" {
  [ -f samples/target-api/openapi.yaml ]
  grep -q '7102' samples/target-api/openapi.yaml
}

@test "samples/ground-truth/target-api.json exists and is valid JSON" {
  [ -f samples/ground-truth/target-api.json ]
  run python3 -c "import json,sys; json.load(open('samples/ground-truth/target-api.json'))"
  [ "$status" -eq 0 ]
}

# This file's header has always listed schema validation as acceptance
# criterion 2, but no test implemented it — so when all three ground-truth
# fixtures started failing validation on their `aliases` field, target-web
# and target-cli reported it and target-api stayed silently green. Same
# check as tests/target_web_sample.bats and tests/target_cli_sample.bats,
# so the answer key the M0 recall gates score against cannot drift on one
# archetype without the suite noticing.
@test "samples/ground-truth/target-api.json validates against capability_map.schema.json" {
  [ -f samples/ground-truth/target-api.json ]
  [ -f runner/src/schemas/capability_map.schema.json ]
  run python3 - <<'PY'
import json, sys
try:
    import jsonschema
except ImportError:
    print("SKIP: jsonschema not installed")
    sys.exit(0)

schema = json.load(open("runner/src/schemas/capability_map.schema.json"))
gt = json.load(open("samples/ground-truth/target-api.json"))
jsonschema.validate(gt, schema)
print("ok")
PY
  [ "$status" -eq 0 ]
  if [[ "$output" == SKIP:* ]]; then
    skip "python3 jsonschema module not installed on this host"
  fi
  [[ "$output" == *"ok"* ]]
}

@test "samples/ground-truth/target-api.json's undocumented_operations names an operation absent from openapi.yaml" {
  # Pull each declared operation's method+path out of the ground-truth file
  # and assert it does NOT appear as a documented method under that path in
  # openapi.yaml — i.e. it really is a miss, not just an unused label.
  run python3 - <<'PY'
import json, re, sys

gt = json.load(open("samples/ground-truth/target-api.json"))
ops = gt.get("undocumented_operations")
if not ops:
    print("undocumented_operations is missing or empty")
    sys.exit(1)

spec = open("samples/target-api/openapi.yaml").read()

for op in ops:
    operation = op.get("operation", "")
    parts = operation.split(None, 1)
    if len(parts) != 2:
        print(f"malformed operation string: {operation!r}")
        sys.exit(1)
    method, path = parts[0].lower(), parts[1].strip()
    # Convert an OpenAPI-style path (already uses {id}) into the literal
    # block anchor used in openapi.yaml, then check no "<method>:" key
    # follows that block anchor before the next top-level path.
    path_re = re.escape(path) + r":\s*\n(.*?)(?=\n  /\S|\Z)"
    m = re.search(path_re, spec, re.DOTALL)
    if not m:
        print(f"path {path!r} not found in openapi.yaml at all (can't confirm it's a *documented path missing this verb* vs. an unrelated path)")
        sys.exit(1)
    block = m.group(1)
    if re.search(rf"^\s*{method}:", block, re.MULTILINE):
        print(f"{operation!r} IS documented in openapi.yaml — not actually undocumented")
        sys.exit(1)

print("ok")
PY
  [ "$status" -eq 0 ]
  [[ "$output" == *"ok"* ]]
}

@test "every planted_defect in the ground-truth fixture carries capability_key, dimension and expected_severity, and references a real capability" {
  run python3 - <<'PY'
import json, sys

gt = json.load(open("samples/ground-truth/target-api.json"))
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

@test "README.md documents the sample API key and marks it explicitly non-production" {
  grep -qE 'sk_test_[A-Za-z0-9_]*' samples/target-api/README.md
  grep -qiE 'non-?production|not for production|do not use in prod|never.*production' samples/target-api/README.md
}

@test "README.md has a curl reproduction for every planted defect in the ground-truth fixture" {
  run python3 - <<'PY'
import json, re, sys

gt = json.load(open("samples/ground-truth/target-api.json"))
defects = gt.get("planted_defects", [])
readme = open("samples/target-api/README.md").read()

curl_blocks = re.findall(r"```\n(.*?curl.*?)\n```", readme, re.DOTALL)
readme_curls = "\n".join(curl_blocks) if curl_blocks else readme

missing = []
for d in defects:
    # Match on the HTTP method + path fragment named in the defect's own
    # reproduction hint, not on a hardcoded list — so this stays in sync if
    # defects are added/changed without editing this test.
    repro = d.get("reproduction", "")
    m = re.search(r"(GET|POST|PATCH|PUT|DELETE)?\s*\"?\$BASE(/[^\s\"]+)", repro)
    if not m:
        continue
    path_fragment = m.group(2).split("?")[0]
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

# --- live checks: build the image, run it, validate openapi.yaml with a --
# real validator, curl every defect against the live container ------------

@test "docker build succeeds, the container serves on 7102, openapi.yaml validates, and every planted defect reproduces live (opt-in, network required)" {
  if [ "${TARGET_API_QA_LIVE:-0}" != "1" ]; then
    skip "set TARGET_API_QA_LIVE=1 to build+run the real image and validate openapi.yaml over the network"
  fi

  engine=""
  if command -v podman >/dev/null 2>&1; then
    engine="podman"
  elif command -v docker >/dev/null 2>&1; then
    engine="docker"
  else
    skip "neither podman nor docker is available on this host"
  fi

  if ! command -v npx >/dev/null 2>&1; then
    skip "npx is not available on this host to run the OpenAPI validator"
  fi

  run npx --yes @redocly/cli lint samples/target-api/openapi.yaml
  [ "$status" -eq 0 ]

  tag="target-api-bats-test:latest"
  container="target-api-bats-test"
  port="${TARGET_API_QA_PORT:-27319}"
  key="sk_test_target_api_do_not_use_in_prod_12345"

  run "$engine" build -t "$tag" samples/target-api
  [ "$status" -eq 0 ]

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  run "$engine" run -d --name "$container" -p "${port}:7102" "$tag"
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

  # Defect 1: pagination off-by-one — page 1 must NOT contain ord_1.
  page1=$(curl -s "${base}/v1/orders?page=1&page_size=5" -H "X-API-Key: ${key}")

  # Defect 2: ignored idempotency key — two identical requests must return
  # two distinct order ids.
  o1=$(curl -s -X POST "${base}/v1/orders" -H "X-API-Key: ${key}" \
    -H "Idempotency-Key: bats-retry-1" -H "Content-Type: application/json" \
    -d '{"customer_id":"cus_1","total_cents":1000}')
  o2=$(curl -s -X POST "${base}/v1/orders" -H "X-API-Key: ${key}" \
    -H "Idempotency-Key: bats-retry-1" -H "Content-Type: application/json" \
    -d '{"customer_id":"cus_1","total_cents":1000}')

  # Defect 3: malformed date -> 500, not 400; process survives.
  date_status=$(curl -s -o /dev/null -w '%{http_code}' "${base}/v1/reports/daily?date=banana" -H "X-API-Key: ${key}")

  # Defect 4: missing-name validation returns a bare string, not an object.
  bad_customer=$(curl -s -X POST "${base}/v1/customers" -H "X-API-Key: ${key}" \
    -H "Content-Type: application/json" -d '{"email":"nobody@example.com"}')

  # Defect 5: undocumented DELETE actually works.
  delete_status=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "${base}/v1/customers/cus_3" -H "X-API-Key: ${key}")

  healthz_after=$(curl -s -o /dev/null -w '%{http_code}' "${base}/healthz")

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  "$engine" rmi -f "$tag" >/dev/null 2>&1 || true

  echo "$page1" | grep -q '"ord_1"' && { echo "expected page 1 to omit ord_1 (pagination off-by-one defect not reproduced)" >&2; return 1; }
  [ -n "$o1" ]
  [ -n "$o2" ]
  id1=$(echo "$o1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  id2=$(echo "$o2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  [ "$id1" != "$id2" ]

  [ "$date_status" = "500" ]
  [ "$healthz_after" = "200" ]

  echo "$bad_customer" | python3 -c 'import json,sys; v=json.load(sys.stdin)["error"]; sys.exit(0 if isinstance(v, str) else 1)'

  [ "$delete_status" = "204" ]
}
