import { describe, expect, it, vi } from 'vitest';
import { buildChildEnv } from '../sandbox/child-env.js';
import {
  AndroidDeviceProvider,
  DeviceBackedMobileRuntime,
  IosDeviceProvider,
  TOOLCHAIN_ENV_NAMES,
  probeAcceleration,
  selectConsolePort,
  toolchainEnv,
  type DeviceCommandResult,
  type DeviceCommandRunner,
  type DeviceProvider,
} from './device.js';

const OK: DeviceCommandResult = { stdout: '', stderr: '', exitCode: 0 };

/** Records every argv issued, so a test can assert what was never run. */
function recorder(
  respond: (argv: readonly string[]) => DeviceCommandResult | Promise<DeviceCommandResult> = () => OK,
): { runner: DeviceCommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: DeviceCommandRunner = async (argv) => {
    calls.push([...argv]);
    return respond(argv);
  };
  return { runner, calls };
}

const noSleep = (): Promise<void> => Promise.resolve();

describe('selectConsolePort — SC-M04-a: a free even console port, never 5554 by default', () => {
  it('skips an occupied pair and returns the next free even port', async () => {
    // 5554/5555 and 5556/5557 taken by two other runs on the same host.
    const inUse = new Set([5554, 5555, 5556, 5557]);
    const port = await selectConsolePort((candidate) => Promise.resolve(inUse.has(candidate)));
    expect(port).toBe(5558);
  });

  it('pins ANDROID_SERIAL to the selected port so every later adb call is scoped', async () => {
    const inUse = new Set([5554, 5555, 5556, 5557]);
    const { runner } = recorder((argv) =>
      argv.includes('getprop') ? { stdout: '1\n', stderr: '', exitCode: 0 } : OK,
    );
    const provider = new AndroidDeviceProvider({
      avdName: 'fixture',
      runner,
      probe: (candidate) => Promise.resolve(inUse.has(candidate)),
      sleep: noSleep,
    });

    const session = await provider.acquire();

    expect(session.serial).toBe('emulator-5558');
    expect(session.env.ANDROID_SERIAL).toBe('emulator-5558');
  });

  it('rejects a console port whose ADB half is busy, rather than booting an unaddressable device', async () => {
    // The failure this prevents looks like success: the emulator boots, and
    // every `adb -s emulator-<port>` command reaches somebody else's ADB channel.
    const port = await selectConsolePort((candidate) => Promise.resolve(candidate === 5555));
    expect(port).toBe(5556);
  });

  it('states the failure rather than falling back to a shared port when the whole range is taken', async () => {
    await expect(selectConsolePort(() => Promise.resolve(true))).rejects.toThrow(/in use/);
  });
});

