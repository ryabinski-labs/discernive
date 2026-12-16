#!/usr/bin/env bats

# Static contract coverage for the mobile surface (#245). None of these needs a
# device, an emulator, an SDK, or a network — they assert the promises whose
# failure mode is silent, which is why they are here rather than only in the
# unit suite.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- the surface has producers now, not just an enum value -------------------

@test "every surface that gates a tool has code that branches on it" {
  # The defect this whole epic began with: `mobile` was legal in the schema,
  # offered to the model by name, and reachable by nothing. An enum value with
  # no producer looks to a model exactly like a supported feature.
  #
  # `api` and `background` are deliberately absent: `http_request` is offered
  # whenever the target provisioned, not per surface, and a background job is
  # exercised through whatever triggers it. These three each gate a tool on the
  # surface naming them, so each needs a branch.
  for surface in web cli mobile; do
    # Filtered on the test-file suffix, not on the substring "test": the file
    # that holds three of these branches is `phases/testing.ts`.
    run bash -c "grep -rl \"surface === '${surface}'\" runner/src --include='*.ts' | grep -v '\.test\.ts$'"
    [ "$status" -eq 0 ] || {
      echo "no runner code branches on surface '${surface}'"
      false
    }
  done
}

@test "recall enumerates the mobile surface as its own source" {
  grep -q "'mobile_nav'" runner/src/phases/recall/types.ts
  grep -q "source: 'mobile_nav'" runner/src/phases/recall/index.ts
  # The source has to be in the priority list too, or `dedupeEnumeratedItems`
  # silently drops every item it produced when two sources collide.
  grep -q "'mobile_nav'," runner/src/phases/recall/types.ts
}

# --- the trust boundary ------------------------------------------------------

@test "no mobile code path reads customer signing material" {
  # SC-M02-c is an absence, and an absence needs something watching for it. The
  # platform tests an app and never ships one, so there is no build it could do
  # that needs a keystore, a provisioning profile, or an Apple/Play credential.
  run bash -c "grep -rniE 'readFile[^)]*(keystore|\.p12|\.p8|mobileprovision|certSigningRequest)' runner/src/mobile runner/src/tools/device-capture.ts"
  [ "$status" -ne 0 ]

  # And the rule itself is named, so a future edit has something to fail against.
  grep -q 'SIGNING_MATERIAL' runner/src/mobile/detect.ts
  grep -q 'isSigningMaterial' runner/src/mobile/detect.ts
}

@test "the repository environment allowlist is not widened for the mobile toolchain" {
  # ADR 0037 / invariant 16 governs what a process running *repository* code
  # inherits. Adding ANDROID_HOME there would hand every repo's Bash call and
  # every run_command invocation an SDK path it has no claim on.
  for name in ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME DEVELOPER_DIR; do
    run bash -c "grep -E \"^export const CHILD_ENV_ALLOWLIST\" -A2 runner/src/sandbox/child-env.ts | grep -q '${name}'"
    [ "$status" -ne 0 ]
  done
  # They are named at the mobile call site instead.
  grep -q 'TOOLCHAIN_ENV_NAMES' runner/src/mobile/device.ts
}

@test "the mobile build runs repository code through the sandbox seam" {
  # `./gradlew` is a script in the customer's repository and `build.gradle` is
  # arbitrary Groovy evaluated at configuration time — the largest piece of
  # repo-supplied code the platform executes.
  grep -q "sandbox.exec(" runner/src/mobile/build.ts
  run bash -c "grep -nE '\b(execFile|spawn|exec)\(' runner/src/mobile/build.ts | grep -v 'sandbox.exec'"
  [ "$status" -ne 0 ]
}

# --- device isolation on a shared host ---------------------------------------

@test "no device command uses a form that could reach another run's device" {
  # Both toolchains default to exactly the wrong thing on a shared runner:
  # `adb` talks to "the only device" and `simctl` offers a `booted` alias
  # meaning somebody's simulator.
  # Comments are stripped first: every one of these strings appears in this
  # module's own prose explaining why it is never issued, and asserting on the
  # raw file would forbid documenting the rule.
  run bash -c "grep -rhv --include='*.ts' -E '^[[:space:]]*(//|\*|/\*)' runner/src/mobile/device.ts runner/src/mobile/driver.ts runner/src/mobile/session.ts | grep -nE \"'(shutdown|erase|delete)', ?'all'|'booted'|kill-server|delete unavailable\""
  [ "$status" -ne 0 ]
}

