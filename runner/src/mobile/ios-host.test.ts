import { describe, expect, it } from 'vitest';
import type { DeviceCommandResult, DeviceCommandRunner } from './device.js';
import { probeIosHost } from './ios-host.js';

const OK: DeviceCommandResult = { stdout: '', stderr: '', exitCode: 0 };

/** A host that answers each probe however the test says. */
function host(answers: Partial<Record<string, DeviceCommandResult>>): DeviceCommandRunner {
  return (argv) => {
    const key = argv[0] === 'xcrun' ? 'simctl' : (argv[0] ?? '');
    return Promise.resolve(answers[key] ?? { stdout: '', stderr: 'not found', exitCode: 127 });
  };
}

const FULL_XCODE: DeviceCommandResult = {
  stdout: '/Applications/Xcode.app/Contents/Developer\n',
  stderr: '',
  exitCode: 0,
};

const ONE_RUNTIME: DeviceCommandResult = {
  stdout: JSON.stringify({
    runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', version: '26.5', isAvailable: true }],
  }),
  stderr: '',
  exitCode: 0,
};

describe('probeIosHost — the prerequisite is named before the run spends five minutes finding out', () => {
  it('reports a usable host when Xcode and a runtime are both present', async () => {
    const report = await probeIosHost(
      host({ 'xcode-select': FULL_XCODE, simctl: ONE_RUNTIME, pod: { stdout: '1.17.0\n', stderr: '', exitCode: 0 }, maestro: OK }),
      'darwin',
    );

    expect(report.usable).toBe(true);
    expect(report.blockedReason).toBeNull();
  });

  it('refuses a non-macOS runner with the one constraint that has no workaround', async () => {
    const report = await probeIosHost(host({}), 'linux');

    expect(report.usable).toBe(false);
    // PRD §4.2 N3's cost objection is almost entirely this line: Android
    // builds on the fleet already running; iOS needs Apple hardware.
    expect(report.blockedReason).toContain('Xcode requires macOS');
    expect(report.blockedReason).toContain('linux');
  });

  it('distinguishes the Command Line Tools from a full Xcode', async () => {
    // Both pass a path-existence check and only one can build for a simulator,
    // which is why every check is a real invocation.
    const report = await probeIosHost(
      host({
        'xcode-select': { stdout: '/Library/Developer/CommandLineTools\n', stderr: '', exitCode: 0 },
        simctl: ONE_RUNTIME,
      }),
      'darwin',
    );

    expect(report.usable).toBe(false);
    expect(report.blockedReason).toContain('Command Line Tools');
  });

  it('refuses a host with no installed simulator runtime', async () => {
    const report = await probeIosHost(
      host({ 'xcode-select': FULL_XCODE, simctl: { stdout: JSON.stringify({ runtimes: [] }), stderr: '', exitCode: 0 } }),
      'darwin',
    );

    expect(report.usable).toBe(false);
    expect(report.blockedReason).toContain('no installed iOS simulator runtime');
  });

  it('ignores an unavailable runtime rather than counting it', async () => {
    const report = await probeIosHost(
      host({
        'xcode-select': FULL_XCODE,
        simctl: {
          stdout: JSON.stringify({
            runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', version: '18.0', isAvailable: false }],
          }),
          stderr: '',
          exitCode: 0,
        },
      }),
      'darwin',
    );
    expect(report.usable).toBe(false);
  });

  it('notes missing CocoaPods without refusing the run', async () => {
    // A repository that vendors Pods/ does not need it, which is why
    // `detect.ts` marks `pod install` optional.
    const report = await probeIosHost(host({ 'xcode-select': FULL_XCODE, simctl: ONE_RUNTIME }), 'darwin');

    expect(report.usable).toBe(true);
    expect(report.checks.find((check) => check.name === 'cocoapods')?.ok).toBe(false);
    expect(report.checks.find((check) => check.name === 'cocoapods')?.detail).toContain('will fail to build');
  });

  it('notes a missing interaction harness without refusing the run', async () => {
    const report = await probeIosHost(host({ 'xcode-select': FULL_XCODE, simctl: ONE_RUNTIME }), 'darwin');

    expect(report.usable).toBe(true);
    expect(report.maestroAvailable).toBe(false);
    // Installs, launches and screenshots still work; driving does not — and
    // the driver blocks the capabilities for that rather than pretending.
    expect(report.checks.find((check) => check.name === 'interaction harness')?.detail).toContain('not tapped');
  });

  it('phrases every blocking reason as a fact about the runner, never about the app', async () => {
    for (const [answers, platform] of [
      [{}, 'linux'],
      [{ 'xcode-select': FULL_XCODE, simctl: { stdout: '{"runtimes":[]}', stderr: '', exitCode: 0 } }, 'darwin'],
    ] as const) {
      const report = await probeIosHost(host(answers), platform);
      expect(report.blockedReason).toContain('runner');
    }
  });
});
