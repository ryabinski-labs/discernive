/**
 * FR-M4 — one device per run, isolated from every other run on the host, torn
 * down to exactly what it created.
 *
 * Why isolation is the hard part, not booting
 * -------------------------------------------
 * Booting an emulator is one command. Booting one that cannot be addressed by
 * another run, cannot receive another run's commands, and cannot be destroyed
 * by another run's cleanup is the part that decides whether this is usable on
 * a shared runner at all — and the platform already runs several jobs behind
 * one self-hosted runner. Both toolchains default to exactly the wrong thing:
 * `adb` talks to "the only device" and falls over with two, `emulator`
 * defaults to console port 5554, and `simctl` offers a `booted` alias that
 * silently means *somebody's* simulator. Every one of those defaults is
 * refused here, and `device.test.ts` asserts the refusals rather than the
 * happy path, because the happy path is not where this breaks.
 *
 * The rules, and where they came from
 * -----------------------------------
 * These are not invented. They are the operational rules the QA runbook on
 * this host already follows by hand — port-pair selection from 5554 upward,
 * `ANDROID_SERIAL` pinned for the session, a uniquely named simulator
 * addressed only by the UDID `create` returned, teardown that never broadens
 * to `all`. Encoding them here is what makes them survive a run nobody is
 * watching.
 *
 * Polled, never slept
 * -------------------
 * Boot readiness is polled (SC-M04-c). A `sleep 60` is the reason a cold CI
 * emulator is both slow and flaky: it is too long for a warm boot and too
 * short for a cold one, so it wastes a minute on every run and still fails on
 * the runs where it matters. `sys.boot_completed` and `simctl bootstatus` are
 * both real readiness signals and both are cheap to ask repeatedly.
 *
 * No signing material, ever
 * -------------------------
 * Nothing here reads a keystore, a provisioning profile or an Apple key. A
 * debug APK is signed by the toolchain's own generated debug key and a
 * simulator `.app` is not signed at all, so there is no customer credential
 * this module could want. See `./detect.ts`'s `SIGNING_MATERIAL`.
 */
import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { buildChildEnv } from '../sandbox/child-env.js';
import type { MobilePlatform } from './detect.js';
import type { MobileRuntime } from './types.js';

/** Wall-clock ceiling for one device-control command. Booting is polled, so no single call needs longer. */
const DEVICE_COMMAND_TIMEOUT_MS = 120_000;

/** How often boot readiness is asked. Short enough that a warm boot is not padded, cheap enough to repeat. */
export const BOOT_POLL_INTERVAL_MS = 2_000;

/** How long a boot may take before it is a stated failure. Cold Android emulators on a loaded host are genuinely this slow. */
export const BOOT_TIMEOUT_MS = 300_000;

/**
 * The console ports scanned, low to high, in pairs.
 *
 * `emulator` takes an even console port and claims `port + 1` for ADB, so both
 * halves of the pair must be free or two runs end up sharing one ADB channel.
 * 5554–5584 is the range `adb` recognises as an emulator serial; past it a
 * device exists but `adb devices` will not name it `emulator-<port>`, which is
 * how every later command finds it.
 */
export const CONSOLE_PORT_RANGE = { first: 5554, last: 5584 } as const;

export interface DeviceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/**
 * Runs one device-control command. Injectable so no test spawns a real
 * emulator — `device.test.ts` records argv and asserts what was never issued,
 * which is most of what this module promises.
 */
export type DeviceCommandRunner = (
  argv: readonly string[],
  options: { readonly timeoutMs?: number; readonly env?: Readonly<Record<string, string | undefined>> },
) => Promise<DeviceCommandResult>;

/**
 * Toolchain locations a device command legitimately needs, resolved by the
 * runner from its own environment and passed as explicit overrides.
 *
 * Deliberately *not* added to `sandbox/child-env.ts`'s `CHILD_ENV_ALLOWLIST`.
 * That allowlist governs processes running repository-supplied code, and
 * widening it would hand every repo's `Bash` call and every `run_command`
 * invocation an Android SDK path it has no claim on. These are runner-owned
 * tools; the environment they need is named at this call site and nowhere
 * else. ADR 0037 / invariant 16 is about what a *repo* inherits, and this
 * keeps that boundary exactly where it was.
 */
export const TOOLCHAIN_ENV_NAMES: readonly string[] = [
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'ANDROID_AVD_HOME',
  'JAVA_HOME',
  'DEVELOPER_DIR',
];

