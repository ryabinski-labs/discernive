#!/usr/bin/env bats
# Verifies scripts/check-tdd-refs.sh — the guard that stops a TDD artifact
# claiming coverage the test suite does not back.
#
# The regression it guards, and the reason each case below exists:
# tdd/mobile-app-surface.tdd.yaml carried 31 scenarios marked `status: green`
# and not one line saying which test made them green, while the rendered
# tdd/mobile-app-surface.tdd.md — the file a human actually reads — still
# showed all 34 as `red`. Six of the green scenarios turned out to assert
# something narrower than they stated. Nothing in the build could have said so.
#
# Each failure case is proven, not assumed: a guard whose failure path has
# never run is a test that cannot fail.
#
# Run with: bats tests/check_tdd_refs.bats
# No network, no build, no model credential. Needs `bats`, `grep`, `sed`,
# `awk`, `mktemp` only, all invoked relative to the repository root.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

teardown() {
  [ -n "${TMP_REPO:-}" ] && rm -rf "$TMP_REPO"
  return 0
}

# A minimal tree the guard can run against: the script, the artifacts, and
# every test file a `test_ref` names. Copying the whole repository would drag
# in node_modules for a check that reads four text files.
minirepo() {
  TMP_REPO=$(mktemp -d)
  REPO="$TMP_REPO/repo"
  mkdir -p "$REPO/scripts" "$REPO/tdd"
  cp scripts/check-tdd-refs.sh "$REPO/scripts/"
  cp tdd/*.tdd.yaml tdd/*.tdd.md "$REPO/tdd/"
  grep -oh '"[^"]*::[^"]*"' tdd/*.tdd.yaml | tr -d '"' | cut -d: -f1 | sort -u |
    while read -r f; do
      mkdir -p "$REPO/$(dirname "$f")"
      cp "$f" "$REPO/$f"
    done
}

# Every case below that needs a scenario which is NOT green synthesises one,
# instead of naming a scenario that happens to be red today. This file named
# SC-M09-a until that scenario went green, at which point the mutation stopped
# applying: the guard was handed an unmodified artifact, passed, and the case
# asserted nothing about the rule it exists to prove. A fixture that depends on
# a scenario staying unbuilt is a fixture with an expiry date, and red is the
# one status every scenario here is meant to leave.
#
# Echoes the first scenario the artifact declares green with a test_ref. That
# there is one is the property "every green scenario in tdd/ names a test"
# holds directly above.
first_green_with_ref() {
  awk '
    /^      - id: SC-/ {
      if (id != "" && green && ref) { print id; found = 1; exit }
      id = $3; green = 0; ref = 0; next
    }
    id == "" { next }
    /^        status: green$/ { green = 1; next }
    /^        test_ref:/ { ref = 1; next }
    # awk runs END even after exit, so the match is latched rather than assumed
    # to be the last thing this program does.
    END { if (!found && id != "" && green && ref) print id }
  ' "$REPO/tdd/mobile-app-surface.tdd.yaml"
}

# Turns $1 red in both the YAML and the render. $2 is the gap text, or the empty
# string to leave the scenario without one. The render is edited in step so that
# rule 4 stays out of the result: a fixture that trips three rules at once cannot
# show which one the assertion caught.
turn_red() {
  awk -v target="$1" -v gap="$2" '
    /^      - id: SC-/ { inblk = ($3 == target) }
    inblk && /^        status: green$/ {
      print "        status: red"
      if (gap != "") print "        gap: " gap
      next
    }
    { print }
  ' "$REPO/tdd/mobile-app-surface.tdd.yaml" > "$REPO/tdd/x"
  mv "$REPO/tdd/x" "$REPO/tdd/mobile-app-surface.tdd.yaml"
  sed -i.bak "s/^\(#### $1 — .*\)\`green\`\$/\1\`red\`/" \
    "$REPO/tdd/mobile-app-surface.tdd.md"
}

# --- the script itself ----------------------------------------------------

@test "scripts/check-tdd-refs.sh exists and is executable" {
  [ -x scripts/check-tdd-refs.sh ]
}

@test "scripts/check-tdd-refs.sh exits zero on the current tree" {
  run scripts/check-tdd-refs.sh
  [ "$status" -eq 0 ]
}

@test "every green scenario in tdd/ names a test — the property the guard exists to hold" {
  run scripts/check-tdd-refs.sh
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'every green scenario backed by a test that exists'
}

@test "the guard reads the tree it is run from, not the one it was copied out of" {
  minirepo
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -eq 0 ]
}

# --- rule 1: green must name a test --------------------------------------

@test "fails when a green scenario has no test_ref" {
  minirepo
  sed -i.bak '/test_ref: "runner\/src\/mobile\/driver.test.ts::AndroidDeviceDriver — SC-M05-c/d' \
    "$REPO/tdd/mobile-app-surface.tdd.yaml"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'SC-M05-c is green with no test_ref'
}

# --- rule 2: a red scenario must not claim a passing test ----------------

@test "fails when a scenario that is not green carries a test_ref" {
  minirepo
  target=$(first_green_with_ref)
  [ -n "$target" ]
  turn_red "$target" "synthesised by tests/check_tdd_refs.bats"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q "$target is 'red' but carries a test_ref" \
    || { echo "rule 2 did not fire for $target: $output" >&2; return 1; }
  # And on rule 2 alone. A fixture that trips three rules at once cannot show
  # which one the assertion above caught.
  if echo "$output" | grep -q 'the rendered artifact is stale'; then
    echo "the fixture left the render disagreeing with its YAML: $output" >&2
    return 1
  fi
  if echo "$output" | grep -q "$target is 'red' with no gap"; then
    echo "the fixture left $target without a gap: $output" >&2
    return 1
  fi
}

# --- rule 5: a scenario that is not green must say what is missing -------

@test "fails when a scenario that is not green states no gap" {
  minirepo
  target=$(first_green_with_ref)
  [ -n "$target" ]
  # Rule 2 would fire first on the test_ref this scenario still carries, so the
  # refs go with the status. What is left is a red scenario that explains
  # nothing — SC-M08-a sat that way while ADR 0041 reversed it, and no rule in
  # this guard could say so until rule 5 existed.
  turn_red "$target" ""
  awk -v target="$target" '
    /^      - id: SC-/ { inblk = ($3 == target); inref = 0 }
    inblk && /^        test_ref:/ { inref = 1; next }
    inblk && inref == 1 && /^          - "/ { next }
    inblk && /^        [a-z_]+:/ { inref = 0 }
    { print }
  ' "$REPO/tdd/mobile-app-surface.tdd.yaml" > "$REPO/tdd/x"
  mv "$REPO/tdd/x" "$REPO/tdd/mobile-app-surface.tdd.yaml"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q "$target is 'red' with no gap" \
    || { echo "rule 5 did not fire for $target: $output" >&2; return 1; }
  if echo "$output" | grep -q "$target is 'red' but carries a test_ref"; then
    echo "the fixture left a test_ref behind, so rule 2 fired too: $output" >&2
    return 1
  fi
}

# --- rule 3: the named test must still be there --------------------------

@test "fails when a test_ref names a file that does not exist" {
  minirepo
  sed -i.bak 's#runner/src/mobile/artifact.test.ts#runner/src/mobile/deleted.test.ts#g' \
    "$REPO/tdd/mobile-app-surface.tdd.yaml"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'names a test file that does not exist'
}

@test "fails when the named test has been renamed out from under the reference" {
  minirepo
  sed -i.bak 's#::AndroidDeviceDriver — SC-M05-b: the device tool is not a shell#::AndroidDeviceDriver — SC-M05-b: renamed away#' \
    "$REPO/tdd/mobile-app-surface.tdd.yaml"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'names a test that .* does not contain'
}

# --- rule 4: the rendered .md must agree with its YAML -------------------

@test "fails when the rendered .md shows a status its YAML does not" {
  minirepo
  sed -i.bak 's/^#### SC-M04-a — \(.*\)`green`$/#### SC-M04-a — \1`red`/' \
    "$REPO/tdd/mobile-app-surface.tdd.md"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q "shows SC-M04-a as 'red'"
}

@test "fails when the rendered .md is missing a scenario the YAML declares" {
  minirepo
  grep -v '^#### SC-M07-b — ' "$REPO/tdd/mobile-app-surface.tdd.md" > "$REPO/tdd/x" &&
    mv "$REPO/tdd/x" "$REPO/tdd/mobile-app-surface.tdd.md"
  run "$REPO/scripts/check-tdd-refs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'has no rendered entry for SC-M07-b'
}

# --- wiring ---------------------------------------------------------------

@test "ci.yml has a docs-truth step running scripts/check-tdd-refs.sh" {
  grep -qF 'run: scripts/check-tdd-refs.sh' .github/workflows/ci.yml
}

@test "docs/local-verification.md documents scripts/check-tdd-refs.sh" {
  grep -qF 'scripts/check-tdd-refs.sh' docs/local-verification.md
}
