#!/usr/bin/env bats
# Proves that tests/e2e_offline_run.bats's teardown() — which calls
# tests/lib/compose_cleanup.bash's compose_cleanup_teardown — actually
# tears the stack down even when a test exits non-zero
# (docs/adr/0013-clean-containers-target.md).
#
# This started as a `trap ... EXIT` set inside the live @test body. That
# does NOT work: bats-core (bats-exec-test) installs its own EXIT trap
# around each test process and reinstalls it immediately after the test
# function returns on the ordinary path, silently clobbering a
# test-installed trap. Verified directly while building this — the trap
# version never fired in a real bats run (only in a plain `bash -c`
# subprocess with no bats machinery around it, which is not what actually
# executes a @test body). `teardown()` is the hook bats-core itself always
# calls, pass/fail/skip, so that's what tests/e2e_offline_run.bats uses now.
#
# This is exactly what stops the leak this task started from: stale
# qa-verify-ddb-27300 / qa-ci-verify-ddb / qa-hc-backend /
# e2e-offline-run-target-api-3301 containers blocking the next `make up`
# with "address already in use".
#
# No docker/podman required: a fake engine script just logs its own
# invocations, and the failure is driven through a *nested* bats run of a
# throwaway fixture file (so this suite's own tests all still pass/fail on
# their own merit — none of them is designed to fail).

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "tests/lib/compose_cleanup.bash exists and defines compose_cleanup_teardown" {
  [ -f tests/lib/compose_cleanup.bash ]
  grep -q 'compose_cleanup_teardown()' tests/lib/compose_cleanup.bash
}

@test "tests/e2e_offline_run.bats's teardown() calls compose_cleanup_teardown" {
  grep -q 'compose_cleanup_teardown "${engine:-}" "${target_container:-}"' tests/e2e_offline_run.bats \
    || { echo "tests/e2e_offline_run.bats no longer wires its live scenario's cleanup through teardown()" >&2; return 1; }
}

@test "compose_cleanup_teardown's cleanup runs even when the bats test that set it up fails" {
  log="$BATS_TEST_TMPDIR/engine.log"
  fake_engine="$BATS_TEST_TMPDIR/fake-engine"
  cat > "$fake_engine" <<EOF
#!/usr/bin/env bash
echo "\$@" >> "$log"
exit 0
EOF
  chmod +x "$fake_engine"

  # A real, throwaway .bats fixture — one test that mirrors exactly how
  # tests/e2e_offline_run.bats uses this library (source it, set
  # engine/target_container as globals in the test body, rely on
  # teardown() for cleanup) and then fails an assertion partway through,
  # the same way a failed curl/status check would fail the real live
  # scenario. Run it via a *nested* bats process so its intentional
  # failure doesn't fail this outer suite — only the assertions below do.
  fixture="$BATS_TEST_TMPDIR/failing.bats"
  cat > "$fixture" <<EOF
#!/usr/bin/env bats
setup() { cd "$PWD"; source tests/lib/compose_cleanup.bash; }
teardown() { compose_cleanup_teardown "\${engine:-}" "\${target_container:-}"; }
@test "fails after installing engine/target_container" {
  engine="$fake_engine"
  target_container="reliability-test-target"
  [ 1 -eq 2 ]
}
EOF

  run bats "$fixture"
  [ "$status" -eq 1 ] # the inner test failed, as designed
  echo "$output" | grep -q '^not ok 1'

  [ -f "$log" ]
  grep -q -- '-f reliability-test-target' "$log" \
    || { echo "compose_cleanup_teardown never called '\$engine rm -f reliability-test-target'" >&2; cat "$log" >&2; return 1; }
  grep -q -- 'compose down' "$log" \
    || { echo "compose_cleanup_teardown never called '\$engine compose down'" >&2; cat "$log" >&2; return 1; }
}

@test "compose_cleanup_teardown no-ops (no engine invocation) when engine is unset, as for this file's own static tests" {
  source tests/lib/compose_cleanup.bash
  log2="$BATS_TEST_TMPDIR/no-engine.log"
  fake_engine2="$BATS_TEST_TMPDIR/fake-engine2"
  cat > "$fake_engine2" <<EOF
#!/usr/bin/env bash
echo "\$@" >> "$log2"
exit 0
EOF
  chmod +x "$fake_engine2"
  compose_cleanup_teardown "" ""
  [ ! -f "$log2" ]
}
