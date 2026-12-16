import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { RepoSource } from '../repo/types.js';
import type { Sandbox, SandboxExecOptions, SandboxExecResult } from '../sandbox/types.js';
import { resolveInstalledApplicationId, startMobileSession } from './session.js';
import type { AndroidHostReport } from './android-host.js';
import type { DeviceProvider, DeviceSession } from './device.js';
import type { DeviceActionResult, DeviceDriver } from './driver.js';
import type { ApplicationIdReading } from './app-id.js';

const INTERACTIVE =
  '<hierarchy><node package="com.example.fixture" text="Sign in" clickable="true" bounds="[0,0][100,50]"/></hierarchy>';

const deviceSession: DeviceSession = {
  platform: 'android',
  serial: 'emulator-5560',
  describe: 'Android emulator fixture on console port 5560',
  env: {},
};

/**
 * What a host with no `aapt2` reads out of an APK, which is nothing.
 *
 * Injected into every session below rather than left to the default, for the
 * reason `usableAndroidHost` is: the real read shells out to an `aapt2` from
 * the Android SDK, so a suite that used it would take one path on a
 * workstation with Android Studio and another on a CI host without one. This
 * is also the pre-#339 behaviour, so every test that does not say otherwise is
 * still asserting the device read.
 */
const NO_AAPT2: ApplicationIdReading = {
  applicationId: null,
  detail: 'this runner has no Android SDK on any known path and no aapt2 on PATH, so the application id cannot be read from the binary',
};

/** A repo on disk with a buildable-looking Android project. */
async function repoWithApp(files: Record<string, string>): Promise<RepoSource> {
  const root = await mkdtemp(join(tmpdir(), 'mobile-session-'));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), contents);
  }
  return {
    kind: 'local-path',
    rootPath: root,
    prepare: () => Promise.resolve(),
    listFiles: () => Promise.resolve(Object.keys(files)),
    readFile: (relPath: string) => readFile(join(root, relPath), 'utf8'),
    writeFile: () => Promise.reject(new Error('read only')),
    dispose: () => Promise.resolve(),
  } as unknown as RepoSource;
}

const ANDROID_APP = {
  'android/settings.gradle': "include ':app'\n",
  'android/app/build.gradle': 'android { namespace "com.example.fixture" }\n',
};

/** A sandbox whose "build" writes an APK where the plan says one will be. */
function buildingSandbox(succeed = true): Sandbox {
  return {
    kind: 'fixture',
    isolation: 'none — a test double',
    async exec(argv: readonly string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
      if (!succeed) {
        return { stdout: '', stderr: 'FAILURE: compile error', combined: 'FAILURE: compile error', exitCode: 1, timedOut: false };
      }
      const out = join(options.cwd, 'app/build/outputs/apk/debug');
      await mkdir(out, { recursive: true });
      await writeFile(join(out, 'app-debug.apk'), 'apk');
      void argv;
      return { stdout: '', stderr: '', combined: '', exitCode: 0, timedOut: false };
    },
    destroy: () => Promise.resolve(),
  };
}

function stubDriver(overrides: Partial<DeviceDriver> = {}): DeviceDriver {
  const ok = (): Promise<DeviceActionResult> => Promise.resolve({ ok: true, output: '' });
  return {
    session: deviceSession,
    interactionFailure: () => null,
    uninstall: ok,
    install: ok,
    // The fixture repository's `namespace`, so the read-back confirms what
    // detection inferred — the ordinary case, where nothing new appears
    // because the install replaced the same package over itself.
    installedApplicationIds: () => Promise.resolve(['com.example.fixture']),
    launch: ok,
    hierarchy: () => Promise.resolve({ ok: true, output: INTERACTIVE }),
    screenshot: () => Promise.resolve({ png: Buffer.from([0x89, 0x50]), truncated: false }),
    tap: ok,
    swipe: ok,
    typeText: ok,
    pressBack: ok,
    deviceLog: () => Promise.resolve(''),
    stop: ok,
    ...overrides,
  };
}

function bootingProvider(): DeviceProvider {
  return {
    platform: 'android',
    acquire: () => Promise.resolve(deviceSession),
    teardown: () => Promise.resolve({ clean: true }),
  };
}

/**
 * A host that has everything Android needs.
 *
 * Injected into every Android session below rather than left to the default,
 * for the reason `buildingSandbox` and `bootingProvider` are: the real probe
 * shells out to `adb`, `emulator` and `/dev/kvm`, so a test that used it would
 * pass on a workstation with Android Studio and fail on a CI host without one
 * — a suite whose result depends on which machine ran it.
 */
