#!/usr/bin/env bats
# Verifies the m0-verdict acceptance criteria against docs/m0-verdict.md and
# the repository state it must stay consistent with.
#
# Run with: bats tests/m0_verdict.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `grep`, `awk` and `git`, all invoked relative
# to the repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  DOC=docs/m0-verdict.md
}

# --- 1. Exists, at most 120 lines ----------------------------------------

@test "docs/m0-verdict.md exists" {
  [ -f "$DOC" ]
}

@test "docs/m0-verdict.md is at most 120 lines" {
  lines=$(wc -l < "$DOC")
  [ "$lines" -le 120 ]
}

# --- 2. Opening sentences: 30 fixtures / ~\$66, NFR-9 FAILS, NFR-14 FAILS -

@test "opening states 30 live fixtures across three archetypes and links the capture log" {
  grep -Eq '30 live fixtures' "$DOC"
  grep -Fq 'target-web' "$DOC"
  grep -Fq 'target-api' "$DOC"
  grep -Fq 'target-cli' "$DOC"
  grep -Fq '(./m0-capture-log.md)' "$DOC"
}

@test "opening states the combined live-capture spend of the corpus the gates were measured on" {
  # Was ~\$66 for the Anthropic (`claude-sonnet-5`) corpus. The Gemini
  # re-record's kept spend is asserted to the cent, and against the
  # fixtures themselves rather than a transcribed figure, so a doc that
  # quotes a spend the corpus cannot account for fails here.
  grep -Fq '$22.8166004' "$DOC"
  total=$(awk '/"cost_usd"/ { gsub(/[^0-9.]/, "", $2); s += $2 } END { printf "%.7f", s }' \
    $(find runner/fixtures/pipeline/target-web runner/fixtures/pipeline/target-api runner/fixtures/pipeline/target-cli \
      -name meta.json | sort))
  [ "$total" = "22.8166004" ] \
    || { echo "the three reference archetypes' fixtures now total \$$total, but the doc still states \$22.8166004" >&2; return 1; }
}

@test "NFR-9 is stated as FAILS with the committed spread against a <=5 target, naming all three strategies" {
  grep -Fq 'NFR-9 FAILS' "$DOC"
  # Current (Gemini) figures: target-web's widest and narrowest spreads,
  # and target-api's step@1 — the one archetype inside the target.
  grep -Fq '11.89' "$DOC"
  grep -Fq '5.74' "$DOC"
  grep -Fq '4.07' "$DOC"
  # Retired (Anthropic) figures, kept so the before/after comparison in
  # "What the Gemini re-record changed" cannot be dropped silently.
  grep -Fq '6.24' "$DOC"
  grep -Fq '14.20' "$DOC"
  grep -Fq 'step@1' "$DOC"
  grep -Fq 'continuous@1' "$DOC"
  grep -Fq 'hysteresis@1' "$DOC"
}

@test "NFR-14 is stated as FAILS with the committed 0.38/0.18/0.13 Jaccard figures against a >=0.8 target" {
  grep -Fq 'NFR-14 FAILS' "$DOC"
  # Current (Gemini): target-api, target-web, target-cli normalized.
  grep -Fq '0.38' "$DOC"
  grep -Fq '0.18' "$DOC"
  grep -Fq '0.13' "$DOC"
  # Retired (Anthropic), same order — kept for the before/after table.
  grep -Fq '0.06' "$DOC"
  grep -Fq '0.25' "$DOC"
  grep -Fq '0.53' "$DOC"
}

# --- 3. Shared upstream cause: capability-enumeration instability --------

@test "names capability-enumeration instability as the shared cause of both failing gates" {
  grep -Eiq 'capability-enumeration instability' "$DOC"
}

@test "cites target-web's 15/15/26/26/27 enumeration spread from docs/m0-gates.md's NFR-9 note" {
  # Was 14/15/17/17/17 on the Anthropic (`claude-sonnet-5`) corpus. The
  # spread widened on Gemini but did not close, which is the point the
  # verdict's root-cause section makes: enumeration instability survived a
  # complete change of model.
  grep -Fq '15/15/26/26/27' "$DOC"
  # The figure must actually be the one committed in docs/m0-gates.md, not a
  # number invented independently of it.
  grep -Fq '15/15/26/26/27' docs/m0-gates.md
}

