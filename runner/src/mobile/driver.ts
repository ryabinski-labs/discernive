/**
 * FR-M5 — installing the app, launching it to something interactive, and
 * driving it. The device half; `../tools/device-capture.ts` is the tool half.
 *
 * OQ-M4, answered
 * ---------------
 * The epic left open whether to drive through UiAutomator2/XCUITest directly
 * or through Maestro. The answer here is *per platform, behind one interface*,
 * and the reason is availability rather than preference:
 *
 * - **Android is driven directly through `adb`.** `input tap`, `input text`
 *   and `uiautomator dump` are on every emulator image, and `adb` is already
 *   a hard requirement because it is what boots and addresses the device. A
 *   harness would add a dependency to do what the platform can already do.
 * - **iOS is driven through Maestro.** `simctl` can install, launch, screenshot
 *   and terminate, and cannot tap, type, or read a view hierarchy — there is
 *   no first-party equivalent of `uiautomator dump`. Something has to bridge
 *   XCUITest, and Maestro is the smallest thing that does.
 *
 * The asymmetry is real and is not hidden: `IosDeviceDriver` reports its
 * interaction surface as unavailable when Maestro is absent, which blocks the
 * iOS capabilities per ADR 0040 rather than quietly reporting on an app it
 * could see but not touch. A screenshot of a launched app is not a driven app.
 *
 * Not a shell (SC-M05-b)
 * ----------------------
 * Every action is an argv array, exactly as `../tools/cli-capture.ts` does it.
 * A model-supplied string — the text to type, an element's label — is one argv
 * element and is never concatenated into a command line. `adb shell` is the
 * one place this is genuinely delicate: `adb shell input text foo; rm -rf /`
 * *is* interpreted by a shell on the device, so text is escaped for the
 * device's own shell before it is passed, and the test asserts the raw string
 * survives as a single element.
 */
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceCommandRunner, DeviceSession } from './device.js';
import { defaultDeviceCommandRunner } from './device.js';

/** Ceiling on a screen capture, matching the artifact ceiling the recorder writes under. */
export const SCREEN_CAPTURE_LIMIT = 768 * 1024;

/** Ceiling on a device log excerpt. */
export const DEVICE_LOG_LIMIT = 256 * 1024;

/**
 * How long a swipe's finger stays down, in milliseconds.
 *
 * The distinction this number makes is between a scroll and a fling. Under
 * roughly 150ms both platforms hand the gesture to their fling detector, the
 * content keeps moving after the finger lifts, and the screenshot every
 * interaction tool takes afterwards is of a screen that had not settled — an
 * artifact that looks like evidence of a position the run never actually saw.
 */
export const SWIPE_DURATION_MS = 300;

/** A point in device pixels, read from the `bounds` a hierarchy reports. */
export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface DeviceActionResult {
  readonly ok: boolean;
  /** What the device or its tooling said. A product error dialog is a `true` with content, not a `false`. */
  readonly output: string;
  /** Present when the *tool* failed, as distinct from the product behaving badly. */
  readonly toolError?: string;
}

export interface ScreenCapture {
  /** PNG bytes. */
  readonly png: Buffer;
  readonly truncated: boolean;
}

/**
 * What a platform must be able to do for its capabilities to be scored.
 *
 * Deliberately small. Anything that cannot be expressed here — a gesture, a
 * permission grant, a push payload — is a later addition rather than an escape
 * hatch, because an escape hatch that takes a command string is a shell.
 */
