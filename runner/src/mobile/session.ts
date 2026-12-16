/**
 * The mobile batch's whole lifecycle, in one place: find the app, build it,
 * boot a device, install it, launch it, and hand the phase either a set of
 * tools or a reason there are none.
 *
 * Why one module rather than five calls in `../phases/testing.ts`
 * --------------------------------------------------------------
 * Because every step can fail, and what a failure *means* is the same at each
 * one: no app was reached on a device, so the mobile capabilities are blocked
 * rather than scored (ADR 0040). Spreading that across the testing phase would
 * put five chances to get it wrong next to four other surfaces' logic. Here
 * there is exactly one place where a failure becomes a `launchFailure`, and
 * one place that decides a capability may be scored.
 *
 * Lazy, like the browser
 * ----------------------
 * Nothing happens until a batch actually contains a mobile capability.
 * `tools/browser.ts` is lazy for the same reason and it matters more here: a
 * device boot is minutes and a Gradle build can be tens of minutes, so a run
 * that speculatively brought one up for a web-only product would spend its
 * whole budget before testing anything.
 *
 * The failure is the product, not a fallback
 * ------------------------------------------
 * There is deliberately no path in which a failed build or a failed boot
 * results in the model being handed the app's source instead. That path is
 * what produced a `tested` mobile capability from reading `MainActivity.kt`,
 * and it is the defect this whole epic began with.
 */
import type { EvidenceRecorder } from '../evidence/recorder.js';
import type { Finding } from '../schemas/index.js';
import type { AgentTool } from '../sdk/agent-tool.js';
import type { RepoSource } from '../repo/types.js';
import type { Sandbox } from '../sandbox/types.js';
import { createDeviceTools } from '../tools/device-capture.js';
import { buildMobileTarget, disposeBuildWorkspace, type BuildOutcome } from './build.js';
import { BUILT_PROVENANCE, prepareArtifact, type PreparedArtifact } from './artifact.js';
import { readApplicationIdFromApk, type ApplicationIdReading } from './app-id.js';
import { detectMobileProject, type MobilePlatform, type MobileTarget } from './detect.js';
import {
  AndroidDeviceProvider,
  DeviceBackedMobileRuntime,
  IosDeviceProvider,
  type DeviceProvider,
  type TeardownReport,
} from './device.js';
import { AndroidDeviceDriver, IosDeviceDriver, evaluateLaunch, type DeviceDriver } from './driver.js';
import { BringUpClock, type BringUpReport } from './bringup-clock.js';
import { probeAndroidHost, type AndroidHostReport } from './android-host.js';
import { probeIosHost, type IosHostReport } from './ios-host.js';
import type { MobileRuntime } from './types.js';

export interface MobileSessionConfig {
  readonly repoSource: RepoSource;
  readonly recorder: EvidenceRecorder;
  /** Which platforms this batch's capabilities actually name. Never both by default — a run tests what it mapped. */
  readonly platforms: readonly MobilePlatform[];
  readonly nonDestructiveOnly?: boolean;
  readonly sandbox?: Sandbox;
  /** Unique per run, so two runs on one host never address each other's simulator. */
  readonly runId: string;
  /** Injectable for tests; omit to use the real ones. */
  readonly providerFor?: (target: MobileTarget) => DeviceProvider;
  readonly driverFor?: (target: MobileTarget, provider: DeviceProvider) => DeviceDriver;
  readonly maestroAvailable?: boolean;
  readonly launchTimeoutMs?: number;
  readonly launchPollIntervalMs?: number;
  /** Injectable clock, so the launch-timeout test does not take a minute. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * NFR-M3's aggregate wall-clock ceiling over build + boot + install +
   * launch. Advisory: passing it is reported, never enforced. Omit for
   * `bringup-clock.ts`'s stated default.
   */
  readonly bringUpCeilingMs?: number;
  /** Injectable `Date.now`, so a test can pass the bring-up ceiling without spending it. */
  readonly now?: () => number;
  /**
   * FR-M3 — an app binary the operator handed over, used instead of building
   * one. A secondary input on purpose: it is traceable to a file rather than to
   * this commit, so everything it produces is labelled `supplied`.
   */
  readonly suppliedArtifactPath?: string;
  /** Injectable so a test does not depend on whether this machine has Xcode. */
  readonly probeIosHost?: () => Promise<IosHostReport>;
  /** Injectable for the same reason `probeIosHost` is: a test must not depend on whether this machine has an SDK. */
  readonly probeAndroidHost?: () => Promise<AndroidHostReport>;
  /** Injectable for the same reason again: reading an APK's id needs an `aapt2` this machine may not have. */
  readonly readApplicationId?: (apkPath: string) => Promise<ApplicationIdReading>;
}

