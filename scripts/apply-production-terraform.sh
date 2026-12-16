#!/usr/bin/env bash
# apply-production-terraform.sh — the reviewed operator's path for applying
# infra/production. Everything under that root is applied by hand; this script
# is that procedure written down, with the failure modes it has to survive
# turned into preflight checks instead of prose in a README.
#
# bash, not POSIX sh: this is run by a human at a terminal, never by CI as
# `sh scripts/...`, and it wants `pipefail` and `read -r -p`. Contrast
# check-gate-docs.sh, which is deliberately POSIX because CI interprets it
# with dash.
#
# WHY THIS EXISTS AT ALL — the plan-file hazard
#
# The obvious way to do a careful production apply is the documented one:
# `terraform plan -out=plan.tfplan`, review it, `terraform apply plan.tfplan`.
# That is wrong for this root, and wrong in a way that damages production.
#
# infra/production/dns.tf drives DNSCove through seven `local-exec`
# provisioners, and var.DNSCOVE_API_TOKEN reaches curl only through each
# provisioner's `environment` block. A saved plan file captures variable
# values, so the token is baked into it. Two consequences:
#
#   1. A plan file for this root is a secret at rest. Anything that writes one
#      to disk, CI artifacts, or a ticket has leaked a zone-admin token.
#   2. The deploy workflow's drift gate plans with a *placeholder* token
#      (.github/workflows/deploy-production.yml, and the comment there explains
#      why that is sound for a read-only plan). Applying that saved plan would
#      send the placeholder as the bearer. `curl --fail` exits non-zero, the
#      provisioner fails, and the apply stops — but only after every AWS change
#      ordered before it has already been made. The CSP tightening and the
#      DynamoDB TTL attribute land; DNS does not. Production is left in a state
#      no commit describes.
#
# So: plan and apply are two separate terraform invocations here, both reading
# the real token from the environment, and no `-out` file is ever produced.
# `terraform apply` recomputes its own plan and prompts for its own
# confirmation; that second plan, not the one you read, is what executes. The
# window between them is the price of never having the token on disk.
#
# Usage:
#   scripts/apply-production-terraform.sh
#
# Inputs come from the repo-root .env (gitignored) unless already exported.
# Only two of them have no safe default:
#
#   DNSCOVE_API_TOKEN=dnsc_...        # zone-admin, apply only
#   DNSCOVE_ZONE_ID=Z9f747561074fc6
#
# Those are the unprefixed names .env already uses; terraform reads variables
# only from TF_VAR_-prefixed names, so this script does the mapping rather
# than making the file carry two spellings of the same secret. An exported
# TF_VAR_* always wins over the file, so `export TF_VAR_DNSCOVE_API_TOKEN=...`
# still works and is the better choice on a shared machine — see §0 on why a
# token at rest is a real tradeoff, not a free convenience.
#
# Exit status: 0 if production matches the root (either already, or after a
# successful apply); non-zero if a preflight failed, the operator declined, or
# the apply failed.

set -euo pipefail

# No `set -x`, ever. The token is in this process's environment and tracing
# would put it in the operator's scrollback and in any `script`/tee capture.

repo_root=$(CDPATH="" cd "$(dirname "$0")/.." && pwd)
root_dir="$repo_root/infra/production"

AWS_ACCOUNT_ID='123456789012'
AWS_REGION='us-east-1'
STATE_KEY='testing-platform/production/terraform.tfstate'

