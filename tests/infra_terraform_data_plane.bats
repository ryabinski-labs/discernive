#!/usr/bin/env bats
# Verifies the infra/terraform data-plane module's acceptance criteria:
#   1. `terraform init -backend=false && terraform validate` exits 0 and
#      `terraform fmt -check -recursive` is clean.
#   2. The DynamoDB table declares exactly two GSIs (GSI1, GSI2) whose key
#      schemas match backend/internal/db, PAY_PER_REQUEST billing, PITR
#      enabled, and SSE with a customer-managed KMS key.
#   3. The S3 evidence bucket declares versioning, SSE-KMS, a lifecycle
#      rule, all four public-access-block flags true, and no bucket policy
#      grants (Effect=Allow) a wildcard principal. This also checks every
#      OTHER bucket the module declares (e.g. an access-log sink) uses
#      KMS SSE, not just the evidence bucket — a bucket that ends up
#      AES256-only is a real, tool-flagged (tfsec AVD-AWS-0132, HIGH)
#      finding even though it's not "the evidence bucket" by name.
#   4. The SQS run queue declares a redrive policy to a DLQ and SSE.
#   5. checkov-suppression comments actually correspond to a resource
#      declared in the same file (a sanity check that the suppression
#      story in the README isn't aspirational).
#   6. infra/terraform/README.md states the configuration is committed
#      and never applied in this run, and that no AWS account, DNSCove,
#      Steada or Nightlamp provisioning happens.
#
# Run with: bats tests/infra_terraform_data_plane.bats
# Requires the `terraform` binary (declared by this task's own acceptance
# criteria) and `python3` (already relied on by tests/target_api_sample.bats)
# but does no network I/O beyond `terraform init` fetching providers into
# the gitignored infra/terraform/.terraform directory, needs no AWS
# credentials, and touches no host-specific address, path, port or clock.
# Block-structure checks use python3's re module rather than `grep -P`,
# which GNU grep supports but BSD/macOS grep does not.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  TF_DIR="infra/terraform"
}

terraform_available() {
  command -v terraform >/dev/null 2>&1
}

# Prints the first top-level `resource "<type>" "<name>" { ... }` block
# (brace-depth aware, so nested blocks don't truncate it early).
resource_block() {
  local file="$1" type="$2" name="$3"
  python3 - "$file" "$type" "$name" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
needle = f'resource "{sys.argv[2]}" "{sys.argv[3]}" {{'
start = text.find(needle)
if start == -1:
    sys.exit(1)
i = text.index("{", start)
depth = 0
for j in range(i, len(text)):
    if text[j] == "{":
        depth += 1
    elif text[j] == "}":
        depth -= 1
        if depth == 0:
            print(text[i:j+1])
            sys.exit(0)
sys.exit(1)
PYEOF
}

# --- 1. init / validate / fmt --------------------------------------------

@test "AC1: terraform init -backend=false succeeds" {
  if ! terraform_available; then skip "terraform not installed on this host"; fi
  run terraform -chdir="$TF_DIR" init -backend=false -input=false
  [ "$status" -eq 0 ]
}

@test "AC1: terraform validate succeeds" {
  if ! terraform_available; then skip "terraform not installed on this host"; fi
  terraform -chdir="$TF_DIR" init -backend=false -input=false >/dev/null
  run terraform -chdir="$TF_DIR" validate
  [ "$status" -eq 0 ]
}

@test "AC1: terraform fmt -check -recursive is clean" {
  if ! terraform_available; then skip "terraform not installed on this host"; fi
  run terraform -chdir="$TF_DIR" fmt -check -recursive
  [ "$status" -eq 0 ]
}

# --- 2. DynamoDB -----------------------------------------------------------

@test "AC2: DynamoDB table declares exactly two global_secondary_index blocks" {
  run grep -c 'global_secondary_index {' "$TF_DIR/modules/data/dynamodb.tf"
  [ "$status" -eq 0 ]
  [ "$output" -eq 2 ]
}

@test "AC2: GSI1's key schema is GSI1PK (hash) / GSI1SK (range), matching backend/internal/db" {
  block=$(resource_block "$TF_DIR/modules/data/dynamodb.tf" aws_dynamodb_table main)
  [ -n "$block" ]
  echo "$block" | grep -qE 'name\s*=\s*"GSI1"'
  echo "$block" | tr -d '\n' | grep -qE 'global_secondary_index[^}]*name\s*=\s*"GSI1"[^}]*hash_key\s*=\s*"GSI1PK"[^}]*range_key\s*=\s*"GSI1SK"'
}

