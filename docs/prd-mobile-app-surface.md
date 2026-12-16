# PRD — The mobile app surface

Status: **draft, for decision**
Owner: operator
Relates to: `docs/PRD.md` §4.2 N3 (which this reverses), §6.1 D1–D7, §7.3, §13
Supersedes: OQ-7 as resolved by N3

---

## 0. What this document is asking for

`docs/PRD.md` §4.2 **N3** made native mobile app testing an explicit, confirmed
non-goal. It resolved OQ-7 and it gave a reason:

> macOS/Xcode runners inside a multi-tenant sandbox are a separate
> infrastructure product with their own licensing, isolation, and cost model —
> building it would compete directly with the core loop through M2–M5.
> **Deferred to v2**, revisited on evidence of demand, not on assumption.

This PRD asks to reverse N3. It does not pretend the reason has expired. M2 has
not exited — #235, the external security review that gates it, is still open —
so the "competes with the core loop" objection is **still in force**, and §10
phases the work accordingly rather than around it.

But N3 deferred *building* mobile testing. It did not authorise the platform to
**score** a mobile capability it never touched, and §1 shows that is what the
platform does today. That half is a defect under the existing invariants and is
worth fixing whether or not the rest of this document is ever approved.

---

## 1. The defect that exists today

`mobile` is already a legal surface. Nothing in this PRD is required to make the
model emit one:

| Location | What it says |
|---|---|
| `runner/src/schemas/capability_map.schema.json:142` | `"surface": { "enum": ["web", "api", "cli", "mobile", "background"] }` |
| `runner/src/schemas/types.gen.ts:57` | `surface: 'web' \| 'api' \| 'cli' \| 'mobile' \| 'background'` |
| `runner/src/phases/comprehension.ts:273` | The `CAPABILITY_FOUND` protocol literally offers `"surface":"web\|api\|cli\|mobile\|background"` |
| `runner/src/phases/comprehension.ts:373` | `VALID_SURFACES` accepts it |

Nothing else in the runner knows the value exists. Three consequences, in
increasing order of severity.

**1.1 — No discovery source can see a mobile app.** `phases/recall/index.ts`
runs five mechanical sources: `route_table` (Go `net/http`/chi and Vue Router),
`crawl` (same-origin HTTP BFS), `openapi`, `graphql`, `cli_help`. None reads an
`AndroidManifest.xml`, an `Info.plist`, a Compose `NavHost`, a SwiftUI
`NavigationStack`, or a React Navigation route tree. A mobile capability in the
map is therefore never *enumerated*, so it is neither `mapped` nor a `miss` — it
falls out of the recall calculation entirely. NFR-15 recall says **nothing**
about mobile coverage, and reports it as though it did.

**1.2 — No tool can drive one.** `phases/testing.ts` registers the browser for
`surface === 'web'` (`:780`) and `run_command` for `surface === 'cli'`
(`:846`). A `mobile` capability is offered neither. The model is left with
`Bash`, whose output passes through the model before anything records it —
precisely the class of claim ADR 0026 exists to stop trusting.

**1.3 — Nothing blocks the result.** This is the sharp one.

ADR 0027 (hard invariant 11) says a run that never rendered a page may not
report on an interface, and `testing.ts:959` enforces it — by filtering
`capability.surface === 'web'`. **The guard is surface-specific and has no
mobile branch.** ADR 0025's downgrade does not cover the gap either;
`evidence/attribution.ts` states its own ceiling in its header:

> A run that captured *one* artifact therefore keeps every other capability's
> `tested` claim. That is over-credit, and it is the honest ceiling of what
> run-wide attribution can assert.

Compose those three. A repository with a Vue frontend **and** an Android app:

1. Comprehension enumerates the Android screens as `surface: "mobile"`.
2. Recall silently omits them; NFR-15 is unaffected and reports clean.
3. Testing offers no mobile tool, so the model reads `MainActivity.kt` and
   reports seven clean dimensions.