/**
 * What a mobile batch ends up with. Both halves are always present: a session
 * that produced no tools still has to say why, because the reason is what the
 * report shows a reader in place of a score.
 */
export interface MobileSession {
  readonly runtime: MobileRuntime;
  /** Empty when no app was reached. Never a tool that always errors. */
  readonly tools: readonly AgentTool[];
  /** For the phase's notes, in the order things happened. */
  readonly notes: readonly string[];
  /** The build's own output, when there was a build, so a bring-up finding has evidence. */
  readonly build?: BuildOutcome;
  /**
   * NFR-M3 — what build, boot, install and launch actually cost, against the
   * ceiling they were measured under. Absent when the session stopped before
   * any of them ran (no mobile project, an unusable host), because an
   * all-zero report is a claim that they were instant rather than that they
   * never happened.
   */
  readonly bringUp?: BringUpReport;
  /**
   * Where the binary came from, and the sentence that has to appear beside
   * every mobile score this run produces. Absent when nothing was installed.
   */
  readonly artifact?: PreparedArtifact;
  /**
   * SC-M02-b — a build that failed is a *finding*, not a silent skip.
   *
   * A skipped capability is invisible, and a run that quietly drops the mobile
   * surface reports a clean number over an unmeasured product. So the failure
   * is reported as a documentation/bring-up defect (D4) with the build's own
   * output behind it, and the capabilities stay in the map, blocked per ADR
   * 0040 and counted as the coverage gap they are.
   *
   * Empty when the failure was this runner's rather than the repository's:
   * `classifyBuildFailure` decides, and a finding that says "your app does not
   * build" when the truth is "our runner has the wrong JDK" is the platform
   * reporting its own gap as the customer's defect.
   */
  readonly findings: readonly Finding[];
  close(): Promise<TeardownReport[]>;
}

/**
 * SC-M02-b — turns a failed build into a D4 bring-up finding with the build's
 * own output as evidence.
 *
 * Only when the failure belongs to the repository. A host-toolchain failure
 * produces no finding at all, because there is nothing the reader can fix and
 * a finding against their app would be wrong: the note and the blocked
 * capabilities already say the platform could not reach the app, which is the
 * true statement.
 *
 * `documentation` is D4 in the schema's vocabulary. It is the right dimension
 * because what a failed bring-up measures is whether the repository can be
 * built by someone following what it says — which is doc sufficiency tested
 * empirically, exactly as PRD SM-1 describes it.
 */
function buildFailureFindings(
  config: MobileSessionConfig,
  target: MobileTarget,
  build: BuildOutcome,
): Finding[] {
  if (build.failure?.kind !== 'project') return [];
  const captured = config.recorder.record({
    kind: 'test_output',
    contentType: 'text/plain',
    summary: `${target.platform} build failure`,
    body: build.log,
    // Written by the runner from the step it ran, never by the model.
    call: { path: `build:${target.platform}` },
  });
  const failedStep = build.steps.find((step) => step.exitCode !== 0 && step.skipped === undefined);
  return [
    {
      capability_key: `mobile:${target.platform}:build`,
      dimension: 'documentation',
      severity: 'high',
      title: `The ${target.platform} app does not build from a clean checkout`,
      user_impact:
        'A developer following this repository cannot produce an installable build, so nothing about the app can be verified — by this platform or by a new contributor.',
      location: { kind: 'file', value: target.projectPath },
      expected_behavior: `\`${(failedStep?.argv ?? target.buildSteps.at(-1)?.argv ?? []).join(' ')}\` produces an installable artifact from a clean checkout with no manual steps.`,
      observed_behavior: build.reason ?? 'the build produced no installable artifact',
      evidence: [{ kind: 'test_output', ref: captured.evidence_id, caption: `${target.platform} build output` }],
      recommendation: {
        summary:
          'Make a clean checkout build without manual setup, or document the prerequisite the build needs in the repository README.',
        location: target.projectPath,
        target_behavior: 'a clean checkout builds an installable artifact with the documented command',
      },
      // Reproduced, not inferred: the runner ran the build and stored what it
      // printed. ADR 0025's distinction, applied here.
      source: 'reproduced',
      confidence: 'tested',
    },
  ];
}