@test "AC2: GSI2's key schema is GSI2PK (hash) / GSI2SK (range), matching backend/internal/db" {
  block=$(resource_block "$TF_DIR/modules/data/dynamodb.tf" aws_dynamodb_table main)
  [ -n "$block" ]
  echo "$block" | tr -d '\n' | grep -qE 'global_secondary_index[^}]*name\s*=\s*"GSI2"[^}]*hash_key\s*=\s*"GSI2PK"[^}]*range_key\s*=\s*"GSI2SK"'
}

@test "AC2: DynamoDB billing mode is PAY_PER_REQUEST" {
  grep -qE 'billing_mode\s*=\s*"PAY_PER_REQUEST"' "$TF_DIR/modules/data/dynamodb.tf"
}

@test "AC2: DynamoDB point-in-time recovery is enabled" {
  block=$(resource_block "$TF_DIR/modules/data/dynamodb.tf" aws_dynamodb_table main)
  echo "$block" | tr -d '\n' | grep -qE 'point_in_time_recovery\s*\{\s*enabled\s*=\s*true'
}

@test "AC2: DynamoDB SSE is enabled with a customer-managed KMS key (not the default AWS-owned key)" {
  block=$(resource_block "$TF_DIR/modules/data/dynamodb.tf" aws_dynamodb_table main)
  echo "$block" | tr -d '\n' | grep -qE 'server_side_encryption\s*\{\s*enabled\s*=\s*true\s*kms_key_arn\s*=\s*aws_kms_key\.'
}

# --- 3. S3 evidence bucket --------------------------------------------------

@test "AC3: evidence bucket versioning is enabled" {
  block=$(resource_block "$TF_DIR/modules/data/s3.tf" aws_s3_bucket_versioning evidence)
  [ -n "$block" ]
  echo "$block" | tr -d '\n' | grep -qE 'versioning_configuration\s*\{\s*status\s*=\s*"Enabled"'
}

@test "AC3: evidence bucket SSE uses aws:kms with a customer-managed key" {
  block=$(resource_block "$TF_DIR/modules/data/s3.tf" aws_s3_bucket_server_side_encryption_configuration evidence)
  [ -n "$block" ]
  echo "$block" | tr -d '\n' | grep -qE 'sse_algorithm\s*=\s*"aws:kms"[^}]*kms_master_key_id\s*=\s*aws_kms_key\.'
}

@test "AC3: evidence bucket has a lifecycle rule" {
  block=$(resource_block "$TF_DIR/modules/data/s3.tf" aws_s3_bucket_lifecycle_configuration evidence)
  [ -n "$block" ]
  echo "$block" | grep -qE '^\s*rule\s*\{'
}

@test "AC3: evidence bucket public-access-block sets all four flags true" {
  block=$(resource_block "$TF_DIR/modules/data/s3.tf" aws_s3_bucket_public_access_block evidence)
  [ -n "$block" ]
  echo "$block" | grep -qE 'block_public_acls\s*=\s*true'
  echo "$block" | grep -qE 'ignore_public_acls\s*=\s*true'
  echo "$block" | grep -qE 'block_public_policy\s*=\s*true'
  echo "$block" | grep -qE 'restrict_public_buckets\s*=\s*true'
}

@test "AC3: no S3 bucket policy in the module grants (Effect=Allow) a wildcard principal" {
  # A Deny statement with Principal "*" (used to reject insecure transport /
  # unencrypted uploads regardless of who sends the request) is fine and
  # expected; an Allow statement with a wildcard principal is the thing the
  # criterion forbids.
  run python3 - "$TF_DIR/modules/data/s3.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
for m in re.finditer(r'jsonencode\(\{(.*?)\n  \}\)', text, re.S):
    block = m.group(1)
    for stmt in re.finditer(r'\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}', block):
        s = stmt.group(1)
        if 'Effect' in s and 'Allow' in s and 'Principal' in s and '"*"' in s:
            print("VIOLATION: Allow statement with wildcard principal found")
            sys.exit(1)
sys.exit(0)
PYEOF
  [ "$status" -eq 0 ]
}

