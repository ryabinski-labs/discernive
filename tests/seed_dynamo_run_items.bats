#!/usr/bin/env bats
# QA-added coverage for task "fix-seed-run-items" (harness/f338b5c8):
# scripts/seed-dynamo.sh must write tenant_id on every seeded RUN item and
# a matching RUN#<id>/INDEX lookup item (backend/internal/db.RunIndex's
# exact shape), and re-running `make seed` twice must succeed.
#
# Static checks always run (no daemon required). The live checks are
# opt-in via SEED_DYNAMO_QA_LIVE=1, same convention as
# tests/target_api_sample.bats etc. — they exercise the real script
# against a reachable DynamoDB Local (start one with `make up`) rather
# than asserting against a mock.
#
# Run with: bats tests/seed_dynamo_run_items.bats
# Live:     SEED_DYNAMO_QA_LIVE=1 DYNAMODB_ENDPOINT=http://localhost:<port> bats tests/seed_dynamo_run_items.bats

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  DYNAMODB_ENDPOINT="${DYNAMODB_ENDPOINT:-http://localhost:21584}"
  TABLE_NAME="${TABLE_NAME:-testing-platform}"
}

dynamodb_reachable() {
  local hostport="${DYNAMODB_ENDPOINT#http://}"
  hostport="${hostport%%/*}"
  local host="${hostport%%:*}"
  local port="${hostport##*:}"
  (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null
}

# --- static: every seeded RUN item's PutRequest block carries tenant_id ---

@test "every PROJECT#.../RUN#... PutRequest block in seed-dynamo.sh sets tenant_id" {
  # Extract each PutRequest block (from '{"PutRequest"' to its closing '}}}')
  # whose SK is a RUN# sort key under a PROJECT# partition, and assert it
  # also sets tenant_id. Guards against a future edit re-introducing a RUN
  # item with no tenant, which is exactly what made the dispatcher resolve
  # an empty tenant for GetProject.
  awk '
    /\{"PutRequest": \{"Item": \{/ { block=""; }
    { block = block $0 "\n" }
    /\}\}\},?/ {
      if (block ~ /"PK": \{"S": "PROJECT#/ && block ~ /"SK": \{"S": "RUN#/) {
        print block ~ /"tenant_id":/ ? "HAS_TENANT" : "MISSING_TENANT:" block
      }
    }
  ' scripts/seed-dynamo.sh > /tmp/seed_run_blocks.$$.txt
  missing=$(grep -c 'MISSING_TENANT' /tmp/seed_run_blocks.$$.txt || true)
  count=$(grep -c 'HAS_TENANT\|MISSING_TENANT' /tmp/seed_run_blocks.$$.txt || true)
  rm -f /tmp/seed_run_blocks.$$.txt
  [ "$count" -ge 2 ] || { echo "expected at least 2 seeded PROJECT#.../RUN#... items, found $count" >&2; return 1; }
  [ "$missing" -eq 0 ] || { echo "$missing seeded RUN item(s) in scripts/seed-dynamo.sh have no tenant_id attribute" >&2; return 1; }
}

# --- static: every seeded run has a matching RUN#<id>/INDEX item ----------

@test "every seeded run_id has a matching PK=RUN#<id>/SK=INDEX item with run_id, tenant_id, project_id and enqueued_at" {
  run_ids=$(grep -oE '"run_id": \{"S": "[a-zA-Z0-9_]+"\}' scripts/seed-dynamo.sh | grep -oE '"[a-zA-Z0-9_]+"\}$' | tr -d '"}' | sort -u)
  [ -n "$run_ids" ] || { echo "no run_id values found in scripts/seed-dynamo.sh" >&2; return 1; }
  missing=""
  for id in $run_ids; do
    block=$(awk -v id="$id" '
      /\{"PutRequest": \{"Item": \{/ { block=""; capture=1 }
      capture { block = block $0 "\n" }
      /\}\}\},?/ {
        if (capture) {
          if (block ~ ("\"PK\": \\{\"S\": \"RUN#" id "\"\\}") && block ~ /"SK": \{"S": "INDEX"\}/) {
            print block
          }
        }
        capture=0
      }
    ' scripts/seed-dynamo.sh)
    if [ -z "$block" ]; then
      missing="${missing} ${id}"
      continue
    fi
    echo "$block" | grep -q '"run_id":' || missing="${missing} ${id}(no-run_id)"
    echo "$block" | grep -q '"tenant_id":' || missing="${missing} ${id}(no-tenant_id)"
    echo "$block" | grep -q '"project_id":' || missing="${missing} ${id}(no-project_id)"
    echo "$block" | grep -q '"enqueued_at":' || missing="${missing} ${id}(no-enqueued_at)"
  done
  [ -z "$missing" ] || { echo "seeded run(s) missing a well-formed RUN#<id>/INDEX item:${missing}" >&2; return 1; }
}

# --- live: the actual written items, and idempotent re-seeding -----------

@test "make seed writes RUN items with tenant_id and a resolvable RUN#<id>/INDEX item, and re-running it twice succeeds (opt-in, live)" {
  if [ "${SEED_DYNAMO_QA_LIVE:-0}" != "1" ]; then
    skip "set SEED_DYNAMO_QA_LIVE=1 (with DynamoDB Local reachable via \`make up\`) to run this check"
  fi
  if ! dynamodb_reachable; then
    skip "DynamoDB Local not reachable at $DYNAMODB_ENDPOINT — start it with \`make up\`"
  fi
  if ! command -v aws >/dev/null 2>&1; then
    skip "aws CLI not available on this host"
  fi

  export DYNAMODB_ENDPOINT TABLE_NAME
  export AWS_REGION="${AWS_REGION:-us-east-1}"
  export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-local}"
  export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-local}"
  TENANT_ID="${TENANT_ID:-${AUTH_TENANT_ID:-default}}"

  run ./scripts/seed-dynamo.sh
  [ "$status" -eq 0 ]
  # criterion 4: re-running succeeds without error
  run ./scripts/seed-dynamo.sh
  [ "$status" -eq 0 ]

  # criterion 1: RUN items carry tenant_id matching the seeded tenant
  item=$(aws dynamodb get-item --table-name "$TABLE_NAME" --endpoint-url "$DYNAMODB_ENDPOINT" \
    --key '{"PK":{"S":"PROJECT#demo-project"},"SK":{"S":"RUN#2026-08-01T00:00:00Z#run_001"}}')
  echo "$item" | grep -q "\"tenant_id\": {\n\?\s*\"S\": \"$TENANT_ID\"" \
    || echo "$item" | python3 -c "
import json,sys
d=json.load(sys.stdin)
assert d['Item']['tenant_id']['S'] == '$TENANT_ID', d['Item'].get('tenant_id')
"

  # criterion 2: the RUN#<id>/INDEX item exists and resolves the same run
  idx=$(aws dynamodb get-item --table-name "$TABLE_NAME" --endpoint-url "$DYNAMODB_ENDPOINT" \
    --key '{"PK":{"S":"RUN#run_001"},"SK":{"S":"INDEX"}}')
  echo "$idx" | python3 -c "
import json,sys
d=json.load(sys.stdin)
item = d.get('Item')
assert item, 'RUN#run_001/INDEX item not found'
assert item['run_id']['S'] == 'run_001'
assert item['tenant_id']['S'] == '$TENANT_ID'
assert item['project_id']['S'] == 'demo-project'
assert item['enqueued_at']['S'] == '2026-08-01T00:00:00Z'
"
}
