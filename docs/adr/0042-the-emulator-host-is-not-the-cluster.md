# ADR 0042: OQ-M1 — the cluster has KVM and cannot lend it to a pod, so the emulator host is not the cluster

## Status

Accepted. The cluster finding stands and the dedicated-host half is now
measured end to end: a droplet boots an accelerated device in about 100 seconds
(measurements 5, 7, 8 and 9), builds a real React Native app to a debug APK,
installs it and **reaches an interactive screen inside it** (measurement 9).
`launchFailure` is `null` and six device tools are live for the first time in
this platform's history. NFR-M3 has build, install and launch terms.
[#247](https://github.com/ryabinski-labs/discernive/issues/247) stays
open: its exit criterion 2 asks for a repository *driven* end to end, and no
scenario has been run against the app this reached — see
[What this ADR does not answer](#what-this-adr-does-not-answer).

Extends [ADR 0039](0039-doks-cannot-host-a-kernel-isolating-runtimeclass.md),
which found the same cluster cannot host a kernel-isolating `RuntimeClass`, and
supplies the acceleration input that
[ADR 0040](0040-an-app-never-reached-on-a-device-blocks-its-capabilities.md)
and the D6 withholding policy depend on.

## Context

OQ-M1 is the mobile epic's highest-risk unknown, stated in
`docs/prd-mobile-app-surface.md:483`: an Android emulator wants `/dev/kvm`, and
whether the host the platform runs on exposes nested virtualisation decides
both whether mobile testing is possible at all and whether D6 — the
responsiveness dimension — may ever be published.

The epic recorded it as **answered by measurement, not by reading a provider's
page**, which is why `probeAcceleration` in `runner/src/mobile/device.ts:196`
is a runtime probe rather than a configuration flag. That probe shipped in
[#257](https://github.com/ryabinski-labs/discernive/pull/257). It had
never been run against a real target host. This ADR is the first time it was.

#247 was additionally declared "blocked on #239 landing, since
`EphemeralVmSandbox` is the host this measures." ADR 0039 then concluded that
host cannot exist on DOKS. That left OQ-M1 blocked on something that had
already been refuted — so the measurement was taken directly instead.

## Measurements

All taken 2026-08-23 against `runner-cluster` (nyc3, `1.36.3-do.2`,
auto-upgrade on, 4 × `s-2vcpu-4gb`, kernel `6.12.96+deb13-amd64`), with two
throwaway pods that were deleted immediately after.

### 1. The hardware has it

A pod with `/dev` mounted read-only, on node `default-worker-pool-3mike4`:

| check | result |
|---|---|
| `ls -l /dev/kvm` | `crw-rw---- 1 root 992 10, 232` — **present** |
| nested-virt CPU flag | `vmx` — **exposed to the guest** |
| `model name` | `DO-Regular` |
| `hypervisor` flag | present, as expected inside a droplet |

This is the opposite of what the epic assumed. DigitalOcean's regular droplets
in nyc3 do expose nested virtualisation, and the node's own kernel can open
`/dev/kvm`. **At the hardware layer, OQ-M1 is positive.**

### 2. A pod cannot use it

A second pod, `runAsUser: 1000`, `supplementalGroups: [992]` — matching the
device node's own group — with `/dev/kvm` mounted as a `hostPath` of type
`CharDevice`, `allowPrivilegeEscalation: false`, all capabilities dropped:

| check | result |
|---|---|
| `id -G` | `1000 992` — the group was granted |
| `ls -l /dev/kvm` | visible in the container, same mode and owner |
| `test -w /dev/kvm` | **WRITABLE** |
| `open()` on `/dev/kvm` | **FAILED** |

The permission bits say yes and the kernel says no. A `hostPath` mount places
the device node in the container's filesystem but does not add it to the
container's **device cgroup** allowlist, which is what actually gates `open()`.
Only a privileged container, or a device plugin advertising the device as a
schedulable resource, changes that.

`test -w` returning writable while `open()` fails is worth recording on its own:
a preflight written the obvious way would report this host as accelerated and
then fail minutes later inside the emulator.

### 3. Even with access, the pool has no room

| node | allocatable CPU | allocatable memory | CPU already requested |
|---|---|---|---|
| `default-worker-pool-3mike4` | 1900m | 3 074 892Ki | 79% |
| `default-worker-pool-3mikeh` | 1900m | 3 074 892Ki | 79% |
| `default-worker-pool-3mikei` | 1900m | 3 074 892Ki | 81% |
| `default-worker-pool-3mikek` | 1900m | 3 074 892Ki | 73% |

That leaves roughly 350–500m of CPU free per node against a workload that
wants a Gradle build and a booted emulator — realistically 4 vCPU and 6–8 GB.
No scheduling change makes that fit. **This blocker is independent of the
device-cgroup one and would survive fixing it.**

### 4. The macOS path is accelerated

On the development workstation (Apple silicon, `arm64`):
`sysctl -n kern.hv_support` → `1`. The darwin branch of `probeAcceleration`
reports Hypervisor.framework available, so an emulator there runs
hardware-accelerated.

### 5. A dedicated droplet boots a device, and it takes about 103 seconds

Taken 2026-08-23 on a throwaway `s-4vcpu-8gb` droplet in nyc3 (4 vCPU,
7 941 MB, Ubuntu 24.04, $0.071430/hr). The host is created for the
measurement and destroyed with it; the runner registers itself JIT, takes one
job, and deregisters.

OQ-M1 on this host, three independent ways:

| check | result |
|---|---|
| `ls -l /dev/kvm` | `crw-rw---- 1 root kvm 10, 232` |
| runner identity | `uid=1000(runner) … groups=…,993(kvm)` |
| `open()` on `/dev/kvm` as `runner` | **SUCCEEDED** |
| `emulator -accel-check` | `KVM (version 12) is installed and usable` |
| CPU flag / `systemd-detect-virt` | `vmx` / `kvm`, `model name: DO-Regular` |

Unlike measurement 2, the bits and the kernel agree. **On a dedicated host,
OQ-M1 is positive all the way down to `open()`.**

The device then actually booted — API 34, `google_apis;x86_64`, default
profile, `-no-window -no-snapshot -no-boot-anim -no-audio` — driven through
`AndroidDeviceProvider.acquire()` rather than from shell, so what is measured
is this platform's code and not the host:

| run | `device.acquire` | teardown |
|---|---|---|
| [32633810840](https://github.com/ryabinski-labs/discernive/actions/runs/32633810840) | **102 711 ms** | clean |
| [32634392919](https://github.com/ryabinski-labs/discernive/actions/runs/32634392919) | **102 851 ms** | clean |
| [32634855559](https://github.com/ryabinski-labs/discernive/actions/runs/32634855559) | **98 920 ms** | clean |
| [32636490696](https://github.com/ryabinski-labs/discernive/actions/runs/32636490696) | **96 882 ms** | clean |
| [32637461066](https://github.com/ryabinski-labs/discernive/actions/runs/32637461066) | **102 604 ms** | clean |

Five boots on one host, spanning 96.9 s to 102.9 s — a 6 % spread. Too few
samples to characterise variance, and enough to say the number is not accidental.
Three of the five were taken after a long Gradle build had run on the same host,
and they are neither systematically faster nor slower than the two that were
not; nothing here suggests the build leaves the device slower to start.

Job wall clock around it, same host:

| | cold host | warm host |
|---|---|---|
| SDK + emulator libraries + AVD | 1 m 44 s | 28 s |
| whole job, checkout to teardown | 4 m 05 s | 2 m 33 s |

The GPU is software: the emulator logs `Your GPU drivers may have a bug.
Switching to software rendering.` and falls back to SwiftShader. CPU
virtualisation is hardware-accelerated; rendering is not. That is the expected
shape on a headless droplet and it is the configuration the 103 seconds was
measured under.

A minimal Ubuntu server image cannot run the emulator binary as shipped —
`qemu-system-x86_64` died on `libpulse.so.0`, then `libxkbfile.so.1`. The
resolved package list is in `.github/workflows/mobile-bringup-spike.yml`. This
is a host-provisioning fact, not an emulator defect, and it is recorded because
the platform reported it as a five-minute boot timeout
([#264](https://github.com/ryabinski-labs/discernive/issues/264)).

### 6. The shipped probe's false positive is now confirmed live

`probeAcceleration` reported, on the droplet:

```
/dev/kvm is present and writable, so the emulator runs hardware-accelerated
```

That answer was correct here, and it was correct **by luck**: it was the
`test -w` path, and measurement 2 produced the identical string on a pod where
`open()` fails. Both halves of
[#262](https://github.com/ryabinski-labs/discernive/issues/262) were
observed rather than one observed and one reasoned, which is what closed it: the
Linux branch now attempts the `open()` in-process, and the sentence a reader
gets names the device cgroup as a possible cause. Every acceleration string
quoted in this ADR predates that fix and is left as the runs printed it.

### 7. The build runs now, and twenty minutes is not enough for it

[#266](https://github.com/ryabinski-labs/discernive/issues/266) — `resolveJdk`
searching four hard-coded paths and never consulting `JAVA_HOME` — was fixed on
the spike branch, and [run 32634855559](https://github.com/ryabinski-labs/discernive/actions/runs/32634855559)
is the first time this platform's own build path has driven a real Android
project to completion of anything.

What it got:

| stage | wall clock | outcome |
|---|---|---|
| `repo.prepare` | 2 571 ms | ok |
| `detect` | 47 ms | `react-native`, 2 targets |
| `build` | **1 235 859 ms** | terminated at the ceiling |
| `device.acquire` | 98 920 ms | booted |
| `device.teardown` | 12 ms | clean |

`npm ci --ignore-scripts` succeeded (exit 0). `./gradlew :app:assembleDebug` then
configured the project, resolved its dependencies, and was still compiling native
code when `BUILD_STEP_TIMEOUT_MS` (twenty minutes, `runner/src/mobile/build.ts:51`)
killed it. **There is no error anywhere in the log.** Its last lines are a clean
run of successful Gradle tasks:

```
> Task :react-native-worklets:buildCMakeDebug[x86_64][worklets]
> Task :react-native-reanimated:buildCMakeDebug[arm64-v8a][reanimated]
> Task :react-native-reanimated:buildCMakeDebug[armeabi-v7a][reanimated]
```

So **NFR-M3 still has no build term.** What it has instead is a lower bound --
this project does not build in twenty minutes on 4 vCPU as the platform
currently invokes Gradle -- and a named cost driver. The build compiles four
ABIs (`arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`) of every native module in a
React Native dependency tree that includes `nitro-modules`, `worklets`,
`reanimated` and `vision-camera`, to install one of them on an x86_64 emulator
([#270](https://github.com/ryabinski-labs/discernive/issues/270)).

Two reporting defects surfaced with it, both of which would have made this
result unreadable to anyone who had not watched the run:

- The timed-out step is **absent from `steps[]`** ([#268](https://github.com/ryabinski-labs/discernive/issues/268)).
  The report shows one two-second `npm ci` against a twenty-minute stage.
- The termination is classified `failureKind: "project"`, explained as *"the
  build failed in the repository under test"*
  ([#269](https://github.com/ryabinski-labs/discernive/issues/269)). The
  platform ran out of its own budget and blamed the customer's repository for
  it. `BuildFailureKind` has no third value for a build that neither failed nor
  finished.

### 8. One ABI instead of four, and the build finishes in nine minutes

[Run 32636490696](https://github.com/ryabinski-labs/discernive/actions/runs/32636490696),
same host, same repository, same twenty-minute ceiling. The only change is
[#270](https://github.com/ryabinski-labs/discernive/issues/270): the
Android plan now appends `-PreactNativeArchitectures=x86_64`, the one ABI the
emulator on this host actually runs.

| stage | wall clock | outcome |
|---|---|---|
| `repo.prepare` | 3 026 ms | ok |
| `detect` | 82 ms | `react-native`, 2 targets |
| `build` | **537 107 ms** | **`ok: true`** |
| `device.acquire` | 96 882 ms | booted |
| `device.teardown` | 23 ms | clean |

```
artifactPath: /tmp/mobile-build-FrfmOm/mobile/android/app/build/outputs/apk/debug/app-debug.apk
npm ci --ignore-scripts                                                          exit 0
./gradlew :app:assembleDebug --no-daemon --console=plain -PreactNativeArchitectures=x86_64  exit 0
```

**This is the first Android artifact this platform has ever produced** — a real
repository built by this code on this host. That is the *build* half of #247
exit criterion 2, not the criterion; the criterion also asks for booted and
driven.

The measurement is a comparison, not a single number. The same project on the
same host went from *still compiling its second ABI at 1 235 859 ms* to *done at
537 107 ms*: at least a 2.3× reduction, and the true factor is unknown because
the four-ABI build was never allowed to finish. #270's hypothesis is confirmed —
three quarters of the native compile was being thrown away.

So NFR-M3 gets its first build term: **8 m 57 s**, one project, one host, one
run. Stage total, `repo.prepare` through teardown, is **10 m 37 s**. One sample
of one repository is not a budget; it is the first evidence that a budget can
exist.

What this narrows is stated in `emulatorAbi`'s own comment rather than hidden: a
repository whose arm64 native code does not compile now builds green here. That
is the right trade for a surface asking *can this app be put on the device we
are about to test* and the wrong one for a surface asking *does this app build
for its users*. The mobile epic asks the first — `assembleDebug` and never
`bundleRelease`.

One caveat on the report, not the build: this run's summary was produced by the
code as it stood **before** #268 and #269 were fixed. Both defects only affect
the failure path, and this build succeeded, so nothing above is distorted by
them.

### 9. The app is installed, launched, and reached

[Run 32637461066](https://github.com/ryabinski-labs/discernive/actions/runs/32637461066),
same host, same repository. The change is in the spike, not the product: it now
calls `startMobileSession` — the entry point a production run uses — instead of
driving detect, build and boot as separate pieces. Every stage before this run
had been measured *except the ones between them*, and install is exactly a
between-stage: it needs a real artifact on a real device, and it is where a
signature mismatch or an unresolvable application id surfaces.

| stage | wall clock | outcome |
|---|---|---|
| `repo.prepare` | 1 976 ms | ok |
| `detect` | 56 ms | `react-native`, 2 targets |
| `device.acquire` | 102 604 ms | booted |
| `app.uninstall` | 209 ms | nothing to remove |
| `app.install` | **40 223 ms** | ok |
| `app.launch` | **12 178 ms** | ok |
| `session` (whole) | **673 866 ms** | `ok: true` |
| `device.teardown` | 12 ms | clean |
| `session.close` | 5 095 ms | clean |

The field that matters is not in the table:

```
launchFailure: null
artifactOrigin: built
installPath:   /tmp/mobile-build-bJFu6W/mobile/android/app/build/outputs/apk/debug/app-debug.apk
tools:         device_inspect device_screenshot device_log device_tap device_type device_back
findings:      (none)
note:          io.example.app reached an interactive screen -- 9 interactive element(s) are on screen
```

`launchFailure` is the sentence a run report shows a reader *in place of* a
score. It is `null`, and six device tools exist, which under
[ADR 0040](0040-an-app-never-reached-on-a-device-blocks-its-capabilities.md) is
the difference between a run that can score a capability and one that must
withhold. **The first time this platform has driven its own app-under-test to an
interactive screen.**

That is *not* the same as #247 exit criterion 2, and this ADR should not be
read as claiming it. The criterion asks for a repository "detected, built,
booted **and driven** end to end". Detected, built, booted, installed and
reached: yes. Driven: no — a scenario has never been executed against those six
tools, and no evidence has been captured from the screen this run reached. What
is met is criterion 3, the wall-clock cost of build + boot + install that M6b
was to be planned against, which now has real numbers instead of a hope.

Two terms are new for NFR-M3. **Install is 40 s** — an order of magnitude larger
than the 209 ms uninstall beside it, and large enough that a per-scenario
reinstall would be a design mistake rather than a rounding error. **Launch is
12 s** to `adb shell am start` returning; readiness polling is inside the
session total and is not separated out, so 12 s is the floor on time-to-first-
interaction, not the figure.

The build is *not* separately timed here, because `startMobileSession` does not
report stage durations — it has no reason to, since a run report cares whether
the app was reached and not how long each part took. Subtracting the timed
stages from the session total leaves **518 652 ms** covering build, the
session's own detect, launch-readiness polling and tool construction. The build
dominates that, so it is an upper bound: this run's build was no slower than
8 m 39 s, consistent with measurement 8's 8 m 57 s. Two samples, 3 % apart, is
not variance characterised.

One defect this run found, in the report rather than the run
([#271](https://github.com/ryabinski-labs/discernive/issues/271), fixed
on this branch). The note above the interactive-screen line originally read
`removed a previous install of io.example.app` — on a device that had never held
it. `adb uninstall` answers `Failure [DELETE_FAILED_INTERNAL_ERROR]` for an
absent package, the note was gated on "the output was non-empty", and the
existing test only ever stubbed `Success`. It took the first run that actually
installed something to expose a note that had always been unreliable. The gate
is now the word `Success`.

### 10. A scenario is driven, and evidence comes off the device

Measured 2026-08-24 on an Apple Silicon macOS host, `example-app_test` AVD,
`io.example.app` installed from a prebuilt debug APK via `suppliedArtifactPath`
(FR-M3). The build is deliberately not in this measurement: it was already
characterised in 8 and 9, and a supplied binary is the path that reaches a
device on a host without an Android build toolchain.

The whole scenario ran through `startMobileSession`'s own tools, dispatched
exactly as the runner dispatches them (`tool.run(input, context)`):

| step | wall clock | outcome |
| --- | --- | --- |
| `device_inspect` | 2 256 ms | `launch_reached: true` — 5 interactive elements |
| `device_screenshot` | 236 ms | 336 458 B PNG stored |
| `device_log` | 68 ms | 262 165 B of `logcat` stored |
| `device_tap` (540, 2209) | 296 ms | tapped, screenshot captured automatically |
| `device_back` | 569 ms | pressed, screenshot captured automatically |

**NFR-M3 gets a per-scenario term: 3 448 ms** for a five-step scenario on an
accelerated host, against a warm device. `device_inspect` is 65 % of it, which
is worth knowing before a scenario budget is written: the cost is dominated by
reading the screen, not by acting on it. Device acquisition, separately, was
18 281 ms against an already-created AVD, and install 5 254 ms — both far below
measurement 9's 103 s and 40 s, on much faster hardware, and neither is a
substitute for a number taken on the host the platform will actually use.

The tap coordinate came from the recorded hierarchy, not from a constant: the
first node the device itself reported `clickable="true"` with usable bounds.
A hardcoded coordinate would pass on any screen and would establish nothing
about `device_inspect`.

**Four artifacts, and the chain holds.** Every `evidence_id` a tool printed
resolves to a stored artifact whose sha256 over the *decoded* bytes matches,
and whose id is the first 32 characters of that digest. That chain — tool →
redaction → digest → storage → `evidence_id` → retrievable artifact — had never
run end to end before, and a green unit suite could not vouch for it, because
no live tool had ever printed an id.

Two of the five steps returned the *same* `evidence_id`: the screen after
`device_back` was byte-identical to the screen before the tap, so
content-addressing collapsed them to one artifact — and, correctly, withdrew
the `call` attribution rather than crediting the artifact to one of the two
calls that could have produced it. That is `reconcileCall` behaving as
designed, observed live for the first time.

**Redaction is verified on the device path, with both halves.** A canary value
unique to the run was announced to the recorder, then written into `logcat` by
the harness *before* the capture. The stored artifact contains the line and not
the value:

```
08-24 13:13:11.344 E/discernive-spike( 4679): [REDACTED]
```

Both halves are required and the first attempt proves why. It wrote the canary
at `log`'s default priority (Info), and `device_log` reads
`logcat -d -v time *:W` — so the canary never reached the capture, and the run
reported an empty leak set that a completely broken scrubber would have
produced just as well. `canary_reached_the_device_log: false` is what caught
it. A check that cannot distinguish "nothing leaked" from "nothing was tested"
is the failure mode this platform exists to catch, reproduced inside the check
meant to detect it.

That priority floor is itself worth recording as a property of the surface: a
credential an app logs at Info or Debug never reaches a `device_log` artifact
at all. Good for exposure, bad for evidence, and unstated anywhere until now.

**The failing run carried its evidence.** The first attempt ended
`droveAScenario: false`, exit code 1, and still reported all five step timings,
all four artifacts and the reason — the treatment `SC-M02-b` prescribes for
builds, applied to scenarios.

### 11. The scenario reaches below the fold, and the id stops racing

Measurement 10 drove five steps and stopped where the app did: Example's
Community Standards screen is a `ScrollView` whose accept control sits below
the fold, and the harness had no gesture that moved a viewport, so it reported
*"no clickable node with usable bounds"* — a sentence about the product,
describing the harness. #336 added `device_swipe`; #339 then found the step
before it failing intermittently.

Same host as measurement 10 (macOS workstation, Hypervisor.framework), same
AVD, the same supplied `example-app-1.0.180.apk` (FR-M3, so there is no build term
here either). Six runs, identical inputs; the five below are the ones whose
step timings were retained.

**The scenario now gets past the first screen.** Every run: `device_inspect`
reports **1** interactive element, `device_swipe` travels up inside the
scrollable region, and the next `device_inspect` reports **11**. The tap
coordinate still comes from the hierarchy the device reported, never a
constant.

| step | n | min | median | max |
| --- | --- | --- | --- | --- |
| `device_inspect` | 10 | 2 148 ms | 2 392 ms | 6 820 ms |
| `device_screenshot` | 5 | 295 ms | 517 ms | 701 ms |
| `device_log` | 5 | 62 ms | 105 ms | 177 ms |
| `device_swipe` | 5 | 1 003 ms | 1 180 ms | 1 357 ms |
| `device_tap` | 5 | 301 ms | 516 ms | 756 ms |
| `device_back` | 5 | 964 ms | 1 589 ms | 2 163 ms |

**NFR-M3's per-scenario term is now 9 789 ms** (median; 8 080–12 299 ms over
five runs) for a seven-step scenario, against measurement 10's 3 448 ms for
five. The shape of the cost is unchanged and worth restating, because it is the
thing a scenario budget has to be written against: `device_inspect` alone is
roughly half of it, and it is now run twice. Reading the screen dominates;
acting on it does not. Device acquisition was 16 206–16 221 ms across all
five — the tightest figure in this ADR, and a property of a warm host with an
existing AVD rather than of the platform.

**The application id no longer comes from a race.** #339 measured the read-back
`resolveInstalledApplicationId` performs — the device's package set either side
of the install — failing **three runs in five**, each ending *"the install
reported success, yet the device holds no new package"* while `adb install` had
answered `Success` in about four seconds. `pm list packages` does not always
show a streamed install immediately. Reading `aapt2 dump packagename` off the
APK instead answers `io.example.app.direct` in 63 ms, before the device is touched,
and **six runs in six** reached the app. That also repaired the clean-up, which
had been targeting the *inferred* `io.example.app` and therefore removing nothing
on exactly the runs where the inference was wrong: every run above logs
`removed a previous install of io.example.app.direct`, and `app.uninstall` costs
354–2 248 ms.

**The collapse in measurement 10 was confirmed on purpose.** That measurement
noted two steps returning one `evidence_id` and the `call` correctly withdrawn.
#340 was filed when the same thing happened to a `device_swipe` capture and
nothing in the record said why — an artifact that had lost its attribution
reads exactly like one that never had it. Driven deliberately here: three taps
at different coordinates on a settled app screen produced byte-identical PNGs,
all three returned `73f397288175c1debfa55230540366ef`, and the stored record
kept the *first* capture's summary with no call at all. That is `reconcileCall`
working, and it is also the whole of #340 — the withdrawal was never the
defect, the silence was. The record now carries `call_withdrawn`, and the tool
tells the model, because a screen that does not change under a tap is a fact
worth having rather than a missing one.

### 12. The artifact leaves the runner, and comes back out of the control plane

Every measurement above stops at the same place. `verifyRetrievable` reads an
`evidence_id` back out of the runner's own `EvidenceRecorder`, so what
measurements 10 and 11 established is that the recorder hashes what it was
handed and can find it again. That is worth having and it is not #275's second
and third criteria, which are about a *retrievable* artifact. Saying so is why
#275 stayed open after the scenario was driven.

Same host, same AVD, the same supplied `example-app-1.0.180.apk`. One scenario, the
same seven steps as measurement 11, 8 476 ms — inside that measurement's
8 080–12 299 ms band, so this run adds no new NFR-M3 term. It produced seven
artifacts: four PNGs (283 913 / 285 814 / 289 045 / 465 900 B), two view
hierarchies (17 760 / 21 331 B) and one 262 165 B device log.

Those seven were then posted to a real `cmd/api` process — DynamoDB Local for
the table, a path-style object server standing in for the evidence bucket —
over `ResultsTransportClient` and `HMACHTTP`, the two classes the runner signs
with in production. Nothing on the way across was stubbed. The store received
seven `PutObject` calls under `tenants/default/runs/.../evidence/<id>`, each
carrying `x-amz-server-side-encryption: aws:kms`; the stand-in refuses a PUT
without it, exactly as the production bucket policy's
`DenyUnencryptedObjectUploads` statement does, so it cannot accept a request
production would reject. MinIO cannot be used for this: `S3Store` always asks
for SSE-KMS, and MinIO refuses SSE-KMS with no KES instance behind it.

**All seven came back by `evidence_id`**, over `GET /runs/{id}/evidence/{id}`
with a real session, and every one was byte-identical to what the emulator
produced. The digest computed over the served bytes equalled the digest served
beside them, and each `evidence_id` was that digest's prefix. The four PNGs
arrived in `body_base64` and the three text artifacts in `body`, which is the
split that keeps a PNG out of Go's JSON string encoder — where invalid UTF-8
becomes U+FFFD and the artifact would fail, silently, against the digest
printed next to it.

**Redaction survives the round trip.** The served device log contains no
`discernive-spike-canary-` and does contain `[REDACTED]`. The spike had already
established the positive half — the canary reached `logcat` and left no
recorded artifact — and byte-identity is what carries it across: the artifact
the control plane served is that same redacted artifact, not a re-derived one.

The check is `runner/scripts/mobile-evidence-through-the-control-plane.ts` so
that this is repeatable rather than a transcript, and it was made to fail
before it was believed: flipping one byte in the store on read turned
`byte_identical_to_the_device_capture` and
`digest_over_served_bytes_matches_the_one_shown` false and exited 1. A digest
matching a digest proves only internal consistency and would still pass on an
artifact the store had replaced; byte-identity against the device capture is
the assertion the other three rest on.

## Decision

**The emulator host is not the cluster.** Mobile bring-up runs on a dedicated
host — a droplet or an equivalent machine that owns `/dev/kvm` outright — and
not as a pod on `runner-cluster`.

**No `hostPath` mount of `/dev/kvm` may be added to this repository's
manifests.** For the same reason ADR 0039 forbade a `RuntimeClass` with no
handler behind it: the manifest reads to a reviewer as though the pod has KVM,
and the pod does not. The failure surfaces as an emulator that boots
unaccelerated, or does not boot, minutes into a run.

**`probeAcceleration` must not be reduced to a `test -w`.** Measurement 2 shows
that check passing on a host where the device cannot be opened. The probe's
Linux branch is currently `test -w /dev/kvm`
(`runner/src/mobile/device.ts:212`) and inherits this false positive; it needs
an actual `open()` before its answer can be trusted inside a container. Filed
as a defect against the shipped probe.

## Consequences

- **D6 stays withheld** on any host where the probe reports no acceleration,
  unchanged from #251 and consistent with invariant 14 and ADR 0030 — a score
  nothing measured is withheld rather than reported. What changes is that the
  policy now has a measured host behind it rather than an assumption.
- **The two cluster changes that would reverse this are recorded, not taken.**
  Making the cluster viable needs both: a KVM device plugin DaemonSet
  advertising `devices.kubevirt.io/kvm` — which, unlike ADR 0039's `runsc`, is
  an ordinary pod and *would* survive this cluster's node churn and the managed
  reconciler — and a dedicated tainted node pool of at least `s-4vcpu-8gb`,
  about **$48/month recurring**. That is
  [#240](https://github.com/ryabinski-labs/discernive/issues/240)'s
  decision at a larger size, and it puts KVM on a shared-kernel node, which is
  the concern #240 was opened about.
- **A dedicated host is billed hourly and destroyed**, so bring-up measurement
  costs cents rather than a standing $48/month.
- **The mobile surface is not blocked on #239.** #247's dependency on
  `EphemeralVmSandbox` is withdrawn: that host was refuted by ADR 0039, and
  OQ-M1 did not need it.

## What this ADR does not answer

Stated explicitly, because a partial answer presented as a whole one is the
failure mode this platform exists to catch:

1. **NFR-M3 has two build samples of one repository, which is not a budget.**
   8 m 57 s and no worse than 8 m 39 s for `example-app` on 4 vCPU, one repository,
   one ABI (measurements 8 and 9). Two runs 3 % apart says the number is not
   accidental; it does not characterise variance, does not say what a larger or
   smaller project costs, and no second repository has been built. The four-ABI
   baseline it is compared against is itself a lower bound, because that build
   was killed rather than finished — the 2.3× is a floor on the saving, not the
   saving. Install (40 s) and launch (12 s) have exactly one sample each.
2. **Whether a *model* chooses these tools well.**
   The rest of this item is answered. Measurement 10 drove a scenario and
   persisted artifacts with a verified digest chain and a verified device-path
   scrub; measurement 12 carried seven of them through a real control plane and
   read every one back by `evidence_id`, byte-identical, with the redaction
   intact. What remains is not a gap in the chain but a gap in the question it
   answers: the step sequence is fixed by the spike script, so all of this
   measures the tools and the capture chain, never tool selection. A model has
   still never chosen a `device_tap`. That is #251 and #254.

   One caveat on measurement 12, stated rather than left to be discovered: the
   object store was a path-style stand-in enforcing the production bucket's
   SSE-KMS condition, not S3 itself. `S3Store` is exercised; AWS is not.
3. **One repository has been driven, on one host, from a supplied binary.**
   The last verb of #247 exit criterion 2 is satisfied for `example-app`
   (measurement 10) — but not in one run end to end: the build was measured on
   the droplet (8, 9) and the driving on a macOS host from a prebuilt APK, so
   "detected, built, booted and driven end to end" has never happened in a
   single execution. `example-app` was detected as `react-native` with an Android
   and an iOS target on the droplet, and as `native-android` from the Gradle
   descriptors alone on the macOS host — the same application id either way,
   which is reassuring and is not the same as characterised. The other
   candidate, `icelandcopilot-companion`, is not: detection reported
   `stack: 'none'` for a Capacitor app whose `android/` is generated rather than
   committed ([#263](https://github.com/ryabinski-labs/discernive/issues/263)),
   and that defect is still open. The iOS target has never been built at all —
   this host has no Xcode, and nothing in this ADR speaks to the iOS half of the
   epic.
4. **The `s-2vcpu-4gb` question is still open, and the 2-vCPU run does not
   close it.** A boot was attempted on that size and failed — but it failed on
   the missing shared libraries above, not on capacity, so it says nothing
   about whether 2 vCPU suffices. The only real signal is the emulator's own
   `AVD 'spike-avd' will run more smoothly with 4 CPU cores (currently using
   2)`. Every number in measurement 5 was taken at 4 vCPU / 8 GB. Whether a
   Gradle build and an emulator coexist in 4 GB remains unmeasured; if they
   thrash, the thrashing is the finding.
5. **Nothing here is a repeatability claim.** Five boots, two successful
   builds and one install-and-launch, on one host, on one day, one image, one
   API level, one repository. It is enough to retire "can it boot at all", "can
   it build at all" and "can it reach the app at all", and not enough to
   characterise variance in any of them.

[managed]: https://docs.digitalocean.com/products/kubernetes/details/managed/