export interface DeviceDriver {
  readonly session: DeviceSession;
  /** Why this device cannot be driven, or `null` when it can. Read before any capability is scored. */
  interactionFailure(): string | null;
  /**
   * Removes any existing copy of the app before this run installs its own.
   *
   * Not tidiness. A device is persistent host state that outlives a run, and
   * the first live run of this pipeline failed on exactly that:
   * `INSTALL_FAILED_UPDATE_INCOMPATIBLE — existing package io.example.app
   * signatures do not match newer version`, because a previous QA session had
   * left a build signed by a different debug keystore installed. Left in
   * place, an older build also carries its own database, its own logged-in
   * session and its own cached state — so a run could report on a screen the
   * build under test never rendered.
   */
  uninstall(applicationId: string): Promise<DeviceActionResult>;
  install(artifactPath: string): Promise<DeviceActionResult>;
  /**
   * The application ids the device currently holds, or `null` where the
   * platform cannot be asked.
   *
   * `./detect.ts` derives an application id from the repository's Gradle text,
   * and that text is not always a literal: Example's `applicationId` is a
   * ternary on a Gradle property, so detection falls back to `namespace` and
   * infers `io.example.app` while every published binary declares
   * `io.example.app.direct`. An inference is good enough for choosing what to
   * uninstall. It is not good enough for choosing what to launch — launching a
   * package the artifact does not contain answers `has no launchable activity
   * on this device`, which reads as a defect in the app under test and is a
   * defect in the inference.
   *
   * So `./session.ts` reads this set on either side of the install and treats
   * the package that appeared as the truth. `null` means the platform has no
   * cheap way to be asked, and the caller keeps the inference and says so.
   */
  installedApplicationIds(): Promise<readonly string[] | null>;
  /** Starts the app and returns once it is running — not once it is interactive; that is `launchReached`. */
  launch(applicationId: string): Promise<DeviceActionResult>;
  /** The current view hierarchy, as the platform's own text. */
  hierarchy(): Promise<DeviceActionResult>;
  screenshot(): Promise<ScreenCapture>;
  tap(x: number, y: number): Promise<DeviceActionResult>;
  /**
   * Drags one finger from `from` to `to`, which is the only way anything below
   * the fold is reached.
   *
   * This was missing until #336, and it was not one gesture absent from a list
   * of gestures. A live run against Example stopped on its Community Standards
   * screen: a `ScrollView` holding zero `clickable="true"` nodes, because the
   * accept control is below the fold. Every app whose first screen scrolls to
   * its primary action — an entirely ordinary onboarding pattern, and the first
   * screen of this platform's own flagship mobile target — could not be driven
   * past that screen. The run reported "no clickable node with usable bounds",
   * which reads as the product having shipped a screen with nothing to tap. It
   * had shipped a screen this harness could not scroll, and reporting the
   * second as the first is the failure this platform exists to catch.
   *
   * Pixels, as `tap` takes them, so both read from the same `bounds`. To reveal
   * content *below* the fold the finger travels *up* — a larger `y` to a
   * smaller one.
   */
  swipe(from: ScreenPoint, to: ScreenPoint, durationMs?: number): Promise<DeviceActionResult>;
  typeText(text: string): Promise<DeviceActionResult>;
  pressBack(): Promise<DeviceActionResult>;
  /** Device log since the app started, for evidence and for crash detection. */
  deviceLog(): Promise<string>;
  stop(applicationId: string): Promise<DeviceActionResult>;
}

/**
 * SC-M05-a — whether a launch actually reached something a user could use.
 *
 * A launched process is not a launched app. A splash screen, a React Native
 * dev-client shell, and a crash-and-restart loop all satisfy "the process is
 * running", and all three would let a run report on an interface it never saw.
 * The test is for *interactive* content: named, actionable nodes that are not
 * the launch screen.
 *
 * Kept as a pure function over the hierarchy text so it is testable without a
 * device, and so both platforms are judged by the same rule.
 */
export const LAUNCH_SCREEN_MARKERS: readonly string[] = [
  'splash',
  'launchscreen',
  'launch_screen',
  'bootsplash',
  'devlauncher',
  'devmenu',
  'expo-dev-launcher',
  'react-native-dev',
];

export interface LaunchReadiness {
  readonly launchReached: boolean;
  readonly reason: string;
}