/** Reads the toolchain locations out of the runner's own environment. Never a secret; never a `RUNNER_*` name. */
export function toolchainEnv(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of TOOLCHAIN_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined && value.length > 0) env[name] = value;
  }
  return env;
}

/** Real execution. `execFile` with an argv array, never a command string — nothing here is interpreted by a shell. */
export const defaultDeviceCommandRunner: DeviceCommandRunner = (argv, options) =>
  new Promise((resolve, reject) => {
    const [command, ...args] = argv;
    if (command === undefined) {
      reject(new Error('a device command needs at least an executable'));
      return;
    }
    execFile(
      command,
      args,
      {
        timeout: options.timeoutMs ?? DEVICE_COMMAND_TIMEOUT_MS,
        env: buildChildEnv({ ...toolchainEnv(), ...options.env }),
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`${command} is not installed on this host`));
          return;
        }
        // A non-zero exit is a *result*, the same call it is in
        // `../tools/cli-capture.ts`: `getprop sys.boot_completed` on a
        // half-booted device exits non-zero and that is the answer, not a
        // failure. Only a spawn failure rejects.
        const exitCode = error === null ? 0 : ((error as { code?: number }).code ?? 1);
        resolve({ stdout, stderr, exitCode: typeof exitCode === 'number' ? exitCode : 1 });
      },
    );
  });

/** True when a TCP port on the loopback interface already has a listener. Injectable for the same reason as the runner. */
export type PortProbe = (port: number) => Promise<boolean>;

export const defaultPortProbe: PortProbe = (port) =>
  new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    const settle = (inUse: boolean): void => {
      socket.destroy();
      resolve(inUse);
    };
    socket.once('connect', () => { settle(true); });
    socket.once('error', () => { settle(false); });
    socket.setTimeout(1_000, () => { settle(false); });
  });

/**
 * Picks the lowest free console/ADB port pair.
 *
 * Never returns 5554 without probing it, which is the entire point: 5554 is
 * what `emulator` picks unprompted, so it is the port a second concurrent run
 * collides on. Both halves of the pair are probed because taking a console
 * port whose ADB half is busy produces a device that boots and cannot be
 * addressed — the worst of the three outcomes, because it looks like success.
 */
export async function selectConsolePort(probe: PortProbe = defaultPortProbe): Promise<number> {
  for (let port = CONSOLE_PORT_RANGE.first; port <= CONSOLE_PORT_RANGE.last; port += 2) {
    if (!(await probe(port)) && !(await probe(port + 1))) return port;
  }
  throw new Error(
    `every emulator console port between ${String(CONSOLE_PORT_RANGE.first)} and ${String(CONSOLE_PORT_RANGE.last)} is in use, so this run cannot boot a device without disturbing another`,
  );
}

/**
 * OQ-M1, answered by measurement on the host that will actually run this.
 *
 * The epic is explicit that this is answered by measurement and not by reading
 * a provider's page, so it is a runtime probe rather than a configuration
 * flag. An Android emulator without KVM (or HVF on Apple silicon) falls back
 * to full instruction emulation, which is roughly an order of magnitude
 * slower — slow enough that D6, the responsiveness dimension, would be
 * measuring the runner's host rather than the product, which is why #251
 * withholds D6 rather than publishing a number from it.
 */
export interface AccelerationReport {
  readonly available: boolean;
  /** Stated in the run's own words, so a report can say what the run had rather than implying it. */
  readonly detail: string;
}