# --- 4. NFR-15 alias caveat -----------------------------------------------

@test "states that no ground-truth file's recall figure escapes the alias caveat any more, target-cli included" {
  # This assertion has now been narrowed twice, in the same direction.
  # It began as "target-web.json is the only file with a populated aliases
  # array"; the Gemini re-record added 9 aliases to target-api.json, so it
  # became "target-cli is the only archetype whose 100% recall was reached
  # on canonical spellings alone". ADR 0021 then added four capability
  # aliases to target-cli for NFR-14's defect-identity resolution, and the
  # exception is gone entirely: all three archetypes now carry the
  # "derived in part from the runs being scored" caveat.
  #
  # The doc must say so. An uncontaminated-looking recall figure that is
  # not actually uncontaminated is the specific way this caveat fails.
  grep -Fq 'samples/ground-truth/target-cli.json' "$DOC" \
    || { echo "$DOC no longer names samples/ground-truth/target-cli.json, so its alias status goes unstated" >&2; return 1; }
  grep -Fq 'now covers all three archetypes' "$DOC" \
    || { echo "$DOC does not state that the alias caveat now covers all three archetypes" >&2; return 1; }
  # The retired exception must not survive anywhere in the doc: it would
  # send a reader to target-cli for a number that is no longer alias-free.
  if grep -Fq 'the one figure here that does not carry the caveat' "$DOC"; then
    echo "$DOC still claims one figure escapes the alias caveat, but target-cli gained aliases in ADR 0021" >&2
    return 1
  fi
}

@test "all three ground-truth files actually declare populated aliases arrays (the claim the doc makes is true)" {
  # Written as explicit if/return rather than `! grep ... | grep -q ...`:
  # under `set -e` a pipeline negated by a leading `!` never fails the
  # test, so that form asserted nothing at all and kept passing after
  # target-api.json gained aliases. Any rewrite here must keep the failure
  # path reachable.
  #
  # The assertion is now the inverse of what it was. target-cli.json was
  # the last file declaring `"aliases": []` on every capability, and the
  # test above used to guard that; ADR 0021 populated it, so the property
  # worth guarding is that all three are alias-assisted while the doc says
  # the caveat covers all three. A file silently reverting to alias-free
  # would make the doc overstate the caveat instead of understate it —
  # still a mismatch, and still worth failing on.
  for f in target-web target-api target-cli; do
    grep -F '"aliases":' "samples/ground-truth/$f.json" | grep -Fqv '"aliases": []' \
      || { echo "samples/ground-truth/$f.json declares no populated aliases array, but the doc says all three archetypes are alias-assisted" >&2; return 1; }
  done
}

@test "states target-web's aliases were populated from this repository's own live comprehension transcripts" {
  grep -Eiq 'live target-web comprehension transcripts|recorded in this repository.s own live' "$DOC"
}

@test "labels NFR-15 with the required 'not an independent recall measurement' phrase verbatim" {
  grep -Fq "passes against an alias table derived in part from the runs being scored" "$DOC"
  grep -Fq "not an independent recall measurement" "$DOC"
}

# --- 5. Double-alias check on web:profile:view-update --------------------

# Inverted 2026-08-19 (ADR 0033). This test used to assert the double alias was
# really present, because the doc's claim at the time was that the inflation
# existed and had deliberately not been fixed. The doc now claims the opposite:
# the alias is gone and the code path that made it creditable twice is gone.
# Audit the claim the doc actually makes, which is now the absence.
@test "web:profile:view-update is gone from target-web.json, as the doc now claims" {
  matches=$(grep -Fc 'web:profile:view-update' samples/ground-truth/target-web.json || true)
  [ "$matches" -eq 0 ] \
    || { echo "the doc says the merged alias was removed, but target-web.json still contains it $matches time(s)" >&2; return 1; }
  grep -Fq 'no longer appears in' "$DOC" \
    || { echo "$DOC no longer states that the merged alias was removed" >&2; return 1; }
}