export function evaluateLaunch(hierarchy: string, applicationId: string): LaunchReadiness {
  const text = hierarchy.trim();
  if (text.length === 0) {
    return { launchReached: false, reason: 'the device returned no view hierarchy, so nothing is known to have rendered' };
  }
  const lower = text.toLowerCase();
  if (!lower.includes(applicationId.toLowerCase())) {
    return {
      launchReached: false,
      reason: `the foreground view hierarchy does not belong to ${applicationId}, so the app is not what is on screen`,
    };
  }

  // Interactive nodes: clickable/enabled Android nodes, or iOS elements with a
  // label. A screen with none of them is showing something, but nothing a
  // journey could act on.
  const interactive =
    (text.match(/clickable="true"/g) ?? []).length +
    (text.match(/\bfocusable="true"/g) ?? []).length +
    (text.match(/<(Button|TextField|SecureTextField|Cell|Link|Tab)\b/g) ?? []).length;

  const onlyLaunchScreen =
    LAUNCH_SCREEN_MARKERS.some((marker) => lower.includes(marker)) && interactive === 0;

  if (onlyLaunchScreen) {
    return {
      launchReached: false,
      reason: 'the only view on screen is a launch or developer shell screen, so the app has not reached an interactive screen',
    };
  }
  if (interactive === 0) {
    return {
      launchReached: false,
      reason: 'the view hierarchy contains no interactive element, so there is nothing on screen a journey could act on',
    };
  }
  return { launchReached: true, reason: `${String(interactive)} interactive element(s) are on screen` };
}

/**
 * Escapes text for the device's own shell.
 *
 * `adb shell input text ...` is genuinely evaluated by a shell *on the
 * device*, so this is the one place where a model-supplied string could become
 * a command if it were passed through untouched. Single-quoting with the
 * standard `'\''` break is exact rather than a denylist of dangerous
 * characters; `input text` also reads `%s` as a space, which is a separate
 * quirk of the same tool.
 */