export async function probeAcceleration(
  platform: NodeJS.Platform = process.platform,
  runner: DeviceCommandRunner = defaultDeviceCommandRunner,
  canOpen: (path: string) => Promise<boolean> = openable,
): Promise<AccelerationReport> {
  if (platform === 'darwin') {
    // Hypervisor.framework, which the emulator uses on macOS. Present on
    // every supported macOS host; the probe stays so the report states a
    // measured fact rather than an assumed one.
    const result = await runner(['sysctl', '-n', 'kern.hv_support'], { timeoutMs: 5_000 }).catch(() => null);
    const supported = result !== null && result.stdout.trim() === '1';
    return {
      available: supported,
      detail: supported
        ? 'Hypervisor.framework is available, so the emulator runs hardware-accelerated'
        : 'Hypervisor.framework reported unavailable, so the emulator would run fully emulated and roughly an order of magnitude slower',
    };
  }
  // `open()`, not `test -w`. The two disagree exactly where it matters most:
  // inside a container, `/dev/kvm` mounted as a hostPath has permission bits
  // that satisfy `access(2)` while the **device cgroup** — which `access(2)`
  // does not consult — still refuses the syscall. Measured on a runner-cluster
  // node: `id -G` includes the owning group, `ls -l` shows `crw-rw----`,
  // `test -w` exits 0, and `open(O_RDWR)` fails. `test -w` would have this
  // platform state that it measured acceleration it never had, and publish D6
  // from a host running fully emulated.
  //
  // Done in-process rather than through `runner` because the syscall is the
  // measurement: shelling out to a helper that opens the file would measure
  // the helper's ability to run, and the two failures are not the same.
  const available = await canOpen('/dev/kvm');
  return {
    available,
    detail: available
      ? '/dev/kvm opened read-write, so the emulator runs hardware-accelerated'
      : '/dev/kvm could not be opened read-write — absent, unpermitted, or blocked by a device cgroup — so the emulator would run fully emulated and roughly an order of magnitude slower; D6 is not publishable from this host',
  };
}

/**
 * Whether this process can actually open a device node read-write.
 *
 * Separate and exported for the test seam: nothing else can stand in for the
 * syscall, and a test that stubs a command runner would be asserting on a
 * stub rather than on the thing #262 was about.
 */
export async function openable(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'r+');
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

/** A booted device this run owns outright. */
export interface DeviceSession {
  readonly platform: MobilePlatform;
  /**
   * How every later command addresses this device and nothing else:
   * `emulator-5558` on Android, the created UDID on iOS. There is deliberately
   * no code path that omits it.
   */
  readonly serial: string;
  /** For the run report: what was booted, on what, with what acceleration. */
  readonly describe: string;
  /** Environment additions that pin later tooling to this device — `ANDROID_SERIAL` on Android. */
  readonly env: Readonly<Record<string, string>>;
}

export interface TeardownReport {
  readonly clean: boolean;
  /** Present when something the run created is still on the host. Names it exactly; never widens the cleanup. */
  readonly leftover?: string;
}

export interface DeviceProvider {
  readonly platform: MobilePlatform;
  acquire(): Promise<DeviceSession>;
  teardown(): Promise<TeardownReport>;
}

export interface AndroidDeviceConfig {
  /** AVD to boot. Omit to take the first one the host lists. */
  readonly avdName?: string;
  readonly runner?: DeviceCommandRunner;
  readonly probe?: PortProbe;
  readonly bootTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  /** Injectable clock so the boot-timeout test does not take five minutes. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * An Android emulator, booted on a port pair this run selected and addressed
 * by serial for the rest of its life.
 */
export class AndroidDeviceProvider implements DeviceProvider {
  readonly platform = 'android' as const;

  private serial: string | null = null;
  private readonly runner: DeviceCommandRunner;
  private readonly probe: PortProbe;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly config: AndroidDeviceConfig = {}) {
    this.runner = config.runner ?? defaultDeviceCommandRunner;
    this.probe = config.probe ?? defaultPortProbe;
    this.sleep = config.sleep ?? realSleep;
  }