@test "the emulator console port is probed rather than defaulted" {
  # 5554 is what `emulator` picks unprompted, which is the port a second
  # concurrent run collides on.
  grep -q 'selectConsolePort' runner/src/mobile/device.ts
  grep -q 'ANDROID_SERIAL' runner/src/mobile/device.ts
}

@test "boot and launch readiness are polled, never slept for" {
  # A fixed sleep is too long for a warm boot and too short for a cold one: it
  # wastes a minute on every run and still fails on the runs where it matters.
  grep -q 'sys.boot_completed' runner/src/mobile/device.ts
  grep -q 'bootstatus' runner/src/mobile/device.ts
  grep -q 'pollLaunch' runner/src/mobile/session.ts
}

# --- ADR 0040 has no back door ----------------------------------------------

@test "a mobile session never returns tools alongside a launch failure" {
  # The invariant behind every failure branch in session.ts: a tool offered
  # against a device that was never reached is how a run narrates instead of
  # testing, which is the path that produced a `tested` capability from reading
  # MainActivity.kt.
  run bash -c "grep -c 'tools: \[\]' runner/src/mobile/session.ts"
  [ "$status" -eq 0 ]
  [ "$output" -ge 5 ]
}

@test "the mobile testing policy is only shown when a device was actually reached" {
  # Instructions describing tools the run does not have are how a model ends up
  # narrating a surface it cannot touch.
  grep -q 'mobileReached ? ' runner/src/phases/testing.ts
  grep -q 'MOBILE_TESTING_POLICY' runner/src/phases/testing.ts
}

@test "the report files a mobile coverage gap under its own cause" {
  grep -q "mobile_surface" frontend/src/pages/ReportPage.vue
  grep -q "mobile_unavailable" frontend/src/pages/ReportPage.vue
}

# --- the identity rule is written down, not re-decided per run ---------------

@test "the mobile capability identity rule is stated in an ADR, a convention, and the prompt" {
  # An identity rule only recall obeys produces a permanent, meaningless miss
  # list — the model is the other party that assigns capability keys.
  [ -f docs/adr/0041-a-mobile-capability-is-identified-by-its-destination.md ]
  grep -q 'Status: accepted' docs/adr/0041-a-mobile-capability-is-identified-by-its-destination.md
  grep -q '^18\.' docs/CONVENTIONS.md
  grep -q 'mobile:screen:' runner/src/phases/comprehension.ts
  grep -q 'makeMobileItem' runner/src/phases/recall/match.ts
}

@test "every ADR referenced by the mobile code exists" {
  for adr in 0040 0041; do
    run bash -c "ls docs/adr/${adr}-*.md"
    [ "$status" -eq 0 ]
  done
}

# --- iOS says what it cannot do, rather than doing less quietly --------------

@test "an iOS run states its missing host prerequisite instead of failing late" {
  # iOS prerequisites fail expensively: on the app this was built against,
  # `npm ci` plus `pod install` took over five minutes before xcodebuild was
  # even reached, so discovering the host was never going to work costs the run
  # its timebox and reports whatever failed last.
  grep -q 'probeIosHost' runner/src/mobile/ios-host.ts
  grep -q 'probeIosHost' runner/src/mobile/session.ts
  # And it is phrased as the platform's gap, not as a fact about the app.
  grep -q 'this runner cannot build or simulate an iOS app' runner/src/mobile/ios-host.ts
}

@test "the simulator device type comes from the runtime, not from Xcode's full catalogue" {
  # `simctl list devicetypes` returns everything back to the iPhone 6s, and
  # creating one against a modern runtime fails with `code=403 Incompatible
  # device` — which a first live run did.
  grep -q 'supportedDeviceTypes' runner/src/mobile/device.ts
}