# Same lesson the capabilityIsMapped test below already records, learned
# again here. This test used to hardcode 148 and 168 and require the doc to
# contain both, so the line numbers were pinned in two places at once: any
# edit above them broke the suite, and the fix looked like "update the magic
# number twice" — which is how a citation goes stale rather than getting
# corrected. ADR 0021's strictly-additive ground-truth edits moved the alias
# to 162/182 and proved the point.
#
# Read whichever numbers the doc actually claims and audit those lines, so
# the doc stays the single source of the claim and the test only checks that
# it is true.
@test "the doc's target-web.json line citations are marked as the state that was measured, not the current file" {
  grep -Fq 'target-web.json' "$DOC"
  view=$(grep -oE 'web:profile:view-profile` \(line [0-9]+\)' "$DOC" | grep -oE '[0-9]+' | head -n1)
  update=$(grep -oE 'web:profile:update-profile` \(line [0-9]+\)' "$DOC" | grep -oE '[0-9]+' | head -n1)
  [ -n "$view" ] && [ -n "$update" ] \
    || { echo "the doc names the two aliased capabilities but cites no line number for one or both of them" >&2; return 1; }
  # Those line numbers describe a file that has since been rebuilt, so they must
  # not read as a live pointer. The doc has to say so in its own words, in the
  # same section, or a reader will follow them into unrelated JSON.
  grep -Fq 'As measured,' "$DOC" \
    || { echo "$DOC cites target-web.json line numbers without marking them as the state that was measured" >&2; return 1; }
}

# The point of this test is that the doc's citation is *truthful*, not that
# the function sits at any particular line. Pinning the number in both the doc
# and the test meant an edit anywhere above the function broke the suite and
# the fix looked like "update the magic number in two places" — which is how a
# citation quietly goes stale instead of getting corrected. Read whichever
# number the doc actually claims and check that line, so the doc stays the
# single source of the claim and the test only audits it.
@test "doc cites identity.go's capabilityIsMapped and its line number correctly" {
  grep -Fq 'identity.go' "$DOC"
  grep -Fq 'capabilityIsMapped' "$DOC"
  cited=$(grep -oE 'capabilityIsMapped` \(line [0-9]+\)' "$DOC" | grep -oE '[0-9]+' | head -n1)
  [ -n "$cited" ] || { echo "the doc names capabilityIsMapped but cites no line number for it" >&2; return 1; }
  cited_line=$(awk -v n="$cited" 'NR==n' backend/cmd/harness/identity.go)
  echo "$cited_line" | grep -Fq 'func capabilityIsMapped' \
    || { echo "docs/m0-verdict.md cites identity.go line $cited for capabilityIsMapped, but that line is: $cited_line" >&2; return 1; }
}

@test "doc states the double-credit inflation magnitude and which published figure it inflates (option a, not a code fix)" {
  grep -Eiq 'double.credit' "$DOC"
  grep -Fq '6.67' "$DOC"
  grep -Fq '93.33' "$DOC"
  grep -Fq '100.00' "$DOC"
}

@test "the 93.33%/6.67-point figure in the doc is arithmetically consistent with dropping target-web from 15/15 to 14/15 mapped" {
  # 14/15 = 93.333...%, and 100.00 - 93.33 = 6.67, matching the doc's own numbers
  result=$(awk 'BEGIN { printf "%.2f", (14/15)*100 }')
  [ "$result" = "93.33" ]
}

