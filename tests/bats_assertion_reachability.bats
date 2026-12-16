#!/usr/bin/env bats
# Stops a whole class of silently-passing test from coming back.
#
# Under `set -e` — which bats runs every @test body with — a command whose
# return value is inverted by a leading `!` is explicitly exempt from the
# errexit check (POSIX; bash manual, "The shell does not exit if ... the
# command's return value is being inverted with !"). A bats test body is a
# shell function, so its status is the status of its *last* statement. Put
# those two rules together and:
#
#   @test "..." {
#     ! grep -q 'forbidden' some/file      # asserts NOTHING — errexit skips it
#     grep -q 'required' some/file         # this line decides the test
#   }
#
# The negated line is dead. Move it to the end and it works; leave it
# anywhere else and it is decoration. The failure is invisible in every
# direction that matters: the test name still describes the guarantee, the
# suite still reports ok, and the diff that appends one more assertion after
# a working negated line silently kills it.
#
# This bit the repo twice already — see the comment at the "all three
# ground-truth files actually declare populated aliases arrays" test in
# tests/m0_verdict.bats, and the batch of conversions in the commit that
# added this file. The fix in every case is the same explicit form:
#
#   if grep -q 'forbidden' some/file; then
#     echo "some/file still contains 'forbidden'" >&2
#     return 1
#   fi
#
# which additionally gets a diagnostic message onto stderr instead of the
# bare `'! grep -q ...' failed` bats prints for the negated form.
#
# The last statement in a body is left alone: it is genuinely effective, and
# the scanner below flags it the moment a later edit pushes it out of that
# position, which is the case worth catching.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# Prints one `file:line: statement` per non-final `!`-negated statement found
# in the .bats files under the directory given as $1.
scan_for_unreachable_negations() {
  python3 - "$1" <<'PY'
import glob
import os
import re
import sys

for path in sorted(glob.glob(os.path.join(sys.argv[1], '*.bats'))):
    lines = open(path).read().split('\n')
    i, n = 0, len(lines)
    while i < n:
        if not re.match(r'^@test\b.*\{\s*$', lines[i]):
            i += 1
            continue
        start = i
        # A bats body always closes on a `}` in column 0.
        end = start + 1
        while end < n and lines[end] != '}':
            end += 1
        # Collapse backslash-continued lines into one logical statement so a
        # multi-line assertion is judged by where it starts, not where it ends.
        statements = []
        k = start + 1
        while k < end:
            stripped = lines[k].strip()
            if not stripped or stripped.startswith('#'):
                k += 1
                continue
            first = k
            while lines[k].rstrip().endswith('\\') and k + 1 < end:
                k += 1
            statements.append((first, lines[first].strip()))
            k += 1
        for index, (lineno, text) in enumerate(statements):
            if re.match(r'^!\s', text) and index != len(statements) - 1:
                print(f'{path}:{lineno + 1}: {text}')
        i = end + 1
PY
}

@test "no bats test body contains a negated assertion that set -e cannot fail on" {
  found=$(scan_for_unreachable_negations tests)
  if [ -n "$found" ]; then
    echo "These assertions are unreachable: a '!'-negated command is exempt from set -e," >&2
    echo "and none of these is the last statement in its test body, so each one asserts" >&2
    echo "nothing. Rewrite as: if <cmd>; then echo '<why>' >&2; return 1; fi" >&2
    echo "$found" >&2
    return 1
  fi
}

# The scanner above is only worth anything if the rule it encodes is real, and
# if it can actually see a violation. Both are proven here rather than cited:
# a throwaway fixture is run through a nested `bats`, and the negated line in
# it is one that must fail.
@test "the rule is real: a non-final negated assertion cannot fail its test, but a final one can" {
  # Assembled with printf rather than written as a heredoc: bats's own
  # preprocessor is line-oriented and rewrites any line beginning with
  # `@test ... {` into a function definition *including inside a heredoc*,
  # so a literal @test line cannot be quoted in a .bats file. Holding the
  # token in a variable keeps it off the start of a source line.
  at='@test'
  fixture="$BATS_TEST_TMPDIR/vacuity.bats"
  printf '%s\n' \
    "$at \"negated assertion in a non-final position\" {" \
    '  ! true' \
    '  true' \
    '}' \
    "$at \"the same negated assertion in the final position\" {" \
    '  true' \
    '  ! true' \
    '}' > "$fixture"

  run bats "$fixture"
  # One of the two must pass and the other must fail. If bats ever stops
  # exempting the negated form, both fail and this test says so — at which
  # point the scanner above is guarding nothing and can go.
  echo "$output" | grep -q '^ok 1 negated assertion in a non-final position' \
    || { echo "a non-final negated assertion failed its test; the set -e exemption no longer applies: $output" >&2; return 1; }
  echo "$output" | grep -q '^not ok 2 the same negated assertion in the final position' \
    || { echo "a final negated assertion did not fail its test: $output" >&2; return 1; }
}

@test "the scanner detects a violation it is pointed at" {
  at='@test'
  probe="$BATS_TEST_TMPDIR/probe"
  mkdir -p "$probe"
  printf '%s\n' \
    "$at \"a planted violation\" {" \
    "  ! grep -q 'anything' /dev/null" \
    '  true' \
    '}' \
    "$at \"a final negation, which is legitimate and must not be reported\" {" \
    '  true' \
    "  ! grep -q 'anything' /dev/null" \
    '}' > "$probe/planted.bats"

  found=$(scan_for_unreachable_negations "$probe")
  echo "$found" | grep -q 'planted.bats:2:' \
    || { echo "the scanner missed a planted non-final negated assertion: $found" >&2; return 1; }
  [ "$(echo "$found" | grep -c 'planted.bats:')" -eq 1 ] \
    || { echo "the scanner reported a legitimate final-position negation: $found" >&2; return 1; }
}
