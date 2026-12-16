#!/usr/bin/env bats
# Every job in every workflow must set `timeout-minutes`, and toolchain
# provisioning steps must set a bounded step timeout so a cold cache cannot
# consume a whole job's budget. A timeout bounds the cost of a lost runner.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# Emits one line per job: "<file> <job> <timeout-or-NONE> <reusable|inline>".
job_timeouts() {
  awk '
    FNR == 1 { if (job != "") emit(); injobs = 0; job = "" }
    /^jobs:[[:space:]]*$/ { injobs = 1; next }
    injobs == 0 { next }
    /^[^[:space:]#]/ { injobs = 0; if (job != "") emit(); job = ""; next }
    /^  [^[:space:]#][^:]*:[[:space:]]*$/ {
      if (job != "") emit()
      job = $1; sub(/:$/, "", job)
      jobfile = FILENAME; timeout = "NONE"; kind = "inline"; next
    }
    job == "" { next }
    /^    timeout-minutes:[[:space:]]*[0-9]+[[:space:]]*$/ { timeout = $2 }
    /^    uses:[[:space:]]*[^[:space:]]+[[:space:]]*$/ { kind = "reusable" }
    END { if (job != "") emit() }
    function emit() { print jobfile, job, timeout, kind; job = "" }
  ' "$@"
}

@test "the parser finds the jobs it is asked to check" {
  run job_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  [ "${#lines[@]}" -ge 4 ]
  echo "$output" | grep -qE '^\.github/workflows/ci\.yml ci '
  echo "$output" | grep -qE '^\.github/workflows/oss-compliance\.yml compliance '
}

@test "every job that runs steps sets timeout-minutes" {
  run job_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  missing="$(echo "$output" | awk '$4 == "inline" && $3 == "NONE" { print $1 " job " $2 }')"
  if [ -n "$missing" ]; then
    echo "jobs with no timeout-minutes:"
    echo "$missing"
    false
  fi
}

@test "a reusable-workflow caller does not carry a timeout of its own" {
  run job_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  wrong="$(echo "$output" | awk '$4 == "reusable" && $3 != "NONE" { print $1 " job " $2 }')"
  [ -z "$wrong" ]
}

@test "no timeout is left at or above GitHub's default ceiling" {
  run job_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  useless="$(echo "$output" | awk '$3 != "NONE" && $3 + 0 >= 360 { print $1 " job " $2 " = " $3 }')"
  [ -z "$useless" ]
}

# Emits one line per step that provisions a toolchain: "<file> <uses> <timeout
# or NONE>".
setup_step_timeouts() {
  awk '
    FNR == 1 { flush(); instep = 0 }
    /^      - / { flush(); instep = 1; uses = ""; timeout = "NONE" }
    instep == 0 { next }
    /^      - uses:[[:space:]]/ { uses = $3 }
    /^        uses:[[:space:]]/ { uses = $2 }
    /^        timeout-minutes:[[:space:]]*[0-9]+[[:space:]]*$/ { timeout = $2 }
    END { flush() }
    function flush() {
      if (instep && uses ~ /setup-|action-doctl/) print FILENAME, uses, timeout
      instep = 0
    }
  ' "$@"
}

@test "the step parser finds the toolchain steps it is asked to check" {
  run setup_step_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  [ "${#lines[@]}" -ge 3 ]
  echo "$output" | grep -q 'actions/setup-node@'
  echo "$output" | grep -q 'actions/setup-go@'
}

@test "every toolchain-provisioning step is bounded, not just its job" {
  run setup_step_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  unbounded="$(echo "$output" | awk '$3 == "NONE" { print "  " $1 " -> " $2 }')"
  if [ -n "$unbounded" ]; then
    echo "toolchain steps without timeout-minutes:"
    echo "$unbounded"
    false
  fi
}

@test "a step timeout is short enough to leave the tests their budget" {
  run setup_step_timeouts .github/workflows/*.yml
  [ "$status" -eq 0 ]
  loose="$(echo "$output" | awk '$3 != "NONE" && $3 + 0 > 10 { print "  " $1 " -> " $2 " = " $3 }')"
  [ -z "$loose" ]
}
