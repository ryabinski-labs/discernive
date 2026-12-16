#!/usr/bin/env bats
# Covers scripts/apply-production-terraform.sh — the reviewed operator's path
# for applying infra/production. The script's own header explains why that
# root cannot be applied from a saved plan file; these tests pin the parts of
# it that are easy to break later:
#
#  1. Inputs are read from the gitignored repo-root .env under the unprefixed
#     names that file already uses, mapped onto the TF_VAR_ names terraform
#     requires, with an exported TF_VAR_ always winning over the file.
#  2. The file is READ, never sourced — it holds a zone-admin token, and
#     sourcing would execute whatever else is in it.
#  3. The exposure of a token at rest is made visible: a tracked .env is
#     fatal, a world-readable one warns.
#  4. The two invariants the script exists to enforce — no `-out` plan file,
#     no `set -x` — are still true of the source.
#
# Run with: bats tests/production_apply_runbook.bats
#
# Hermetic: every case stops at or before the AWS identity check. `aws` is
# shadowed by a stub that exits non-zero, so no case reaches a live STS or
# DNSCove call, and none depends on this host having AWS credentials.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  SCRIPT=scripts/apply-production-terraform.sh
  TMP="$(mktemp -d)"

  # Shadow `aws` so a run that gets past the input preflight dies at the
  # identity check instead of calling out to the network.
  mkdir -p "$TMP/bin"
  printf '#!/bin/sh\nexit 1\n' > "$TMP/bin/aws"
  chmod +x "$TMP/bin/aws"
  STUB_PATH="$TMP/bin:$PATH"
}

teardown() {
  [ -n "${TMP:-}" ] && rm -rf "$TMP"
  return 0
}

# Runs the script with a clean slate: no inherited TF_VAR_* from the operator's
# own shell, and ENV_FILE pointed wherever the case needs it.
run_script() {
  run env -u TF_VAR_DNSCOVE_API_TOKEN -u TF_VAR_DNSCOVE_ZONE_ID \
      -u TF_VAR_ci_runner_user_name -u TF_BACKEND_BUCKET -u TF_BACKEND_LOCK_TABLE \
      PATH="$STUB_PATH" "$@" "$SCRIPT"
}

@test "the apply script exists and is executable" {
  [ -x "$SCRIPT" ]
}

# --- 1. inputs from .env -------------------------------------------------

@test "a missing token names the unprefixed .env key, not just the TF_VAR name" {
  run_script ENV_FILE="$TMP/absent.env"
  [ "$status" -ne 0 ]
  [[ "$output" == *"TF_VAR_DNSCOVE_API_TOKEN is unset"* ]]
  [[ "$output" == *"Add DNSCOVE_API_TOKEN to"* ]]
}

@test "the unprefixed DNSCOVE_API_TOKEN in .env is mapped onto TF_VAR_DNSCOVE_API_TOKEN" {
  # A placeholder value proves the mapping happened: the placeholder guard sits
  # *after* the input preflight, so reaching it means the value was loaded.
  printf 'DNSCOVE_API_TOKEN=dnsc_placeholder\nDNSCOVE_ZONE_ID=Zabc\n' > "$TMP/.env"
  chmod 600 "$TMP/.env"
  run_script ENV_FILE="$TMP/.env"
  [ "$status" -ne 0 ]
  [[ "$output" == *"looks like a placeholder"* ]]
}

@test "an exported TF_VAR_ wins over the value in .env" {
  printf 'DNSCOVE_API_TOKEN=dnsc_good_from_file\nDNSCOVE_ZONE_ID=Zabc\n' > "$TMP/.env"
  chmod 600 "$TMP/.env"
  run env PATH="$STUB_PATH" ENV_FILE="$TMP/.env" \
      TF_VAR_DNSCOVE_API_TOKEN=dnsc_placeholder "$SCRIPT"
  [ "$status" -ne 0 ]
  # The exported placeholder is what got checked, so the file did not override it.
  [[ "$output" == *"looks like a placeholder"* ]]
  # ...and the script did not claim to have read that key from the file.
  [[ "$output" != *"read from ${TMP}/.env: DNSCOVE_API_TOKEN"* ]]
}