say()  { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$1" >&2; }
die()  { printf '\033[31mfatal:\033[0m %s\n' "$1" >&2; exit 1; }

# --- 0. Inputs from .env -------------------------------------------------
#
# THE TRADEOFF, STATED PLAINLY. The header above explains why this script
# never writes a plan file: a zone-admin token on disk is a liability. Reading
# the token from .env puts it on disk permanently, which is a strictly larger
# exposure than the plan file it refuses to create. That is a deliberate
# choice for a single-operator machine where the alternative is the token in
# ~/.zsh_history, which is worse and much longer-lived. It is the wrong choice
# on a shared or backed-up machine; there, export TF_VAR_* instead and this
# section does nothing. The checks below make the file's exposure visible
# rather than silent.
#
# The file is READ, never sourced. Sourcing executes whatever it contains, and
# a file holding a zone-admin token is exactly the wrong thing to hand to the
# shell. Only the keys below are looked up.

env_file="${ENV_FILE:-$repo_root/.env}"
loaded_keys=''

# Reads one key. Last assignment wins, matching dotenv convention. Strips
# `export `, surrounding quotes, and a trailing ` # comment` on unquoted
# values. A value containing " #" would be truncated, but tokens do not
# contain spaces, and a mangled token fails the §4 auth check rather than
# reaching an apply.
dotenv_get() {
  local key=$1 line value
  [ -f "$env_file" ] || return 0
  line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=" "$env_file" 2>/dev/null | tail -n 1) || true
  [ -n "$line" ] || return 0
  value=${line#*=}
  value=${value#"${value%%[![:space:]]*}"}
  case $value in
    \"*\") value=${value%\"}; value=${value#\"} ;;
    \'*\') value=${value%\'}; value=${value#\'} ;;
    *)     value=${value%%[[:space:]]#*}
           value=${value%"${value##*[![:space:]]}"} ;;
  esac
  printf '%s' "$value"
}

# Environment wins over the file, always.
dotenv_into() {
  local target=$1 source_key=$2 value
  if eval "[ -n \"\${$target:-}\" ]"; then return 0; fi
  value=$(dotenv_get "$source_key")
  [ -n "$value" ] || return 0
  printf -v "$target" '%s' "$value"
  export "${target?}"
  loaded_keys="$loaded_keys $source_key"
}

if [ -f "$env_file" ]; then
  # A tracked .env would commit the token — the one outcome worse than
  # anything this script is guarding against downstream.
  if git -C "$repo_root" ls-files --error-unmatch "$env_file" >/dev/null 2>&1; then
    die "$env_file is tracked by git. A zone-admin token in a tracked file is a leak the moment it is pushed. Untrack it (git rm --cached '$env_file') and keep secrets in the ignored .env, or point ENV_FILE at a file that is not tracked."
  fi
  # GNU first, then BSD. The two stats share `-f` with incompatible meanings:
  # BSD's is "format string", GNU's is "filesystem status", so on Linux
  # `stat -f '%Lp' FILE` read '%Lp' as a second *filename*, still printed a
  # multi-line filesystem report for FILE on stdout, and exited 1 — which the
  # `||` then appended the real mode to. $perms became a blob, so this guard
  # warned about a correctly-locked 600 file and could not name the mode of a
  # world-readable one. It had that backwards on every Linux host since it was
  # written; nothing caught it because this suite ran only on macOS.
  perms=$(stat -c '%a' "$env_file" 2>/dev/null || stat -f '%Lp' "$env_file" 2>/dev/null || printf '')
  # Anything that is not a bare octal mode means we could not read it, not
  # that the file is safe — keep it empty rather than warning about garbage.
  case "$perms" in *[!0-7]*) perms='' ;; esac
  case "$perms" in
    ''|600|400) : ;;
    *) warn "$env_file is mode $perms — every account on this machine can read the token in it. Run: chmod 600 '$env_file'" ;;
  esac

  dotenv_into TF_VAR_DNSCOVE_API_TOKEN    DNSCOVE_API_TOKEN
  dotenv_into TF_VAR_DNSCOVE_ZONE_ID      DNSCOVE_ZONE_ID
  dotenv_into TF_VAR_ci_runner_user_name  CI_RUNNER_USER_NAME
  dotenv_into TF_BACKEND_BUCKET           TF_BACKEND_BUCKET
  dotenv_into TF_BACKEND_LOCK_TABLE       TF_BACKEND_LOCK_TABLE
fi

# Defaults for the inputs that are not secrets. These are the bootstrap root's
# outputs (infra/production/bootstrap/outputs.tf) and README manual step 6's
# pre-existing user — the same constants AWS_ACCOUNT_ID and STATE_KEY above
# already hard-code, for the same reason: there is exactly one production.
: "${TF_BACKEND_BUCKET:=discernive-production-tfstate-123456789012}"
: "${TF_BACKEND_LOCK_TABLE:=discernive-production-tf-lock}"
: "${TF_VAR_ci_runner_user_name:=mx1-github-actions-runner}"
export TF_BACKEND_BUCKET TF_BACKEND_LOCK_TABLE TF_VAR_ci_runner_user_name

