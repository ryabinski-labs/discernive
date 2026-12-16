/**
 * What an Android run needs from the host, asked before the run commits to a
 * build — and answered in full rather than one prerequisite at a time.
 *
 * ## Why Android now gets a preflight too
 *
 * `ios-host.ts` opens by explaining why it exists and Android's equivalent
 * does not: Android's prerequisites fail cheaply and legibly, a missing JDK is
 * a refusal in milliseconds, so there is nothing to save by asking first. The
 * cost argument was right. It was also not the whole argument.
 *
 * Run `191d9f05` blocked 52 Android capabilities with one reason: *no usable
 * JDK was found on this runner*. True, cheap, correctly attributed to the
 * platform — and it names a prerequisite whose absence is not what decides the
 * outcome. Acting on it means installing a JDK into the dispatcher image,
 * after which the run gets a twenty-minute Gradle build (ADR 0042 measured
 * 1 235 859 ms and it was still terminated at the ceiling) and *then* fails to
 * acquire a device, because a pod on this cluster cannot open `/dev/kvm` at
 * all — the device cgroup refuses the syscall the permission bits appear to
 * allow. Same blocked capabilities, twenty minutes and a build's worth of
 * budget later, and a reason no less confusing.
 *
 * A first blocker is not a decisive one. Reporting the cheapest failure is how
 * a report sends its reader to fix something that changes nothing, which is
 * the same failure mode `ios-host.ts` describes and a worse instance of it:
 * there, the run wasted its own timebox; here it directs somebody to spend an
 * afternoon and a container image on it.
 *
 * So this probe reports **every** prerequisite, and orders the blocking ones
 * so the one that cannot be fixed by packaging comes first.
 *
 * ## ADR 0040 either way
 *
 * A failed preflight does not skip the capabilities. It blocks them, with the
 * missing prerequisites named — the platform's gap, stated as the platform's,
 * not as a fact about the customer's app.
 */
import type { DeviceCommandRunner } from './device.js';
import { defaultDeviceCommandRunner, openable, probeAcceleration } from './device.js';
import { DEFAULT_JDK_RANGE, resolveJdk } from './toolchain.js';

export interface AndroidHostReport {
  /** True when this host can build an Android app and reach it on a device. */
  readonly usable: boolean;
  /** Every prerequisite, present or missing, for the run's notes. */
  readonly checks: readonly { readonly name: string; readonly ok: boolean; readonly detail: string }[];
  /** Why Android cannot run here, phrased as a fact about the runner. `null` when it can. */
  readonly blockedReason: string | null;
}

/**
 * Whether a device could be reached at all, which is the check the other three
 * are only worth having if it passes.
 *
 * An attached device settles it outright: a host with hardware on the end of
 * `adb` needs no emulator and no `/dev/kvm`, so acceleration stops being a
 * question. Only when there is none does the emulator path — and with it
 * KVM — become load-bearing.
 */
function deviceReach(
  adbOk: boolean,
  attached: number,
  emulatorOk: boolean,
  accelerated: boolean,
): { readonly ok: boolean; readonly detail: string } {
  if (!adbOk) {
    return { ok: false, detail: 'adb is not installed on this runner, so no Android device can be reached by any path' };
  }
  if (attached > 0) {
    return { ok: true, detail: `${String(attached)} device(s) are attached to adb, so no emulator is needed` };
  }
  if (!emulatorOk) {
    return {
      ok: false,
      detail: 'no device is attached and the Android emulator is not installed on this runner, so there is nothing to install an app onto',
    };
  }
  if (!accelerated) {
    // Not a preference. ADR 0042 measured an accelerated boot at 96.9-102.9 s
    // against `BOOT_TIMEOUT_MS` of 300 s; unaccelerated is roughly an order of
    // magnitude slower, which puts the boot alone past the timebox. Letting it
    // start would spend the whole budget to arrive at a timeout.
    return {
      ok: false,
      detail:
        'no device is attached and this runner cannot use hardware acceleration, so an emulator would boot roughly an ' +
        'order of magnitude slower than the 5-minute ceiling allows — on this cluster that is the device cgroup ' +
        'refusing /dev/kvm to a pod, which no packaging change fixes (ADR 0042)',
    };
  }
  return { ok: true, detail: 'no device is attached, and an accelerated emulator can be booted' };
}

