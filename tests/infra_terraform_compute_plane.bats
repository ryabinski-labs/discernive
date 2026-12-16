#!/usr/bin/env bats
# Verifies the infra/terraform compute module's acceptance criteria that
# tests/infra_terraform_data_plane.bats (data-plane only) and
# tests/infra_terraform_scanner_findings.bats (scanner exit status only,
# no per-resource detail) don't exercise:
#
#   2. CloudFront declares a default root object, an Origin Access Control
#      to a private S3 bucket, and custom error responses for both 404 and
#      403 serving /index.html with response code 200 and error-cache min
#      TTL 0; the frontend bucket has no public bucket policy and all four
#      public-access-block settings true.
#   3. Every IAM policy is built from an aws_iam_policy_document, and no
#      dynamodb, s3 or kms statement uses Resource "*".
#   4. Every aws_cloudwatch_log_group in the compute module declares
#      retention_in_days.
#   5. The module exposes outputs for the API URL and the CloudFront
#      distribution domain, and declares dnscove_*, steada_* and
#      nightlamp_* variables with descriptions and no defaults.
#
# Run with: bats tests/infra_terraform_compute_plane.bats
# Requires only python3 (already relied on by other tests in this
# directory) — no `terraform` binary, no network I/O, no AWS credentials,
# and no host-specific address, path, port or clock.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  MOD="infra/terraform/modules/compute"
}

