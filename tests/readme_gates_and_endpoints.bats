#!/usr/bin/env bats
# Verifies the README-corrections task's acceptance criteria that a running
# stack or a live model call cannot exercise — they are properties of
# README.md's *text* and of the seed-script port default. See the task's
# acceptance criteria:
#
#  1. scripts/seed-dynamo.sh's DYNAMODB_ENDPOINT default matches the port
#     docker-compose.yml actually publishes (21584-21599 range), and
#     scripts/create-tables.sh agrees.
#  2. README.md's "Implemented today" section names only real endpoints
#     (every one exists in backend/internal/routes) and never describes an
#     out-of-scope item (GitHub App, Mode A, D3-D7, compare, PDF) as
#     implemented.
#  3. README.md states the four M0 gates have been measured on live data
#     (never claims any gate reads UNMEASURED), names NFR-9 and NFR-14 as
#     the two failing gates with the same numbers as docs/m0-verdict.md,
#     and links both docs/m0-gates.md and docs/m0-verdict.md.
#  4. README.md documents `make up`, `make test`, `make gates`, `make seed`
#     and `make record`, saying for each whether it needs network access
#     and whether it spends API credit.
#
# Run with: bats tests/readme_gates_and_endpoints.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `grep`, `awk`, `sed`, all invoked relative to
# the repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. seed script port default agrees with docker-compose.yml ---------

@test "docker-compose.yml publishes dynamodb-local in the 21584-21599 range" {
  port=$(grep -oE '"\$\{DYNAMODB_LOCAL_PORT:-[0-9]+\}:8000"' docker-compose.yml \
    | grep -oE ':-[0-9]+' | grep -oE '[0-9]+')
  [ -n "$port" ]
  [ "$port" -ge 21584 ]
  [ "$port" -le 21599 ]
}

@test "scripts/seed-dynamo.sh's DYNAMODB_ENDPOINT default port matches docker-compose.yml's" {
  compose_port=$(grep -oE '"\$\{DYNAMODB_LOCAL_PORT:-[0-9]+\}:8000"' docker-compose.yml \
    | grep -oE ':-[0-9]+' | grep -oE '[0-9]+')
  seed_port=$(grep -oE 'DYNAMODB_ENDPOINT="\$\{DYNAMODB_ENDPOINT:-http://localhost:[0-9]+' scripts/seed-dynamo.sh \
    | grep -oE '[0-9]+$')
  [ -n "$compose_port" ]
  [ -n "$seed_port" ]
  [ "$compose_port" = "$seed_port" ]
}

@test "scripts/create-tables.sh's DYNAMODB_ENDPOINT default port matches docker-compose.yml's" {
  compose_port=$(grep -oE '"\$\{DYNAMODB_LOCAL_PORT:-[0-9]+\}:8000"' docker-compose.yml \
    | grep -oE ':-[0-9]+' | grep -oE '[0-9]+')
  ct_port=$(grep -oE 'DYNAMODB_ENDPOINT="\$\{DYNAMODB_ENDPOINT:-http://localhost:[0-9]+' scripts/create-tables.sh \
    | grep -oE '[0-9]+$')
  [ -n "$compose_port" ]
  [ -n "$ct_port" ]
  [ "$compose_port" = "$ct_port" ]
}

# --- 2. "Implemented today" endpoints are real and in-scope -------------

@test "README.md has an 'Implemented today' endpoints block" {
  grep -qE '^Implemented today:' README.md
}