describe('AndroidDeviceProvider — SC-M04-c: boot readiness is polled, never slept for', () => {
  it('polls sys.boot_completed until it answers 1', async () => {
    const answers = ['', '0', '1'];
    let index = 0;
    const { runner, calls } = recorder((argv) => {
      if (!argv.includes('getprop')) return OK;
      const answer = answers[index] ?? '1';
      index += 1;
      return { stdout: `${answer}\n`, stderr: '', exitCode: 0 };
    });
    const sleep = vi.fn((ms: number) => { void ms; return Promise.resolve(); });
    const provider = new AndroidDeviceProvider({ avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep });

    await provider.acquire();

    const polls = calls.filter((argv) => argv.includes('getprop'));
    expect(polls.length).toBeGreaterThanOrEqual(3);
    // Every poll addresses this run's serial. `adb` with no `-s` picks "the
    // only device", which is correct exactly until a second run exists.
    for (const poll of polls) {
      expect(poll).toContain('-s');
      expect(poll).toContain('emulator-5554');
    }
    // Waits happen only between polls — no fixed-duration boot sleep.
    expect(sleep.mock.calls.every((args) => args[0] === 2_000)).toBe(true);
  });

  it('boots without a snapshot, so a run never inherits the previous run\'s installed app', async () => {
    const { runner, calls } = recorder((argv) =>
      argv.includes('getprop') ? { stdout: '1\n', stderr: '', exitCode: 0 } : OK,
    );
    const provider = new AndroidDeviceProvider({ avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep: noSleep });

    await provider.acquire();

    const boot = calls.find((argv) => argv[0] === 'emulator' && argv.includes('-avd'));
    expect(boot).toContain('-no-snapshot');
    expect(boot).toContain('-port');
  });

  it('fails fast with the emulator\'s own error when the process never started', async () => {
    // #264. Measured on the #247 bring-up host: `qemu-system-x86_64` died
    // instantly on a missing `libpulse.so.0`, the rejection was swallowed by a
    // bare `.catch(() => undefined)`, and the run then polled adb for 301 690 ms
    // for a device that could not exist before reporting a boot timeout. A
    // boot timeout reads as an underpowered host; the fault was a missing
    // package on the runner.
    const runner: DeviceCommandRunner = (argv) => {
      if (argv[0] === 'emulator' && argv.includes('-avd')) {
        return Promise.reject(new Error('qemu-system-x86_64: error while loading shared libraries: libpulse.so.0'));
      }
      return Promise.resolve(OK);
    };
    const sleep = vi.fn((ms: number) => { void ms; return Promise.resolve(); });
    const provider = new AndroidDeviceProvider({
      avdName: 'fixture',
      runner,
      probe: () => Promise.resolve(false),
      sleep,
      bootTimeoutMs: 300_000,
      pollIntervalMs: 2_000,
    });

    await expect(provider.acquire()).rejects.toThrow(/libpulse\.so\.0/);
    // The point is not only the message. Waiting out the ceiling to say it is
    // the other half of the defect: a five-minute wait for a process that
    // exited in under a second.
    expect(sleep.mock.calls.length).toBeLessThan(5);
  });

  it('names the host, not the repository, when the emulator binary cannot run', async () => {
    // The `'host-toolchain' | 'project'` distinction the build path already
    // makes, which the device path did not. On a customer run, reporting this
    // as a boot timeout attributes our missing package to their environment.
    const runner: DeviceCommandRunner = (argv) =>
      argv[0] === 'emulator' && argv.includes('-avd')
        ? Promise.reject(new Error('cannot open shared object file'))
        : Promise.resolve(OK);
    const provider = new AndroidDeviceProvider({
      avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep: noSleep,
    });

    await expect(provider.acquire()).rejects.toThrow(/not in the repository under test/);
  });

  it('reports teardown clean when the boot failed, because nothing was ever created', async () => {
    // #265. `this.serial` used to be claimed before `waitForBoot`, so every
    // failed boot left teardown asserting "it is still running on this host"
    // about a process that never existed. That sends an operator to kill
    // nothing, and teaches everyone to discount the one signal that has to be
    // trusted when a leak is real.
    const { runner } = recorder((argv) =>
      argv.includes('getprop') ? { stdout: '0\n', stderr: '', exitCode: 1 } : OK,
    );
    const provider = new AndroidDeviceProvider({
      avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep: noSleep,
      bootTimeoutMs: 10, pollIntervalMs: 1,
    });

    await expect(provider.acquire()).rejects.toThrow(/did not report sys\.boot_completed/);

    expect(await provider.teardown()).toEqual({ clean: true });
  });

  it('still kills the port it asked for when the boot times out', async () => {
    // Claiming the serial late costs one thing: an emulator that comes up
    // behind the deadline would be orphaned. So the failure path kills the
    // port anyway — best effort, because the usual reason we are here is that
    // there is no process to kill.
    const { runner, calls } = recorder((argv) =>
      argv.includes('getprop') ? { stdout: '', stderr: 'not found', exitCode: 1 } : OK,
    );
    const provider = new AndroidDeviceProvider({
      avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep: noSleep,
      bootTimeoutMs: 10, pollIntervalMs: 1,
    });

    await expect(provider.acquire()).rejects.toThrow();

    expect(calls).toContainEqual(['adb', '-s', 'emulator-5554', 'emu', 'kill']);
  });

  it('states the timeout with the last answer seen rather than reporting a booted device', async () => {
    const { runner } = recorder((argv) =>
      argv.includes('getprop') ? { stdout: '0\n', stderr: '', exitCode: 0 } : OK,
    );
    const provider = new AndroidDeviceProvider({
      avdName: 'fixture',
      runner,
      probe: () => Promise.resolve(false),
      sleep: noSleep,
      bootTimeoutMs: 10,
      pollIntervalMs: 1,
    });

    await expect(provider.acquire()).rejects.toThrow(/did not report sys\.boot_completed=1/);
  });

  it('names the missing prerequisite when the host has no AVD at all', async () => {
    const { runner } = recorder(() => OK);
    const provider = new AndroidDeviceProvider({ runner, probe: () => Promise.resolve(false), sleep: noSleep });
    await expect(provider.acquire()).rejects.toThrow(/no Android virtual device/);
  });
});

