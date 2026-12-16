#!/usr/bin/env bats
# Additional QA coverage for infra/terraform's compute module, written
# adversarially against the criteria tests/infra_terraform_compute_plane.bats
# already covers:
#
#   1. The compute module is actually wired into the root module (not just
#      "terraform validate succeeds", which would still pass on a root that
#      never declared `module "compute"` at all — nothing forces validate to
#      fail on a module directory that simply sits unreferenced on disk).
#   3. No dynamodb/s3/kms statement's `resources` array contains a literal
#      "*" as ONE OF SEVERAL entries. The existing AC3 test in
#      infra_terraform_compute_plane.bats only matches an array whose SOLE
#      element is "*" (`resources = ["*"]`) — a statement written as
#      `resources = ["arn:...", "*"]` would satisfy that regex (no match,
#      test reports no violation) while still granting a wildcard resource
#      the criterion forbids. This file closes that gap.
#
# Run with: bats tests/infra_terraform_compute_plane_qa.bats
# Requires only python3 — no `terraform` binary, no network I/O, no AWS
# credentials, and no host-specific address, path, port or clock.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  MOD="infra/terraform/modules/compute"
  ROOT_MAIN="infra/terraform/main.tf"
}

# --- 1. Compute module wired into the root ---------------------------------

@test "AC1: root main.tf declares module \"compute\" sourced from ./modules/compute" {
  run python3 - "$ROOT_MAIN" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
m = re.search(r'module\s+"compute"\s*\{', text)
assert m, "root main.tf has no module \"compute\" block"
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
assert re.search(r'source\s*=\s*"\./modules/compute"', block), \
    "module \"compute\" does not source ./modules/compute"
sys.exit(0)
PYEOF
  [ "$status" -eq 0 ]
}

@test "AC1: root main.tf passes every declared compute module variable through (no orphaned inputs)" {
  # Every input the compute module requires (variables.tf, no default) must
  # actually be wired from the root module block — a required variable left
  # unset here would only surface as a cryptic "no value" error deep in
  # `terraform plan`, not at `validate` time (validate does not check
  # cross-module required-argument wiring the way plan does).
  run python3 - "$MOD/variables.tf" "$ROOT_MAIN" <<'PYEOF'
import re, sys
vars_path, main_path = sys.argv[1:3]
vtext = open(vars_path).read()
mtext = open(main_path).read()

required = []
for m in re.finditer(r'variable\s+"([a-zA-Z0-9_]+)"\s*\{', vtext):
    name = m.group(1)
    start = vtext.index("{", m.start())
    depth, end = 0, None
    for j in range(start, len(vtext)):
        if vtext[j] == "{":
            depth += 1
        elif vtext[j] == "}":
            depth -= 1
            if depth == 0:
                end = j
                break
    block = vtext[start:end]
    if not re.search(r'^\s*default\s*=', block, re.M):
        required.append(name)

assert required, "no required variables found in modules/compute/variables.tf"

m = re.search(r'module\s+"compute"\s*\{', mtext)
assert m, "root main.tf has no module \"compute\" block"
start = mtext.index("{", m.start())
depth, end = 0, None
for j in range(start, len(mtext)):
    if mtext[j] == "{":
        depth += 1
    elif mtext[j] == "}":
        depth -= 1
        if depth == 0:
            end = j
            break
block = mtext[start:end]

missing = [v for v in required if not re.search(rf'^\s*{re.escape(v)}\s*=', block, re.M)]
for v in missing:
    print(f"module \"compute\" never sets required input {v}")
sys.exit(1 if missing else 0)
PYEOF
  [ "$status" -eq 0 ]
}

# --- 3. IAM: wildcard hiding inside a multi-element resources array --------

@test "AC3: no dynamodb, s3 or kms statement's resources array contains \"*\" as one of several entries" {
  run python3 - "$MOD/iam.tf" <<'PYEOF'
import re, sys
text = open(sys.argv[1]).read()
violations = []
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
        if not touches:
            continue
        resources = re.search(r'resources\s*=\s*\[(.*?)\]', s, re.S)
        if not resources:
            continue
        entries = [e.strip().strip(',') for e in resources.group(1).splitlines()]
        entries = [e for e in entries if e]
        if any(e == '"*"' for e in entries):
            violations.append(f'{name}: resources array contains a bare "*" entry ({entries})')
for v in violations:
    print(f"VIOLATION: {v}")
sys.exit(1 if violations else 0)
PYEOF
  [ "$status" -eq 0 ]
}