@test "an ipa is refused with the reason, not accepted and failed at install" {
  # It is signed for physical hardware and the only fix is re-signing with a
  # customer identity this platform will not hold.
  grep -q 'signed for a physical device' runner/src/mobile/artifact.ts
  grep -q 'does not accept or store' runner/src/mobile/artifact.ts
}

@test "a supplied binary is labelled as describing a file rather than a commit" {
  grep -q 'SUPPLIED_PROVENANCE' runner/src/mobile/artifact.ts
  grep -q 'BUILT_PROVENANCE' runner/src/mobile/artifact.ts
  grep -q 'not built from the repository under test' runner/src/mobile/artifact.ts
}

@test "a failed mobile build is a finding, not a silent skip" {
  # A skipped capability is invisible, and a run that quietly drops the mobile
  # surface reports a clean number over an unmeasured product.
  grep -q "buildFailureFindings" runner/src/mobile/session.ts
  grep -q "dimension: 'documentation'" runner/src/mobile/session.ts
  # And it is withheld when the failure was the runner's own.
  grep -q "build.failure?.kind !== 'project'" runner/src/mobile/session.ts
  # The runner's own findings reach the phase result.
  grep -q "mobileSession?.findings" runner/src/phases/testing.ts
}

@test "xcodebuild is quieted so its echo cannot bury its own failure" {
  # A real run failed with exit 65 and a 264 KiB log that was entirely clang
  # command lines, with no diagnostic anywhere in it.
  grep -q "'-quiet'," runner/src/mobile/detect.ts
}

# --- the D6 withholding is stated where a reader will see it -----------------

@test "an unaccelerated device states what its absence costs, not just the fact" {
  # A latency number from a fully emulated device is a fact about the runner's
  # host. Invariant 14 / ADR 0030 withholds a score nothing measured.
  grep -q 'D6 is not publishable' runner/src/mobile/device.ts
  grep -q 'Do not report a performance or responsiveness judgement' runner/src/phases/testing.ts
}

# --- the bring-up spike drives the surface, it does not describe it ----------

# #275: the M6a spike closed #247's exit criterion 2 with `toolCount:
# session.tools.length` and `toolNames: session.tools.map(...)`. Six tools were
# *constructed*; not one was called. Nothing had established that
# `device_inspect` returns a usable tree from a live app rather than a fixture,
# that `device_tap` addresses the element the hierarchy named, or that the
# capture -> redact -> digest -> retrieve chain survives a real device.
#
# Counting is the exact shape of the failure this platform exists to catch: an
# absence rendered as completeness. So the spike has to call a tool, and this
# pins that it still does.
@test "the mobile bring-up spike calls a device tool rather than counting them" {
  SPIKE=runner/scripts/mobile-bringup-spike.ts
  [ -f "$SPIKE" ]

  grep -q 'tool.run(input, spikeToolContext)' "$SPIKE" || {
    echo "$SPIKE no longer dispatches a tool the way the runner does." >&2
    echo "A constructed tool list is not a driven scenario (#275)." >&2
    return 1
  }

  for tool in device_inspect device_screenshot device_log device_tap device_back; do
    grep -q "'$tool'" "$SPIKE" || {
      echo "$SPIKE no longer drives $tool" >&2
      return 1
    }
  done
}

# Both halves, because either one alone reports a pass it did not earn. A
# canary that never reached the log makes an empty leak set meaningless, and
# `SC-M06-c` asserts redaction against a stub rather than against `logcat`.
@test "the spike proves device-log redaction with a canary it first put in the log" {
  SPIKE=runner/scripts/mobile-bringup-spike.ts
  grep -q 'canary_reached_the_device_log' "$SPIKE"
  grep -q 'artifacts_leaking_the_canary' "$SPIKE"
  grep -q "raw.includes(canary) && leaked.length === 0" "$SPIKE" || {
    echo "the redaction verdict no longer requires the canary to have reached the log," >&2
    echo "so an empty capture would report as a verified scrub (#275)." >&2
    return 1
  }

  # `device_log` reads `logcat -d -v time *:W`, so a canary written at the
  # `log` default priority is dropped before capture and measures nothing.
  # That happened on the first run of this check.
  grep -q "'log', '-p', 'e'" "$SPIKE" || {
    echo "the canary is no longer written above the priority floor device_log reads," >&2
    echo "so it cannot reach the artifact and the check silently measures nothing." >&2
    return 1
  }
}