  async acquire(): Promise<DeviceSession> {
    const avd = this.config.avdName ?? (await this.firstAvd());
    const port = await selectConsolePort(this.probe);
    const serial = `emulator-${String(port)}`;

    // Started and left running: this call does not resolve until the emulator
    // exits, so awaiting it would deadlock. Readiness is the poll below, which
    // is the only thing that ever declares the device usable.
    //
    // The rejection is *kept*, not dropped. It used to be `.catch(() => undefined)`,
    // which made "the binary died in under a second" and "the device is still
    // booting" indistinguishable: both produced the same boot timeout five
    // minutes later, and the message pointed at a slow host when the real
    // cause was a missing shared library. That misdirection cost this
    // platform's own bring-up a full cycle to diagnose, and on a customer run
    // it would attribute a platform fault to their environment.
    let spawnFailure: Error | null = null;
    const emulatorProcess = this.runner(
      [
        'emulator',
        '-avd',
        avd,
        '-port',
        String(port),
        // No snapshot: a snapshot restores whatever the last run left behind,
        // including an installed build of the app under test. A run that
        // inherits the previous run's app is a run reporting on a build it did
        // not make.
        '-no-snapshot',
        '-no-boot-anim',
        '-no-audio',
        // Nothing here needs a window, and a window on a headless runner is a
        // boot failure rather than a display.
        '-no-window',
      ],
      { timeoutMs: BOOT_TIMEOUT_MS + 60_000 },
    ).catch((error: unknown) => {
      spawnFailure = error instanceof Error ? error : new Error(String(error));
      return undefined;
    });
    // Nothing awaits the process itself, and an unobserved rejection would be
    // a warning at best and a crash under `--unhandled-rejections=strict`.
    void emulatorProcess;

    const acceleration = await probeAcceleration(process.platform, this.runner);
    try {
      await this.waitForBoot(serial, () => spawnFailure);
    } catch (error) {
      // The serial was never claimed, so `teardown()` will correctly report
      // clean. That leaves exactly one thing to do here: kill the port this
      // call asked for, in case an emulator is still coming up behind the
      // deadline. Best effort by design — the usual reason we are here is that
      // no process exists, and failing to kill nothing is not a failure.
      await this.runner(['adb', '-s', serial, 'emu', 'kill'], { timeoutMs: 30_000 }).catch(() => undefined);
      throw error;
    }

    // Claimed only now, and this ordering is the whole of #265. Claiming
    // before the boot meant every failed boot left `this.serial` set, and
    // `teardown()` then reported a leaked emulator — "it is still running on
    // this host" — for a process that had never started. A leak report that
    // fires when there is no leak is not a conservative default; it is a false
    // positive in the one signal that has to be trustworthy, and it sends an
    // operator to kill something that is not there.
    //
    // The rare cost of claiming late is an emulator that boots *after*
    // `waitForBoot` gave up. That one is real, and it is why the failure path
    // above still kills the port it asked for rather than walking away.
    this.serial = serial;
    return {
      platform: 'android',
      serial,
      describe: `Android emulator ${avd} on console port ${String(port)} (${acceleration.detail})`,
      // Pins every later `adb` invocation in this run to this emulator even
      // when a caller forgets `-s`. Belt and braces on purpose: the failure it
      // prevents is silent and cross-run.
      env: { ANDROID_SERIAL: serial },
    };
  }

  private async firstAvd(): Promise<string> {
    const result = await this.runner(['emulator', '-list-avds'], { timeoutMs: 30_000 });
    const names = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.includes(' '));
    const first = names[0];
    if (first === undefined) {
      throw new Error(
        'this host has no Android virtual device, so no emulator could be booted; create one with avdmanager before running a mobile batch',
      );
    }
    return first;
  }

  /**
   * Polls `sys.boot_completed` until the device says `1`.
   *
   * Two properties, not one: `wait-for-device` returns as soon as `adbd`
   * answers, which is minutes before the framework is up, and installing an
   * APK in that window fails in a way that reads like a broken app.
   */
  private async waitForBoot(serial: string, spawnFailure: () => Error | null = () => null): Promise<void> {
    const deadline = Date.now() + (this.config.bootTimeoutMs ?? BOOT_TIMEOUT_MS);
    const interval = this.config.pollIntervalMs ?? BOOT_POLL_INTERVAL_MS;
    let lastSeen = 'no answer yet';
    while (Date.now() < deadline) {
      // Checked before each poll, and first. If the emulator process has
      // already exited there is no device coming, so waiting out the remaining
      // five minutes only delays a worse message. The successful path is
      // untouched: this promise settles early *only* when the emulator exited.
      const died = spawnFailure();
      if (died !== null) {
        throw new Error(
          `the emulator process for ${serial} exited instead of booting, so no device was ever created — this is a fault in the host's emulator installation, not in the repository under test (${died.message})`,
        );
      }
      const result = await this.runner(['adb', '-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {
        timeoutMs: 10_000,
      }).catch((error: unknown) => ({
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
      }));
      if (result.stdout.trim() === '1') return;
      lastSeen = result.stdout.trim().length > 0 ? result.stdout.trim() : result.stderr.trim();
      await this.sleep(interval);
    }
    throw new Error(
      `${serial} did not report sys.boot_completed=1 within ${String(
        this.config.bootTimeoutMs ?? BOOT_TIMEOUT_MS,
      )}ms (last answer: ${lastSeen || 'none'})`,
    );
  }

  /** Kills only this run's emulator, by serial. Never `adb kill-server`, which would take out every other run's channel too. */
  async teardown(): Promise<TeardownReport> {
    const serial = this.serial;
    if (serial === null) return { clean: true };
    this.serial = null;
    try {
      const result = await this.runner(['adb', '-s', serial, 'emu', 'kill'], { timeoutMs: 30_000 });
      if (result.exitCode !== 0) {
        return { clean: false, leftover: `emulator ${serial} did not shut down (adb emu kill exited ${String(result.exitCode)}: ${result.stderr.trim()}); it is still running on this host` };
      }
      return { clean: true };
    } catch (error) {
      return {
        clean: false,
        leftover: `emulator ${serial} could not be shut down (${error instanceof Error ? error.message : String(error)}); it is still running on this host`,
      };
    }
  }
}