4. The browser captured web screenshots, so the run has artifacts, so ADR 0025
   does not downgrade anything.
5. No `surface === 'mobile'` branch exists, so ADR 0027 does not block anything.
6. **The mobile capabilities are published as `tested`, at the full 1.0 rollup
   multiplier, from source-reading alone.**

That is a run rendering absence as completeness, which invariants 9, 11 and 14
each independently forbid for every other surface. It is reachable today, on
any repo that ships an app alongside a web front end, with no configuration.

> **FR-M0 is severable and should land regardless.** Closing this hole does not
> require building any of §7. It requires the platform to refuse to score what
> it cannot reach — the same answer ADR 0027 already gives for `web`.

---

## 2. Problem statement

Two distinct problems, and they should not be conflated:

- **P1 (correctness, live today).** The platform can publish a mobile score it
  did not earn. §1.
- **P2 (coverage, the product ask).** For a product whose primary surface is an
  app, the platform currently has no answer at all. Mobile-web viewport
  emulation under D5 is not mobile-app testing and N3 was explicit that it must
  never be described as such.

P1 is a defect. P2 is a feature. P1's fix is a precondition for P2 — a mobile
surface that cannot honestly say "I did not measure this" cannot be trusted to
say "I measured this."

---

## 3. Goals & non-goals

### 3.1 Goals

- **GM1.** A mobile capability the run could not reach is `blocked` with a
  stated reason, never scored. (P1; severable; no device required.)
- **GM2.** Recall enumerates a mobile app's surface mechanically, so NFR-15
  covers mobile the way it covers web and CLI.
- **GM3.** The runner builds an Android app from the repository under test,
  boots an emulator, drives it, and records what the device actually did.
- **GM4.** Evidence from a device is recorded by the runner, not narrated by
  the model — the ADR 0026 rule, extended to a new interface.
- **GM5.** D1–D7 are scored on mobile capabilities using mobile-appropriate
  oracles (§8), or explicitly withheld where a dimension has no mobile meaning.
- **GM6.** iOS reaches the same bar as Android, on Apple hardware, once the
  Android path is proven.

### 3.2 Non-goals

- **NM1.** Real-device clouds (Firebase Test Lab, BrowserStack, Sauce). A
  third-party device farm moves customer code and credentials to a fourth
  party; that is a trust and DPA decision, not an implementation detail, and it
  is out of scope here.
- **NM2.** Fetching a customer's published binary from App Store Connect or
  Google Play. Not a scoping choice — it is impossible; see §5 C1.
- **NM3.** Testing against production app-store listings, live IAP, or live
  push infrastructure. Inherits `docs/PRD.md` N2 unchanged.
- **NM4.** Publishing, signing, or releasing the customer's app. The platform
  tests; it never ships. Store submission stays out of the product entirely.
- **NM5.** Wear OS, tvOS, Android Auto, CarPlay, foldable-specific layout, and
  tablet-specific layout in the first cut.
- **NM6.** Game engines (Unity, Unreal) and anything whose UI is a single
  `GLSurfaceView` — there is no accessibility tree to drive or assert against.

---

## 4. What "a mobile capability" means

`docs/adr/0032` fixes a capability as **one feature on one surface**, and its
`surface` field is what distinguishes them. Extending that to mobile:

- A feature reachable in the app **and** on the web is **two** capabilities,
  `mobile:…` and `web:…`, exactly as ADR 0032 already rules for web-vs-api.
  They are separately scored because they can separately break, and an app
  screen that is a `WebView` of the web page is still a distinct capability —
  the wrapper is where mobile-specific defects live.
- `capability_key` keeps the §6.6 form `surface:group:verb-noun`, so
  `mobile:auth:sign-in`. Per ADR 0033 ground truth is per-surface, so the
  Android and iOS builds of one feature are **one** `mobile:` capability with
  two platform results, not two capabilities. A per-platform split would double
  every count and break NFR-9's spread target on arrival.