describe('AndroidDeviceProvider — SC-M04-d/e: teardown removes only what the run created', () => {
  it('kills this run\'s emulator by serial and never the ADB server', async () => {
    const { runner, calls } = recorder((argv) =>
      argv.includes('getprop') ? { stdout: '1\n', stderr: '', exitCode: 0 } : OK,
    );
    const provider = new AndroidDeviceProvider({ avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep: noSleep });
    await provider.acquire();

    const report = await provider.teardown();

    expect(report.clean).toBe(true);
    expect(calls).toContainEqual(['adb', '-s', 'emulator-5554', 'emu', 'kill']);
    // `adb kill-server` would drop every other run's channel on this host.
    expect(calls.flat()).not.toContain('kill-server');
  });

  it('reports the leftover emulator rather than broadening the cleanup', async () => {
    const { runner, calls } = recorder((argv) => {
      if (argv.includes('getprop')) return { stdout: '1\n', stderr: '', exitCode: 0 };
      if (argv.includes('emu')) return { stdout: '', stderr: 'device offline', exitCode: 1 };
      return OK;
    });
    const provider = new AndroidDeviceProvider({ avdName: 'fixture', runner, probe: () => Promise.resolve(false), sleep: noSleep });
    await provider.acquire();

    const report = await provider.teardown();

    expect(report.clean).toBe(false);
    expect(report.leftover).toContain('emulator-5554');
    expect(calls.flat()).not.toContain('kill-server');
  });

  it('is safe on a provider that never acquired anything', async () => {
    const { runner, calls } = recorder();
    const provider = new AndroidDeviceProvider({ runner });
    await expect(provider.teardown()).resolves.toEqual({ clean: true });
    expect(calls).toEqual([]);
  });
});