/**
 * Asks the host what it has.
 *
 * Each check is a real invocation rather than a path test, for the reason
 * `probeIosHost` gives and one of its own: `probeAcceleration` on Linux
 * attempts the `open()` because `test -w` succeeds on a pod where the syscall
 * fails, and a preflight that trusted the permission bits would clear a host
 * that cannot boot anything.
 *
 * `canOpen` is that syscall, and it is a parameter for the same reason
 * `probeAcceleration` exports the seam: the command runner cannot stand in for
 * it, so without it a caller's `runner` decides four checks out of five and the
 * host itself decides the fifth. A test that fixes the first four then asserts
 * on acceleration is really asserting on whichever machine ran it — which is
 * how this probe passed on one CI runner and failed on the KVM-enabled one
 * sharing its labels, with no change in between.
 */
export async function probeAndroidHost(
  runner: DeviceCommandRunner = defaultDeviceCommandRunner,
  platform: NodeJS.Platform = process.platform,
  canOpen: (path: string) => Promise<boolean> = openable,
): Promise<AndroidHostReport> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  const adb = await runner(['adb', '--version'], { timeoutMs: 30_000 }).catch(() => null);
  const adbOk = adb !== null && adb.exitCode === 0;
  checks.push({
    name: 'adb',
    ok: adbOk,
    detail: adbOk ? `adb is installed (${adb.stdout.trim().split('\n')[0] ?? ''})` : 'adb is not installed on this runner',
  });

  // Counted, not just detected: `adb devices` prints a header line always, and
  // an offline or unauthorized entry is not a device an app can be installed
  // onto. Only lines whose state is exactly `device` count.
  const listed = adbOk ? await runner(['adb', 'devices'], { timeoutMs: 30_000 }).catch(() => null) : null;
  const attached =
    listed === null
      ? 0
      : listed.stdout
          .split('\n')
          .slice(1)
          .filter((line) => /^\S+\s+device\s*$/.test(line.trim())).length;

  const emulator = adbOk ? await runner(['emulator', '-version'], { timeoutMs: 30_000 }).catch(() => null) : null;
  const emulatorOk = emulator !== null && emulator.exitCode === 0;
  checks.push({
    name: 'emulator',
    ok: emulatorOk || attached > 0,
    detail:
      attached > 0
        ? `${String(attached)} device(s) attached, so the emulator is not required`
        : emulatorOk
          ? 'the Android emulator is installed'
          : 'the Android emulator is not installed on this runner',
  });

  const acceleration = await probeAcceleration(platform, runner, canOpen);
  checks.push({ name: 'acceleration', ok: acceleration.available, detail: acceleration.detail });

  const reach = deviceReach(adbOk, attached, emulatorOk, acceleration.available);
  checks.push({ name: 'device', ok: reach.ok, detail: reach.detail });

  // The project's own AGP range is not readable yet — the repository has not
  // been prepared at this point — so the preflight asks the broad question
  // ("has this host any JDK a current AGP accepts") and `build.ts` still
  // resolves the exact one. A host with none fails both; a host with one
  // outside *this project's* range passes here and is caught there, which is
  // the right split: only the second is a fact about the project.
  const jdk = await resolveJdk({ ...DEFAULT_JDK_RANGE });
  checks.push({
    name: 'jdk',
    ok: jdk.javaHome !== null,
    detail: jdk.javaHome !== null ? `a usable JDK is installed (${jdk.detail})` : jdk.detail,
  });

  // Ordered, not merely collected. `device` first because it is the one a
  // packaging change cannot answer: a reader who fixes the JDK on a host that
  // cannot reach a device has bought a longer route to the same block.
  const blocking = checks.filter((check) => !check.ok && (check.name === 'device' || check.name === 'jdk'));
  return {
    usable: blocking.length === 0,
    checks,
    blockedReason:
      blocking.length === 0
        ? null
        : `this runner cannot build an Android app and reach it on a device: ${blocking
            .sort((a, b) => (a.name === 'device' ? -1 : b.name === 'device' ? 1 : 0))
            .map((check) => check.detail)
            .join('; ')}`,
  };
}