- `entry_points` for mobile names the Activity, Fragment, screen route, or
  composable destination — the mobile analogue of a route, and the field
  recall must match against.

---

## 5. The three constraints that decide the architecture

These are findings, not preferences. Each was verified against current vendor
documentation and each closes off an option that would otherwise look obvious.

### C1 — Neither app store will give the platform a binary

The Google Play Android Developer API (`androidpublisher` v3) and the App Store
Connect API are both **publish-only**. They upload artifacts, manage tracks,
listings, testers and rollouts. Neither exposes a download of an existing
build. TestFlight distributes to enrolled testers through the TestFlight app,
not to third-party CI.

**Therefore there is no "connect your store account and we'll pull your app"
path, at any price.** The platform's only legitimate source of an app under
test is the repository it was already given — which is Mode A, the sandbox
bring-up the platform already does. Mobile is not a new acquisition problem; it
is the existing bring-up problem with a different build system.

A customer-supplied artifact upload (`.apk`/`.aab`/`.app`) is a viable *second*
input, and §7 FR-M3 keeps it, but it cannot be the primary path because it
breaks the per-commit re-test loop that G7 and J2 are built on.

### C2 — Android is Linux-native; iOS requires Apple hardware

| | Android | iOS |
|---|---|---|
| Build host | Any Linux with JDK + Android SDK | macOS + Xcode **only** (licence-bound) |
| Emulator/simulator host | Linux, needs KVM (nested virtualisation) | macOS only |
| Signing to install on emulator/simulator | Debug keystore, auto-generated | **None at all** for an `iphonesimulator` `.app` |
| Signing to install on a real device | Upload/release keystore | Provisioning profile + certificate |
| Marginal cost | Existing DOKS/EC2 Linux fleet | Dedicated Apple hardware or a mac-cloud vendor |

Two consequences worth stating plainly:

1. **Android costs the platform almost nothing architecturally.** It is a
   container on the fleet the platform already runs, provided the host offers
   nested virtualisation.
2. **The one thing that makes iOS tractable** is that a simulator build needs
   **no code signing whatsoever** — `xcodebuild -sdk iphonesimulator` produces
   a runnable `.app` without a certificate, a provisioning profile, or the
   customer's Apple Developer account. The platform never holds customer
   signing material, which removes the single largest trust objection. It does
   not remove the licensing one: the build still has to happen on a Mac.

**This asymmetry is why §10 ships Android first and does not bundle them.**
N3's cost objection is almost entirely an iOS objection.

### C3 — An emulator needs nested virtualisation, which the current sandbox may not have

