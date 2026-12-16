#!/usr/bin/env bats
# Verifies the docker-compose-core task's acceptance criteria at the
# static-config level (no docker/podman required, no live network calls,
# nothing host-specific):
#
#  1. Root .env.example exists and lists every variable docker-compose.yml
#     consumes.
#  2. docker-compose.yml wires health-gated startup so `docker compose up`
#     never leaves the backend in a restart loop with no manual step:
#     dynamodb-local, mailhog and backend each declare a healthcheck, and
#     backend depends on dynamodb-local/mailhog via service_healthy.
#  3. The table-bootstrap path (create-tables.sh / seedrun) is actually
#     wired into the compose stack, not just present as a standalone
#     script/binary nobody calls.
#  4. A runner service is defined, resolves the API by service name, and
#     is wired to start only after the API is healthy.
#  5. The frontend's Vite dev server proxy target points at the backend
#     service by Docker DNS name (container-to-container), not localhost.
#
# Run with: bats tests/compose_stack.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `grep`, `awk`, all invoked relative to the
# repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. .env.example lists every variable docker-compose.yml consumes ---

@test ".env.example exists at the repo root" {
  [ -f .env.example ]
}

@test ".env.example lists every environment variable docker-compose.yml references" {
  [ -f .env.example ] || skip ".env.example missing (see previous test)"
  # Pull every ${VAR} / ${VAR:-default} reference out of docker-compose.yml,
  # excluding compose-internal names (service DNS names aren't env vars).
  vars=$(grep -oE '\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}' docker-compose.yml \
    | sed -E 's/^\$\{([A-Za-z_][A-Za-z0-9_]*).*/\1/' | sort -u)
  missing=""
  for v in $vars; do
    grep -qE "^${v}=" .env.example || missing="${missing} ${v}"
  done
  [ -z "$missing" ] || { echo "variables referenced by docker-compose.yml but absent from .env.example:${missing}" >&2; return 1; }
}

# --- 2. health-gated startup: no restart-loop, no manual step -----------

@test "dynamodb-local declares a healthcheck" {
  awk '/^  dynamodb-local:/{f=1} f&&/^  [a-z]/&&!/^  dynamodb-local:/{f=0} f&&/healthcheck:/{found=1} END{exit !found}' docker-compose.yml
}

@test "mailhog declares a healthcheck" {
  awk '/^  mailhog:/{f=1} f&&/^  [a-z]/&&!/^  mailhog:/{f=0} f&&/healthcheck:/{found=1} END{exit !found}' docker-compose.yml
}

@test "backend declares a healthcheck" {
  awk '/^  backend:/{f=1} f&&/^  [a-z]/&&!/^  backend:/{f=0} f&&/healthcheck:/{found=1} END{exit !found}' docker-compose.yml
}

# Regression: the frontend healthcheck probed `http://localhost:...` and
# failed 771 consecutive times while the dev server answered every real
# request. The image's /etc/hosts maps localhost to ::1 as well as 127.0.0.1,
# BusyBox wget tries the IPv6 address first and does not fall back, and Vite
# binds IPv4 only. Nothing gates on frontend health today, so it cost nothing
# but a permanently red container — the day something does gate on it, it
# would have waited forever.
@test "the frontend healthcheck probes an IPv4 literal, not localhost" {
  probe=$(awk '/^  frontend:/{f=1} f&&/^  [a-z]/&&!/^  frontend:/{f=0} f&&/test: \[/{print; exit}' docker-compose.yml)
  [ -n "$probe" ] || { echo "no healthcheck found for the frontend service" >&2; return 1; }
  case "$probe" in
    *localhost*) echo "frontend healthcheck probes localhost, which resolves to ::1 first: $probe" >&2; return 1 ;;
  esac
  case "$probe" in
    *127.0.0.1*) : ;;
    *) echo "frontend healthcheck does not probe 127.0.0.1: $probe" >&2; return 1 ;;
  esac
}