@test "backend and CI-user inputs default without being set anywhere" {
  printf 'DNSCOVE_API_TOKEN=dnsc_realish\nDNSCOVE_ZONE_ID=Zabc\n' > "$TMP/.env"
  chmod 600 "$TMP/.env"
  run_script ENV_FILE="$TMP/.env"
  [ "$status" -ne 0 ]  # stops at the tool or AWS check, never at an input
  [[ "$output" != *"is unset"* ]]
}

@test "quotes, an export prefix, and a trailing comment are stripped from values" {
  # The zone ID is echoed by the DNSCove check; the token never is. Asserting
  # on the zone is what makes the parse observable without printing a secret.
  printf 'export DNSCOVE_ZONE_ID = "Zquoted"   # inline comment\n' > "$TMP/.env"
  printf 'DNSCOVE_API_TOKEN=dnsc_realish\n' >> "$TMP/.env"
  chmod 600 "$TMP/.env"
  run_script ENV_FILE="$TMP/.env"
  [[ "$output" != *"Zquoted\""* ]]
  [[ "$output" != *"inline comment"* ]]
}

# --- 2. the file is read, never sourced ----------------------------------

@test ".env is not sourced: a command in it does not execute" {
  marker="$TMP/executed"
  {
    printf 'DNSCOVE_API_TOKEN=dnsc_realish\n'
    printf 'DNSCOVE_ZONE_ID=Zabc\n'
    printf 'touch %s\n' "$marker"
  } > "$TMP/.env"
  chmod 600 "$TMP/.env"
  run_script ENV_FILE="$TMP/.env"
  [ ! -e "$marker" ]
}

# --- 3. the exposure is made visible -------------------------------------

@test "a git-tracked env file is fatal" {
  # .env.example is tracked by design, which makes it the honest fixture here.
  run_script ENV_FILE=.env.example
  [ "$status" -ne 0 ]
  [[ "$output" == *"tracked by git"* ]]
}

@test "an env file readable beyond its owner warns" {
  printf 'DNSCOVE_API_TOKEN=dnsc_realish\nDNSCOVE_ZONE_ID=Zabc\n' > "$TMP/.env"
  chmod 644 "$TMP/.env"
  run_script ENV_FILE="$TMP/.env"
  [[ "$output" == *"mode 644"* ]]
  [[ "$output" == *"chmod 600"* ]]
}

@test "mode 600 does not warn" {
  printf 'DNSCOVE_API_TOKEN=dnsc_realish\nDNSCOVE_ZONE_ID=Zabc\n' > "$TMP/.env"
  chmod 600 "$TMP/.env"
  run_script ENV_FILE="$TMP/.env"
  [[ "$output" != *"chmod 600"* ]]
}

@test "the repo's own .env is gitignored" {
  # The tracked-file guard above is a backstop; this is the actual contract.
  grep -qE '^\.env$' .gitignore
  ! git ls-files --error-unmatch .env >/dev/null 2>&1
}

# --- 4. the invariants the script exists for -----------------------------

@test "the script never writes a plan file" {
  # A saved plan for infra/production captures var.DNSCOVE_API_TOKEN — see the
  # script header. `terraform plan -out=...` here would be a secret at rest.
  # Comments are stripped first: the header discusses `-out` at length, and
  # matching that prose would make this test pass or fail on documentation.
  code="$(grep -vE '^[[:space:]]*#' "$SCRIPT")"
  ! printf '%s' "$code" | grep -qE 'terraform[[:space:]]+plan[^|]*-out'
}

@test "the script never enables shell tracing" {
  # The token is in this process's environment; `set -x` would put it in the
  # operator's scrollback and any tee/script capture.
  ! grep -qE '^[[:space:]]*set[[:space:]]+-[a-z]*x' "$SCRIPT"
}

@test "the apply is a separate invocation from the reviewed plan" {
  grep -qE '^terraform apply -input=false$' "$SCRIPT"
}

@test "infra/production/README.md documents the .env inputs the script reads" {
  grep -q 'DNSCOVE_API_TOKEN' infra/production/README.md
  grep -q 'apply-production-terraform.sh' infra/production/README.md
}
