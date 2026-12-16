# Shared "always clean up" helper for bats scenarios that bring up the real
# docker-compose stack (docs/adr/0013-clean-containers-target.md).
#
# IMPORTANT: this is called from a bats teardown() function, never from a
# `trap ... EXIT` installed inside a @test body. That was tried first and
# does not work with bats-core 1.13: bats-exec-test installs its own
# `trap "bats_teardown_trap as-exit-trap" EXIT` before running the test
# body, and — on the ordinary pass-or-fail-an-assertion path — explicitly
# reinstalls `trap "bats_exit_trap" EXIT` immediately after the test
# function returns (see bats-exec-test ~line 362). A test-installed
# `trap ... EXIT` is silently clobbered by that reinstall and never runs.
# `teardown()` is the mechanism bats-core itself guarantees to invoke after
# every test — pass, fail, or skipped — so that's what calls this.
# Verified interactively while building this: a trap set from inside a
# @test body's `install_compose_cleanup_trap`-style helper never fired, in
# either bats 1.13 test run; `teardown()` always did.
#
# Usage (in the .bats file):
#   setup()    { cd repo_root; source tests/lib/compose_cleanup.bash; }
#   teardown() { compose_cleanup_teardown "${engine:-}" "${target_container:-}"; }
#   @test "..." {
#     engine="podman"                              # set as a global (no `local`)
#     target_container="some-throwaway-container"  # so teardown() can see it
#     ...
#   }
#
# compose_cleanup_teardown [<engine>] [<target_container>]
#   engine            "docker" or "podman"; empty/unset means "nothing to
#                      clean up" (e.g. a static test that never brought
#                      anything up) — returns immediately, no-op.
#   target_container  name of a throwaway container run outside compose
#                      (may be empty — the rm -f is skipped for an empty name)
#   network           compose network the test joined this job's own container
#                      to (may be empty). Detached before `compose down`,
#                      because docker refuses to remove a network that still
#                      has an endpoint attached: leaving it on turns `down`
#                      into a no-op that strands the network for the next run
#                      on the same host to collide with. Silent no-op when the
#                      job is not containerised — see
#                      scripts/ci/join-compose-network.sh.
#
# On a FAILED test this dumps the stack's logs to stderr before tearing it
# down. `compose down` is destructive of the only evidence there is: when
# this suite's run-execution test failed on the self-hosted pool the entire
# diagnosis available was "line 250, [ "$status" = "completed" ] failed" —
# the containers that knew why had already been removed. Same reasoning as
# the assert_ok helper in tests/e2e_offline_run.bats, applied to the half of
# the failure that lives inside the stack rather than in a command's output.
# bats-core sets BATS_TEST_COMPLETED=1 only after the test body returns
# successfully, so "unset and not skipped" is exactly the failure case.
compose_cleanup_dump_logs() {
  local engine="${1:-}"
  [ -n "$engine" ] || return 0
  [ -z "${BATS_TEST_COMPLETED:-}" ] || return 0
  [ -z "${BATS_TEST_SKIPPED:-}" ] || return 0
  echo "--- compose ps (test failed) ---" >&2
  "$engine" compose ps >&2 2>&1 || true
  echo "--- compose logs --tail=200 (test failed) ---" >&2
  "$engine" compose logs --tail=200 >&2 2>&1 || true
  echo "--- end compose logs ---" >&2
}

compose_cleanup_teardown() {
  local engine="${1:-}" target_container="${2:-}" network="${3:-}"
  [ -n "$engine" ] || return 0
  compose_cleanup_dump_logs "$engine"
  if [ -n "$target_container" ]; then
    "$engine" rm -f "$target_container" >/dev/null 2>&1 || true
  fi
  if [ -n "$network" ] && [ -x ./scripts/ci/join-compose-network.sh ]; then
    ./scripts/ci/join-compose-network.sh leave "$network" >/dev/null 2>&1 || true
  fi
  "$engine" compose down >/dev/null 2>&1 || true
}