export function escapeForDeviceShell(text: string): string {
  return `'${text.replace(/'/g, `'\\''`).replace(/ /g, '%s')}'`;
}

export interface AndroidDriverConfig {
  readonly session: DeviceSession;
  readonly runner?: DeviceCommandRunner;
  /** Where a screenshot is staged before it is read. Injectable for tests. */
  readonly scratchDir?: string;
}

/** Android, driven directly through `adb`. No harness, because none is needed. */
export class AndroidDeviceDriver implements DeviceDriver {
  readonly session: DeviceSession;
  private readonly runner: DeviceCommandRunner;
  private readonly scratchDir: string;

  constructor(config: AndroidDriverConfig) {
    this.session = config.session;
    this.runner = config.runner ?? defaultDeviceCommandRunner;
    this.scratchDir = config.scratchDir ?? tmpdir();
  }

  /** `adb` is a hard requirement for booting the device at all, so if the device exists it can be driven. */
  interactionFailure(): string | null {
    return null;
  }

  private adb(...args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.runner(['adb', '-s', this.session.serial, ...args], { timeoutMs: 120_000 });
  }

  async installedApplicationIds(): Promise<readonly string[] | null> {
    const result = await this.adb('shell', 'pm', 'list', 'packages');
    // A device that will not answer is reported as unasked rather than as
    // holding nothing: an empty list here would read as "the install added a
    // package" for whatever appeared next, which is the opposite of the truth.
    if (result.exitCode !== 0) return null;
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('package:'))
      .map((line) => line.slice('package:'.length))
      .filter((id) => id.length > 0);
  }

  async uninstall(applicationId: string): Promise<DeviceActionResult> {
    // A package that was not there is a clean start, not a failure — `adb
    // uninstall` says "Failure [DELETE_FAILED_INTERNAL_ERROR]" for an absent
    // package and that is the ordinary case on a fresh device.
    const result = await this.adb('uninstall', applicationId);
    return { ok: true, output: `${result.stdout}${result.stderr}` };
  }

  async install(artifactPath: string): Promise<DeviceActionResult> {
    // `-r` replaces an existing install, `-t` allows a test-only build, and
    // `-g` grants the manifest's runtime permissions up front — an app that
    // stops on a permission dialog it was never going to be granted is a
    // harness artefact, not a product defect. Permission *denial* is a
    // separate scenario driven deliberately.
    const result = await this.adb('install', '-r', '-t', '-g', artifactPath);
    const output = `${result.stdout}${result.stderr}`;
    return result.exitCode === 0 && !/Failure/i.test(output)
      ? { ok: true, output }
      : { ok: false, output, toolError: `the app could not be installed (${output.trim() || `exit ${String(result.exitCode)}`})` };
  }

  /**
   * Starts the app through its resolved launcher activity.
   *
   * Not `monkey`. `adb shell monkey -p <pkg> -c LAUNCHER 1` is the form every
   * runbook reaches for and it is the wrong tool here: it is a fuzzer being
   * used as a launcher, it reports success on stdout while starting nothing,
   * and it has no way to say *why*. The first live run of this pipeline sat
   * through ten readiness polls looking at the Android home screen because of
   * it, with monkey's own output claiming it had run.
   *
   * `cmd package resolve-activity` asks the device which component the
   * launcher would start — so the run uses the same entry point a user does,
   * rather than one guessed from the manifest — and `am start -W` waits for
   * the start to complete and reports a real error when it does not.
   */
  async launch(applicationId: string): Promise<DeviceActionResult> {
    const resolved = await this.adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', applicationId);
    const component = resolved.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith(`${applicationId}/`))
      .at(-1);
    if (component === undefined) {
      return {
        ok: false,
        output: `${resolved.stdout}${resolved.stderr}`,
        toolError: `${applicationId} has no launchable activity on this device`,
      };
    }
    const result = await this.adb('shell', 'am', 'start', '-W', '-n', component);
    const output = `${result.stdout}${result.stderr}`;
    return /Error:|Warning: Activity not started|does not exist/i.test(output)
      ? { ok: false, output, toolError: `${component} could not be started (${output.trim()})` }
      : { ok: true, output };
  }

  async hierarchy(): Promise<DeviceActionResult> {
    // Dumped to the device and read back rather than to `/dev/tty`: the tty
    // form interleaves uiautomator's own status line with the XML, and a
    // hierarchy that fails to parse looks like an app with no views.
    const dump = await this.adb('shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml');
    if (dump.exitCode !== 0) {
      return { ok: false, output: `${dump.stdout}${dump.stderr}`, toolError: 'the view hierarchy could not be dumped' };
    }
    const read = await this.adb('shell', 'cat', '/sdcard/window_dump.xml');
    return { ok: read.exitCode === 0, output: read.stdout };
  }

  async screenshot(): Promise<ScreenCapture> {
    const staged = join(this.scratchDir, `screen-${this.session.serial}-${String(process.hrtime.bigint())}.png`);
    // Via a file rather than `exec-out`: the runner's command layer collects
    // stdout as a UTF-8 string, and a PNG round-tripped through one is a
    // corrupt artifact that still hashes and stores cleanly — evidence that
    // looks like evidence and is not.
    await this.adb('shell', 'screencap', '-p', '/sdcard/screen.png');
    await this.adb('pull', '/sdcard/screen.png', staged);
    try {
      const png = await readFile(staged);
      return png.length > SCREEN_CAPTURE_LIMIT
        ? { png: png.subarray(0, SCREEN_CAPTURE_LIMIT), truncated: true }
        : { png, truncated: false };
    } finally {
      await rm(staged, { force: true });
    }
  }

  async tap(x: number, y: number): Promise<DeviceActionResult> {
    const result = await this.adb('shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y)));
    return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
  }

  async swipe(from: ScreenPoint, to: ScreenPoint, durationMs = SWIPE_DURATION_MS): Promise<DeviceActionResult> {
    // `input swipe` takes its duration as a trailing argument and treats it as
    // optional; it is always passed here, because the default an image picks
    // when it is omitted varies by API level and a fling on one emulator and a
    // scroll on another is the kind of difference that gets read as a product
    // behaving differently.
    const result = await this.adb(
      'shell',
      'input',
      'swipe',
      String(Math.round(from.x)),
      String(Math.round(from.y)),
      String(Math.round(to.x)),
      String(Math.round(to.y)),
      String(Math.round(durationMs)),
    );
    return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
  }

  async typeText(text: string): Promise<DeviceActionResult> {
    const result = await this.adb('shell', 'input', 'text', escapeForDeviceShell(text));
    return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
  }

  async pressBack(): Promise<DeviceActionResult> {
    const result = await this.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
  }

  async deviceLog(): Promise<string> {
    // `-d` dumps and exits rather than streaming. `*:W` drops the debug noise
    // that would fill the ceiling before anything interesting appeared.
    const result = await this.adb('logcat', '-d', '-v', 'time', '*:W');
    const text = `${result.stdout}${result.stderr}`;
    return text.length > DEVICE_LOG_LIMIT
      ? `${text.slice(-DEVICE_LOG_LIMIT)}\n\n[earlier device log omitted; ${String(DEVICE_LOG_LIMIT)}-byte ceiling]`
      : text;
  }

  async stop(applicationId: string): Promise<DeviceActionResult> {
    const result = await this.adb('shell', 'am', 'force-stop', applicationId);
    return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
  }
}