describe('IosDeviceProvider — SC-M04-b: only the session-created UDID is ever addressed', () => {
  const UDID = 'A1B2C3D4-5E6F-4A8B-9C0D-1E2F3A4B5C6D';

  function iosRecorder(): { runner: DeviceCommandRunner; calls: string[][] } {
    return recorder((argv) => {
      if (argv.includes('create')) return { stdout: `${UDID}\n`, stderr: '', exitCode: 0 };
      if (argv.includes('list')) {
        return {
          stdout: JSON.stringify({
            devicetypes: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', name: 'iPhone 17' }],
            runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', version: '26.5', isAvailable: true }],
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return OK;
    });
  }

  it('names the created UDID in every simctl invocation and never uses the booted alias', async () => {
    const { runner, calls } = iosRecorder();
    const provider = new IosDeviceProvider({ name: 'qa-run-1', runner });

    const session = await provider.acquire();
    await provider.teardown();

    expect(session.serial).toBe(UDID);
    // `create` and `list` are the two that cannot name the UDID: one is what
    // returns it and the other predates it. Everything after them must.
    const addressed = calls.filter(
      (argv) => argv.includes('simctl') && !argv.includes('list') && !argv.includes('create'),
    );
    expect(addressed.length).toBeGreaterThan(0);
    for (const argv of addressed) {
      expect(argv, argv.join(' ')).toContain(UDID);
    }
    // On a developer's Mac — and this platform is developed on one — `booted`
    // means whichever simulator someone happens to have open.
    expect(calls.flat()).not.toContain('booted');
  });

  it('never issues an "all" form that would reach devices the run did not create', async () => {
    const { runner, calls } = iosRecorder();
    const provider = new IosDeviceProvider({ name: 'qa-run-1', runner });
    await provider.acquire();
    await provider.teardown();

    for (const argv of calls) {
      expect(argv, argv.join(' ')).not.toContain('all');
      expect(argv.join(' ')).not.toMatch(/\b(shutdown|erase|delete) all\b/);
      expect(argv.join(' ')).not.toContain('delete unavailable');
    }
  });

  it('deletes exactly the created UDID, on a host holding other simulators', async () => {
    const { runner, calls } = iosRecorder();
    const provider = new IosDeviceProvider({ name: 'qa-run-1', runner });
    await provider.acquire();

    const report = await provider.teardown();

    expect(report.clean).toBe(true);
    const deleted = calls.filter((argv) => argv.includes('delete')).map((argv) => argv.at(-1));
    expect(deleted).toEqual([UDID]);
  });

  it('reports the leftover name and UDID when delete fails, and stops there', async () => {
    const { runner, calls } = recorder((argv) => {
      if (argv.includes('create')) return { stdout: `${UDID}\n`, stderr: '', exitCode: 0 };
      if (argv.includes('delete')) return { stdout: '', stderr: 'device busy', exitCode: 164 };
      return OK;
    });
    const provider = new IosDeviceProvider({
      name: 'qa-run-1',
      runner,
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
    });
    await provider.acquire();

    const report = await provider.teardown();

    expect(report.clean).toBe(false);
    expect(report.leftover).toContain(UDID);
    expect(report.leftover).toContain('qa-run-1');
    // The tempting recovery is `delete unavailable`, which deletes devices
    // this run never made.
    expect(calls.flat()).not.toContain('unavailable');
  });

  it('waits with bootstatus rather than sleeping', async () => {
    const { runner, calls } = iosRecorder();
    const provider = new IosDeviceProvider({ name: 'qa-run-1', runner });
    await provider.acquire();
    expect(calls.some((argv) => argv.includes('bootstatus') && argv.includes(UDID) && argv.includes('-b'))).toBe(true);
  });

  it('picks a device type the runtime actually supports, not the last one Xcode knows about', async () => {
    // A first live run failed here with `code=403 Incompatible device`.
    // `simctl list devicetypes` returns everything back to the iPhone 6s, and
    // the runtime is the only thing that knows which of them it will accept.
    const { runner, calls } = recorder((argv) => {
      if (argv.includes('create')) return { stdout: `${UDID}\n`, stderr: '', exitCode: 0 };
      if (argv.includes('list')) {
        return {
          stdout: JSON.stringify({
            // Xcode's full catalogue, oldest last — the trap.
            devicetypes: [
              { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', name: 'iPhone 17 Pro' },
              { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-6s-Plus', name: 'iPhone 6s Plus' },
            ],
            runtimes: [
              {
                identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
                version: '26.5',
                isAvailable: true,
                // Apple lists supported types newest first.
                supportedDeviceTypes: [
                  { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', name: 'iPhone 17 Pro' },
                  { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', name: 'iPhone 16' },
                ],
              },
            ],
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return OK;
    });

    await new IosDeviceProvider({ name: 'qa-run-1', runner }).acquire();

    const create = calls.find((argv) => argv.includes('create'));
    expect(create).toContain('com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro');
    expect(create).not.toContain('com.apple.CoreSimulator.SimDeviceType.iPhone-6s-Plus');
  });

  it('states the create failure rather than reporting a device it never got', async () => {
    const { runner } = recorder((argv) =>
      argv.includes('create')
        ? { stdout: '', stderr: 'code=403): Incompatible device', exitCode: 1 }
        : argv.includes('list')
          ? {
              stdout: JSON.stringify({
                devicetypes: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', name: 'iPhone 17' }],
                runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', version: '26.5', isAvailable: true }],
              }),
              stderr: '',
              exitCode: 0,
            }
          : OK,
    );

    await expect(new IosDeviceProvider({ name: 'qa-run-1', runner }).acquire()).rejects.toThrow(/Incompatible device/);
  });

  it('names the missing prerequisite when no iOS runtime is installed', async () => {
    const { runner } = recorder((argv) =>
      argv.includes('list')
        ? { stdout: JSON.stringify({ devicetypes: [], runtimes: [] }), stderr: '', exitCode: 0 }
        : OK,
    );
    const provider = new IosDeviceProvider({ name: 'qa-run-1', runner });
    await expect(provider.acquire()).rejects.toThrow(/no installed iOS simulator runtime/);
  });
});

describe('DeviceBackedMobileRuntime — SC-M04-f: no device falls through to FR-M0, never to source-reading', () => {
  const failing: DeviceProvider = {
    platform: 'android',
    acquire: () => Promise.reject(new Error('no AVD and no /dev/kvm')),
    teardown: () => Promise.resolve({ clean: true }),
  };

  it('reports a non-empty launchFailure and offers no session', async () => {
    const runtime = new DeviceBackedMobileRuntime(failing);

    const session = await runtime.ensureDevice();

    expect(session).toBeNull();
    const failure = runtime.launchFailure();
    expect(failure).toBeTypeOf('string');
    expect(failure?.length ?? 0).toBeGreaterThan(0);
    expect(failure).toContain('no AVD and no /dev/kvm');
  });

  it('does not retry the boot on every call, and keeps reporting the same failure', async () => {
    // A retry per capability would multiply a five-minute boot timeout by the
    // size of the batch, and the answer would not change.
    const acquire = vi.fn(() => Promise.reject(new Error('boot failed')));
    const runtime = new DeviceBackedMobileRuntime({ platform: 'android', acquire, teardown: () => Promise.resolve({ clean: true }) });

    await runtime.ensureDevice();
    await runtime.ensureDevice();

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(runtime.launchFailure()).toContain('boot failed');
  });

  it('reports no failure when nothing ever asked for a device', () => {
    // `./types.ts`'s rule, preserved verbatim: a runtime nobody called has not
    // failed, and degrading a batch that never wanted a device would block
    // capabilities on every run that happens to hold a mobile runtime.
    const runtime = new DeviceBackedMobileRuntime(failing);
    expect(runtime.launchFailure()).toBeNull();
  });

  it('reports no failure once a device was reached', async () => {
    const runtime = new DeviceBackedMobileRuntime({
      platform: 'android',
      acquire: () =>
        Promise.resolve({ platform: 'android' as const, serial: 'emulator-5560', describe: 'fixture', env: {} }),
      teardown: () => Promise.resolve({ clean: true }),
    });

    await runtime.ensureDevice();

    expect(runtime.launchFailure()).toBeNull();
    expect(runtime.currentSession()?.serial).toBe('emulator-5560');
  });
});

describe('toolchain environment — invariant 16 / ADR 0037 stays where it was', () => {
  it('carries only toolchain locations, and no platform secret survives buildChildEnv', () => {
    const env = toolchainEnv({
      ANDROID_HOME: '/opt/android',
      JAVA_HOME: '/opt/java',
      RUNNER_HMAC_SECRET: 'NOT-A-REAL-SECRET',
      GEMINI_API_KEY: 'NOT-A-REAL-KEY',
    });

    expect(env).toEqual({ ANDROID_HOME: '/opt/android', JAVA_HOME: '/opt/java' });

    const child = buildChildEnv(env);
    expect(Object.keys(child).some((name) => name.startsWith('RUNNER_'))).toBe(false);
    expect(child.GEMINI_API_KEY).toBeUndefined();
    expect(child.ANDROID_HOME).toBe('/opt/android');
  });

  it('does not widen the repository allowlist to reach these names', async () => {
    // These are runner-owned tools. Adding them to CHILD_ENV_ALLOWLIST would
    // hand every repo's `Bash` call and every `run_command` invocation an
    // Android SDK path it has no claim on.
    const { CHILD_ENV_ALLOWLIST } = await import('../sandbox/child-env.js');
    for (const name of TOOLCHAIN_ENV_NAMES) {
      expect(CHILD_ENV_ALLOWLIST, name).not.toContain(name);
    }
  });
});

describe('probeAcceleration — OQ-M1 is answered by measurement, not by configuration', () => {
  it('reports /dev/kvm as present when it can actually be opened read-write', async () => {
    const { runner } = recorder(() => OK);
    const report = await probeAcceleration('linux', runner, () => Promise.resolve(true));
    expect(report.available).toBe(true);
    expect(report.detail).toContain('opened read-write');
  });

  it('asks the kernel by opening the device, not the permission bits', async () => {
    // The distinction #262 is about, and it is not academic. Inside a
    // container with `/dev/kvm` bind-mounted, the permission bits satisfy
    // `access(2)` while the device cgroup still refuses `open()` — measured on
    // a runner-cluster node. `test -w` reported a host as accelerated where the
    // emulator would have run fully emulated, and D6 would have been published
    // from it.
    const { runner, calls } = recorder(() => OK);
    const report = await probeAcceleration('linux', runner, () => Promise.resolve(false));
    expect(report.available).toBe(false);
    expect(calls).not.toContainEqual(['test', '-w', '/dev/kvm']);
    expect(calls.some((argv) => argv.includes('/dev/kvm'))).toBe(false);
  });

  it('names the device cgroup as a cause, so a container failure is diagnosable', async () => {
    const { runner } = recorder(() => OK);
    const report = await probeAcceleration('linux', runner, () => Promise.resolve(false));
    expect(report.detail).toContain('device cgroup');
  });

  it('states the consequence rather than only the fact when acceleration is absent', async () => {
    const { runner } = recorder(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    const report = await probeAcceleration('linux', runner, () => Promise.resolve(false));
    expect(report.available).toBe(false);
    // A reader needs to know what the absence costs, not just that a file was
    // missing — this is the sentence that keeps D6 from being published from
    // a host that cannot measure it.
    expect(report.detail).toContain('D6 is not publishable');
  });

  it('probes Hypervisor.framework on macOS instead of /dev/kvm', async () => {
    const { runner, calls } = recorder(() => ({ stdout: '1\n', stderr: '', exitCode: 0 }));
    const report = await probeAcceleration('darwin', runner);
    expect(report.available).toBe(true);
    expect(calls).toContainEqual(['sysctl', '-n', 'kern.hv_support']);
  });
});