export interface IosDeviceConfig {
  /** Simulator device type id. Omit to take the newest iPhone the host offers. */
  readonly deviceType?: string;
  /** Runtime id. Omit to take the newest installed iOS runtime. */
  readonly runtime?: string;
  /** Made unique per run by the caller — the name is a label, the UDID is the address. */
  readonly name: string;
  readonly runner?: DeviceCommandRunner;
}

interface SimctlList {
  readonly devicetypes?: { identifier: string; name: string }[];
  readonly runtimes?: {
    identifier: string;
    version: string;
    isAvailable?: boolean;
    platform?: string;
    /**
     * The device types this runtime will actually accept, newest first.
     *
     * Authoritative, and the only way to get this right: `simctl list
     * devicetypes` returns every device type Xcode knows about, back to the
     * iPhone 6s, and creating one against a modern runtime fails with
     * `code=403 Incompatible device` — which is what a first live run did,
     * because "the last iPhone in the list" is an iPhone 6s.
     */
    supportedDeviceTypes?: { identifier: string; name: string }[];
  }[];
}

/**
 * An iOS simulator created for this run and deleted with it.
 *
 * Every invocation names the UDID `create` returned. The `booted` alias is
 * never used and neither is any `all` form: on a developer's Mac — and this
 * platform is developed on one — `shutdown all` closes the simulator someone
 * is working in, and `delete unavailable` deletes devices this run never made.
 * A test asserts the absence of both strings from every recorded argv, which
 * is the only way an "it never does X" promise stays true.
 */
export class IosDeviceProvider implements DeviceProvider {
  readonly platform = 'ios' as const;

  private udid: string | null = null;
  private readonly runner: DeviceCommandRunner;

  constructor(private readonly config: IosDeviceConfig) {
    this.runner = config.runner ?? defaultDeviceCommandRunner;
  }

  async acquire(): Promise<DeviceSession> {
    const { deviceType, runtime } = await this.resolveTarget();
    const created = await this.runner(['xcrun', 'simctl', 'create', this.config.name, deviceType, runtime], {
      timeoutMs: 120_000,
    });
    const udid = created.stdout.trim();
    if (created.exitCode !== 0 || !/^[0-9A-F-]{36}$/i.test(udid)) {
      throw new Error(
        `a simulator could not be created for this run (${created.stderr.trim() || created.stdout.trim() || `exit ${String(created.exitCode)}`})`,
      );
    }
    this.udid = udid;
    // `bootstatus -b` boots and blocks until the device is actually usable, so
    // this is the polled wait rather than a sleep — simctl owns the polling.
    const boot = await this.runner(['xcrun', 'simctl', 'bootstatus', udid, '-b'], { timeoutMs: BOOT_TIMEOUT_MS });
    if (boot.exitCode !== 0) {
      throw new Error(`simulator ${udid} did not reach a booted state (${boot.stderr.trim() || `exit ${String(boot.exitCode)}`})`);
    }
    return {
      platform: 'ios',
      serial: udid,
      describe: `iOS simulator ${this.config.name} (${udid}) on ${runtime}`,
      env: {},
    };
  }

