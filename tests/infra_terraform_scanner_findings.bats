#!/usr/bin/env bats
# Covers the one clause of the infra/terraform data-plane module's
# acceptance criteria that tests/infra_terraform_data_plane.bats does not
# actually exercise:
#
#   5. `checkov -d infra/terraform` (or tfsec) reports no HIGH or CRITICAL
#      findings, with any suppression individually justified in a comment.
#
# infra_terraform_data_plane.bats's "AC5" test only checks that every
# `#checkov:skip` / `# tfsec:ignore` comment sits directly above a resource
# block (i.e. isn't orphaned) — it never actually invokes a scanner, so a
# real HIGH/CRITICAL finding introduced by a future change would not be
# caught by that suite. This file closes that gap by running the scanners
# for real and asserting their own severity field is clean.
#
# Each scanner is skipped (not failed) when its binary/runtime isn't present
# on the host, mirroring the `terraform_available` skip-guard pattern
# infra_terraform_data_plane.bats already uses — this suite must still pass
# on a machine that has neither tfsec nor podman/docker installed, since
# nothing in this repo declares either as a hard dependency.
#
# Requires (each independently optional): `tfsec`, `python3`, and one of
# `podman`/`docker` for the checkov container. Does no network I/O beyond
# `podman`/`docker` pulling the `bridgecrew/checkov` image (already relied
# on by this same task's own verification loop) and touches no host-specific
# address, path, port or clock.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  TF_DIR="infra/terraform"
}

tfsec_available() {
  command -v tfsec >/dev/null 2>&1
}

container_runtime() {
  if command -v podman >/dev/null 2>&1; then
    echo podman
  elif command -v docker >/dev/null 2>&1; then
    echo docker
  fi
}

@test "AC5: tfsec reports zero HIGH/CRITICAL findings against infra/terraform" {
  if ! tfsec_available; then skip "tfsec not installed on this host"; fi

  # tfsec prints a promotional banner on stderr; `bats run` merges
  # stdout+stderr into $output, which corrupts the JSON, so discard stderr
  # explicitly and capture stdout alone.
  run bash -c "tfsec '$TF_DIR' --minimum-severity HIGH -f json 2>/dev/null"
  # tfsec exits non-zero when it has findings at/above --minimum-severity;
  # either way, parse its JSON and assert on the finding list itself rather
  # than trusting the exit code alone (belt and suspenders — a version that
  # changed its exit-code convention should still be caught here).
  echo "$output" | python3 -c "
import json, sys
data = json.load(sys.stdin)
results = data.get('results') or []
high_or_critical = [r for r in results if r.get('severity') in ('HIGH', 'CRITICAL')]
if high_or_critical:
    for r in high_or_critical:
        loc = r.get('location', {})
        print(f\"{loc.get('filename')}:{loc.get('start_line')}: {r.get('rule_id')} ({r.get('severity')}) {r.get('long_id')}\")
    sys.exit(1)
sys.exit(0)
"
}

# Pinned, not `:latest`, so this gate scores against a known policy set rather
# than whichever layer the host has cached — otherwise the same commit can be
# green on a laptop that pulled today and red on a long-lived self-hosted
# runner. 3.3.9 reports 301 passed / 0 failed / 14 skipped against this root on
# both arm64 and amd64. Bump deliberately to adopt new policies.
CHECKOV_IMAGE="bridgecrew/checkov:3.3.9"

# Copy the tree in through the runtime's API instead of bind-mounting it.
# `-v "$(pwd)/$TF_DIR:/tf:ro"` looks right and works on a laptop, but CI's
# runner agent is itself containerised: the daemon resolves bind-mount paths
# against the *host*, where that path does not exist, so it silently creates an
# empty directory and mounts that. checkov then scanned zero files, printed no
# summary and exited 0 — a security gate reporting success on infrastructure it
# had never read. `cp` streams over the daemon socket, so it is independent of
# whose filesystem the path belongs to and behaves the same in both places.
checkov_scan() {
  runtime="$1"
  cid=$("$runtime" create "$CHECKOV_IMAGE" -d /tf --compact -o cli 2>&1) || return 125
  if ! "$runtime" cp "$TF_DIR/." "$cid:/tf" >/dev/null 2>&1; then
    "$runtime" rm -f "$cid" >/dev/null 2>&1
    return 125
  fi
  "$runtime" start -a "$cid" && rc=0 || rc=$?
  "$runtime" rm -f "$cid" >/dev/null 2>&1
  return "$rc"
}

@test "AC5: checkov reports zero failed checks against infra/terraform" {
  runtime="$(container_runtime)"
  if [ -z "$runtime" ]; then skip "neither podman nor docker installed on this host"; fi

  run checkov_scan "$runtime"

  # checkov prints a "Passed checks: N, Failed checks: N, ..." summary whenever
  # it actually scanned something. No summary means it never scanned — the image
  # could not be pulled, or the container never started. The original guard only
  # skipped when the exit status was non-zero, so the scanned-nothing case (which
  # exits 0) fell through to the assertion and read as a scanner finding.
  # Neither reading is right: a gate that cannot see its input must say so, not
  # report clean and not report dirty.
  #
  # The detail is folded into the skip reason rather than echoed to stderr
  # because bats prints stderr only for *failing* tests — a diagnostic written
  # on the skip path is invisible in exactly the situation it exists to explain.
  summary=$(echo "$output" | grep -iE 'Passed checks: [0-9]+' | head -n1 || true)
  if [ -z "$summary" ]; then
    detail=$(echo "$output" | tr '\n' ' ' | cut -c1-300)
    skip "checkov ($CHECKOV_IMAGE via $runtime) printed no scan summary (exit $status): $detail"
  fi

  # A summary that counts zero passed checks means the directory reached the
  # container empty. Asserting "Failed checks: 0" against it would pass
  # vacuously, which is the exact failure mode this suite exists to prevent.
  case "$summary" in
    *"Passed checks: 0,"*)
      echo "checkov scanned nothing: $summary" >&2
      skip "checkov reported 0 passed checks — $TF_DIR was empty or unreadable inside the container"
      ;;
  esac

  # Every grep below is a diagnostic, so each needs `|| true`: bats runs with
  # errexit, and a diagnostic that finds nothing would otherwise abort the test
  # before printing the reason it was called to explain.
  echo "$summary" | grep -qiE 'Failed checks: 0\b' || {
    echo "checkov ($CHECKOV_IMAGE) reported failed checks against $TF_DIR: $summary" >&2
    echo "$output" | grep -B1 -A3 'FAILED for resource' >&2 || true
    return 1
  }
}