function usableAndroidHost(): AndroidHostReport {
  return {
    usable: true,
    checks: [{ name: 'device', ok: true, detail: 'a device can be reached' }],
    blockedReason: null,
  };
}

async function start(options: {
  files?: Record<string, string>;
  sandbox?: Sandbox;
  provider?: DeviceProvider;
  driver?: DeviceDriver;
  platforms?: ('android' | 'ios')[];
  androidHost?: AndroidHostReport;
  bringUpCeilingMs?: number;
  now?: () => number;
  readApplicationId?: (apkPath: string) => Promise<ApplicationIdReading>;
} = {}) {
  const repo = await repoWithApp(options.files ?? ANDROID_APP);
  const recorder = new EvidenceRecorder([]);
  const session = await startMobileSession({
    repoSource: repo,
    recorder,
    platforms: options.platforms ?? ['android'],
    runId: 'test',
    // The launch wait is polled, so a test asserting a failed launch would
    // otherwise sit through the real one-minute deadline.
    launchTimeoutMs: 20,
    launchPollIntervalMs: 1,
    sleep: () => Promise.resolve(),
    sandbox: options.sandbox ?? buildingSandbox(),
    providerFor: () => options.provider ?? bootingProvider(),
    driverFor: () => options.driver ?? stubDriver(),
    probeAndroidHost: () => Promise.resolve(options.androidHost ?? usableAndroidHost()),
    readApplicationId: options.readApplicationId ?? (() => Promise.resolve(NO_AAPT2)),
    ...(options.bringUpCeilingMs === undefined ? {} : { bringUpCeilingMs: options.bringUpCeilingMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { session, recorder };
}

describe('startMobileSession — the happy path is the only one that yields tools', () => {
  it('detects, builds, boots, installs, launches, and hands over the device tools', async () => {
    const { session } = await start();

    expect(session.runtime.launchFailure()).toBeNull();
    expect(session.tools.map((tool) => tool.name)).toContain('device_tap');
    expect(session.notes.join(' ')).toContain('reached an interactive screen');
    await session.close();
  });

  it('removes a previous install before installing this run\'s build', async () => {
    // The first live run of this pipeline failed here, on
    // INSTALL_FAILED_UPDATE_INCOMPATIBLE: a previous QA session had left a
    // build signed with a different debug keystore on the emulator.
    const uninstall = vi.fn(() => Promise.resolve({ ok: true, output: 'Success' }));
    const order: string[] = [];
    const driver = stubDriver({
      uninstall: () => {
        order.push('uninstall');
        return uninstall();
      },
      install: () => {
        order.push('install');
        return Promise.resolve({ ok: true, output: '' });
      },
    });

    const { session } = await start({ driver });

    expect(order).toEqual(['uninstall', 'install']);
    await session.close();
  });

  it('only claims a previous install was removed when one actually was', async () => {
    // Measured on the first run that ever installed an app: `adb uninstall` on
    // an absent package answers `Failure [DELETE_FAILED_INTERNAL_ERROR]`, and a
    // note gated on "the output was non-empty" told the reader a package had
    // been removed from a device that had never held it.
    const absent = await start({
      driver: stubDriver({
        uninstall: () => Promise.resolve({ ok: true, output: 'Failure [DELETE_FAILED_INTERNAL_ERROR]\n' }),
      }),
    });
    expect(absent.session.notes.some((note) => note.includes('removed a previous install'))).toBe(false);
    await absent.session.close();

    const present = await start({
      driver: stubDriver({ uninstall: () => Promise.resolve({ ok: true, output: 'Success\n' }) }),
    });
    expect(present.session.notes.some((note) => note.includes('removed a previous install'))).toBe(true);
    await present.session.close();
  });
});

describe('startMobileSession — SC-M04-f: every failure is stated, and none falls back to source-reading', () => {
  it('blocks when the map names a mobile surface and the repo has no app', async () => {
    const { session } = await start({ files: { 'src/main.ts': 'export const a = 1;\n' } });

    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('no mobile project was found');
    // Not "there is nothing to test" — the capabilities stay in the map and
    // are blocked, which is the coverage gap being reported rather than hidden.
    expect(session.runtime.launchFailure()).toContain('nothing to build, install or drive');
  });

  // #263. The same `targets: []`, two different claims. A Capacitor repo
  // generates `android/` with `npx cap add android` and the templates
  // gitignore it, so "no mobile project was found" is false about the most
  // common way the stack is stored — and it is the sentence a customer reads
  // when their app is skipped.
  it('does not call a Capacitor repo with a generated platform directory an app-less one', async () => {
    const { session } = await start({
      files: {
        'package.json': '{"name":"cap","dependencies":{"@capacitor/core":"6.0.0"}}\n',
        'capacitor.config.ts': "export default { appId: 'com.example.cap' };\n",
      },
    });

    const failure = session.runtime.launchFailure() ?? '';
    expect(session.tools).toEqual([]);
    expect(failure).not.toContain('no mobile project was found');
    expect(failure).toContain('Capacitor project was detected');
    expect(failure).toContain('npx cap add android');
  });

  // The detection note and the failure are one sentence on this path, not the
  // same sentence twice — the rule the pipeline's measured-nothing note
  // follows for the same reason.
  it('states the reason once rather than beside a weaker restatement of it', async () => {
    const { session } = await start({
      files: {
        'package.json': '{"name":"cap","dependencies":{"@capacitor/core":"6.0.0"}}\n',
        'capacitor.config.ts': "export default { appId: 'com.example.cap' };\n",
      },
    });

    const carrying = session.notes.filter((note) => note.includes('platform directory is committed'));
    expect(carrying).toHaveLength(1);
    expect(session.notes.some((note) => note.startsWith('mobile detection degraded:'))).toBe(false);
  });

  it('blocks with the build output behind it when the build fails', async () => {
    const { session } = await start({ sandbox: buildingSandbox(false) });

    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('could not be built');
    expect(session.build?.ok).toBe(false);
    // The log is what a D4 bring-up finding rests on.
    expect(session.build?.log).toContain('compile error');
  });

  it('emits a D4 bring-up finding with the build output as evidence (SC-M02-b)', async () => {
    // A skipped capability is invisible, and a run that quietly drops the
    // mobile surface reports a clean number over an unmeasured product.
    const recorder = new EvidenceRecorder([]);
    const repo = await repoWithApp(ANDROID_APP);
    const session = await startMobileSession({
      repoSource: repo,
      recorder,
      platforms: ['android'],
      runId: 'test',
      launchTimeoutMs: 20,
      launchPollIntervalMs: 1,
      sleep: () => Promise.resolve(),
      sandbox: buildingSandbox(false),
      providerFor: () => bootingProvider(),
      driverFor: () => stubDriver(),
      probeAndroidHost: () => Promise.resolve(usableAndroidHost()),
    });

    expect(session.findings).toHaveLength(1);
    const [finding] = session.findings;
    // `documentation` is D4: what a failed bring-up measures is whether the
    // repository can be built by someone following what it says.
    expect(finding?.dimension).toBe('documentation');
    expect(finding?.evidence.length).toBeGreaterThanOrEqual(1);
    // The ref resolves — a citable ref that names nothing is a dead badge.
    const ref = finding?.evidence[0]?.ref ?? '';
    expect(recorder.all().some((item) => item.evidence_id === ref)).toBe(true);
    // Reproduced, not inferred: the runner ran the build and stored what it
    // printed (ADR 0025).
    expect(finding?.source).toBe('reproduced');
    expect(finding?.confidence).toBe('tested');
    await session.close();
  });

  it('emits no finding when the build failure was this runner\'s, not the repository\'s', async () => {
    // A finding that says "your app does not build" when the truth is "our
    // runner has the wrong JDK" is the platform reporting its own gap as the
    // customer's defect.
    const hostFailure: Sandbox = {
      kind: 'fixture',
      isolation: 'none',
      exec: () =>
        Promise.resolve({
          stdout: '',
          stderr: 'Execution failed for JdkImageTransform: core-for-system-modules.jar',
          combined: 'Execution failed for JdkImageTransform: core-for-system-modules.jar',
          exitCode: 1,
          timedOut: false,
        }),
      destroy: () => Promise.resolve(),
    };

    const { session } = await start({ sandbox: hostFailure });

    expect(session.findings).toEqual([]);
    // The blocked capabilities and the note already say the platform could not
    // reach the app, which is the true statement.
    expect(session.runtime.launchFailure()).toContain('not a defect in the app');
    await session.close();
  });

  it('says who a build failure belongs to, so a host problem is not reported as the app\'s', async () => {
    const hostFailure: Sandbox = {
      kind: 'fixture',
      isolation: 'none',
      exec: () =>
        Promise.resolve({
          stdout: '',
          stderr: 'Execution failed for JdkImageTransform: core-for-system-modules.jar',
          combined: 'Execution failed for JdkImageTransform: core-for-system-modules.jar',
          exitCode: 1,
          timedOut: false,
        }),
      destroy: () => Promise.resolve(),
    };

    const { session } = await start({ sandbox: hostFailure });

    expect(session.build?.failure?.kind).toBe('host-toolchain');
    expect(session.runtime.launchFailure()).toContain('not a defect in the app');
  });

  it('blocks when the device never boots', async () => {
    const { session } = await start({
      provider: {
        platform: 'android',
        acquire: () => Promise.reject(new Error('no AVD on this host')),
        teardown: () => Promise.resolve({ clean: true }),
      },
    });

    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('no AVD on this host');
  });

  it('blocks when the app installs but never reaches an interactive screen', async () => {
    // SC-M05-a at the session level: a launched process is not a launched app.
    const driver = stubDriver({
      hierarchy: () =>
        Promise.resolve({
          ok: true,
          output: '<hierarchy><node package="com.example.fixture" resource-id="com.example.fixture:id/splash"/></hierarchy>',
        }),
    });

    const { session } = await start({ driver });

    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('never reached an interactive screen');
  });

  it('blocks when the install itself fails', async () => {
    const driver = stubDriver({
      install: () => Promise.resolve({ ok: false, output: '', toolError: 'INSTALL_FAILED_INSUFFICIENT_STORAGE' }),
    });

    const { session } = await start({ driver });

    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('INSTALL_FAILED_INSUFFICIENT_STORAGE');
  });

  it('blocks when the batch names a platform the repository does not ship', async () => {
    const { session } = await start({ platforms: ['ios'] });
    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('no matching app could be built');
  });

  it('never returns tools alongside a launch failure', async () => {
    // The invariant every case above is an instance of: tools and a failure are
    // mutually exclusive, because a tool offered against a device that was
    // never reached is how a run narrates instead of testing.
    for (const failing of [
      start({ sandbox: buildingSandbox(false) }),
      start({ files: { 'src/main.ts': '' } }),
      start({ platforms: ['ios'] }),
    ]) {
      const { session } = await failing;
      expect(session.runtime.launchFailure()).not.toBeNull();
      expect(session.tools).toEqual([]);
    }
  });
});

describe('startMobileSession — FR-M3: a supplied artifact is used instead of a build, and labelled', () => {
  it('skips the build entirely and marks the run as describing a supplied binary', async () => {
    // Building *and* accepting one would leave two candidate artifacts and no
    // rule about which the score describes.
    const sandbox = buildingSandbox();
    const calls: string[][] = [];
    const watching: Sandbox = {
      kind: 'watching',
      isolation: 'none',
      exec: (argv, options) => {
        calls.push([...argv]);
        return sandbox.exec(argv, options);
      },
      destroy: () => Promise.resolve(),
    };
    const repo = await repoWithApp(ANDROID_APP);
    const session = await startMobileSession({
      repoSource: repo,
      recorder: new EvidenceRecorder([]),
      platforms: ['android'],
      runId: 'test',
      sandbox: watching,
      suppliedArtifactPath: '/tmp/does-not-exist.apk',
      providerFor: () => bootingProvider(),
      driverFor: () => stubDriver(),
      probeAndroidHost: () => Promise.resolve(usableAndroidHost()),
    });

    // Nothing was built.
    expect(calls).toEqual([]);
    expect(session.build).toBeUndefined();
    // And the refusal is stated rather than silently falling back to a build,
    // which would report a score against a binary nobody asked for.
    expect(session.runtime.launchFailure()).toContain('supplied app artifact was refused');
    await session.close();
  });
});

describe('startMobileSession — #253: iOS asks the host before it spends five minutes finding out', () => {
  const IOS_APP = {
    'ios/App.xcworkspace/contents.xcworkspacedata': '<Workspace/>\n',
    'ios/App.xcodeproj/project.pbxproj': 'PRODUCT_BUNDLE_IDENTIFIER = com.example.fixture;\n',
  };

  async function startIos(host: Partial<Parameters<typeof startMobileSession>[0]> & { usable: boolean; maestro?: boolean }) {
    const repo = await repoWithApp(IOS_APP);
    return startMobileSession({
      repoSource: repo,
      recorder: new EvidenceRecorder([]),
      platforms: ['ios'],
      runId: 'test',
      launchTimeoutMs: 20,
      launchPollIntervalMs: 1,
      sleep: () => Promise.resolve(),
      sandbox: buildingSandbox(),
      providerFor: () => bootingProvider(),
      driverFor: () => stubDriver(),
      probeIosHost: () =>
        Promise.resolve({
          usable: host.usable,
          checks: [{ name: 'xcode', ok: host.usable, detail: host.usable ? 'full Xcode selected' : 'no Xcode is selected on this runner' }],
          blockedReason: host.usable ? null : 'this runner cannot build or simulate an iOS app: no Xcode is selected on this runner',
          maestroAvailable: host.maestro ?? true,
        }),
    });
  }

  it('blocks before the build when the host cannot build for iOS', async () => {
    // On the real app, `npm ci` plus `pod install` took over five minutes
    // before xcodebuild was reached. Discovering the missing prerequisite
    // afterwards costs the run its timebox and reports whatever failed last
    // instead of what was missing all along.
    const session = await startIos({ usable: false });

    expect(session.tools).toEqual([]);
    expect(session.build).toBeUndefined();
    // Phrased as the platform's gap, not as a fact about the app.
    expect(session.runtime.launchFailure()).toContain('this runner cannot build or simulate an iOS app');
    await session.close();
  });

  it('records every prerequisite it checked, present or missing', async () => {
    const session = await startIos({ usable: true });
    expect(session.notes.some((note) => note.startsWith('ios host:'))).toBe(true);
    await session.close();
  });

  it('asks the Android host, and never the iOS one, for an Android target', async () => {
    // This test used to assert that Android got no preflight at all, on the
    // reasoning that its prerequisites fail cheaply. They do. What that missed
    // is that the cheapest failure is not the decisive one — see
    // `android-host.ts` — so the probe now runs, and only the iOS one stays
    // off the Android path.
    let iosProbed = false;
    let androidProbed = false;
    const repo = await repoWithApp(ANDROID_APP);
    const session = await startMobileSession({
      repoSource: repo,
      recorder: new EvidenceRecorder([]),
      platforms: ['android'],
      runId: 'test',
      launchTimeoutMs: 20,
      launchPollIntervalMs: 1,
      sleep: () => Promise.resolve(),
      sandbox: buildingSandbox(),
      providerFor: () => bootingProvider(),
      driverFor: () => stubDriver(),
      probeIosHost: () => {
        iosProbed = true;
        return Promise.resolve({ usable: true, checks: [], blockedReason: null, maestroAvailable: true });
      },
      probeAndroidHost: () => {
        androidProbed = true;
        return Promise.resolve(usableAndroidHost());
      },
    });

    expect(iosProbed).toBe(false);
    expect(androidProbed).toBe(true);
    await session.close();
  });

  it('blocks an Android run on the prerequisite that cannot be packaged, before it spends a build', async () => {
    // The whole point of the change. Run 191d9f05 reported only "no usable
    // JDK", which is installable — and a reader who installs one gets a
    // twenty-minute Gradle build and the same block, because a pod cannot open
    // /dev/kvm at all.
    const sandbox = buildingSandbox();
    const built: string[][] = [];
    const watching: Sandbox = {
      kind: 'watching',
      isolation: 'none',
      exec: (argv, options) => {
        built.push([...argv]);
        return sandbox.exec(argv, options);
      },
      destroy: () => Promise.resolve(),
    };
    const repo = await repoWithApp(ANDROID_APP);
    const session = await startMobileSession({
      repoSource: repo,
      recorder: new EvidenceRecorder([]),
      platforms: ['android'],
      runId: 'test',
      sandbox: watching,
      providerFor: () => bootingProvider(),
      driverFor: () => stubDriver(),
      probeAndroidHost: () =>
        Promise.resolve({
          usable: false,
          checks: [],
          blockedReason: 'this runner cannot build an Android app and reach it on a device: the device cgroup refuses /dev/kvm',
        }),
    });

    expect(session.tools).toEqual([]);
    expect(session.runtime.launchFailure()).toContain('/dev/kvm');
    // Nothing was built: the refusal came before Gradle, which is the cost
    // this preflight exists to avoid paying twice.
    expect(built).toEqual([]);
    await session.close();
  });
});

describe('startMobileSession — teardown', () => {
  it('tears down the device and removes the build workspace', async () => {
    const teardown = vi.fn(() => Promise.resolve({ clean: true }));
    const { session } = await start({
      provider: { platform: 'android', acquire: () => Promise.resolve(deviceSession), teardown },
    });

    const reports = await session.close();

    expect(teardown).toHaveBeenCalledTimes(1);
    expect(reports.every((report) => report.clean)).toBe(true);
  });

  it('reports a leftover rather than swallowing it', async () => {
    const { session } = await start({
      provider: {
        platform: 'android',
        acquire: () => Promise.resolve(deviceSession),
        teardown: () => Promise.resolve({ clean: false, leftover: 'emulator-5560 is still running' }),
      },
    });

    const reports = await session.close();

    expect(reports.some((report) => report.leftover?.includes('emulator-5560'))).toBe(true);
  });

  it('tears down even when the run never got past the build', async () => {
    const { session } = await start({ sandbox: buildingSandbox(false) });
    await expect(session.close()).resolves.toBeInstanceOf(Array);
  });
});

describe('startMobileSession — NFR-M3\'s bring-up ceiling is measured and never enforced', () => {
  /** A clock that jumps a fixed amount every time it is read, so each stage costs something without the test waiting for it. */
  function clockAdvancingBy(stepMs: number): () => number {
    let t = 0;
    return () => {
      t += stepMs;
      return t;
    };
  }

  it('measures each bring-up stage against the stated ceiling', async () => {
    const { session } = await start({ now: clockAdvancingBy(1_000) });

    // Every stage the happy path runs is present, and the build is there
    // because this session built rather than being handed a binary.
    expect(session.bringUp?.stages.build).toBeGreaterThan(0);
    expect(session.bringUp?.stages.boot).toBeGreaterThan(0);
    expect(session.bringUp?.stages.install).toBeGreaterThan(0);
    expect(session.bringUp?.stages.launch).toBeGreaterThan(0);
    expect(session.bringUp?.elapsed_ms).toBeGreaterThan(0);
    expect(session.bringUp?.ceiling_reached).toBe(false);
    await session.close();
  });

  it('hands over the device tools anyway when the bring-up passes its ceiling', async () => {
    // SC-M09-a at the session boundary. The standing rule: a run that reaches
    // its ceiling finishes measuring. Nothing about a slow bring-up may cost a
    // capability the tools it would have been scored with.
    const { session } = await start({ bringUpCeilingMs: 1_000, now: clockAdvancingBy(10_000) });

    expect(session.runtime.launchFailure()).toBeNull();
    expect(session.tools.map((tool) => tool.name)).toContain('device_tap');
    expect(session.bringUp?.ceiling_reached).toBe(true);
    expect(session.bringUp?.overrun_ms).toBeGreaterThan(0);
    expect(session.bringUp?.enforcement).toBe('continue');
    await session.close();
  });

  it('says the ceiling was passed in the notes, with the measured excess', async () => {
    const { session } = await start({ bringUpCeilingMs: 1_000, now: clockAdvancingBy(10_000) });

    const notes = session.notes.join(' ');
    expect(notes).toContain('passing the stated');
    expect(notes).toContain('measured rather than reported as blocked');
    await session.close();
  });

  it('reports no bring-up at all for a session that never started one', async () => {
    // A repository with no mobile project stops at detection. An all-zero
    // report here would claim a build and a boot took no time, rather than
    // that neither happened.
    const { session } = await start({ files: { 'README.md': 'no app here' } });

    expect(session.bringUp).toBeUndefined();
    expect(session.runtime.launchFailure()).not.toBeNull();
    await session.close();
  });
});

/**
 * #275. Every case here is a real one: the Example case below is the run that
 * found this — a binary that installed cleanly and a launch that failed naming
 * a package the binary never contained.
 */
describe('resolveInstalledApplicationId', () => {
  const driverHolding = (...ids: string[]): DeviceDriver =>
    stubDriver({ installedApplicationIds: () => Promise.resolve(ids) });

  it('prefers the package the install actually added over the id inferred from Gradle text', async () => {
    // Example: `applicationId` is a ternary on a Gradle property, so detection
    // falls back to `namespace` and infers io.example.app, while the shipped binary
    // is the direct channel.
    const resolved = await resolveInstalledApplicationId(
      driverHolding('android', 'io.example.app.direct'),
      'io.example.app',
      ['android'],
    );

    expect(resolved.applicationId).toBe('io.example.app.direct');
    // Both ids in the note, because a reader has to be able to tell that the
    // thing measured is not the thing the repository named.
    expect(resolved.notes.join(' ')).toContain('io.example.app.direct');
    expect(resolved.notes.join(' ')).toContain('io.example.app this repository');
  });

  it('keeps an inference the device confirms, and says nothing about it', async () => {
    const resolved = await resolveInstalledApplicationId(driverHolding('com.example.fixture'), 'com.example.fixture', [
      'com.example.fixture',
    ]);

    expect(resolved.applicationId).toBe('com.example.fixture');
    expect(resolved.notes).toEqual([]);
  });

  it('names an id the install added when the project could not name one at all', async () => {
    const resolved = await resolveInstalledApplicationId(driverHolding('android', 'com.example.flavoured'), undefined, [
      'android',
    ]);

    // Before this, an unreadable `applicationId` ended the session with the app
    // installed and nothing launched.
    expect(resolved.applicationId).toBe('com.example.flavoured');
    expect(resolved.notes).toEqual([]);
  });

  it('reports an unconfirmed inference rather than presenting it as read from the device', async () => {
    const resolved = await resolveInstalledApplicationId(
      stubDriver({ installedApplicationIds: () => Promise.resolve(null) }),
      'com.example.fixture',
      null,
    );

    expect(resolved.applicationId).toBe('com.example.fixture');
    expect(resolved.notes.join(' ')).toContain('never confirmed');
  });

  it('launches nothing when the install added no package and the inference is absent', async () => {
    const resolved = await resolveInstalledApplicationId(driverHolding('android'), 'com.example.fixture', ['android']);

    // Silence would launch com.example.fixture and report on whatever answered.
    expect(resolved.applicationId).toBeUndefined();
    expect(resolved.notes.join(' ')).toContain('no id to launch');
  });

  it('launches nothing when the install added more than one package, and names them', async () => {
    const resolved = await resolveInstalledApplicationId(driverHolding('android', 'com.a', 'com.b'), undefined, [
      'android',
    ]);

    expect(resolved.applicationId).toBeUndefined();
    expect(resolved.notes.join(' ')).toContain('com.a, com.b');
  });
});

/**
 * #339. The device read above is right about what it measures and wrong about
 * when it can be measured: `pm list packages` does not always show a streamed
 * install immediately, so three runs in five reported "the device holds no new
 * package" about an app that had installed in four seconds. The binary is
 * asked instead, before the device is touched.
 */
describe('resolveInstalledApplicationId — the binary answers ahead of the device', () => {
  const declaring = (applicationId: string | null): ApplicationIdReading => ({
    applicationId,
    detail: applicationId === null ? 'no aapt2 on this runner' : `app.apk declares ${applicationId}`,
  });
  const driverHolding = (...ids: string[]): DeviceDriver =>
    stubDriver({ installedApplicationIds: () => Promise.resolve(ids) });

  it('never asks the device when the binary named the id', async () => {
    // Not an optimisation. The device read is the thing that races, so a
    // resolver that consulted it anyway would still be able to disagree with
    // the file it just read.
    const asked = vi.fn(() => Promise.resolve<readonly string[] | null>(['android']));

    const resolved = await resolveInstalledApplicationId(
      stubDriver({ installedApplicationIds: asked }),
      'io.example.app',
      ['android'],
      declaring('io.example.app.direct'),
    );

    expect(resolved.applicationId).toBe('io.example.app.direct');
    expect(asked).not.toHaveBeenCalled();
  });

  it('still names both ids when the binary disagrees with the repository', async () => {
    const resolved = await resolveInstalledApplicationId(
      stubDriver(),
      'io.example.app',
      null,
      declaring('io.example.app.direct'),
    );

    expect(resolved.notes.join(' ')).toContain('io.example.app.direct');
    expect(resolved.notes.join(' ')).toContain('io.example.app this repository');
  });

  it('says nothing when the binary confirms the repository', async () => {
    const resolved = await resolveInstalledApplicationId(stubDriver(), 'com.example.fixture', null, declaring('com.example.fixture'));

    expect(resolved.applicationId).toBe('com.example.fixture');
    expect(resolved.notes).toEqual([]);
  });

  it('resolves the run the device read would have failed', async () => {
    // The exact #339 shape: identical sets either side of the install, which
    // the device read alone reports as "the install reported success, yet the
    // device holds no new package".
    const raced = await resolveInstalledApplicationId(stubDriver({ installedApplicationIds: () => Promise.resolve(['android']) }), undefined, ['android']);
    expect(raced.applicationId).toBeUndefined();

    const read = await resolveInstalledApplicationId(
      stubDriver({ installedApplicationIds: () => Promise.resolve(['android']) }),
      undefined,
      ['android'],
      declaring('io.example.app.direct'),
    );
    expect(read.applicationId).toBe('io.example.app.direct');
  });

  it('falls back to the device read when the binary could not be read', async () => {
    const resolved = await resolveInstalledApplicationId(
      driverHolding('android', 'io.example.app.direct'),
      'io.example.app',
      ['android'],
      declaring(null),
    );

    expect(resolved.applicationId).toBe('io.example.app.direct');
  });
});

describe('startMobileSession — #339: the id is read from the binary before the device is touched', () => {
  const declaresExample = () =>
    Promise.resolve<ApplicationIdReading>({ applicationId: 'io.example.app.direct', detail: 'app-debug.apk declares io.example.app.direct' });

  it('uninstalls the id the binary declares, not the one the repository implies', async () => {
    // The second defect #339 carried. The clean-up ran against the *inferred*
    // id, so on exactly the runs where the inference was wrong it removed
    // nothing and left the previous session's install — with its database and
    // its logged-in session — on a device that is shared host state.
    const uninstalled: string[] = [];
    const driver = stubDriver({
      uninstall: (applicationId: string) => {
        uninstalled.push(applicationId);
        return Promise.resolve({ ok: true, output: 'Success' });
      },
    });

    const { session } = await start({ driver, readApplicationId: declaresExample });

    expect(uninstalled).toEqual(['io.example.app.direct']);
    await session.close();
  });

  it('launches the binary\'s id on a device whose package list never changes', async () => {
    // The live failure: `adb install` answered Success and `pm list packages`
    // returned the same set either side of it. Before #339 this ended the run
    // with "its application id could not be determined".
    const launched: string[] = [];
    const driver = stubDriver({
      installedApplicationIds: () => Promise.resolve(['android']),
      launch: (applicationId: string) => {
        launched.push(applicationId);
        return Promise.resolve({ ok: true, output: '' });
      },
      hierarchy: () =>
        Promise.resolve({ ok: true, output: '<hierarchy><node package="io.example.app.direct" text="Accept" clickable="true" bounds="[0,0][100,50]"/></hierarchy>' }),
    });

    const { session } = await start({ driver, readApplicationId: declaresExample });

    expect(session.runtime.launchFailure()).toBeNull();
    expect(launched).toEqual(['io.example.app.direct']);
    await session.close();
  });

  it('does not ask the device for its packages at all when the binary answered', async () => {
    const asked = vi.fn(() => Promise.resolve<readonly string[] | null>(['com.example.fixture']));

    const { session } = await start({
      driver: stubDriver({ installedApplicationIds: asked }),
      readApplicationId: declaresExample,
    });

    expect(asked).not.toHaveBeenCalled();
    await session.close();
  });

  it('says why it fell back to the device read when the host has no aapt2', async () => {
    // Silence here would leave a reader unable to tell a run that read the
    // binary from one that inferred and got lucky.
    const { session } = await start();

    expect(session.notes.join(' ')).toContain('cannot be read from the binary');
    await session.close();
  });

  it('reads the artifact that is about to be installed, and only it', async () => {
    const read: string[] = [];
    const { session } = await start({
      readApplicationId: (apkPath: string) => {
        read.push(apkPath);
        return declaresExample();
      },
    });

    expect(read).toHaveLength(1);
    expect(read[0]).toMatch(/app-debug\.apk$/);
    await session.close();
  });

  it('never reads an iOS bundle with aapt2', async () => {
    // An .app carries its id in a plist, not an APK manifest. Adding a path
    // this host cannot verify is how #339 happened; #253 owns the iOS half.
    //
    // Supplied rather than built, and that is load-bearing: an iOS build in
    // this fixture fails for want of a real Xcode, so a version of this test
    // that let it build would assert "never called" about a run that never
    // reached the install — a test that cannot fail.
    const read = vi.fn(() => declaresExample());
    const bundleDir = await mkdtemp(join(tmpdir(), 'mobile-ios-artifact-'));
    await mkdir(join(bundleDir, 'Fixture.app'), { recursive: true });
    const repo = await repoWithApp({
      'ios/App.xcworkspace/contents.xcworkspacedata': '<Workspace/>\n',
      'ios/App.xcodeproj/project.pbxproj': 'PRODUCT_BUNDLE_IDENTIFIER = com.example.fixture;\n',
    });

    const session = await startMobileSession({
      repoSource: repo,
      recorder: new EvidenceRecorder([]),
      platforms: ['ios'],
      runId: 'test',
      launchTimeoutMs: 20,
      launchPollIntervalMs: 1,
      sleep: () => Promise.resolve(),
      sandbox: buildingSandbox(),
      providerFor: () => bootingProvider(),
      driverFor: () => stubDriver(),
      suppliedArtifactPath: join(bundleDir, 'Fixture.app'),
      readApplicationId: read,
      probeIosHost: () =>
        Promise.resolve({
          usable: true,
          checks: [{ name: 'xcode', ok: true, detail: 'full Xcode selected' }],
          blockedReason: null,
          maestroAvailable: true,
        }),
    });

    // The install happened — otherwise "never called" would be true of a run
    // that stopped before it could have called anything.
    expect(session.runtime.launchFailure()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    await session.close();
  });
});