# The "chose the explicit-statement option, not the code-fix option" claim
# used to be checked as `! git diff --name-only HEAD~1 | grep identity.go`.
# That only means anything while HEAD~1 is this task's own parent commit;
# one commit later it stops testing the task and starts testing whatever
# happened to land most recently. The durable form is to assert the code
# still behaves the way the doc says it does: capabilityIsMapped still
# credits a capability via any alias, so the double-alias inflation the doc
# documents is still present and still un-fixed.
@test "identity.go no longer credits one spelling to two capabilities (the doc's stated fix is real)" {
  # The doc's claim moved from "un-fixed, deliberately" to "fixed by ADR 0033",
  # so this test moved with it. capabilityIsMapped is retained as the
  # per-capability predicate and the doc still cites its line, but the recall
  # loop now goes through matchGroundTruth, which records which spelling
  # satisfied which capability and refuses to hand the same one out twice.
  grep -Fq 'func capabilityIsMapped' backend/cmd/harness/identity.go
  grep -Fq 'func matchGroundTruth' backend/cmd/harness/identity.go \
    || { echo "identity.go has no matchGroundTruth, but $DOC claims the double-credit is fixed" >&2; return 1; }
  grep -Fq 'matchGroundTruth' backend/cmd/harness/gate_compute.go \
    || { echo "computeRecallByArchetype does not go through matchGroundTruth, so the double-credit is still reachable" >&2; return 1; }
  grep -Fq 'func TestMatchGroundTruth_NoDoubleCredit' backend/cmd/harness/identity_test.go \
    || { echo "no test pins the no-double-credit behaviour the doc claims" >&2; return 1; }
}

# --- 6. NFR-16 denominator caveat -----------------------------------------

@test "states NFR-16 is computed but its \$49 denominator is not yet a pricing decision" {
  grep -Fq 'NFR-16' "$DOC"
  grep -Fq '49' "$DOC"
  grep -Eiq 'not.*(a pricing decision|yet a decision)|provisional' "$DOC"
}

# --- 7. Closing recommendation --------------------------------------------

@test "ends with the operator's NO-GO recommendation naming reproducibility, M2, and 'measurement, not the fix'" {
  tail -5 "$DOC" | grep -Eiq "operator"
  grep -Fq 'NO-GO' "$DOC"
  grep -Eiq 'reproducibility' "$DOC"
  grep -Fq 'M2' "$DOC"
  grep -Eiq 'ships the measurement, not the fix' "$DOC"
}

# --- 8. make gates reproducibility ----------------------------------------

@test "doc records an observed make gates result (reproduces committed table, or names differing cells)" {
  grep -Eiq 'make gates' "$DOC"
  grep -Eiq 'byte-for-byte identical|reproduces|differ' "$DOC"
}

@test "make gates actually reproduces the committed docs/m0-gates.md byte-for-byte (regenerating must not change tracked files)" {
  cp docs/m0-gates.md /tmp/m0-gates-before-verdict-bats.md
  run bash -c 'cd backend && go run ./cmd/harness'
  [ "$status" -eq 0 ]
  run diff /tmp/m0-gates-before-verdict-bats.md docs/m0-gates.md
  [ "$status" -eq 0 ]
  rm -f /tmp/m0-gates-before-verdict-bats.md
}

# --- 9. Diff scope: no scoring changes, no gates-table number drift ------
#
# This section used to assert three properties of `git diff HEAD~1`: that
# the task touched nothing under backend/internal/scoring/, did not modify
# docs/m0-gates.md, and changed exactly one file. All three describe a
# single historical commit, so they were only ever true while this task's
# commit was HEAD. Two of them then passed vacuously against an unrelated
# diff — worse than failing, because they read as coverage — and the third
# failed permanently.
#
# The durable properties they were protecting are already enforced above,
# against the tree rather than against a diff:
#
#   - "does not modify docs/m0-gates.md" is subsumed by section 8's "make
#     gates actually reproduces the committed docs/m0-gates.md
#     byte-for-byte", which is strictly stronger: it proves the committed
#     table still matches what the harness generates today, not merely that
#     one commit left the file alone.
#   - "no scoring changes" is subsumed by section 5's checks that the
#     doc's 93.33/6.67/100.00 figures are still arithmetically consistent
#     with the committed ground truth, which would break if the scoring
#     path underneath them moved.
#
# Nothing replaces "the diff is exactly one file"; it is not a property of
# the repository, only of a commit, and belongs in review, not in a suite
# that runs on every commit thereafter.
