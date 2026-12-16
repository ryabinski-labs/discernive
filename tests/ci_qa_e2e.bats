#!/usr/bin/env bats
# Covers the wiring that puts scripts/qa-e2e.mjs in CI.
#
# The bug being guarded is the one that motivated the wiring. Six of the
# twenty-nine qa-e2e scenarios were broken for three days by a selector
# collision (#170) — the create-project gate, the hostile-name escaping check,
# the double-submit guard and the production-target refusal among them — and
# every CI run over those three days was green, because `make qa-e2e` ran only
# when somebody remembered to run it. A step that can be quietly dropped again
# would put the repo straight back there, so the step, its stack and its
# fixtures are asserted here rather than trusted.
#
# Run with: bats tests/ci_qa_e2e.bats
# Static and hermetic: nothing here starts a container, builds an image,
# launches a browser or touches this host's docker state.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# ci_step_line <pattern> -> the 1-based line number of the first `run:` line in
# .github/workflows/ci.yml matching <pattern>, or empty.
ci_step_line() {
  grep -n "$1" .github/workflows/ci.yml | head -1 | cut -d: -f1
}

# --- 1. CI actually drives the browser ------------------------------------

@test "ci.yml runs the qa-e2e scenarios" {
  grep -qE '^\s+run: make qa-e2e\s*$' .github/workflows/ci.yml \
    || { echo "no step in .github/workflows/ci.yml runs 'make qa-e2e'; the screens are unguarded again" >&2; return 1; }
}

@test "ci.yml installs the browser qa-e2e drives" {
  grep -qF 'playwright install' .github/workflows/ci.yml \
    || { echo "ci.yml never installs a Playwright browser, so 'make qa-e2e' cannot launch one" >&2; return 1; }
}

# --- 2. the stack it drives -----------------------------------------------

@test "ci.yml brings the qa-e2e stack up and down through its own scripts" {
  grep -qF 'run: scripts/ci/start-stack-for-qa-e2e.sh' .github/workflows/ci.yml
  grep -qF 'run: scripts/ci/stop-stack-for-qa-e2e.sh' .github/workflows/ci.yml
}

@test "ci.yml seeds the fixtures qa-e2e's defaults drive, after the stack is up" {
  # qa-e2e defaults to --project demo-project --run run_001, and those two
  # exist only because scripts/seed-dynamo.sh wrote them. Seeding before the
  # stack is up would write against a DynamoDB that is not answering yet.
  start_at="$(ci_step_line 'run: scripts/ci/start-stack-for-qa-e2e.sh')"
  seed_at="$(ci_step_line 'run: make seed')"
  e2e_at="$(ci_step_line 'run: make qa-e2e')"
  [ -n "$start_at" ]
  [ -n "$seed_at" ]
  [ -n "$e2e_at" ]
  [ "$start_at" -lt "$seed_at" ]
  [ "$seed_at" -lt "$e2e_at" ]
}

@test "the qa-e2e teardown step always runs" {
  # Without `if: always()` a failing scenario leaves the whole stack and a
  # joined network behind for the next run on this persistent pool to collide
  # with — which is the failure mode tests/ci_compose_network.bats exists for.
  awk '/run: scripts\/ci\/stop-stack-for-qa-e2e.sh/{found=1} {if(found==0) buf=buf"\n"$0} END{print buf}' \
    .github/workflows/ci.yml | tail -6 | grep -qF 'if: always()' \
    || { echo "the stop-stack-for-qa-e2e.sh step is not guarded by 'if: always()'" >&2; return 1; }
}

# --- 3. the overlay that makes the frontend startable on the pool ----------

@test "the CI overlay resets the frontend's host bind mounts" {
  # Compose *merges* list attributes across files, so `volumes: []` in the
  # overlay would leave all three mounts in place and the file would silently
  # do nothing. `!reset` is the only spelling that removes them.
  grep -qE '^\s+volumes: !reset \[\]\s*$' docker-compose.ci.yml \
    || { echo "docker-compose.ci.yml no longer resets the frontend's volumes; the outer daemon will resolve ./frontend/index.html against a checkout it cannot see" >&2; return 1; }
}

