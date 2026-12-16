#!/usr/bin/env bats
# Verifies the "SDK client wrapper, tool policy and system prompts" task's
# acceptance criteria 2-5, which vitest cannot check because — at review
# time — no implementation exists under runner/src/sdk beyond an empty
# testdata/ directory. AC1 (every runner/src/prompts/system/*.md file
# carries the "Do not fix, patch or modify..." sentence and untrusted-input
# framing) is already covered by the task's completion probe and is not
# repeated here.
#
# Run with: bats tests/sdk_client_wrapper.bats

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  # The wrapper is client.ts, named explicitly. These checks used to pick
  # their target with `find runner/src/sdk -name '*.ts' ... | head -n1`,
  # which silently started resolving to retry.ts once that file landed
  # alongside it — so three tool-policy assertions were greping a file that
  # has no tool policy in it and failing, while the deny-list in client.ts
  # was intact the whole time. A guard that can be re-pointed at the wrong
  # file by an unrelated addition is not a guard.
  SDK_WRAPPER=runner/src/sdk/client.ts
}

# --- AC 2: disallowedTools + bash deny-list -------------------------------

@test "an SDK client wrapper exists under runner/src/sdk" {
  find runner/src/sdk -maxdepth 1 -name '*.ts' ! -name '*.test.ts' | grep -q . \
    || { echo "runner/src/sdk contains no non-test .ts source file (only testdata/, if anything)" >&2; return 1; }
}

@test "the SDK client wrapper's disallowedTools includes Write, Edit, MultiEdit and NotebookEdit" {
  src="$SDK_WRAPPER"
  [ -f "$src" ] || skip "no SDK client wrapper source file exists yet"
  for tool in Write Edit MultiEdit NotebookEdit; do
    grep -q "$tool" "$src" \
      || { echo "disallowedTools is missing \"$tool\" in $src" >&2; return 1; }
  done
}

@test "the SDK client wrapper's bash deny-list covers git commit, git push and rm -rf" {
  src="$SDK_WRAPPER"
  [ -f "$src" ] || skip "no SDK client wrapper source file exists yet"
  for needle in 'git commit' 'git push' 'rm -rf'; do
    grep -qF "$needle" "$src" \
      || { echo "bash deny-list is missing \"$needle\" in $src" >&2; return 1; }
  done
}

# N1 (issue 3, operator feedback): `gh` is authenticated as the operator's
# real GitHub account on this machine, so a read-only repo mount is no
# backstop for a network write — `gh issue create`, `gh pr create`, a
# non-GET `gh api`, and glab's equivalents must be denied the same way
# git commit/git push/rm -rf are.

@test "the SDK client wrapper's bash deny-list covers gh issue, gh pr, gh repo, gh api and glab" {
  src="$SDK_WRAPPER"
  [ -f "$src" ] || skip "no SDK client wrapper source file exists yet"
  for needle in 'gh issue' 'gh pr' 'gh repo' 'gh api' 'glab'; do
    grep -qF "$needle" "$src" \
      || { echo "bash deny-list is missing \"$needle\" in $src" >&2; return 1; }
  done
}