@test "every endpoint path README.md's 'Implemented today' block names is registered in backend/internal/routes" {
  grep -qE '^Implemented today:' README.md \
    || skip "no 'Implemented today' block in README.md"
  # Pull the fenced code block immediately after the "Implemented today:"
  # line, then take each line's first whitespace-delimited path-looking
  # token (skips HTTP verbs, blank lines, and pure comment continuation
  # lines that start with '#').
  block=$(awk '/^Implemented today:/{f=1; next} f && /^```/{c++; if (c==2) exit; next} f' README.md)
  routes=$(grep -rhoE 'Register\(http\.Method[A-Za-z]+, *"[^"]+"' backend/internal/routes/*.go \
    | grep -v _test | sed -E 's/.*"([^"]+)"/\1/' | sort -u)
  missing=""
  while IFS= read -r line; do
    # Only the code portion of each line documents real routes — strip any
    # trailing '# ...' comment before tokenizing, so prose in the comment
    # (e.g. "/report's body") is never mistaken for a path.
    code="${line%%#*}"
    # each real line is "METHOD /path ..." or "METHOD /a · METHOD /b ...";
    # split on whitespace and '·', keep tokens that start with '/'.
    for tok in $(echo "$code" | tr '·' ' '); do
      case "$tok" in
        /*)
          path="$tok"
          echo "$routes" | grep -qxF "$path" || missing="${missing} ${path}"
          ;;
      esac
    done
  done <<< "$block"
  [ -z "$missing" ] || { echo "README.md names endpoint(s) not registered in backend/internal/routes:${missing}" >&2; return 1; }
}

@test "README.md's 'Implemented today' block does not describe an out-of-scope item as implemented" {
  grep -qE '^Implemented today:' README.md \
    || skip "no 'Implemented today' block in README.md"
  block=$(awk '/^Implemented today:/{f=1; next} f && /^```/{c++; if (c==2) exit; next} f' README.md)
  # "webauthn" was on this list until passkey sign-in shipped: the
  # /auth/webauthn/* routes are now registered in backend/internal/routes
  # (which the preceding test independently checks), so naming them under
  # "Implemented today" is accurate rather than a claim to guard against.
  # The rest of the list is still unimplemented.
  for phrase in "github/callback" "webhooks/github" "/compare" "report.pdf"; do
    if echo "$block" | grep -qiF "$phrase"; then
      echo "out-of-scope item '$phrase' appears in the 'Implemented today' block" >&2
      return 1
    fi
  done
}

# --- 3. M0 gates are documented as measured (live data), not UNMEASURED -

@test "README.md never claims any M0 gate reads UNMEASURED" {
  # The gates were measured on 30 live-captured fixtures (see
  # docs/m0-capture-log.md and docs/m0-verdict.md); the four gates all
  # produced computed numbers, so no gate reads the UNMEASURED placeholder
  # any more. A reappearance of that claim would be the exact regression
  # this test file exists to catch.
  run grep -qi 'UNMEASURED' README.md
  [ "$status" -ne 0 ]
}

@test "README.md names NFR-9 and NFR-14 as failing with the same numbers as docs/m0-verdict.md" {
  gates_section=$(awk '/^## M0 gates/{f=1} f{print} f && /^## Running a live vs replayed run/{exit}' README.md)
  echo "$gates_section" | grep -qiE 'NFR-9.{0,20}fail' \
    || { echo "README.md's M0 gates section never states NFR-9 fails" >&2; return 1; }
  echo "$gates_section" | grep -qiE 'NFR-14.{0,20}fail' \
    || { echo "README.md's M0 gates section never states NFR-14 fails" >&2; return 1; }
  # Figures are the Gemini corpus's, which replaced the Anthropic corpus's
  # 6.24-14.20 spread and 0.06/0.25/0.53 Jaccard values. Only the current
  # figures are required here: README summarises, and docs/m0-verdict.md is
  # where the before/after comparison lives.
  #
  # The Jaccard values moved again, from 0.38/0.18/0.13, without any fixture
  # being re-recorded: NFR-14 now resolves a finding to the planted defect it
  # describes rather than fingerprinting its free-text finding_type, so five
  # runs that named one defect five ways stopped counting as five findings.
  # See docs/adr/0021-nfr14-measures-defect-identity.md.
  echo "$gates_section" | grep -qF '5.74' && echo "$gates_section" | grep -qF '11.89' \
    || { echo "README.md's M0 gates section does not cite NFR-9's 5.74-11.89 spread from docs/m0-verdict.md" >&2; return 1; }
  echo "$gates_section" | grep -qF '0.92' && echo "$gates_section" | grep -qF '0.87' && echo "$gates_section" | grep -qF '0.57' \
    || { echo "README.md's M0 gates section does not cite NFR-14's 0.92/0.87/0.57 Jaccard values from docs/m0-verdict.md" >&2; return 1; }
}

@test "README.md links docs/m0-gates.md" {
  grep -qF 'docs/m0-gates.md' README.md
}

@test "README.md links docs/m0-verdict.md" {
  grep -qF 'docs/m0-verdict.md' README.md
}

# --- 4. each `make` target is documented with network/credit info -------

@test "README.md documents make up, make test, make gates, make seed and make record" {
  for target in "make up" "make test" "make gates" "make seed" "make record"; do
    grep -qF "$target" README.md || { echo "README.md never mentions '${target}'" >&2; return 1; }
  done
}

@test "README.md says whether make gates needs network access and spends API credit" {
  # The gates command is documented in docs/m0-gates.md as fully offline;
  # README.md must say so (or say the opposite) explicitly near the
  # `make gates` mention, not leave it unstated.
  grep -qF "make gates" README.md || skip "'make gates' not mentioned in README.md"
  context=$(grep -A3 -B1 "make gates" README.md)
  echo "$context" | grep -qiE 'network|offline|no api|no live|no credit|spends|credit' \
    || { echo "README.md mentions 'make gates' but never says whether it needs network access or spends API credit" >&2; return 1; }
}

@test "README.md says whether make seed needs network access and spends API credit" {
  grep -qF "make seed" README.md || skip "'make seed' not mentioned in README.md"
  context=$(grep -A3 -B1 "make seed" README.md)
  echo "$context" | grep -qiE 'network|offline|no api|no live|no credit|spends|credit' \
    || { echo "README.md mentions 'make seed' but never says whether it needs network access or spends API credit" >&2; return 1; }
}

# --- 5. fixture-path convention is stated consistently throughout ------

@test "README.md never shows the legacy top-level fixtures/testing/<name> path as if it were the current convention" {
  # runner/src/record/record-command.ts only ever writes new fixtures under
  # <fixturesDir>/pipeline/<fixture>/{comprehension,testing}/ (see its
  # header comment and the --fixture flag description); the top-level
  # fixtures/comprehension/<name> and fixtures/testing/<name> layouts are a
  # read-only legacy fallback in fixture-project.ts, never written to by
  # `make record`. A README example that shows a bare
  # "fixtures/testing/<name>" path (not nested under fixtures/pipeline/)
  # states a convention that contradicts the "single convention" the M0
  # gates section documents.
  grep -qF 'fixtures/pipeline/<fixture>/comprehension' README.md \
    || grep -qF 'fixtures/pipeline/<fixture>/testing' README.md \
    || skip "README.md does not document the pipeline/<fixture> convention"
  if grep -oE 'runner/fixtures/testing/[A-Za-z0-9_-]+/?`' README.md; then
    echo "README.md shows a bare fixtures/testing/<name> path, contradicting the single fixtures/pipeline/<fixture>/testing convention documented elsewhere" >&2
    return 1
  fi
}

# --- 6. the live-vs-replay decision rule README documents must be true of ---
# --- the actual runner code, not just written down -------------------------

@test "if README claims a host OAuth credential makes runner run / make record go live when ANTHROPIC_API_KEY is unset, runner/src actually implements that fallback" {
  # README's "Running a live vs replayed run" section states, as the
  # governing decision rule: "ANTHROPIC_API_KEY unset => replay in compose;
  # host OAuth credential => live", and elaborates that on a developer's
  # host "runner run and make record instead authenticate live via that
  # OAuth credential" whenever ANTHROPIC_API_KEY is left unset and a prior
  # `claude login` is in the macOS keychain.
  #
  # That is only true if the CLI's own mode-selection logic actually
  # consults an OAuth/keychain credential before deciding replay vs live.
  # It does not: runner/src/cli/commands/run-command.ts's replayMode is
  # `forceReplay || env.anthropicApiKey === undefined || ...trim().length
  # === 0` -- unconditional replay whenever ANTHROPIC_API_KEY is unset, no
  # keychain lookup anywhere in the expression. And
  # runner/src/record/record-command.ts calls requireAnthropicApiKey(env),
  # which throws a ConfigError when the key is unset -- it does not fall
  # back to a keychain-backed live call either. Nothing under runner/src
  # (the actual `runner` CLI and its production sdk client) reads a macOS
  # keychain or an OAuth token at all; the only place that logic exists is
  # the standalone, uncommitted-to-CI `runner/scripts/auth-spike.ts`, whose
  # own docs/m0-auth-spike.md says point-blank under "Scope / non-goals"
  # that the spike "does not change how the runner's production code
  # (runner/src/sdk/client.ts) builds its query() options."
  grep -qF 'host OAuth credential' README.md \
    || skip "README.md does not claim a host-OAuth live fallback"
  # Exclude runner/src/schemas: its "oauth" hits are the *product-under-test's*
  # auth_mechanism enum (capability_map.schema.json / types.gen.ts) -- a
  # target app's login method, unrelated to how this runner authenticates
  # its own SDK calls -- so counting them would be a false pass.
  if ! grep -rli 'keychain' runner/src > /dev/null && ! grep -rli 'oauth' runner/src --exclude-dir=schemas > /dev/null; then
    echo "README.md claims that leaving ANTHROPIC_API_KEY unset on a developer host makes 'runner run' and 'make record' authenticate live via a keychain-stored OAuth credential, but no file under runner/src contains any OAuth- or keychain-related code -- run-command.ts's replayMode and record-command.ts's requireAnthropicApiKey both key off ANTHROPIC_API_KEY alone and never consult a keychain. Either wire the OAuth fallback into runner/src's actual mode selection, or rewrite the README's decision rule to say what the CLI actually does today: ANTHROPIC_API_KEY unset means replay (or, for 'make record', a hard ConfigError) everywhere, host included; the OAuth path is a documented spike (docs/m0-auth-spike.md), not current runner/make record behaviour." >&2
    return 1
  fi
}

# --- 7. README's M0 gates section must not contradict docs/m0-gates.md's ---
# --- own "still has to happen" todo list ------------------------------------

@test "README.md's M0 gates section does not call a build gap 'Fixed' that docs/m0-gates.md's own todo list still lists as open" {
  # docs/m0-gates.md is generated verbatim from backend/cmd/harness/gates.go
  # and is README's own declared tie-breaker for gate status ("if it and
  # this section ever disagree, docs/m0-gates.md wins"). Its "So a live
  # number still requires build work that has not been done yet" ordered
  # list marks a finished item with a strikethrough ("~~...~~ -- done");
  # items 1 (wrap recordQuery around the real comprehension/testing
  # pipeline) and 2 (reconcile the fixture-path convention) carry no
  # strikethrough today -- only item 3 (the fixture-to-gate computation)
  # does. A reader who then finds README's M0 gates section calling the
  # make-record-pipeline gap or the fixture-path gap "Fixed" has two
  # documents making opposite claims about the same two build items, which
  # is exactly the contradiction this task's acceptance criteria forbid.
  #
  # This test is intentionally tied to today's exact wording on both sides
  # (like test 6 above, tied to 'host OAuth credential'): if a future change
  # legitimately finishes items 1/2 and gates.go is updated to strike them
  # through, the skip below fires and there is nothing left to check.
  run grep -qE '^1\. Wrap `recordQuery`' docs/m0-gates.md
  item1_open=$status
  run grep -qE '^2\. Reconcile the fixture-path convention' docs/m0-gates.md
  item2_open=$status
  if [ "$item1_open" -ne 0 ] && [ "$item2_open" -ne 0 ]; then
    skip "docs/m0-gates.md no longer lists items 1/2 as open by this wording; nothing to check"
  fi

  gates_section=$(awk '/^## M0 gates/{f=1} f{print} f && /^## Running a live vs replayed run/{exit}' README.md \
    | tr '\n' ' ')

  if [ "$item1_open" -eq 0 ] \
    && echo "$gates_section" | grep -qiE 'uncallable.{0,400}Fixed'; then
    echo "README.md's M0 gates section calls the make-record-pipeline gap 'Fixed', but docs/m0-gates.md's own todo list still lists item 1 ('Wrap recordQuery around the actual runner run pipeline') as NOT done (no strikethrough) -- these two documents contradict each other. Either stop calling it Fixed in README.md, or update backend/cmd/harness/gates.go to strike item 1 through so docs/m0-gates.md (regenerated via 'make gates') agrees." >&2
    return 1
  fi

  if [ "$item2_open" -eq 0 ] \
    && echo "$gates_section" | grep -qiE 'disagreed on where a fixture lives.{0,400}Fixed'; then
    echo "README.md's M0 gates section calls the fixture-path-convention gap 'Fixed', but docs/m0-gates.md's own todo list still lists item 2 ('Reconcile the fixture-path convention') as NOT done (no strikethrough) -- these two documents contradict each other. Either stop calling it Fixed in README.md, or update backend/cmd/harness/gates.go to strike item 2 through so docs/m0-gates.md (regenerated via 'make gates') agrees." >&2
    return 1
  fi
}

# --- 8. the literal stale "no funded model credential" phrasing never -----
# --- reappears in README.md -------------------------------------------------

@test "README.md never says the M0 gates are blocked only by 'no funded model credential'" {
  # This exact phrase was README's old (incomplete) explanation for why the
  # four M0 gates read UNMEASURED -- it implied a funded ANTHROPIC_API_KEY
  # was the only thing standing between this repo and real numbers, which
  # was never true (see the M0 gates section's own "That was never only a
  # missing-credential problem" framing) and is doubly false now that a
  # funded key alone still would not produce a discoverable, gate-usable
  # fixture without a real N>=5 recording pass. Test 8 above (a looser
  # regex) would still pass if this exact substring reappeared next to any
  # other credential-flavoured word, so it does not guard this on its own.
  run grep -qF 'no funded model credential' README.md
  [ "$status" -ne 0 ]
}

# --- 9. `make record`'s documented invocation takes real arguments --------

@test "README.md's make record invocation passes PROJECT= and FIXTURE=, not the old zero-argument form" {
  # The old `make record` (no arguments) always failed on a Makefile usage
  # error before reaching the SDK -- see docs/adr/0011. README must show
  # the corrected invocation with real arguments, matching what the
  # Makefile's `record` target (see the `record:` recipe) actually requires.
  grep -qE 'make record PROJECT=[^ ]+ FIXTURE=[^ ]+' README.md \
    || { echo "README.md does not show a 'make record PROJECT=<path> FIXTURE=<id>' invocation with real arguments" >&2; return 1; }
}

@test "README.md's make record invocation matches an example the Makefile's own usage message would accept" {
  # Belt-and-suspenders on test 9: pull the PROJECT=/FIXTURE= pair README
  # actually shows and confirm the Makefile's record target names both
  # variables (PROJECT, FIXTURE) as what it forwards to `npm run cli --
  # record`, so the documented invocation isn't just well-formed, it's the
  # same variable names the recipe actually reads.
  grep -qE 'make record PROJECT=[^ ]+ FIXTURE=[^ ]+' README.md \
    || skip "no make record PROJECT=/FIXTURE= invocation found in README.md (see previous test)"
  grep -qE '\$\(PROJECT\)' Makefile
  grep -qE '\$\(FIXTURE\)' Makefile
}

# --- 10. the run-failure terminal-state behaviour is documented -----------

@test "README.md documents that a failed run reaches a terminal state instead of ticking in running forever" {
  # runner run's reportRunFailed (cli/commands/run-command.ts) reports a
  # single run_failed event on an unrecoverable pre-pipeline error, which
  # backend/internal/runs.Service.IngestEvent turns into a running->failed
  # transition (internal/db.FailRun) -- the only path a run takes to
  # failed. README must say a failed run reaches a terminal state with a
  # reason, not merely mention run_failed in passing.
  grep -qiE 'run_failed' README.md \
    || { echo "README.md never mentions the run_failed event" >&2; return 1; }
  grep -qiE 'terminal state|no longer (sits|ticks)|does not (sit|tick)|stops? (sitting|ticking)' README.md \
    || { echo "README.md mentions run_failed but never states that a failed run reaches a terminal state (as opposed to running forever)" >&2; return 1; }
}

# --- 11. reports are documented as stamping their run mode ----------------

@test "README.md says a run's report is stamped with its run mode (live vs replay)" {
  # Whichever path a run took (live vs replay) must never be left to be
  # inferred: run_mode is persisted with the run and rendered on its
  # report (frontend/src/pages/ReportPage.vue's Live/Replay badge). README
  # must document this, not just the replay-vs-live decision rule itself.
  grep -qiE 'run_mode' README.md \
    || { echo "README.md never mentions the run_mode field" >&2; return 1; }
  grep -qiE 'stamp(ed)? (on|to) (its |the )?report|report.{0,40}stamp' README.md \
    || { echo "README.md mentions run_mode but never says a report is stamped with it" >&2; return 1; }
}