@test "backend depends_on dynamodb-local and mailhog with condition: service_healthy" {
  block=$(awk '/^  backend:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.yml)
  echo "$block" | grep -qE 'dynamodb-local' || { echo "backend does not depend_on dynamodb-local" >&2; return 1; }
  echo "$block" | grep -qE 'mailhog' || { echo "backend does not depend_on mailhog" >&2; return 1; }
  echo "$block" | grep -qE 'condition:\s*service_healthy' || { echo "backend depends_on has no condition: service_healthy gate (restart-loop risk if dynamodb-local/mailhog aren't ready yet)" >&2; return 1; }
}

@test "backend forwards production target policy and credential-sealing configuration" {
  block=$(awk '/^  backend:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.yml)
  for variable in SECRETS_KEY_PROVIDER SECRETS_MASTER_KEY_LOCAL SECRETS_KMS_KEY_ID PRODUCTION_TARGET_TESTING_ENABLED PRODUCTION_TARGET_ALLOWED_HOSTS; do
    [[ "$block" == *"${variable}=\${${variable}"* ]] \
      || { echo "backend does not forward ${variable}; production configuration cannot reach config.Load" >&2; return 1; }
  done
}

@test "the magic-link frontend origin follows an overridden frontend port by default" {
  grep -Fq 'APP_BASE_URL=${APP_BASE_URL:-http://localhost:${FRONTEND_PORT:-21588}}' docker-compose.yml \
    || { echo "APP_BASE_URL does not derive from FRONTEND_PORT when no explicit origin is configured" >&2; return 1; }
  grep -qE '^APP_BASE_URL=$' .env.example \
    || { echo ".env.example pins APP_BASE_URL instead of allowing the frontend port-derived default" >&2; return 1; }
}

# --- 3. table bootstrap is actually wired into the compose stack --------

# The passkey origin is the same shape as APP_BASE_URL — a frontend origin with
# a port in it — so it carries the same trap: a value pinned in .env.example
# keeps answering :21588 after someone moves the frontend, and a WebAuthn origin
# mismatch fails in the browser with nothing in the server log to explain it.
# Regression: .env.example first shipped these two commented out, which put them
# past the "lists every variable" check above rather than past this one.
@test "the passkey origin follows an overridden frontend port by default" {
  grep -Fq 'WEBAUTHN_RP_ORIGINS=${WEBAUTHN_RP_ORIGINS:-http://localhost:${FRONTEND_PORT:-21588}}' docker-compose.yml \
    || { echo "WEBAUTHN_RP_ORIGINS does not derive from FRONTEND_PORT when no explicit origin is configured" >&2; return 1; }
  grep -qE '^WEBAUTHN_RP_ORIGINS=$' .env.example \
    || { echo ".env.example pins WEBAUTHN_RP_ORIGINS instead of allowing the frontend port-derived default" >&2; return 1; }
}

@test "docker-compose.yml wires a table-bootstrap step (create-tables.sh or a seed/init service), not just a standalone script" {
  # Strip comment lines first — a reference inside a `#` comment documents
  # the script, it doesn't invoke it as part of the stack.
  grep -vE '^\s*#' docker-compose.yml | grep -qE 'create-tables\.sh|seedrun|seed-dynamo' \
    || { echo "docker-compose.yml never actually invokes create-tables.sh, seedrun, or seed-dynamo.sh outside of comments — nothing in the compose stack creates the table on 'docker compose up'" >&2; return 1; }
}

# --- 4. runner service exists and resolves the API by service name ------

@test "docker-compose.yml defines a runner service" {
  grep -qE '^  runner:' docker-compose.yml \
    || { echo "no 'runner:' service defined in docker-compose.yml" >&2; return 1; }
}

@test "runner service resolves the API by compose service name (not localhost/127.0.0.1)" {
  block=$(awk '/^  runner:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.yml)
  [ -n "$block" ] || skip "no runner service defined (see previous test)"
  echo "$block" | grep -qE 'http://backend[:/]' \
    || { echo "runner service does not reference the backend by its compose service name (http://backend:...)" >&2; return 1; }
  ! echo "$block" | grep -qE 'localhost|127\.0\.0\.1' \
    || { echo "runner service points at localhost/127.0.0.1 instead of the backend service name — this only works on the host network, not container-to-container" >&2; return 1; }
}

@test "runner service depends on backend being healthy before it starts" {
  block=$(awk '/^  runner:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.yml)
  [ -n "$block" ] || skip "no runner service defined (see two tests up)"
  echo "$block" | grep -qE 'condition:\s*service_healthy' \
    || { echo "runner service does not gate on backend's healthcheck (condition: service_healthy) — it can race the API on startup" >&2; return 1; }
}

# --- 5. frontend proxies /api to the backend by Docker DNS name ---------

@test "frontend's VITE_API_PROXY_TARGET points at the backend service by Docker DNS name" {
  block=$(awk '/^  frontend:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.yml)
  echo "$block" | grep -qE 'VITE_API_PROXY_TARGET=http://backend:' \
    || { echo "frontend's VITE_API_PROXY_TARGET is not set to http://backend:<port>" >&2; return 1; }
}
