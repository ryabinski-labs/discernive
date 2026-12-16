/**
 * #253 — what an iOS run needs from the host, asked before the run commits to
 * anything.
 *
 * Why iOS gets a preflight and Android does not
 * --------------------------------------------
 * Android's prerequisites fail cheaply and legibly: no SDK is a Gradle error
 * in seconds, no AVD is one `emulator -list-avds` call. iOS's do not. A missing
 * simulator runtime surfaces after `xcodebuild` has already spent minutes;
 * CocoaPods failing surfaces after `npm ci`; and full Xcode versus the Command
 * Line Tools is a distinction that produces a confusing error rather than an
 * absent one. On the real app in this repository's own test corpus,
 * `npm ci` plus `pod install` took over five minutes before `xcodebuild` was
 * even reached.
 *
 * Spending that to discover the host was never going to work is not just slow,
 * it is a worse *report*: the run has burned its timebox and the reason it
 * gives is whatever failed last, rather than the prerequisite that was missing
 * all along.
 *
 * ADR 0040 either way
 * -------------------
 * A failed preflight does not skip the capabilities. It blocks them, with the
 * missing prerequisite named — the platform's gap, stated as the platform's,
 * not as a fact about the customer's app.
 */
import type { DeviceCommandRunner } from './device.js';
import { defaultDeviceCommandRunner } from './device.js';

export interface IosHostReport {
  /** True when this host can build and boot an iOS simulator app. */
  readonly usable: boolean;
  /** Every prerequisite, present or missing, for the run's notes. */
  readonly checks: readonly { readonly name: string; readonly ok: boolean; readonly detail: string }[];
  /** Why iOS cannot run here, phrased as a fact about the runner. `null` when it can. */
  readonly blockedReason: string | null;
  /** True when the interaction harness is present — installs and screenshots work without it, driving does not. */
  readonly maestroAvailable: boolean;
}

/**
 * Asks the host what it has.
 *
 * Each check is a real invocation rather than a file-existence test: a
 * `DEVELOPER_DIR` pointing at a deleted Xcode, and Command Line Tools
 * masquerading as a full install, both pass a path check and fail a build.
 */
export async function probeIosHost(
  runner: DeviceCommandRunner = defaultDeviceCommandRunner,
  platform: NodeJS.Platform = process.platform,
): Promise<IosHostReport> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  if (platform !== 'darwin') {
    // The one constraint with no workaround. `xcodebuild` exists only on
    // macOS, and PRD §4.2 N3's cost objection is almost entirely this line:
    // Android builds and emulates on the fleet already running, iOS needs
    // Apple hardware with its own licensing and its own cost model.
    return {
      usable: false,
      checks: [{ name: 'platform', ok: false, detail: `this runner is ${platform}, and Xcode exists only on macOS` }],
      blockedReason: `iOS cannot be built or simulated on this runner (it is ${platform}; Xcode requires macOS), so no iOS app was reached`,
      maestroAvailable: false,
    };
  }

  const select = await runner(['xcode-select', '-p'], { timeoutMs: 15_000 }).catch(() => null);
  const developerDir = select?.stdout.trim() ?? '';
  const fullXcode = select !== null && select.exitCode === 0 && developerDir.includes('.app/Contents/Developer');
  checks.push({
    name: 'xcode',
    ok: fullXcode,
    detail: fullXcode
      ? `full Xcode selected at ${developerDir}`
      : developerDir.length > 0
        ? `xcode-select points at ${developerDir}, which is the Command Line Tools rather than a full Xcode; xcodebuild cannot build for a simulator from it`
        : 'no Xcode is selected on this runner',
  });

  const runtimes = await runner(['xcrun', 'simctl', 'list', '--json', 'runtimes'], { timeoutMs: 60_000 }).catch(() => null);
  let installedRuntimes: string[] = [];
  if (runtimes !== null && runtimes.exitCode === 0) {
    try {
      const parsed = JSON.parse(runtimes.stdout) as {
        runtimes?: { identifier: string; version: string; isAvailable?: boolean }[];
      };
      installedRuntimes = (parsed.runtimes ?? [])
        .filter((entry) => entry.isAvailable !== false && entry.identifier.includes('SimRuntime.iOS'))
        .map((entry) => entry.version);
    } catch {
      installedRuntimes = [];
    }
  }
  checks.push({
    name: 'simulator runtime',
    ok: installedRuntimes.length > 0,
    detail:
      installedRuntimes.length > 0
        ? `iOS simulator runtime(s) ${installedRuntimes.join(', ')} are installed`
        : 'this runner has no installed iOS simulator runtime, so no simulator can be created',
  });

  // CocoaPods is checked but never required: a repository that vendors `Pods/`
  // does not need it, which is why `detect.ts` marks `pod install` optional. A
  // missing pod binary is worth *saying* — it is the likeliest single reason a
  // CocoaPods project fails to build here — without being a reason to refuse
  // the run.
  const pod = await runner(['pod', '--version'], { timeoutMs: 30_000 }).catch(() => null);
  checks.push({
    name: 'cocoapods',
    ok: pod !== null && pod.exitCode === 0,
    detail:
      pod !== null && pod.exitCode === 0
        ? `CocoaPods ${pod.stdout.trim()} is installed`
        : 'CocoaPods is not installed on this runner; a project that does not vendor its Pods/ directory will fail to build',
  });

  const maestro = await runner(['maestro', '--version'], { timeoutMs: 30_000 }).catch(() => null);
  const maestroAvailable = maestro !== null && maestro.exitCode === 0;
  checks.push({
    name: 'interaction harness',
    ok: maestroAvailable,
    detail: maestroAvailable
      ? `Maestro ${maestro?.stdout.trim() ?? ''} is installed, so the app can be driven`
      : 'Maestro is not installed, so an iOS app can be installed, launched and photographed but not tapped, typed into, or read',
  });

  const blocking = checks.filter((check) => !check.ok && check.name !== 'cocoapods' && check.name !== 'interaction harness');
  return {
    usable: blocking.length === 0,
    checks,
    blockedReason:
      blocking.length === 0
        ? null
        : `this runner cannot build or simulate an iOS app: ${blocking.map((check) => check.detail).join('; ')}`,
    maestroAvailable,
  };
}