export interface IosDriverConfig {
  readonly session: DeviceSession;
  readonly runner?: DeviceCommandRunner;
  readonly scratchDir?: string;
  /**
   * Whether a Maestro binary is on this host. Resolved by the caller so the
   * driver stays testable without one — and so its absence is a *stated*
   * blocked reason rather than a failure mid-journey.
   */
  readonly maestroAvailable: boolean;
}

/**
 * iOS, driven through `simctl` for lifecycle and Maestro for interaction.
 *
 * The split is not a design preference; it is what the toolchain offers.
 * `simctl` installs, launches, screenshots and terminates and cannot tap,
 * type, or read a hierarchy. When Maestro is absent, `interactionFailure()`
 * says so and the iOS capabilities are blocked — a screenshot of a launched
 * app is not a driven app, and reporting one as the other is precisely what
 * ADR 0040 exists to stop.
 */
export class IosDeviceDriver implements DeviceDriver {
  readonly session: DeviceSession;
  private readonly runner: DeviceCommandRunner;
  private readonly scratchDir: string;
  private readonly maestroAvailable: boolean;

  constructor(config: IosDriverConfig) {
    this.session = config.session;
    this.runner = config.runner ?? defaultDeviceCommandRunner;
    this.scratchDir = config.scratchDir ?? tmpdir();
    this.maestroAvailable = config.maestroAvailable;
  }

  interactionFailure(): string | null {
    return this.maestroAvailable
      ? null
      : 'this host has no Maestro binary, and simctl cannot tap, type or read a view hierarchy, so the app could be launched but never driven';
  }

  private simctl(...args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.runner(['xcrun', 'simctl', ...args], { timeoutMs: 120_000 });
  }

  private maestro(...args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    // `--device` is what keeps a Maestro invocation on this run's simulator
    // rather than on whichever one is booted, which is the same rule
    // `./device.ts` enforces for simctl.
    return this.runner(['maestro', '--device', this.session.serial, ...args], { timeoutMs: 120_000 });
  }

  installedApplicationIds(): Promise<readonly string[] | null> {
    // `simctl listapps` answers with a plist keyed by bundle id rather than a
    // list, and this platform has never installed a supplied `.ipa` at all —
    // `./artifact.ts` refuses a device build outright rather than accept it and
    // fail at install. Parsing that plist is worth doing when the iOS half of
    // the epic reaches a supplied binary; until then `null` says the device was
    // not asked, which is the honest answer and the one that keeps a stated
    // inference from being reported as a reading.
    return Promise.resolve(null);
  }

  async uninstall(applicationId: string): Promise<DeviceActionResult> {
    const result = await this.simctl('uninstall', this.session.serial, applicationId);
    return { ok: true, output: `${result.stdout}${result.stderr}` };
  }

  async install(artifactPath: string): Promise<DeviceActionResult> {
    const result = await this.simctl('install', this.session.serial, artifactPath);
    const output = `${result.stdout}${result.stderr}`;
    return result.exitCode === 0
      ? { ok: true, output }
      : { ok: false, output, toolError: `the app could not be installed (${output.trim() || `exit ${String(result.exitCode)}`})` };
  }