@test "the PreToolUse decision denies gh issue/pr/repo/glab writes and a non-GET gh api call, but still allows a read-only gh api GET" {
  [ -f runner/src/sdk/client.ts ] || skip "runner/src/sdk/client.ts does not exist yet"
  cd runner
  run npx tsx ../tests/fixtures/sdk_client_gh_bypass_check.mjs
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

# --- AC 3: the tool policy denies mounted-repo writes + audits them ------
#
# AC3 was written against the Claude Code `PreToolUse` hook, which was how
# `evaluateToolCall` reached the model's tool calls at the time. That adapter
# went with the Claude SDK; `sdk/gemini/client.ts`'s `dispatchTool` runs the
# same decision in-process for every tool call it executes. The acceptance
# criterion is unchanged — every tool call is gated and every gate decision is
# audited — so these assert the property rather than the retired mechanism.

@test "a tool-policy gate is wired into the runtime that executes tool calls" {
  grep -rl "evaluateToolCall" runner/src/sdk --include='*.ts' 2>/dev/null | grep -v '\.test\.ts$' | grep -q . \
    || { echo "no non-test file under runner/src/sdk calls evaluateToolCall" >&2; return 1; }
  grep -q "evaluateToolCall" runner/src/sdk/gemini/client.ts \
    || { echo "the runtime that executes tool calls does not gate them through evaluateToolCall" >&2; return 1; }
}

@test "the tool-policy gate appends structured entries to an audit log" {
  grep -rli "audit" runner/src/sdk --include='*.ts' 2>/dev/null | grep -v '\.test\.ts$' | grep -q . \
    || { echo "no non-test file under runner/src/sdk references an audit log" >&2; return 1; }
  grep -q "auditLog.append" runner/src/sdk/gemini/client.ts \
    || { echo "the runtime that executes tool calls never appends to the audit log" >&2; return 1; }
}

@test "runner/src/sdk/client.test.ts exercises both a denied and an allowed tool call" {
  [ -f runner/src/sdk/client.test.ts ] || skip "runner/src/sdk/client.test.ts does not exist yet"
  grep -qi "den" runner/src/sdk/client.test.ts
  grep -qi "allow" runner/src/sdk/client.test.ts
}

# Runs the real evaluateToolCall() decision logic (not a grep) against write
# operations AC3 says must be denied for their resolved path being inside
# the mounted repo under test: a Bash command with a harmless leading
# redirect followed by a real write (both a relative and an absolute
# target), and a NotebookEdit call using the tool's actual `notebook_path`
# input field. See tests/fixtures/sdk_client_bypass_check.mjs for the cases.
@test "the PreToolUse decision denies every write whose resolved path is inside the mounted repo, including compound Bash redirects and NotebookEdit's real input field" {
  [ -f runner/src/sdk/client.ts ] || skip "runner/src/sdk/client.ts does not exist yet"
  cd runner
  run npx tsx ../tests/fixtures/sdk_client_bypass_check.mjs
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

# --- AC 4: skill discovery never reaches the real ~/.claude tree ---------
#
# AC4 was "settingSources resolves only to the vendored skills/ path". That
# was the Claude Code setting-source cascade, pinned by pointing the
# subprocess's CLAUDE_CONFIG_DIR at this repo root. There is no subprocess and
# no cascade now, so the mechanism is gone; the property it existed for —
# hard invariant 4/5, this platform never reads the operator's own ~/.claude —
# holds structurally and is still asserted here. `skills.ts` remains the only
# reader of the vendored bundle.

@test "no source under runner/src/sdk references the user's ~/.claude directory" {
  ! grep -rq '~/\.claude' runner/src/sdk --include='*.ts' 2>/dev/null
}

@test "a test asserts the assembled session config never references ~/.claude" {
  [ -f runner/src/sdk/client.test.ts ] || skip "runner/src/sdk/client.test.ts does not exist yet"
  grep -q '\.claude' runner/src/sdk/client.test.ts
}

@test "the vendored skills bundle has exactly one non-test reader" {
  grep -q "loadBundle" runner/src/skills.ts \
    || { echo "runner/src/skills.ts no longer exposes loadBundle" >&2; return 1; }
  # Every caller goes through skills.ts. A second reader resolving its own
  # path is how the vendored-bundle guarantee gets lost quietly.
  readers=$(grep -rl "'bundle\.json'" runner/src --include='*.ts' 2>/dev/null | grep -vc '\.test\.ts$' || true)
  [ "$readers" -eq 1 ] \
    || { echo "expected exactly one non-test reader of skills/bundle.json, found $readers" >&2; return 1; }
}

# --- AC 5: golden snapshot of the session config handed to the runtime ---

@test "a committed golden snapshot fixture for the session config exists" {
  find runner/src/sdk -iname '*golden*' -o -iname '*snapshot*' 2>/dev/null | grep -q . \
    || { echo "no golden/snapshot fixture found under runner/src/sdk" >&2; return 1; }
}

@test "the replayed fixture test's golden snapshot includes maxBudgetUsd and maxTurns" {
  [ -f runner/src/sdk/client.test.ts ] || skip "runner/src/sdk/client.test.ts does not exist yet"
  grep -q "maxBudgetUsd" runner/src/sdk/client.test.ts
  grep -q "maxTurns" runner/src/sdk/client.test.ts
}