# #275's last criterion, and the one the spike cannot make on its own: the
# spike's `verifyRetrievable` reads back out of the runner's own
# `EvidenceRecorder`, so "persisted and retrievable" stopped at `recorder.all()`
# and files on disk. This script carries a device artifact the rest of the way
# — through the real transport into a real control plane, and back out by
# `evidence_id` — and every assertion it makes is against the bytes the
# emulator produced.
@test "a device artifact is checked against a control plane, not against the recorder that made it" {
  SCRIPT=runner/scripts/mobile-evidence-through-the-control-plane.ts
  [ -f "$SCRIPT" ]

  # The production transport, not a hand-rolled POST. A bespoke signer here
  # would prove the control plane accepts *this script's* envelope rather than
  # the runner's.
  grep -q 'ResultsTransportClient' "$SCRIPT"
  grep -q "createTransport({ kind: 'hmac-http'" "$SCRIPT"

  # The four checks. Byte-identity is the one that makes the rest mean
  # something: a digest that matches a digest proves only internal
  # consistency, and would still pass on an artifact the store had replaced.
  for check in byte_identical_to_the_device_capture \
               digest_over_served_bytes_matches_the_one_shown \
               id_is_the_digest_prefix \
               device_log_carries_no_canary; do
    grep -q "$check" "$SCRIPT" || {
      echo "$SCRIPT no longer checks $check, so a device artifact could be served" >&2
      echo "as something other than what the device produced and still pass (#275)." >&2
      return 1
    }
  done

  # A binary artifact must come back in `body_base64`. Go's JSON encoder
  # replaces invalid UTF-8 with U+FFFD, so a PNG read out of `body` would be
  # silently corrupt — and a reader who accepted it would be checking a
  # mojibake string against a digest of the real bytes.
  grep -q 'body_base64' "$SCRIPT"

  # The exit code is what gates a job, and a script that always exits 0 is a
  # check that cannot fail.
  grep -q 'process.exit(passed ? 0 : 1)' "$SCRIPT" || {
    echo "$SCRIPT no longer fails on a failed check (#275)" >&2
    return 1
  }

  # An empty evidence directory must be refused, not passed: `every` over an
  # empty list is true, which is how this would report a clean run having
  # verified nothing.
  grep -q 'holds no artifacts' "$SCRIPT" || {
    echo "$SCRIPT no longer refuses an empty evidence set, so it can pass vacuously." >&2
    return 1
  }
}

# The exit code is the only thing a CI job reads. `booted` alone was the old
# bar, and it is the bar that let a run reach an app, drive nothing, and report
# success.
@test "the spike fails when it reached the app but drove nothing" {
  grep -q 'process.exitCode = booted && (drove || sessionSummary.ran !== true) ? 0 : 1' \
    runner/scripts/mobile-bringup-spike.ts || {
    echo "the spike's exit code no longer distinguishes reaching the app from driving it (#275)" >&2
    return 1
  }
}

# `scripts/` sat outside every type-check in this repository, which is part of
# why a spike could count tools without calling one and nothing objected.
@test "npm run typecheck covers runner/scripts, not only runner/src" {
  node -e "
const fs = require('fs');
const strip = (s) => s.replace(/^\s*\/\/.*\$/gm, '');
const base = JSON.parse(strip(fs.readFileSync('runner/tsconfig.json', 'utf8')));
if (!(base.include || []).includes('scripts')) {
  console.error('runner/tsconfig.json no longer type-checks scripts/');
  process.exit(1);
}
const build = JSON.parse(strip(fs.readFileSync('runner/tsconfig.build.json', 'utf8')));
if (!(build.include || []).includes('src') || (build.include || []).includes('scripts')) {
  console.error('runner/tsconfig.build.json must build src only — scripts are checked, not shipped');
  process.exit(1);
}
if (build.compilerOptions.rootDir !== 'src') {
  console.error('runner/tsconfig.build.json lost rootDir: src, so dist/ layout changes');
  process.exit(1);
}
"
}