/** How long an app may take to render its first interactive screen before that is a failure. */
export const LAUNCH_READY_TIMEOUT_MS = 60_000;

/** How often the screen is asked. Cheap, so a warm launch is not padded. */
export const LAUNCH_POLL_INTERVAL_MS = 1_500;

/**
 * The application id to launch, read off the device rather than inferred from
 * the repository.
 *
 * `./detect.ts` reads `applicationId` out of Gradle text and falls back to
 * `namespace` when that text is not a literal. Example is the case it names:
 * its `applicationId` is a ternary on a Gradle property, so detection infers
 * `io.example.app` while every published binary declares `io.example.app.direct`. The
 * inference then reaches `driver.launch`, which answers `io.example.app has no
 * launchable activity on this device` — a sentence a reader takes as a defect
 * in the app under test, on a run where the app installed perfectly well. Every
 * mobile capability is withheld, and the report points at the product for a
 * mistake this platform made about it.
 *
 * `detect.ts` has asserted since it was written that the id is "read back off
 * the installed package"; nothing did. This is where it happens.
 *
 * The package that appeared across the install is the truth. An in-place
 * upgrade adds none, so an inference the device confirms is kept, and one it
 * cannot confirm is reported rather than launched — a wrong id launched
 * silently is the failure this exists to prevent, so it must not be replaced by
 * a different id chosen silently.
 *
 * `declared` supersedes all of that when the host could read it. #339 measured
 * this device read failing three runs in five on a freshly booted emulator:
 * `pm list packages` does not always show a streamed install immediately, both
 * reads return the same set, and the run reports *"the device holds no new
 * package"* about an app that installed in four seconds. `./app-id.ts` reads
 * the id out of the APK instead, before the device is touched at all, and
 * carries the reason when it could not. The device reads below are the
 * fallback for a host with no `aapt2`, which is the behaviour that ran before
 * #339 and still runs.
 */
export async function resolveInstalledApplicationId(
  driver: DeviceDriver,
  inferred: string | undefined,
  heldBefore: readonly string[] | null,
  declared?: ApplicationIdReading,
): Promise<{ applicationId: string | undefined; notes: string[] }> {
  const fromBinary = declared?.applicationId ?? null;
  if (fromBinary !== null) {
    return {
      applicationId: fromBinary,
      notes:
        inferred === undefined || inferred === fromBinary
          ? []
          : [
              `the installed binary declares ${fromBinary}, not the ${inferred} this repository's Gradle text implies — ${fromBinary} is what was launched, and every mobile result here describes it`,
            ],
    };
  }

  const heldAfter = heldBefore === null ? null : await driver.installedApplicationIds();
  if (heldBefore === null || heldAfter === null) {
    return {
      applicationId: inferred,
      notes:
        inferred === undefined
          ? []
          : [
              `this device cannot be asked which packages it holds, so ${inferred} is what the repository implies and was never confirmed against the installed binary`,
            ],
    };
  }

  const appeared = heldAfter.filter((id) => !heldBefore.includes(id));
  const [onlyNew] = appeared;
  if (appeared.length === 1 && onlyNew !== undefined) {
    return {
      applicationId: onlyNew,
      notes:
        inferred === undefined || onlyNew === inferred
          ? []
          : [
              `the installed binary declares ${onlyNew}, not the ${inferred} this repository's Gradle text implies — ${onlyNew} is what was launched, and every mobile result here describes it`,
            ],
    };
  }

  // Nothing appeared and the inference is installed: an ordinary reinstall of
  // the same package over itself, which is the common case and not a warning.
  if (inferred !== undefined && heldAfter.includes(inferred)) return { applicationId: inferred, notes: [] };

  return {
    applicationId: undefined,
    notes: [
      appeared.length === 0
        ? 'the install reported success, yet the device holds no new package and not the one this project names, so there is no id to launch'
        : `the install added ${String(appeared.length)} packages (${appeared.join(', ')}), so which of them is the app under test is ambiguous and none was launched`,
    ],
  };
}