@test "frontend is still the only service that bind-mounts a host path" {
  # If that stops being true, the overlay above is no longer sufficient and
  # this needs revisiting rather than the overlay being trusted. Same list the
  # sibling check in tests/ci_compose_network.bats builds.
  mounts="$(python3 - <<'PY'
import re
svc = None
for line in open('docker-compose.yml'):
    m = re.match(r'^  ([a-z0-9-]+):\s*$', line)
    if m:
        svc = m.group(1)
    elif re.match(r'^\s+- \.{1,2}/', line):
        print(svc)
PY
)"
  [ -n "$mounts" ]
  for svc in $mounts; do
    [ "$svc" = "frontend" ] \
      || { echo "service '$svc' bind-mounts a host path too, and docker-compose.ci.yml only resets frontend's" >&2; return 1; }
  done
}

@test "the dev server accepts the compose service name as a Host" {
  # Vite's DNS-rebinding protection allows localhost and 127.0.0.1 and nothing
  # else, so this looked like it needed no configuration until CI addressed the
  # dev server by service name and got `Blocked request. This host
  # ("frontend") is not allowed.` back for every request — 25 of 29 scenarios,
  # one cause. A laptop never sees it, which is exactly why it is asserted here.
  grep -qF 'allowedHosts' frontend/vite.config.ts \
    || { echo "frontend/vite.config.ts sets no allowedHosts; CI reaches the dev server as http://frontend:21588 and every request will be blocked" >&2; return 1; }
  grep -qF "'frontend'" frontend/vite.config.ts \
    || { echo "frontend/vite.config.ts's allowedHosts no longer names the compose service" >&2; return 1; }
}

@test "the start script builds rather than reusing a stale image" {
  # With the bind mounts gone the image is the only place the frontend's source
  # comes from, and this pool's hosts are persistent — a reused
  # testing-platform-frontend layer would test an earlier commit's screens.
  grep -qE 'docker compose up -d --build' scripts/ci/start-stack-for-qa-e2e.sh \
    || { echo "scripts/ci/start-stack-for-qa-e2e.sh no longer forces a build" >&2; return 1; }
}

# --- 4. addressing: service names first, published ports as the fallback ---

@test "start-stack-for-qa-e2e prefers the compose service name over any published port" {
  # The published-port candidates are the ones that cannot work on the pool, so
  # the service name has to be first or every probe waits out its timeout.
  code="$BATS_TEST_TMPDIR/start.code"
  grep -vE '^\s*#' scripts/ci/start-stack-for-qa-e2e.sh > "$code"
  name_at="$(grep -n 'candidates="http://\${service}:\${port}"' "$code" | head -1 | cut -d: -f1)"
  port_at="$(grep -n 'http://127.0.0.1:\${host_port}' "$code" | head -1 | cut -d: -f1)"
  [ -n "$name_at" ]
  [ -n "$port_at" ]
  [ "$name_at" -lt "$port_at" ]
}

@test "start-stack-for-qa-e2e joins the compose network before it probes" {
  code="$BATS_TEST_TMPDIR/start.join"
  grep -vE '^\s*#' scripts/ci/start-stack-for-qa-e2e.sh > "$code"
  join_at="$(grep -n 'join-compose-network.sh" join' "$code" | head -1 | cut -d: -f1)"
  probe_at="$(grep -n '^resolve()' "$code" | head -1 | cut -d: -f1)"
  [ -n "$join_at" ]
  [ -n "$probe_at" ]
  [ "$join_at" -lt "$probe_at" ]
}

@test "start-stack-for-qa-e2e exports every base URL its consumers read" {
  # scripts/qa-e2e.mjs reads the first three; scripts/seed-dynamo.sh reads the
  # fourth, and defaults it to a published host port that a containerised job
  # cannot reach.
  for var in APP_BASE_URL BACKEND_URL MAILHOG_URL DYNAMODB_ENDPOINT; do
    grep -qE "^\s+echo \"$var=" scripts/ci/start-stack-for-qa-e2e.sh \
      || { echo "start-stack-for-qa-e2e.sh does not export $var to GITHUB_ENV" >&2; return 1; }
  done
}

@test "start-stack-for-qa-e2e hands the same two compose files to every later step" {
  # The stop step is a separate step, so it re-reads COMPOSE_FILE from the job
  # environment. Without it, `docker compose down` there addresses a different
  # (single-file) stack than the one this brought up.
  grep -qF 'COMPOSE_FILE="docker-compose.yml:docker-compose.ci.yml"' scripts/ci/start-stack-for-qa-e2e.sh
  grep -qE '^\s+echo "COMPOSE_FILE=' scripts/ci/start-stack-for-qa-e2e.sh
}

# --- 5. the script resolves its browser binding without a root node_modules -