# --- 1. Preflight: inputs ------------------------------------------------
#
# Each of these fails the apply *partway* if left to terraform, which is the
# whole thing this script exists to prevent. Fail before touching anything.

say "Preflight"

if [ -n "$loaded_keys" ]; then
  printf '  read from %s:%s\n' "$env_file" "$loaded_keys"
fi

for var in TF_VAR_DNSCOVE_API_TOKEN TF_VAR_DNSCOVE_ZONE_ID TF_VAR_ci_runner_user_name \
           TF_BACKEND_BUCKET TF_BACKEND_LOCK_TABLE; do
  eval "value=\${$var:-}"
  [ -n "${value:-}" ] || die "$var is unset. Add ${var#TF_VAR_} to $env_file, or export $var. See the usage block at the top of this script."
done

# The exact string the drift gate plans with. If it reaches an apply, the
# first DNSCove call 401s and production is left half-changed.
case "$TF_VAR_DNSCOVE_API_TOKEN" in
  *placeholder*|*PLACEHOLDER*|*example*|*changeme*|dnsc_xxx*)
    die "TF_VAR_DNSCOVE_API_TOKEN looks like a placeholder. An apply needs the real zone-admin token; a placeholder is only sound for the read-only drift gate."
    ;;
esac

# --- 2. Preflight: tools -------------------------------------------------
#
# jq is not an obvious dependency of a terraform root, but the SES DKIM
# provisioner in dns.tf pipes its payload array through `jq -c '.[]'`. A
# machine without jq applies everything up to that resource and then fails.

for tool in terraform curl jq aws; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not on PATH. dns.tf's DKIM provisioner shells out to curl and jq; the AWS CLI is used by the checks below."
done

terraform_version=$(terraform version -json | jq -r '.terraform_version')
printf '  terraform %s, jq %s\n' "$terraform_version" "$(jq --version)"

# --- 3. Preflight: AWS identity -----------------------------------------
#
# The provider's allowed_account_ids would catch a wrong account too, but only
# after init has already written to the state bucket.

caller=$(aws sts get-caller-identity --output json 2>/dev/null) \
  || die "aws sts get-caller-identity failed. Authenticate to AWS account $AWS_ACCOUNT_ID first."
account=$(printf '%s' "$caller" | jq -r '.Account')
[ "$account" = "$AWS_ACCOUNT_ID" ] \
  || die "authenticated to AWS account $account, but production is approved only for $AWS_ACCOUNT_ID."
printf '  aws account %s as %s\n' "$account" "$(printf '%s' "$caller" | jq -r '.Arn')"

# infra/production/README.md manual step 6: this user is a precondition, not
# something terraform creates. The policy attachment fails on a missing user.
# shellcheck disable=SC2154  # every TF_VAR_* here comes from the operator's
# environment and is proven non-empty by the preflight loop above.
if aws iam get-user --user-name "$TF_VAR_ci_runner_user_name" >/dev/null 2>&1; then
  printf '  iam user %s exists\n' "$TF_VAR_ci_runner_user_name"
else
  # Could equally be a missing iam:GetUser permission, which is not a reason
  # to block. Say so rather than guessing which it was.
  warn "could not confirm IAM user '$TF_VAR_ci_runner_user_name' exists (missing user, or no iam:GetUser permission). If it does not exist, the deployment-policy attachment will fail mid-apply."
fi

# --- 4. Preflight: the DNSCove token ------------------------------------
#
# The single check most worth making, because a rejected token is exactly the
# failure that leaves production half-applied. Read-only: a GET, never the
# UPSERT or publish endpoints.
#
# Only 401/403 is treated as fatal. A 404 cannot distinguish "wrong zone" from
# "this API has no GET route for rrsets" — dns.tf only ever exercises POST, so
# the GET route is inferred, not documented, and inferring a hard failure from
# it would block a perfectly good apply. The token goes through curl's stdin
# config rather than argv, so it never appears in `ps`.