/**
 * Waits for the app to reach an interactive screen, reporting the last thing
 * it saw when it does not.
 *
 * The last reason matters: "the app is not what is on screen" and "the only
 * view is a splash screen" are different defects, and a timeout that reported
 * only "timed out" would lose the distinction a reader needs.
 */
async function pollLaunch(
  driver: DeviceDriver,
  applicationId: string,
  config: MobileSessionConfig,
): Promise<{ launchReached: boolean; reason: string }> {
  const deadline = Date.now() + (config.launchTimeoutMs ?? LAUNCH_READY_TIMEOUT_MS);
  const interval = config.launchPollIntervalMs ?? LAUNCH_POLL_INTERVAL_MS;
  const sleep = config.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let last = { launchReached: false, reason: 'the device was never asked what was on screen' };
  for (;;) {
    const tree = await driver.hierarchy();
    last = evaluateLaunch(tree.output, applicationId);
    if (last.launchReached) return last;
    if (Date.now() >= deadline) return last;
    await sleep(interval);
  }
}

/**
 * A runtime that never had a device to begin with — no app in the repository,
 * or a build that produced nothing. Distinct from a boot failure, and the
 * distinction is worth keeping: one says this platform cannot reach an app,
 * the other says this product's app could not be built.
 */
class StatedFailureRuntime implements MobileRuntime {
  constructor(private readonly reason: string) {}
  launchFailure(): string | null {
    return this.reason;
  }
}

function defaultProviderFor(target: MobileTarget, runId: string): DeviceProvider {
  return target.platform === 'android'
    ? new AndroidDeviceProvider({})
    : new IosDeviceProvider({ name: `tp-run-${runId}` });
}

/**
 * Brings up a mobile batch, or explains why it could not.
 *
 * Never throws. Every failure resolves to a session whose `runtime` reports a
 * launch failure and whose `tools` are empty, because that is exactly what
 * `../phases/testing.ts` needs in order to block the capabilities rather than
 * score them.
 */
export async function startMobileSession(config: MobileSessionConfig): Promise<MobileSession> {
  const clock = new BringUpClock({
    ...(config.bringUpCeilingMs === undefined ? {} : { ceilingMs: config.bringUpCeilingMs }),
    ...(config.now === undefined ? {} : { now: config.now }),
  });
  const session = await bringUpMobileSession(config, clock);
  if (!clock.measured) return session;
  // NFR-M3, and the standing rule underneath it: passing the ceiling changes
  // what the run *says*, never what it measures. The split below is what makes
  // that structural rather than a promise — `bringUpMobileSession` only ever
  // *writes* to the clock, so there is no branch inside the bring-up that a
  // slow build could take, and the notice is added to a session already built.
  return {
    ...session,
    notes: clock.ceilingReached ? [...session.notes, clock.overrunNotice()] : session.notes,
    bringUp: clock.report(),
  };
}

/**
 * The bring-up itself. Split from `startMobileSession` so that the ceiling is
 * physically unable to change the outcome: this function receives the clock
 * write-only, and every decision it makes is about whether the app was
 * reached, never about how long reaching it took.
 */