@test "AC3: every S3 bucket the module declares uses KMS server-side encryption, not S3-managed (AES256) SSE" {
  # This is the check the worker's own checkov/tfsec pass missed: the
  # evidence bucket is KMS-SSE'd correctly, but a second bucket (the
  # access-log sink) declared in the same file is only AES256-encrypted.
  # tfsec flags this as AVD-AWS-0132, severity HIGH, and it is NOT
  # suppressed by any comment — a literal violation of the "checkov (or
  # tfsec) reports no HIGH or CRITICAL findings" criterion. This test
  # lists every declared aws_s3_bucket and asserts each one has a
  # matching server_side_encryption_configuration resource using aws:kms.
  run python3 - "$TF_DIR/modules/data/s3.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
buckets = re.findall(r'resource\s+"aws_s3_bucket"\s+"([^"]+)"', text)
assert buckets, "no aws_s3_bucket resources found"
failures = []
for b in buckets:
    m = re.search(
        r'resource\s+"aws_s3_bucket_server_side_encryption_configuration"\s+"%s"\s*\{' % re.escape(b),
        text,
    )
    if not m:
        failures.append(f"bucket '{b}' has no server_side_encryption_configuration resource")
        continue
    start = text.index("{", m.start())
    depth, end = 0, None
    for j in range(start, len(text)):
        if text[j] == "{":
            depth += 1
        elif text[j] == "}":
            depth -= 1
            if depth == 0:
                end = j
                break
    block = text[start:end]
    if 'sse_algorithm     = "aws:kms"' not in block and 'sse_algorithm = "aws:kms"' not in block and re.search(r'sse_algorithm\s*=\s*"aws:kms"', block) is None:
        alg = re.search(r'sse_algorithm\s*=\s*"([^"]+)"', block)
        failures.append(f"bucket '{b}' is encrypted with {alg.group(1) if alg else '<none found>'}, not aws:kms")
for f in failures:
    print(f)
sys.exit(1 if failures else 0)
PYEOF
  [ "$status" -eq 0 ]
}

# --- 4. SQS ------------------------------------------------------------------

@test "AC4: run queue declares a redrive_policy pointing at the DLQ" {
  block=$(resource_block "$TF_DIR/modules/data/sqs.tf" aws_sqs_queue run_queue)
  [ -n "$block" ]
  echo "$block" | tr -d '\n' | grep -qE 'redrive_policy\s*=\s*jsonencode\(\{\s*deadLetterTargetArn\s*=\s*aws_sqs_queue\.run_queue_dlq\.arn'
}

@test "AC4: both the run queue and its DLQ declare KMS server-side encryption" {
  block=$(resource_block "$TF_DIR/modules/data/sqs.tf" aws_sqs_queue run_queue)
  echo "$block" | grep -qE 'kms_master_key_id\s*='
  dlq_block=$(resource_block "$TF_DIR/modules/data/sqs.tf" aws_sqs_queue run_queue_dlq)
  echo "$dlq_block" | grep -qE 'kms_master_key_id\s*='
}

# --- 5. Suppression comments correspond to a real, adjacent resource -------

@test "AC5: every '#checkov:skip'/'tfsec:ignore' comment sits directly above a resource block (not orphaned)" {
  run python3 - "$TF_DIR/modules/data" <<'PYEOF'
import glob, sys

def is_suppression(line):
    return "checkov:skip" in line or "tfsec:ignore" in line

ok = True
for path in glob.glob(sys.argv[1] + "/*.tf"):
    lines = open(path).read().splitlines()
    for i, line in enumerate(lines):
        if is_suppression(line):
            j = i + 1
            # allow immediately-following suppression comments (either
            # tool's, in either order) to stack directly above the
            # resource they annotate
            while j < len(lines) and is_suppression(lines[j]):
                j += 1
            if j >= len(lines) or not lines[j].lstrip().startswith("resource "):
                print(f"{path}:{i+1}: suppression comment not directly above a resource block")
                ok = False
sys.exit(0 if ok else 1)
PYEOF
  [ "$status" -eq 0 ]
}

# --- 6. README ---------------------------------------------------------------

@test "AC6: README states the configuration is committed and never applied in this run" {
  grep -qiE 'never applied' "$TF_DIR/README.md"
}

@test "AC6: README states no AWS account, DNSCove, Steada or Nightlamp provisioning happens" {
  grep -qi 'AWS account' "$TF_DIR/README.md"
  grep -qi 'DNSCove' "$TF_DIR/README.md"
  grep -qi 'Steada' "$TF_DIR/README.md"
  grep -qi 'Nightlamp' "$TF_DIR/README.md"
}