ADR 0038 puts the sandbox boundary inside the runner. ADR 0039 (PR #239)
records that DOKS cannot host a kernel-isolating RuntimeClass and withdraws
`KubernetesJobSandbox` in favour of `EphemeralVmSandbox`. An Android emulator
wants `/dev/kvm`; a software-rendered emulator without it is roughly an order
of magnitude slower and is not a credible basis for D6.

`EphemeralVmSandbox` is the right home for this and the two efforts point the
same way — but whether the chosen VM host exposes nested virtualisation is an
**open question (OQ-M1)** that must be answered with a measurement, not an
assumption, before FR-M4 is committed. It is the single highest-risk unknown in
this document.

---

## 6. Architecture

```
repo ──► detect mobile project ──► build ──► install ──► drive ──► record
         (FR-M1)                  (FR-M2)   (FR-M4)     (FR-M5)   (FR-M6)
              │                                  │
              └──► recall: manifest + nav graph  └──► EphemeralVmSandbox (ADR 0039)
                   (FR-M7)                            + KVM (OQ-M1)
```

Three new modules, each mirroring an existing one so nothing invents a pattern:

| New | Mirrors | Responsibility |
|---|---|---|
| `runner/src/mobile/detect.ts` | `repo/…` + `recall/cli-help.ts`'s `detectCliFromPackageJson` | Identify stack (native Android/iOS, RN, Flutter, Expo, Capacitor, KMP) and the buildable target |
| `runner/src/mobile/device.ts` | `tools/browser.ts`'s `BrowserSession`/`BrowserRuntime` | Own emulator lifecycle; expose `launchFailure()` so §7 FR-M0 can block on it exactly as ADR 0027 does |
| `runner/src/tools/device-capture.ts` | `tools/cli-capture.ts` | The agent-facing tool; every action returns an `evidence_id` |

`device.ts` deliberately copies `browser.ts`'s shape rather than a new one,
because ADR 0027's guard is built on `launchFailure()` and FR-M0 needs the same
hook to be enforceable rather than advisory.

**Driving the UI.** Prefer the platform's own automation — UiAutomator2/Espresso
on Android, XCUITest on iOS — over a third-party harness, reached through a
single adapter so a repo that already has Maestro or Detox flows can supply
them instead. The accessibility tree, not pixel matching, is the assertion
target: it is the same object VoiceOver and TalkBack consume, which makes D5's
accessibility oracles fall out of the same capture.

---

## 7. Functional requirements

### FR-M0 — An unreached mobile capability is blocked, never scored *(P0, severable)*

`runTestingPhase` returns `status: 'degraded'` and re-states every capability
whose `surface` is `mobile` as `blocked` when the run had no mobile device.
Reason prefix `mobile_unavailable:`, mirroring `browser_unavailable:`.

This is the direct extension of hard invariant 11 to a second surface, and it
is the only requirement here that needs no device, no emulator, and no new
infrastructure. **It should ship on its own, ahead of everything else.**

- **AC1.** A batch containing a `mobile` capability and no mobile runtime
  degrades the phase and blocks every mobile capability with a stated reason.
- **AC2.** A batch with no mobile capability is unaffected — no degrade, no
  behaviour change for existing runs.
- **AC3.** A mobile runtime that started and then failed on one screen is a
  *finding*, not a degrade (the ADR 0027 distinction, preserved verbatim).
- **AC4.** `blocked` mobile capabilities appear in the report as a coverage
  gap with their reason, per invariant 6 and ADR 0031.

### FR-M1 — Mobile project detection

Detect from the repository: `android/`, `ios/`, `*.xcodeproj`/`*.xcworkspace`,
`Podfile`, `build.gradle[.kts]`, `pubspec.yaml`, `app.json`/`app.config.*`,
React Native deps in `package.json`, `capacitor.config.*`, KMP source sets.
Report the detected stack and buildable targets; detect **both** platforms
separately when a project ships both.

- **AC1.** Each supported stack is detected from a fixture repo.
- **AC2.** A repo with no mobile project returns "none" without error and
  changes nothing about the run.
- **AC3.** Detection failure degrades to a stated reason; it never throws into
  the phase (the `recall/index.ts` `DegradedSource` pattern).

### FR-M2 — Build from source

Build a debuggable artifact using the repo's own documented command where one
exists, falling back to the stack's conventional task. Android: `.apk`
(debug-signed, auto-keystore). iOS: `.app` for `iphonesimulator`, unsigned.

- **AC1.** The build runs inside the sandbox, with `sandbox/child-env.ts`'s
  allowlisted environment — invariant 16 applies unchanged to Gradle and
  `xcodebuild`.
- **AC2.** A build failure is a **scored documentation/bring-up finding**, the
  same treatment R1 already prescribes for web bring-up, not a silent skip.
- **AC3.** No customer signing material is ever requested, accepted, or stored.

### FR-M3 — Customer-supplied artifact (secondary input)

Accept an operator-supplied `.apk`/`.aab`/`.app` when the build path cannot
run. An `.aab` is **not installable** and must be converted to a universal APK
via `bundletool` before install.

- **AC1.** An `.aab` is converted and installed, or refused with a reason that
  names why.
- **AC2.** The run records that the artifact was supplied rather than built,
  and the report states it — a supplied binary is not evidence about the commit.

### FR-M4 — Device lifecycle

Boot an emulator/simulator per run, isolated from any other run on the host.

- **AC1.** Android: an explicit even console port is selected from the free
  range; `ANDROID_SERIAL` is pinned for the run; never `emulator-5554` by
  default. Two concurrent runs on one host do not collide.
- **AC2.** iOS: a uniquely named simulator is created per run and only that
  UDID is ever addressed. Never the `booted` alias, never a shutdown-all,
  never erasing a simulator the run did not create.
- **AC3.** Teardown removes only what the run created, and a teardown failure
  reports the leftover identifier rather than broadening its scope.
- **AC4.** Boot is confirmed by polling readiness (`sys.boot_completed`,
  `simctl bootstatus`), never by a fixed sleep.
- **AC5.** No device available ⇒ FR-M0 fires. It does not fall back to
  source-reading.

### FR-M5 — Drive the app

Install, launch, confirm the first interactive screen, and exercise the
capability's journey. A launch that reaches only a splash screen, SpringBoard,
or a dev-client shell is **not** a launch.

- **AC1.** Every action is issued against the device; no action is simulated.
- **AC2.** The tool is not a shell — an argv array, as `cli-capture.ts`
  establishes, so nothing the model writes is interpreted by `sh`.
- **AC3.** Non-zero exits and error dialogs are *results*, not tool failures.

### FR-M6 — Record what the device did

Screenshots, screen recordings, `logcat`/`simctl log`, crash and ANR traces,
and the accessibility tree, recorded by the runner at the point of capture.

- **AC1.** Every capture is stored through `evidence/recorder.ts` and returns
  an `evidence_id` the model must cite (`screenshot`, `log`, `test_output`).
- **AC2.** The action behind each artifact is recorded as structure, not
  narrated — invariant 10 / ADR 0026 extended to the device.
- **AC3.** Captures pass `redact/`'s secret scrub before write. A device log is
  a high-risk surface: tokens and PII routinely appear in `logcat`.
- **AC4.** Artifacts respect `MaxArtifactBytes`; a screen recording is
  truncated with a stated ceiling rather than dropped (the `CLI_CAPTURE_LIMIT`
  rule, and the cap-kill lesson from #238).

### FR-M7 — Recall enumerates the mobile surface

A sixth mechanical discovery source, `mobile_nav`, alongside the existing five.

- **AC1.** Android: exported/launchable components from `AndroidManifest.xml`,
  plus Navigation-component destinations and Compose `NavHost` routes.
- **AC2.** iOS: `Info.plist` URL schemes, storyboard scenes, and SwiftUI
  navigation destinations where statically derivable.
- **AC3.** Cross-platform: React Navigation, Flutter `routes`/`GoRouter`, Expo
  Router file-based routes.
- **AC4.** It is a *source*, so it degrades like one — a failure records a
  `DegradedSource` and never fails the phase.
- **AC5.** Enumerated mobile items participate in `mapped`/`misses` exactly as
  HTTP and CLI items do, so NFR-15 finally covers mobile.

### FR-M8 — Mobile capability identity

Comprehension's prompt states the ADR 0032 rule for mobile explicitly, as ADR
0032 did for api-vs-web, so the one-feature-two-surfaces question is not
re-decided per run.

- **AC1.** The prompt states that an app screen and its web equivalent are two
  capabilities, and that Android and iOS builds of one feature are one.
- **AC2.** Enumeration spread is measured **split by surface** before and
  after — per the standing rule that a bimodal count is a specification gap,
  not noise that more repeats will narrow.

---

## 8. The seven dimensions on mobile

D1–D7 are not re-invented; each needs a mobile oracle. Marked **M** where the
oracle is mechanical, **J** where it needs model judgment over recorded
evidence, and **W** where the dimension should be *withheld* rather than
guessed in the first cut (ADR 0030: a score nothing measured is withheld, not
zero).

| D | Mobile oracle | Kind |
|---|---|---|
| **D1** Functional correctness | Journey completes on-device; asserted against the accessibility tree, not pixels. Plus the interruption matrix: rotation, background/foreground, **process death + restore**, permission denial, offline, low memory. | **M** |
| **D2** Reliability | Crash/ANR traces pulled from the device; state after interrupted flow; retry and idempotency on flaky network. A crash trace is the least ambiguous evidence the platform can hold. | **M** |
| **D3** Usability | First-run comprehension, onboarding, permission-prompt timing and justification, back/close/cancel semantics, gesture discoverability. Journey *reachability* is mechanical; whether it is *understandable* is not. | **J** |
| **D4** Documentation | Unchanged in kind — is the app's setup, build, and usage documented and sufficient. Build failure under FR-M2 is direct evidence here. | **M** |
| **D5** Visual & a11y | Mechanical: touch targets (≥48dp Android / ≥44pt iOS), contrast, missing accessibility labels on icon-only controls, text clipping at largest font scale, safe-area collisions, overlap at the smallest and largest supported device classes. Judgment: hierarchy, platform fit, polish. | **M** + **J** |
| **D6** Performance | Cold/warm start time, frame timing/jank, memory. **Only meaningful under KVM** — a software-rendered emulator does not produce a number worth publishing. | **M**, gated on OQ-M1 |
| **D7** Security | Static: exported components, `usesCleartextTraffic`, backup flags, ATS exceptions, secrets in the artifact, over-broad permissions. Dynamic (cert pinning, local storage at rest) is **out of the first cut**. | **M** partial, **W** for dynamic |

> **D6 is the dimension most likely to need withholding**, and that is the
> correct outcome under ADR 0030 if OQ-M1 resolves against nested
> virtualisation. Publishing a start-time measured under software rendering
> would be a number that describes the platform's emulator, not the product.

---

## 9. Non-functional requirements

- **NFR-M1.** Mobile capability enumeration spread ≤5 over N≥5 repeats,
  measured **split by surface** (the NFR-9 target, and the standing rule that a
  split is mandatory before the number means anything).
- **NFR-M2.** Recall ≥85% against hand-built mobile ground-truth maps — the
  NFR-15 bar, applied to `mobile_nav`.
- **NFR-M3.** Wall-clock ceiling for build + boot + install stated and
  measured. Emulator boot is the dominant cost and it is minutes, not seconds;
  if it does not fit the run budget the phasing changes, not the budget.
  **Per the standing rule, a run that reaches its ceiling finishes measuring
  and reports the overrun — it never blocks capabilities and scores a
  fraction.**
- **NFR-M4.** Unit cost per mobile run measured against the NFR-16 ceiling
  before GA. Android and iOS costed separately; they are not comparable.
- **NFR-M5.** Device artifacts pass redaction before write, verified by test.

---

## 10. Phasing

**FR-M0 is not in a milestone. It is a defect fix and it lands next.**

| Milestone | Scope | Exit criteria |
|---|---|---|
| **Now — FR-M0** | Block unreached mobile capabilities | A mobile capability is never scored without a device. No new infrastructure. |
| **M6a — Android spike** | FR-M1, FR-M2, FR-M4, and OQ-M1 answered by measurement | Nested virtualisation confirmed or refuted on the target host; one real Android repo built, booted, and driven end to end |
| **M6b — Android surface** | FR-M5–FR-M8, D1/D2/D4/D5-mechanical/D7-static | NFR-M1 and NFR-M2 met on a mobile reference corpus; D6 scored or explicitly withheld |
| **M6c — iOS** | The same, on Apple hardware | Parity with M6b, or a stated and phased subset |
| **M6d — judgment dimensions** | D3, D5-judgment | FP rate ≤10%, the M3 bar |

**Why after M5, not inside M2.** N3's objection was that this competes with the
core loop, and that is still true: M2's exit is an external security review
(#235) of untrusted-repo execution, and adding an emulator — a second
virtualisation layer running customer-built binaries — to the thing being
reviewed enlarges the review's scope at the worst possible moment. The mobile
sandbox should be designed *against* the boundary M2 settles, not concurrently
with it.

**Why M6a is a spike with a real exit gate, and not the first slice of a
build.** OQ-M1 can invalidate D6 and materially change the cost model. It is
cheaper to answer it in isolation than to discover it in M6b.

---

## 11. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| RM1 | **No nested virtualisation on the sandbox host.** D6 becomes unscoreable and every other dimension gets slower. | **High** | OQ-M1 is M6a's exit gate. Withhold D6 per ADR 0030 rather than publish a software-rendered number. |
| RM2 | **Build success rate on real repos is low.** Mobile projects need SDK versions, NDK, CocoaPods, signing config, and private deps far more often than web projects. | **High** | Measure it as a gate, exactly as the M2 Mode A gate does (≥30 repos, published threshold). Below the threshold, mobile markets as artifact-upload-only. Read the equivalent of NFR-8a, not NFR-8b — "repos that already build in CI" is the same favourable, nearly circular subset. |
| RM3 | **Emulator boot blows the run budget.** | **Medium** | NFR-M3. Snapshot-boot where the stack allows; boot concurrently with comprehension. |
| RM4 | **Flakiness is read as product defects.** Emulators are less stable than browsers; a flaky harness manufactures findings and destroys NFR-14. | **High** | Adversarial verification (FR-5.2) applies unchanged; unreproducible ⇒ observation, not finding (FR-3.3). Track mobile finding-set Jaccard separately from web. |
| RM5 | **iOS licensing and cost.** Apple hardware or a mac-cloud vendor; the vendor route re-opens NM1's trust question. | **Medium** | Deferred to M6c behind a proven Android path, which is exactly what N3 asked for. |
| RM6 | **Device logs leak secrets.** `logcat` is a notoriously leaky surface and captures land in run evidence. | **High** | NFR-M5. Redaction is a gate on FR-M6, not a follow-up. Consistent with the standing rule that this platform stores what it sees. |
| RM7 | **Scope creep back into publishing.** The store skills consulted for this design are publishing tools; the platform must not acquire a release path. | **Low** | NM4 is explicit. No store credential is ever requested. |

---

## 12. Open questions

- **OQ-M1 *(blocking M6a exit, blocking D6)*.** Does the ADR 0039
  `EphemeralVmSandbox` host expose `/dev/kvm` to the sandbox? Answer by
  measurement on the target host, not by reading the provider's page.
- **OQ-M2 *(blocking FR-M2's gate)*.** What is the build success rate across a
  ≥30-repo mobile corpus? The corpus does not exist yet and must be built.
- **OQ-M3.** Is `mobile_nav` one source or two (`android_nav`, `ios_nav`)? Two
  keeps `DegradedSource` reasons honest for a project that ships both and only
  one parses; one keeps the source list shorter. Leaning two.
- **OQ-M4.** Which automation adapter is the default — UiAutomator2/XCUITest
  direct, or Maestro as a cross-platform layer? Decide on the M6a spike's
  evidence, not up front.
- **OQ-M5.** Does a `WebView`-only app (Capacitor/Cordova shell) score as
  `mobile` or as `web`? §4 says `mobile`, because the wrapper is where the
  defects are — but this needs the ADR 0032 treatment before it is settled, or
  it will be re-decided per run.
- **OQ-M6.** Is there demand? N3 asked for evidence, not assumption, and this
  PRD does not supply it. **The M0p concierge pilot is the existing mechanism
  for answering exactly this question and should be asked to.**