  private async resolveTarget(): Promise<{ deviceType: string; runtime: string }> {
    if (this.config.deviceType !== undefined && this.config.runtime !== undefined) {
      return { deviceType: this.config.deviceType, runtime: this.config.runtime };
    }
    const listed = await this.runner(['xcrun', 'simctl', 'list', '--json', 'devicetypes', 'runtimes'], {
      timeoutMs: 60_000,
    });
    let parsed: SimctlList;
    try {
      parsed = JSON.parse(listed.stdout) as SimctlList;
    } catch {
      throw new Error('the host\'s simulator device types and runtimes could not be read, so no simulator could be created');
    }
    const runtimes = (parsed.runtimes ?? [])
      .filter((entry) => entry.isAvailable !== false && entry.identifier.includes('SimRuntime.iOS'))
      // Newest installed runtime: an app's deployment target is a floor, so the
      // newest available one is the safest default, and a project that needs an
      // older one names it explicitly.
      .sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
    const chosenRuntime = runtimes.at(-1);
    const runtime = this.config.runtime ?? chosenRuntime?.identifier;

    // The runtime's *own* list, not `simctl list devicetypes`. The latter
    // returns everything Xcode knows about, back to the iPhone 6s, and
    // creating one of those against a modern runtime fails with
    // `code=403 Incompatible device`. Apple lists supported types newest
    // first, so the first iPhone is the current flagship — which is also the
    // device a product is most likely to be designed for.
    const supported = chosenRuntime?.supportedDeviceTypes ?? [];
    const phones = (supported.length > 0 ? supported : (parsed.devicetypes ?? [])).filter((entry) =>
      entry.identifier.includes('SimDeviceType.iPhone'),
    );
    const deviceType = this.config.deviceType ?? (supported.length > 0 ? phones.at(0) : phones.at(-1))?.identifier;
    if (runtime === undefined || deviceType === undefined) {
      throw new Error(
        'this host has no installed iOS simulator runtime or no iPhone device type, so no simulator could be created; install one through Xcode before running a mobile batch',
      );
    }
    return { deviceType, runtime };
  }

  /**
   * Shuts down and deletes exactly the UDID this run created.
   *
   * A failed delete reports the leftover by name and stops (SC-M04-e). The
   * tempting recovery — `simctl delete unavailable`, or shutting everything
   * down and retrying — is precisely the broadening this refuses: a leftover
   * simulator costs disk, and deleting a device another session is using costs
   * that session its run.
   */
  async teardown(): Promise<TeardownReport> {
    const udid = this.udid;
    if (udid === null) return { clean: true };
    this.udid = null;
    try {
      await this.runner(['xcrun', 'simctl', 'shutdown', udid], { timeoutMs: 60_000 });
      const deleted = await this.runner(['xcrun', 'simctl', 'delete', udid], { timeoutMs: 60_000 });
      if (deleted.exitCode !== 0) {
        return {
          clean: false,
          leftover: `simulator ${this.config.name} (${udid}) could not be deleted (${deleted.stderr.trim() || `exit ${String(deleted.exitCode)}`}); it is still on this host and no wider cleanup was attempted`,
        };
      }
      return { clean: true };
    } catch (error) {
      return {
        clean: false,
        leftover: `simulator ${this.config.name} (${udid}) could not be torn down (${error instanceof Error ? error.message : String(error)}); it is still on this host and no wider cleanup was attempted`,
      };
    }
  }
}

/**
 * The `MobileRuntime` `../phases/testing.ts` reads after a batch, backed by a
 * real device.
 *
 * SC-M04-f is the scenario that matters here and it is a negative one: when no
 * device can be had, this reports a launch failure and offers nothing else.
 * There is deliberately no degraded mode in which the model is handed the
 * source tree instead — that is exactly the path that produced a `tested`
 * mobile capability from reading `MainActivity.kt`, and ADR 0040 exists to
 * make the absence of a device visible rather than survivable.
 */
export class DeviceBackedMobileRuntime implements MobileRuntime {
  private session: DeviceSession | null = null;
  private failure: string | null = null;
  private acquired = false;

  constructor(private readonly provider: DeviceProvider) {}

  /** Boots on first call; every later call returns the same session or the same failure. */
  async ensureDevice(): Promise<DeviceSession | null> {
    if (this.acquired) return this.session;
    this.acquired = true;
    try {
      this.session = await this.provider.acquire();
      return this.session;
    } catch (error) {
      this.failure = `${this.provider.platform} device could not be started: ${error instanceof Error ? error.message : String(error)}`;
      this.session = null;
      return null;
    }
  }

  /**
   * `null` when a device was reached — and `null` too when nothing ever asked
   * for one, since a runtime nobody called has not failed. That second case is
   * `./types.ts`'s rule and is preserved here verbatim.
   */
  launchFailure(): string | null {
    return this.failure;
  }

  /** Records a failure that happened after boot but which still means no app was ever reached. */
  recordLaunchFailure(reason: string): void {
    if (this.failure === null) this.failure = reason;
  }

  currentSession(): DeviceSession | null {
    return this.session;
  }

  async close(): Promise<TeardownReport> {
    const report = await this.provider.teardown();
    this.session = null;
    return report;
  }
}