say "Checking the DNSCove token against zone $TF_VAR_DNSCOVE_ZONE_ID (read-only)"

dnscove_url="${TF_VAR_dnscove_api_url:-https://api.dnscove.com}"
status=$(printf '%s\n' \
  "url = \"$dnscove_url/api/zones/$TF_VAR_DNSCOVE_ZONE_ID/rrsets\"" \
  "header = \"Authorization: Bearer $TF_VAR_DNSCOVE_API_TOKEN\"" \
  'request = "GET"' \
  'silent' \
  'show-error' \
  'output = "/dev/null"' \
  'write-out = "%{http_code}"' \
  'max-time = 20' \
  | curl --config - 2>/dev/null) || status='000'

case "$status" in
  200|204)
    printf '  token accepted (HTTP %s)\n' "$status" ;;
  401|403)
    die "DNSCove rejected the token (HTTP $status). Applying now would change AWS and then fail at the first DNS write, leaving production in a state no commit describes. Mint a fresh zone-admin token and retry." ;;
  000)
    warn "could not reach $dnscove_url. The token is unverified; if DNSCove is unreachable at apply time the DNS provisioners will fail after the AWS changes have landed." ;;
  *)
    warn "DNSCove answered HTTP $status, which is neither success nor an auth failure. This GET route is inferred from dns.tf's POST usage, so a 404 here likely means the route does not exist rather than that anything is wrong. The token remains unverified." ;;
esac

# --- 5. Init -------------------------------------------------------------
#
# Backend settings are supplied at init time by design (versions.tf), and
# these match the deploy workflow's so both read the same state.

say "terraform init"
cd "$root_dir"
terraform init -input=false -reconfigure \
  -backend-config="bucket=$TF_BACKEND_BUCKET" \
  -backend-config="key=$STATE_KEY" \
  -backend-config="region=$AWS_REGION" \
  -backend-config="dynamodb_table=$TF_BACKEND_LOCK_TABLE" \
  -backend-config='encrypt=true'

# --- 6. Plan for review --------------------------------------------------
#
# No -out. See the header. This is for the operator to read; the plan that
# actually executes is the one `terraform apply` computes for itself in step 7.
#
# Locking is left on. The workflow's drift gate passes -lock=false because it
# is read-only and must not block a deploy; an operator planning immediately
# before an apply wants to know if someone else holds the lock.

say "terraform plan (review only — this produces no plan file)"
set +e
terraform plan -input=false -no-color -detailed-exitcode | tee /tmp/discernive-plan.$$.txt
plan_status=${PIPESTATUS[0]}
set -e
plan_output=/tmp/discernive-plan.$$.txt
trap 'rm -f "$plan_output"' EXIT

case "$plan_status" in
  0) say "No changes. Production already matches infra/production/ at this commit."
     exit 0 ;;
  2) : ;;
  *) die "terraform plan failed (exit $plan_status). Nothing has been changed." ;;
esac

# Surface destroys on their own. A destroy line is easy to scroll past in a
# long plan and is the one class of change that is not convergent on a retry.
destroys=$(grep -E '^  # .* will be destroyed' "$plan_output" || true)
if [ -n "$destroys" ]; then
  printf '\n\033[31mThis plan DESTROYS:\033[0m\n%s\n' "$destroys"
fi

# --- 7. Confirm, then apply ---------------------------------------------

say "Ready to apply"
cat <<'NOTE'
  terraform apply will recompute its own plan and prompt you again. Read that
  second plan: it, not the one above, is what runs.

  If the apply fails partway, re-run this script. Every DNSCove write is an
  UPSERT and both publishes are idempotent, and the AWS changes converge, so a
  clean re-run with a good token repairs a partial apply. What it cannot undo
  is a destroy.
NOTE

printf '\nType "apply" to continue, anything else to stop: '
read -r answer
[ "$answer" = "apply" ] || die "stopped at the operator's request. Nothing has been changed."

say "terraform apply"
terraform apply -input=false

say "Applied. Production now matches infra/production/ at this commit."