  async launch(applicationId: string): Promise<DeviceActionResult> {
    const result = await this.simctl('launch', this.session.serial, applicationId);
    const output = `${result.stdout}${result.stderr}`;
    return result.exitCode === 0
      ? { ok: true, output }
      : { ok: false, output, toolError: `${applicationId} could not be launched (${output.trim()})` };
  }

  async hierarchy(): Promise<DeviceActionResult> {
    const failure = this.interactionFailure();
    if (failure !== null) return { ok: false, output: '', toolError: failure };
    const result = await this.maestro('hierarchy');
    return { ok: result.exitCode === 0, output: result.stdout };
  }

  async screenshot(): Promise<ScreenCapture> {
    const staged = join(this.scratchDir, `screen-${this.session.serial}-${String(process.hrtime.bigint())}.png`);
    await this.simctl('io', this.session.serial, 'screenshot', '--type=png', staged);
    try {
      const png = await readFile(staged);
      return png.length > SCREEN_CAPTURE_LIMIT
        ? { png: png.subarray(0, SCREEN_CAPTURE_LIMIT), truncated: true }
        : { png, truncated: false };
    } finally {
      await rm(staged, { force: true });
    }
  }

  async tap(x: number, y: number): Promise<DeviceActionResult> {
    return this.viaFlow(`- tapOn:\n    point: ${String(Math.round(x))},${String(Math.round(y))}\n`);
  }

  async swipe(from: ScreenPoint, to: ScreenPoint, durationMs = SWIPE_DURATION_MS): Promise<DeviceActionResult> {
    // Maestro's `swipe` reads either a direction or a start/end pair, and the
    // pair may be absolute pixels or percentages — its deserializer refuses a
    // percentage that is missing its `%`, and refuses a direction given
    // alongside coordinates. Absolute pixels are what this interface carries,
    // so the absolute form is the one written, matching `tap` above.
    return this.viaFlow(
      `- swipe:\n` +
        `    start: ${String(Math.round(from.x))},${String(Math.round(from.y))}\n` +
        `    end: ${String(Math.round(to.x))},${String(Math.round(to.y))}\n` +
        `    duration: ${String(Math.round(durationMs))}\n`,
    );
  }

  async typeText(text: string): Promise<DeviceActionResult> {
    // The text is written into a YAML scalar as a JSON string, which is valid
    // YAML and is exact — no quoting rule of its own to get wrong, and nothing
    // a shell ever sees.
    return this.viaFlow(`- inputText: ${JSON.stringify(text)}\n`);
  }

  async pressBack(): Promise<DeviceActionResult> {
    return this.viaFlow('- back\n');
  }

  /** Maestro drives from a flow file; one step per action keeps each action individually attributable. */
  private async viaFlow(step: string): Promise<DeviceActionResult> {
    const failure = this.interactionFailure();
    if (failure !== null) return { ok: false, output: '', toolError: failure };
    const path = join(this.scratchDir, `step-${String(process.hrtime.bigint())}.yaml`);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, `appId: "*"\n---\n${step}`, { flag: 'wx' });
    try {
      const result = await this.maestro('test', path);
      return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
    } finally {
      await rm(path, { force: true });
    }
  }

  async deviceLog(): Promise<string> {
    const result = await this.runner(
      ['xcrun', 'simctl', 'spawn', this.session.serial, 'log', 'show', '--last', '5m', '--style', 'compact'],
      { timeoutMs: 60_000 },
    );
    const text = `${result.stdout}${result.stderr}`;
    return text.length > DEVICE_LOG_LIMIT
      ? `${text.slice(-DEVICE_LOG_LIMIT)}\n\n[earlier device log omitted; ${String(DEVICE_LOG_LIMIT)}-byte ceiling]`
      : text;
  }

  async stop(applicationId: string): Promise<DeviceActionResult> {
    const result = await this.simctl('terminate', this.session.serial, applicationId);
    return { ok: result.exitCode === 0, output: `${result.stdout}${result.stderr}` };
  }
}
