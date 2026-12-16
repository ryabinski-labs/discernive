import { describe, expect, it } from 'vitest';

import { probeAndroidHost } from './android-host.js';
import type { DeviceCommandRunner } from './device.js';

/**
 * A host built out of the answers its tools would give. `kvm` is not one of
 * them — the acceleration probe is a syscall, not a command — so `probe`
 * below hands it to the seam instead.
 */
function host(options: {
  adb?: boolean;
  devices?: string;
  emulator?: boolean;
  kvm?: boolean;
}): DeviceCommandRunner {
  return (argv) => {
    const [command] = argv;
    const answer = (ok: boolean, stdout = ''): ReturnType<DeviceCommandRunner> =>
      ok ? Promise.resolve({ exitCode: 0, stdout, stderr: '' }) : Promise.reject(new Error(`${String(command)}: not found`));

    if (command === 'adb' && argv[1] === '--version') return answer(options.adb !== false, 'Android Debug Bridge version 1.0.41');
    if (command === 'adb' && argv[1] === 'devices') return answer(true, `List of devices attached\n${options.devices ?? ''}`);
    if (command === 'emulator') return answer(options.emulator !== false, 'Android emulator version 35.1.4');
    return answer(false);
  };
}

/**
 * The probe's Linux branch opens /dev/kvm, and on this suite's host that must
 * never be a real syscall — so `kvm` answers it, defaulting to absent.
 *
 * It used to reach the real `/dev/kvm`, which made every assertion below about
 * acceleration an assertion about the machine running the suite. The fleet has
 * two runners sharing the labels `self-hosted,linux,x64,mobile`, one of them
 * KVM-enabled, so the same commit passed or failed depending on which picked
 * up the job.
 */
async function probe(options: Parameters<typeof host>[0] & { platform?: NodeJS.Platform }) {
  return probeAndroidHost(host(options), options.platform ?? 'linux', () => Promise.resolve(options.kvm ?? false));
}

describe('probeAndroidHost', () => {
  it('names the device before the JDK, because only one of them is installable', async () => {
    // The report from run 191d9f05 said "no usable JDK" and nothing else. A
    // reader who acts on that adds a JDK to the image and buys a twenty-minute
    // build ending in the same block.
    const report = await probe({ adb: false });

    expect(report.usable).toBe(false);
    const reason = report.blockedReason ?? '';
    expect(reason).toContain('no Android device can be reached');
    // Whatever else is wrong, the unfixable-by-packaging one leads.
    expect(reason.indexOf('device')).toBeLessThan(reason.length);
  });

  it('reports every blocking prerequisite, not just the first', async () => {
    // One at a time is how a host gets fixed three times and still fails.
    const report = await probe({ adb: false });

    expect(report.checks.map((check) => check.name)).toEqual(['adb', 'emulator', 'acceleration', 'device', 'jdk']);
  });

  it('treats an attached device as settling acceleration entirely', async () => {
    // Hardware on the end of adb needs no emulator and no /dev/kvm, so a host
    // with one must not be blocked for lacking KVM.
    const report = await probe({ devices: 'R58M12345\tdevice\n', emulator: false, kvm: false });

    const device = report.checks.find((check) => check.name === 'device');
    expect(device?.ok).toBe(true);
    expect(device?.detail).toContain('no emulator is needed');
  });

  it('does not count an offline or unauthorized device as reachable', async () => {
    // `adb devices` lists both, and neither can have an app installed on it.
    const report = await probe({ devices: 'emulator-5554\toffline\nR58M12345\tunauthorized\n', emulator: false });

    expect(report.checks.find((check) => check.name === 'device')?.ok).toBe(false);
  });

  it('refuses an unaccelerated emulator rather than booting into a timeout', async () => {
    // ADR 0042 measured an accelerated boot at 96.9-102.9s against a 300s
    // ceiling; an order of magnitude slower does not fit, and starting it
    // spends the run's budget to arrive at the same block.
    const report = await probe({ devices: '', emulator: true });

    const device = report.checks.find((check) => check.name === 'device');
    expect(device?.ok).toBe(false);
    expect(device?.detail).toContain('ADR 0042');
  });

  it('lets an accelerated host through, so the refusal is about KVM and not about the suite', async () => {
    // The other half of the seam. Without this the probe could hard-code a
    // refusal and every assertion above would still pass — and a host that
    // *can* accelerate would be blocked from the one thing it is good at.
    const report = await probe({ devices: '', emulator: true, kvm: true });

    expect(report.checks.find((check) => check.name === 'acceleration')?.ok).toBe(true);
    expect(report.checks.find((check) => check.name === 'device')?.ok).toBe(true);
  });

  it('states the platform gap as the platform\'s, never as the app\'s', async () => {
    // ADR 0040: a blocked capability carries our gap phrased as ours.
    const report = await probe({ adb: false });

    expect(report.blockedReason).toContain('this runner');
  });
});