@test "qa-e2e.mjs resolves playwright from the workspace that declares it" {
  # A bare specifier resolves upward from scripts/, and a fresh checkout has no
  # node_modules at the repo root — only inside each workspace. This is why the
  # script worked on a laptop that happened to have one and nowhere else.
  grep -qF '"playwright"' runner/package.json \
    || { echo "playwright is no longer a runner/ dependency; qa-e2e.mjs's fallback resolves against the wrong workspace" >&2; return 1; }
  grep -qF "createRequire(new URL('../runner/package.json', import.meta.url))" scripts/qa-e2e.mjs \
    || { echo "scripts/qa-e2e.mjs no longer falls back to resolving playwright from runner/" >&2; return 1; }
}

# --- 6. the gate is strict about the right things ---------------------------

@test "only the aborted event stream is excused from the network-failure count" {
  # The live-run screen aborts its own SSE stream on unmount, so every
  # scenario that leaves it produces one net::ERR_ABORTED. Counting it made
  # the gate report "29 passed, 0 failed" and exit 1 — but only on a host
  # slow enough for the abort to land before teardown, which is the worst
  # kind of gate. The exclusion has to stay this narrow: widened to all
  # aborts, a genuinely cancelled request stops being visible.
  grep -qF "aborted && new URL(req.url()).pathname.endsWith('/events')" scripts/qa-e2e.mjs \
    || { echo "the net::ERR_ABORTED exclusion in scripts/qa-e2e.mjs is no longer scoped to the events stream" >&2; return 1; }
  # The handler must still record something, or the exclusion has quietly
  # become "ignore every failed request". Asserted as a presence rather than
  # by counting the error string, which appears in the comment explaining it
  # as readily as in the check itself.
  grep -qF 'networkFailures.push({ url: req.url(), method: req.method(), error: req.failure()?.errorText })' scripts/qa-e2e.mjs \
    || { echo "scripts/qa-e2e.mjs no longer records failed requests at all" >&2; return 1; }
}

# --- 7. the mail body is read back as the mailer wrote it -------------------
# These two run the real decoder rather than grepping for it, which is the
# whole point: the bug they guard lived inline in qa-e2e.mjs where no test
# could reach it, and it corrupted one magic-link token in eight. S2 failed,
# nothing downstream had a session, and twenty-two scenarios reported a
# broken product that was working. A grep would not have caught it.

@test "a magic-link token beginning with hex digits survives body decoding" {
  # `?token=0A...` is a valid quoted-printable escape by accident. Decoding a
  # body that never declared that encoding eats the `=` and the two digits,
  # taking the `token=` separator with them.
  run node --input-type=module -e "$(cat <<'JS'
import { bodyOf } from './scripts/lib/mail-body.mjs'

const link = 'http://frontend:21588/auth/verify?token=0Ad3f5NotEncodedAtAll'
const message = {
  Content: {
    // Exactly what backend/internal/auth/mailer.go emits: no
    // Content-Transfer-Encoding, so nothing to decode.
    Headers: { 'Content-Type': ['text/plain; charset=utf-8'] },
    Body: `Sign in by opening this link.\r\n\r\n${link}\r\n`,
  },
}

if (!bodyOf(message).includes(link)) {
  console.error(`decoded body lost the link:\n${bodyOf(message)}`)
  process.exit(1)
}
JS
)"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

@test "a body that does declare quoted-printable is still decoded" {
  # The gate has to be a gate, not a deletion — a mailer that starts encoding
  # its bodies must still be readable here.
  run node --input-type=module -e "$(cat <<'JS'
import { bodyOf } from './scripts/lib/mail-body.mjs'

const message = {
  Content: {
    Headers: { 'Content-Transfer-Encoding': ['quoted-printable'] },
    Body: 'http://frontend:21588/auth/verify?to=\r\nken=3Dabc',
  },
}

const decoded = bodyOf(message)
if (decoded !== 'http://frontend:21588/auth/verify?token=abc') {
  console.error(`quoted-printable body decoded to: ${decoded}`)
  process.exit(1)
}
JS
)"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

# --- 8. the browser is pointed somewhere WebAuthn actually exists -----------
#
# Chrome exposes WebAuthn only in a secure context, and CI's frontend address
# is a compose service name over plain http — so at that origin the product
# correctly reports that the browser cannot create passkeys, and the two
# passkey scenarios cannot pass no matter how well passkeys work. That went
# unnoticed because a failed step skips the ones after it: qa-e2e never ran
# while an earlier step was red. scripts/lib/secure-origin.mjs is the fix and
# these are its tests.