# Prints the first top-level `resource "<type>" "<name>" { ... }` (or
# `data "<type>" "<name>" { ... }`) block, brace-depth aware so nested
# blocks don't truncate it early.
block() {
  local kind="$1" file="$2" type="$3" name="$4"
  python3 - "$kind" "$file" "$type" "$name" <<'PYEOF'
import sys
kind, path, type_, name = sys.argv[1:5]
text = open(path).read()
needle = f'{kind} "{type_}" "{name}" {{'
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

# --- 2. CloudFront ------------------------------------------------------

@test "AC2: CloudFront distribution sets default_root_object to index.html" {
  b=$(block resource "$MOD/cloudfront.tf" aws_cloudfront_distribution frontend)
  [ -n "$b" ]
  echo "$b" | grep -qE 'default_root_object\s*=\s*"index\.html"'
}

@test "AC2: CloudFront origin uses an Origin Access Control (not a legacy OAI)" {
  b=$(block resource "$MOD/cloudfront.tf" aws_cloudfront_distribution frontend)
  echo "$b" | tr -d '\n' | grep -qE 'origin_access_control_id\s*=\s*aws_cloudfront_origin_access_control\.'
  grep -qE 'resource\s+"aws_cloudfront_origin_access_control"' "$MOD/cloudfront.tf"
}

@test "AC2: CloudFront has a 404 custom_error_response -> /index.html, code 200, min TTL 0" {
  b=$(block resource "$MOD/cloudfront.tf" aws_cloudfront_distribution frontend)
  echo "$b" | tr -d '\n' | grep -qE 'custom_error_response\s*\{\s*error_code\s*=\s*404\s*response_code\s*=\s*200\s*response_page_path\s*=\s*"/index\.html"\s*error_caching_min_ttl\s*=\s*0'
}

@test "AC2: CloudFront has a 403 custom_error_response -> /index.html, code 200, min TTL 0" {
  b=$(block resource "$MOD/cloudfront.tf" aws_cloudfront_distribution frontend)
  echo "$b" | tr -d '\n' | grep -qE 'custom_error_response\s*\{\s*error_code\s*=\s*403\s*response_code\s*=\s*200\s*response_page_path\s*=\s*"/index\.html"\s*error_caching_min_ttl\s*=\s*0'
}

@test "AC2: frontend S3 bucket public-access-block sets all four flags true" {
  b=$(block resource "$MOD/cloudfront.tf" aws_s3_bucket_public_access_block frontend)
  [ -n "$b" ]
  echo "$b" | grep -qE 'block_public_acls\s*=\s*true'
  echo "$b" | grep -qE 'ignore_public_acls\s*=\s*true'
  echo "$b" | grep -qE 'block_public_policy\s*=\s*true'
  echo "$b" | grep -qE 'restrict_public_buckets\s*=\s*true'
}

@test "AC2: frontend bucket policy grants no public (wildcard) principal" {
  # An Allow statement scoped to the CloudFront service principal
  # (Service = "cloudfront.amazonaws.com") is the whole point of an OAC
  # setup and is fine; a statement whose Principal is the literal wildcard
  # "*" (a public grant) is what this criterion forbids.
  run python3 - "$MOD/cloudfront.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
needle = 'resource "aws_s3_bucket_policy" "frontend" {'
start = text.find(needle)
assert start != -1, "aws_s3_bucket_policy.frontend not found"
i = text.index("{", start)
depth = 0
end = None
for j in range(i, len(text)):
    if text[j] == "{":
        depth += 1
    elif text[j] == "}":
        depth -= 1
        if depth == 0:
            end = j
            break
body = text[i:end]
for stmt in re.finditer(r'\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}', body):
    s = stmt.group(1)
    if 'Effect' in s and 'Allow' in s and re.search(r'Principal\s*=\s*"\*"', s):
        print("VIOLATION: public (wildcard) Allow Principal found in frontend bucket policy")
        sys.exit(1)
sys.exit(0)
PYEOF
  [ "$status" -eq 0 ]
}

# --- 3. IAM ---------------------------------------------------------------

@test "AC3: every aws_iam_policy in the compute module is built from a matching aws_iam_policy_document" {
  run python3 - "$MOD/iam.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
policies = re.findall(r'resource\s+"aws_iam_policy"\s+"([^"]+)"', text)
assert policies, "no aws_iam_policy resources found"
docs = set(re.findall(r'data\s+"aws_iam_policy_document"\s+"([^"]+)"', text))
failures = [p for p in policies if p not in docs]
for f in failures:
    print(f"aws_iam_policy.{f} has no matching data.aws_iam_policy_document.{f}")
sys.exit(1 if failures else 0)
PYEOF
  [ "$status" -eq 0 ]
}

@test "AC3: no dynamodb, s3 or kms statement in any aws_iam_policy_document uses Resource \"*\"" {
  # Scoped to iam.tf's data.aws_iam_policy_document blocks specifically —
  # this is the identity-based-policy rule the criterion targets. A KMS
  # *key policy* (jsonencode on the key resource itself, e.g. kms.tf) using
  # Resource "*" for its own self-referential account-root/service grant is
  # a distinct, standard AWS pattern this check does not touch.
  run python3 - "$MOD/iam.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
for m in re.finditer(r'data\s+"aws_iam_policy_document"\s+"([^"]+)"\s*\{', text):
    name = m.group(1)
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
    doc = text[start:end]
    for stmt in re.finditer(r'statement\s*\{(.*?)\n  \}', doc, re.S):
        s = stmt.group(1)
        actions = re.search(r'actions\s*=\s*\[(.*?)\]', s, re.S)
        actions_text = actions.group(1) if actions else ""
        touches = any(svc in actions_text for svc in ("dynamodb:", "s3:", "kms:"))
        if touches and re.search(r'resources\s*=\s*\[\s*"\*"\s*\]', s):
            print(f"VIOLATION: {name} has a dynamodb/s3/kms statement with resources = [\"*\"]")
            sys.exit(1)
sys.exit(0)
PYEOF
  [ "$status" -eq 0 ]
}

# --- 4. CloudWatch log groups ----------------------------------------------

@test "AC4: every aws_cloudwatch_log_group in the compute module declares retention_in_days" {
  run python3 - "$MOD/logs.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
names = re.findall(r'resource\s+"aws_cloudwatch_log_group"\s+"([^"]+)"\s*\{', text)
assert names, "no aws_cloudwatch_log_group resources found"
failures = []
for m in re.finditer(r'resource\s+"aws_cloudwatch_log_group"\s+"([^"]+)"\s*\{', text):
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
    if not re.search(r'retention_in_days\s*=', block):
        failures.append(m.group(1))
for f in failures:
    print(f"aws_cloudwatch_log_group.{f} has no retention_in_days")
sys.exit(1 if failures else 0)
PYEOF
  [ "$status" -eq 0 ]
}

# --- 5. Outputs and dnscove_*/steada_*/nightlamp_* variables ---------------

@test "AC5: module outputs an api_url" {
  grep -qE '^output\s+"api_url"\s*\{' "$MOD/outputs.tf"
}

@test "AC5: module outputs a cloudfront_distribution_domain_name" {
  grep -qE '^output\s+"cloudfront_distribution_domain_name"\s*\{' "$MOD/outputs.tf"
}

@test "AC5: root module re-exposes api_url and cloudfront_distribution_domain_name" {
  grep -qE '^output\s+"api_url"\s*\{' "infra/terraform/outputs.tf"
  grep -qE '^output\s+"cloudfront_distribution_domain_name"\s*\{' "infra/terraform/outputs.tf"
}

@test "AC5: every dnscove_*/steada_*/nightlamp_* variable has a description and no default" {
  run python3 - "$MOD/variables.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
failures = []
found = []
for m in re.finditer(r'variable\s+"((?:dnscove|steada|nightlamp)_[a-zA-Z0-9_]+)"\s*\{', text):
    name = m.group(1)
    found.append(name)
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
    if not re.search(r'\bdescription\s*=', block):
        failures.append(f"{name}: missing description")
    if re.search(r'^\s*default\s*=', block, re.M):
        failures.append(f"{name}: declares a default")
assert found, "no dnscove_*/steada_*/nightlamp_* variables found"
for f in failures:
    print(f)
sys.exit(1 if failures else 0)
PYEOF
  [ "$status" -eq 0 ]
}

@test "AC5: at least one dnscove_*, one steada_* and one nightlamp_* variable is declared" {
  run python3 - "$MOD/variables.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
names = re.findall(r'variable\s+"([a-zA-Z0-9_]+)"\s*\{', text)
prefixes = ("dnscove_", "steada_", "nightlamp_")
missing = [p for p in prefixes if not any(n.startswith(p) for n in names)]
for p in missing:
    print(f"no variable with prefix {p}")
sys.exit(1 if missing else 0)
PYEOF
  [ "$status" -eq 0 ]
}