async function bringUpMobileSession(config: MobileSessionConfig, clock: BringUpClock): Promise<MobileSession> {
  const notes: string[] = [];
  const teardowns: (() => Promise<TeardownReport>)[] = [];
  const stated = (reason: string, findings: readonly Finding[] = []): MobileSession => ({
    runtime: new StatedFailureRuntime(reason),
    tools: [],
    notes: [...notes, reason],
    findings,
    async close() {
      const reports: TeardownReport[] = [];
      for (const teardown of teardowns) reports.push(await teardown());
      return reports;
    },
  });

  const detection = await detectMobileProject(config.repoSource);
  // No target carries two different claims, and this used to say them in one
  // sentence (#263). A detected stack with no target means the app is here and
  // its platform directory is generated rather than committed — a Capacitor or
  // Expo repository, the normal shape for both. Detection's own reason names
  // the stack, the missing directory and the command that would create it, so
  // it is returned *as* the failure rather than pushed as a note beside a
  // second sentence saying the same thing in weaker terms.
  if (detection.stack !== 'none' && detection.targets.length === 0) {
    return stated(
      detection.degraded?.reason ??
        `a ${detection.stack} project was detected but it declared no buildable target, so there was nothing to build, install or drive`,
    );
  }
  if (detection.degraded !== undefined) notes.push(`mobile detection degraded: ${detection.degraded.reason}`);
  if (detection.stack === 'none') {
    // The capability map named a mobile surface and the repository has no app.
    // That is a comprehension defect worth stating precisely, not a device
    // problem — and it is not a reason to score the capability either.
    return stated(
      'the capability map names a mobile surface but no mobile project was found in the repository, so there was nothing to build, install or drive',
    );
  }

  const target = detection.targets.find((candidate) => config.platforms.includes(candidate.platform));
  if (target === undefined) {
    return stated(
      `this repository ships ${detection.targets.map((candidate) => candidate.platform).join(' and ')} but the batch names ${config.platforms.join(' and ')}, so no matching app could be built`,
    );
  }
  notes.push(`detected a ${detection.stack} project; building the ${target.platform} target from ${target.projectPath}`);

  // iOS prerequisites fail expensively and late, unlike Android's. On the real
  // app this was built against, `npm ci` plus `pod install` took over five
  // minutes before `xcodebuild` was even reached — so discovering after all
  // that that the host has no simulator runtime costs the run its timebox and
  // reports whatever failed last instead of the prerequisite that was missing
  // the whole time.
  let iosHost: IosHostReport | null = null;
  if (target.platform === 'ios') {
    iosHost = await (config.probeIosHost ?? probeIosHost)();
    notes.push(...iosHost.checks.map((check) => `ios host: ${check.detail}`));
    if (!iosHost.usable) {
      // Blocked, not skipped: the capabilities stay and carry the platform's
      // own gap, phrased as the platform's.
      return stated(iosHost.blockedReason ?? 'this runner cannot build or simulate an iOS app');
    }
  }

  // Android's prerequisites are cheap to check, which is why this preflight
  // was once judged unnecessary — the build refuses in milliseconds without a
  // JDK. What that reasoning missed is that the cheapest failure is not the
  // decisive one: a JDK is installable, and a pod that cannot open /dev/kvm is
  // not, so a run that reports only the JDK sends its reader to change an
  // image for no gain. See `android-host.ts`.
  if (target.platform === 'android') {
    const androidHost = await (config.probeAndroidHost ?? probeAndroidHost)();
    notes.push(...androidHost.checks.map((check) => `android host: ${check.detail}`));
    if (!androidHost.usable) {
      return stated(androidHost.blockedReason ?? 'this runner cannot build an Android app and reach it on a device');
    }
  }

  // FR-M3: a supplied binary skips the build entirely rather than racing it.
  // Building *and* accepting one would leave two candidate artifacts and no
  // rule about which the score describes.
  if (config.suppliedArtifactPath !== undefined) {
    const prepared = await prepareArtifact({
      path: config.suppliedArtifactPath,
      platform: target.platform,
      origin: 'supplied',
    });
    if ('refused' in prepared) {
      return stated(`the supplied app artifact was refused: ${prepared.reason}`);
    }
    notes.push(...prepared.notes, prepared.provenanceNote);
    return bringUp(target, prepared, undefined);
  }

  const build = await clock.time('build', () =>
    buildMobileTarget({
      repoSource: config.repoSource,
      target,
      ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
    }),
  );
  teardowns.push(async () => {
    await disposeBuildWorkspace(build);
    return { clean: true };
  });

  if (!build.ok || build.artifactPath === undefined) {
    // Carries the classification so the caller's D4 finding says who the
    // problem belongs to. A build failure this platform caused must not be
    // reported as the customer's app failing to build.
    // Three kinds, three owners. `'budget'` is neither the runner's fault nor
    // the app's: the build was stopped at this platform's ceiling while it was
    // still working, so the honest fallback names nobody.
    const who =
      build.failure?.kind === 'host-toolchain'
        ? 'this runner'
        : build.failure?.kind === 'budget'
          ? 'neither, because the build was stopped rather than failed'
          : 'the app';
    return {
      ...stated(
        `the ${target.platform} app could not be built, so it was never installed on a device (${build.reason ?? 'no reason recorded'}) — ${build.failure?.explain ?? `the failure is attributed to ${who}`}`,
        buildFailureFindings(config, target, build),
      ),
      build,
    };
  }
  notes.push(`built ${build.artifactPath}`);

  return bringUp(
    target,
    {
      installPath: build.artifactPath,
      origin: 'built',
      platform: target.platform,
      provenanceNote: BUILT_PROVENANCE,
      notes: [],
    },
    build,
  );

  async function bringUp(
    target: MobileTarget,
    artifact: PreparedArtifact,
    build: BuildOutcome | undefined,
  ): Promise<MobileSession> {
    const provider = config.providerFor?.(target) ?? defaultProviderFor(target, config.runId);
    const runtime = new DeviceBackedMobileRuntime(provider);
    teardowns.push(() => runtime.close());

    const session = await clock.time('boot', () => runtime.ensureDevice());
    if (session === null) {
      return {
        runtime,
        tools: [],
        // No finding: a device that would not boot is this runner's problem,
        // not the repository's, and the blocked capabilities already say so.
        findings: [],
        notes: [...notes, runtime.launchFailure() ?? 'no device was reached'],
        ...(build === undefined ? {} : { build }),
          async close() {
          const reports: TeardownReport[] = [];
          for (const teardown of teardowns) reports.push(await teardown());
          return reports;
        },
      };
    }
    notes.push(session.describe);

    const driver =
      config.driverFor?.(target, provider) ??
      (target.platform === 'android'
        ? new AndroidDeviceDriver({ session })
        : new IosDeviceDriver({
          session,
          // From the preflight rather than from configuration: whether the app
          // can be driven is a fact about this host, and asking it once is
          // what keeps the answer and the report consistent.
          maestroAvailable: config.maestroAvailable ?? iosHost?.maestroAvailable ?? false,
        }));

    const close = async (): Promise<TeardownReport[]> => {
      const reports: TeardownReport[] = [];
      for (const teardown of teardowns) reports.push(await teardown());
      return reports;
    };

    // Before the device is touched at all. Two things depend on knowing the id
    // this early: the uninstall below, which until #339 targeted the *inferred*
    // id and so removed nothing on exactly the runs where the inference was
    // wrong, and the resolve after the install, whose device read races a
    // streamed install. iOS is not read: its bundle id would come out of a
    // plist rather than an APK manifest, and adding a path this host cannot
    // verify is how #339 happened in the first place — #253 owns it.
    const declared: ApplicationIdReading =
      target.platform === 'android'
        ? await (config.readApplicationId ?? readApplicationIdFromApk)(artifact.installPath)
        : { applicationId: null, detail: 'an iOS bundle is not read for its id yet (#253), so the project\'s inference stands' };
    if (target.platform === 'android' && declared.applicationId === null) notes.push(declared.detail);

    // Before the install, never after: the device is shared host state that
    // outlives a run, and a previous session's build of the same package both
    // blocks the install outright (a different debug keystore is a signature
    // mismatch) and — if it did install — would bring its own database and its
    // own logged-in session with it.
    const applicationIdForClean = declared.applicationId ?? target.applicationId;
    if (applicationIdForClean !== undefined) {
      const removed = await driver.uninstall(applicationIdForClean);
      // `Success`, and not "the command said anything at all". `adb uninstall`
      // is loud about the ordinary case: an absent package answers
      // `Failure [DELETE_FAILED_INTERNAL_ERROR]`, which is non-empty output and
      // was reported to the reader as "removed a previous install" — a state
      // change that never happened, on the first run that ever installed
      // anything. A note that cannot be trusted about the device it just
      // touched is worse than no note.
      if (/^Success/im.test(removed.output)) notes.push(`removed a previous install of ${applicationIdForClean}`);
    }

    // Only when the binary did not answer. This is the read #339 found racing
    // the install, and a host that already knows the id has no use for it —
    // asking anyway would spend a device round-trip to produce a set nothing
    // consults. Read between the uninstall and the install when it is needed,
    // so the package that appears is the one this artifact brought and not one
    // the clean-up just removed.
    const heldBeforeInstall = declared.applicationId === null ? await driver.installedApplicationIds() : null;

    const installed = await clock.time('install', () => driver.install(artifact.installPath));
    if (!installed.ok) {
      runtime.recordLaunchFailure(installed.toolError ?? 'the app could not be installed on the device');
      return { runtime, tools: [], findings: [], notes: [...notes, installed.toolError ?? 'install failed'], build, close };
    }

    const resolved = await resolveInstalledApplicationId(driver, target.applicationId, heldBeforeInstall, declared);
    notes.push(...resolved.notes);
    const applicationId = resolved.applicationId;
    if (applicationId === undefined) {
      // Rare, and worth stating rather than guessing: a Gradle flavour can
      // compute the id, and launching the wrong package would report on a
      // different app. `resolved.notes` carries which of the two ran out —
      // the project's text or the device's answer.
      runtime.recordLaunchFailure(
        'the app was installed but its application id could not be determined from the project or read back off the device, so it could not be launched by name',
      );
      return { runtime, tools: [], findings: [], notes, ...(build === undefined ? {} : { build }), close };
    }

    // Launch and the readiness poll are one stage, not two. ADR 0042 measured
    // `am start` returning at 12 s and said in the same breath that readiness
    // polling sits inside the session total and is "the floor on
    // time-to-first-interaction, not the figure". Timing only the call would
    // put that same floor in the report under a name that reads like the
    // figure.
    const launched = await clock.time('launch', () => driver.launch(applicationId));
    if (!launched.ok) {
      runtime.recordLaunchFailure(launched.toolError ?? `${applicationId} could not be launched`);
      return { runtime, tools: [], findings: [], notes: [...notes, launched.toolError ?? 'launch failed'], build, close };
    }

    // SC-M05-a: a launched process is not a launched app. A splash screen, a dev
    // client and a crash-restart loop all satisfy "the process is running", and
    // all three would let a run report on an interface it never saw.
    //
    // Polled rather than sampled, for the same reason boot readiness is
    // (SC-M04-c): an app that is still inflating its first screen is not a
    // failed launch, and a single sample taken a moment too early declares one.
    // A fixed sleep long enough for a cold React Native start would be wasted on
    // every warm one.
    const readiness = await clock.time('launch', () => pollLaunch(driver, applicationId, config));
    if (!readiness.launchReached) {
      runtime.recordLaunchFailure(`${applicationId} started but never reached an interactive screen: ${readiness.reason}`);
      return { runtime, tools: [], findings: [], notes: [...notes, readiness.reason], build, close };
    }
    notes.push(`${applicationId} reached an interactive screen — ${readiness.reason}`);

    const interaction = driver.interactionFailure();
    if (interaction !== null) notes.push(`interaction unavailable: ${interaction}`);

    const tools =
      createDeviceTools({
        driver,
        recorder: config.recorder,
        applicationId,
        ...(config.nonDestructiveOnly === undefined ? {} : { nonDestructiveOnly: config.nonDestructiveOnly }),
      }) ?? [];

    return { runtime, tools, findings: [], notes, artifact, ...(build === undefined ? {} : { build }), close };
  }
}