@test "an already-secure frontend origin is driven unchanged" {
  # The developer case. localhost is a secure context, so there is nothing to
  # rewrite and no browser argument to add.
  run node --input-type=module -e "$(cat <<'JS'
import { loopbackOrigin } from './scripts/lib/secure-origin.mjs'

const refuse = () => { throw new Error('must not resolve an already-secure origin') }

for (const origin of ['http://localhost:21588', 'http://127.0.0.1:21588', 'https://app.discernive.com']) {
  const got = await loopbackOrigin(origin, refuse)
  if (got.url !== origin || got.args.length !== 0) {
    console.error(`${origin} was rewritten to ${JSON.stringify(got)}`)
    process.exit(1)
  }
}
JS
)"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

@test "a service-name frontend origin is driven at loopback, on the same port" {
  # The CI case. The port has to survive: an RP origin includes it, so
  # http://localhost:3000 and http://localhost:21588 are different relying
  # parties and the backend is configured for exactly one of them.
  run node --input-type=module -e "$(cat <<'JS'
import { loopbackOrigin } from './scripts/lib/secure-origin.mjs'

const got = await loopbackOrigin('http://frontend:21588', async (host) => {
  if (host !== 'frontend') throw new Error(`resolved the wrong host: ${host}`)
  return { address: '172.18.0.7', family: 4 }
})

if (got.url !== 'http://localhost:21588') {
  console.error(`drove ${got.url}, which is not the origin the backend's WEBAUTHN_RP_ORIGINS names`)
  process.exit(1)
}
if (!got.args.includes('--host-resolver-rules=MAP localhost 172.18.0.7')) {
  console.error(`no mapping back to the stack: ${JSON.stringify(got.args)}`)
  process.exit(1)
}
JS
)"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

@test "an unresolvable frontend host fails loudly rather than dropping WebAuthn" {
  # The one thing worse than a scenario that cannot pass is one that quietly
  # stops testing anything, so this refuses to fall back to the insecure origin.
  run node --input-type=module -e "$(cat <<'JS'
import { loopbackOrigin } from './scripts/lib/secure-origin.mjs'

try {
  await loopbackOrigin('http://frontend:21588', async () => { throw new Error('getaddrinfo ENOTFOUND') })
} catch (error) {
  if (!error.message.includes('frontend') || !error.message.includes('ENOTFOUND')) {
    console.error(`error names neither the host nor the cause: ${error.message}`)
    process.exit(1)
  }
  process.exit(0)
}
console.error('an unresolvable host resolved anyway')
process.exit(1)
JS
)"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

@test "a URL at the driven origin is translated back to one this process can reach" {
  # The mapping belongs to the browser. Inside a containerised job "localhost"
  # is the job's own container, so a fetch issued from the test process to the
  # driven origin reaches nothing — which is how S13 came back with every
  # in-app link at status 0 once the browser moved to loopback.
  run node --input-type=module -e "$(cat <<'JS'
import { loopbackOrigin } from './scripts/lib/secure-origin.mjs'

const mapped = await loopbackOrigin('http://frontend:21588', async () => ({ address: '172.18.0.7', family: 4 }))

const cases = [
  ['http://localhost:21588/', 'http://frontend:21588/'],
  ['http://localhost:21588/dashboard', 'http://frontend:21588/dashboard'],
  // Anything not at the driven origin is left alone: an outbound link is not
  // ours to rewrite.
  ['https://docs.example.com/help', 'https://docs.example.com/help'],
]
for (const [from, want] of cases) {
  const got = mapped.reachable(from)
  if (got !== want) {
    console.error(`${from} -> ${got}, want ${want}`)
    process.exit(1)
  }
}

const secure = await loopbackOrigin('http://localhost:21588', () => { throw new Error('must not resolve') })
if (secure.reachable('http://localhost:21588/dashboard') !== 'http://localhost:21588/dashboard') {
  console.error('rewrote a URL when nothing was remapped')
  process.exit(1)
}
JS
)"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

@test "the link audit fetches through the process-reachable origin" {
  # A source-level guard, because the failure is silent in the direction that
  # matters: fetching the driven origin from here fails everywhere the origins
  # differ, and passes on every developer machine where they do not.
  run grep -cF 'fetch(reachable(abs)' scripts/qa-e2e.mjs
  [ "$status" -eq 0 ]
  [ "$output" -eq 1 ]
}
