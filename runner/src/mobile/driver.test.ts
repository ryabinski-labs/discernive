import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DeviceCommandResult, DeviceCommandRunner, DeviceSession } from './device.js';
import {
  AndroidDeviceDriver,
  IosDeviceDriver,
  SCREEN_CAPTURE_LIMIT,
  escapeForDeviceShell,
  evaluateLaunch,
} from './driver.js';

const OK: DeviceCommandResult = { stdout: '', stderr: '', exitCode: 0 };

const androidSession: DeviceSession = {
  platform: 'android',
  serial: 'emulator-5558',
  describe: 'fixture',
  env: { ANDROID_SERIAL: 'emulator-5558' },
};

const iosSession: DeviceSession = {
  platform: 'ios',
  serial: 'A1B2C3D4-5E6F-4A8B-9C0D-1E2F3A4B5C6D',
  describe: 'fixture',
  env: {},
};

function recorder(
  respond: (argv: readonly string[]) => DeviceCommandResult = () => OK,
): { runner: DeviceCommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    runner: (argv) => {
      calls.push([...argv]);
      return Promise.resolve(respond(argv));
    },
  };
}

describe('evaluateLaunch — SC-M05-a: a splash-only or dev-shell launch is not a launch', () => {
  it('rejects a hierarchy showing only the splash view', () => {
    const hierarchy = '<hierarchy><node package="com.example.app" class="android.widget.ImageView" resource-id="com.example.app:id/splash_logo" clickable="false"/></hierarchy>';
    const result = evaluateLaunch(hierarchy, 'com.example.app');
    expect(result.launchReached).toBe(false);
    expect(result.reason).toContain('launch or developer shell screen');
  });

  it('rejects a React Native dev-launcher shell', () => {
    // A dev client is running, and it is not the product. A run that counted
    // this as a launch would report on the harness.
    const hierarchy = '<hierarchy><node package="com.example.app" resource-id="expo-dev-launcher-root" clickable="false"/></hierarchy>';
    expect(evaluateLaunch(hierarchy, 'com.example.app').launchReached).toBe(false);
  });

  it('rejects a hierarchy belonging to another package, however interactive', () => {
    // The launcher's own home screen is full of clickable nodes.
    const hierarchy = '<hierarchy><node package="com.android.launcher3" clickable="true"/></hierarchy>';
    const result = evaluateLaunch(hierarchy, 'com.example.app');
    expect(result.launchReached).toBe(false);
    expect(result.reason).toContain('is not what is on screen');
  });

  it('rejects an empty hierarchy rather than assuming the app rendered', () => {
    expect(evaluateLaunch('', 'com.example.app').launchReached).toBe(false);
    expect(evaluateLaunch('   ', 'com.example.app').reason).toContain('no view hierarchy');
  });

  it('rejects a screen with content but nothing to act on', () => {
    const hierarchy = '<hierarchy><node package="com.example.app" text="Loading" clickable="false" focusable="false"/></hierarchy>';
    const result = evaluateLaunch(hierarchy, 'com.example.app');
    expect(result.launchReached).toBe(false);
    expect(result.reason).toContain('no interactive element');
  });

  it('accepts a real interactive screen', () => {
    const hierarchy =
      '<hierarchy><node package="com.example.app" text="Sign in" clickable="true"/><node package="com.example.app" text="Email" focusable="true"/></hierarchy>';
    const result = evaluateLaunch(hierarchy, 'com.example.app');
    expect(result.launchReached).toBe(true);
    expect(result.reason).toContain('interactive element');
  });

  it('accepts an iOS hierarchy by its element types', () => {
    const hierarchy = '<XCUIElementTypeApplication name="com.example.app"><Button name="Continue"/><TextField name="Email"/></XCUIElementTypeApplication>';
    expect(evaluateLaunch(hierarchy, 'com.example.app').launchReached).toBe(true);
  });

  it('accepts a splash marker when the screen is also interactive', () => {
    // An app whose first screen keeps its splash logo in the tree has still
    // reached something usable; the marker alone is not the test.
    const hierarchy =
      '<hierarchy><node package="com.example.app" resource-id="com.example.app:id/splash_logo"/><node package="com.example.app" text="Get started" clickable="true"/></hierarchy>';
    expect(evaluateLaunch(hierarchy, 'com.example.app').launchReached).toBe(true);
  });
});

describe('AndroidDeviceDriver — SC-M05-b: the device tool is not a shell', () => {
  it('passes a model-supplied string as one argv element, never as a command line', async () => {
    const { runner, calls } = recorder();
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await driver.typeText('; rm -rf /');

    const [argv] = calls;
    expect(argv?.[0]).toBe('adb');
    // The dangerous string is exactly one element. Nothing built a command
    // line out of it, so there is no place for `sh` to split it.
    const text = argv?.at(-1) ?? '';
    // One element carries the whole string. `input text` reads `%s` as a
    // space, which is why the escaped form has no literal spaces left in it —
    // and is exactly why it cannot be split into words by anything downstream.
    expect(argv?.filter((element) => element.includes('rm'))).toHaveLength(1);
    expect(text).toBe(escapeForDeviceShell('; rm -rf /'));
    expect(text).toBe(`';%srm%s-rf%s/'`);
    expect(text.startsWith("'")).toBe(true);
    expect(text.endsWith("'")).toBe(true);
  });

  it('escapes a quote for the device\'s own shell rather than denying a character set', () => {
    // `adb shell` is evaluated by a shell *on the device*, which is the one
    // place a model-supplied string could become a command.
    expect(escapeForDeviceShell("it's")).toBe(`'it'\\''s'`);
    expect(escapeForDeviceShell('a b')).toBe(`'a%sb'`);
    expect(escapeForDeviceShell('$(whoami)')).toBe(`'$(whoami)'`);
  });

  it('addresses this run\'s serial on every single invocation', async () => {
    const { runner, calls } = recorder((argv) => (argv.includes('uiautomator') ? OK : OK));
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await driver.install('/tmp/app.apk');
    await driver.launch('com.example.app');
    await driver.hierarchy();
    await driver.tap(10, 20);
    await driver.pressBack();
    await driver.deviceLog();
    await driver.stop('com.example.app');

    expect(calls.length).toBeGreaterThan(6);
    for (const argv of calls) {
      expect(argv, argv.join(' ')).toContain('-s');
      expect(argv, argv.join(' ')).toContain('emulator-5558');
    }
  });

  it('rounds a fractional coordinate rather than handing adb a decimal it rejects', async () => {
    const { runner, calls } = recorder();
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });
    await driver.tap(10.6, 20.2);
    expect(calls[0]?.slice(-2)).toEqual(['11', '20']);
  });
});

describe('AndroidDeviceDriver — SC-M05-c: an in-app error is a result, not a tool failure', () => {
  it('returns the captured dialog rather than throwing', async () => {
    const dialog =
      '<hierarchy><node package="com.example.app" text="Something went wrong" clickable="false"/><node package="com.example.app" text="Dismiss" clickable="true"/></hierarchy>';
    const { runner } = recorder((argv) => (argv.includes('cat') ? { stdout: dialog, stderr: '', exitCode: 0 } : OK));
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    const result = await driver.hierarchy();

    expect(result.ok).toBe(true);
    expect(result.output).toContain('Something went wrong');
    expect(result.toolError).toBeUndefined();
  });

  it('distinguishes a failed install from an app that behaved badly', async () => {
    const { runner } = recorder((argv) =>
      argv.includes('install')
        ? { stdout: 'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]', stderr: '', exitCode: 0 }
        : OK,
    );
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    const result = await driver.install('/tmp/app.apk');

    // adb exits 0 and prints Failure — a run that trusted the exit code would
    // carry on and drive an app that is not installed.
    expect(result.ok).toBe(false);
    expect(result.toolError).toContain('could not be installed');
  });

  it('names a missing launchable activity as a tool-level failure', async () => {
    const { runner } = recorder((argv) =>
      argv.includes('monkey')
        ? { stdout: '** No activities found to run, monkey aborted.', stderr: '', exitCode: 0 }
        : OK,
    );
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });
    const result = await driver.launch('com.example.app');
    expect(result.ok).toBe(false);
    expect(result.toolError).toContain('no launchable activity');
  });
});

describe('AndroidDeviceDriver — screenshots survive as bytes, not as text', () => {
  it('pulls a PNG to a file rather than reading it off stdout', async () => {
    // A PNG round-tripped through a UTF-8 stdout buffer is a corrupt artifact
    // that still hashes and stores cleanly: evidence that looks like evidence
    // and is not.
    const scratchDir = await mkdtemp(join(tmpdir(), 'driver-test-'));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
    const { runner, calls } = recorder();
    const driver = new AndroidDeviceDriver({
      session: androidSession,
      scratchDir,
      runner: async (argv, options) => {
        const result = await runner(argv, options);
        if (argv.includes('pull')) await writeFile(argv.at(-1) ?? '', png);
        return result;
      },
    });

    const capture = await driver.screenshot();

    expect(capture.png.equals(png)).toBe(true);
    expect(capture.truncated).toBe(false);
    expect(calls.some((argv) => argv.includes('pull'))).toBe(true);
    expect(calls.some((argv) => argv.includes('exec-out'))).toBe(false);
  });

  it('truncates an oversized capture rather than dropping it', async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), 'driver-test-'));
    const png = Buffer.alloc(SCREEN_CAPTURE_LIMIT + 4_096, 0x41);
    const { runner } = recorder();
    const driver = new AndroidDeviceDriver({
      session: androidSession,
      scratchDir,
      runner: async (argv, options) => {
        const result = await runner(argv, options);
        if (argv.includes('pull')) await writeFile(argv.at(-1) ?? '', png);
        return result;
      },
    });

    const capture = await driver.screenshot();

    expect(capture.truncated).toBe(true);
    expect(capture.png.length).toBe(SCREEN_CAPTURE_LIMIT);
  });
});

describe('IosDeviceDriver — the interaction gap is stated, never papered over', () => {
  it('reports why the app can be launched but not driven when Maestro is absent', async () => {
    const { runner } = recorder();
    const driver = new IosDeviceDriver({ session: iosSession, runner, maestroAvailable: false });

    const failure = driver.interactionFailure();

    expect(failure).toContain('simctl cannot tap, type or read a view hierarchy');
    // A screenshot of a launched app is not a driven app, and reporting one as
    // the other is what ADR 0040 exists to stop.
    const tapped = await driver.tap(1, 2);
    expect(tapped.ok).toBe(false);
    expect(tapped.toolError).toBe(failure);
  });

  it('still installs, launches and screenshots without Maestro, since simctl can do those', async () => {
    const { runner, calls } = recorder();
    const driver = new IosDeviceDriver({ session: iosSession, runner, maestroAvailable: false });

    await driver.install('/tmp/App.app');
    await driver.launch('com.example.app');

    expect(calls.every((argv) => argv.includes(iosSession.serial))).toBe(true);
    expect(calls.flat()).not.toContain('booted');
  });

  it('pins every Maestro invocation to this run\'s simulator', async () => {
    const { runner, calls } = recorder();
    const driver = new IosDeviceDriver({ session: iosSession, runner, maestroAvailable: true });

    await driver.hierarchy();

    const maestro = calls.find((argv) => argv[0] === 'maestro');
    expect(maestro).toContain('--device');
    expect(maestro).toContain(iosSession.serial);
  });

  it('writes typed text as a JSON scalar so no quoting rule can turn it into a command', async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), 'driver-test-'));
    let flow = '';
    const driver = new IosDeviceDriver({
      session: iosSession,
      maestroAvailable: true,
      scratchDir,
      runner: async (argv) => {
        if (argv[0] === 'maestro' && argv.includes('test')) {
          const { readFile } = await import('node:fs/promises');
          flow = await readFile(argv.at(-1) ?? '', 'utf8');
        }
        return OK;
      },
    });

    await driver.typeText('"; rm -rf / #');

    expect(flow).toContain(JSON.stringify('"; rm -rf / #'));
    // Nothing a shell ever sees: the string reaches Maestro through a file.
    expect(flow).not.toContain('- inputText: "; rm');
  });
});

/**
 * #275. The parsing here is the whole safeguard: if it returns nothing, the
 * resolver sees no package appear and falls back to the id detection inferred
 * — which is exactly the wrong answer this exists to prevent, arrived at
 * silently.
 */
describe('installedApplicationIds — reading the id off the device instead of the Gradle text', () => {
  it('strips the `package:` prefix adb prints and returns the ids alone', async () => {
    const { runner, calls } = recorder((argv) =>
      argv.includes('packages')
        ? { stdout: 'package:io.example.app.direct\npackage:com.android.settings\n', stderr: '', exitCode: 0 }
        : OK,
    );
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await expect(driver.installedApplicationIds()).resolves.toEqual(['io.example.app.direct', 'com.android.settings']);
    // On this run's serial, like every other invocation.
    expect(calls[0]).toEqual(['adb', '-s', 'emulator-5558', 'shell', 'pm', 'list', 'packages']);
  });

  it('ignores blank lines and anything that is not a package record', async () => {
    // `pm list packages` on a real device prints a trailing newline, and adb
    // has been known to prepend a daemon-start banner.
    const { runner } = recorder(() => ({
      stdout: '* daemon started successfully\n\npackage:io.example.app\n\n',
      stderr: '',
      exitCode: 0,
    }));
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await expect(driver.installedApplicationIds()).resolves.toEqual(['io.example.app']);
  });

  it('answers null, never an empty list, when the device will not say', async () => {
    // The distinction is load-bearing. An empty list means "the device held
    // nothing", which would make the next package to appear look like this
    // install's — so a device that refused to answer must not read as one that
    // answered "none".
    const { runner } = recorder(() => ({ stdout: '', stderr: 'device offline', exitCode: 1 }));
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await expect(driver.installedApplicationIds()).resolves.toBeNull();
  });

  it('answers null on iOS, which has never been asked to install a supplied binary', async () => {
    const { runner, calls } = recorder();
    const driver = new IosDeviceDriver({ session: iosSession, runner, maestroAvailable: true });

    await expect(driver.installedApplicationIds()).resolves.toBeNull();
    // And costs nothing: no simctl call is made to find that out.
    expect(calls).toEqual([]);
  });
});

describe('swipe — #336: reaching the control below the fold', () => {
  it('sends the whole gesture to adb as one argv, duration included', async () => {
    const { runner, calls } = recorder();
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await expect(driver.swipe({ x: 540, y: 1800 }, { x: 540, y: 600 })).resolves.toMatchObject({ ok: true });

    expect(calls).toEqual([
      ['adb', '-s', 'emulator-5558', 'shell', 'input', 'swipe', '540', '1800', '540', '600', '300'],
    ]);
  });

  it('always passes a duration, so a scroll is not a fling on one image and a scroll on another', async () => {
    // The argument is optional to `input swipe`, and what an image picks when
    // it is omitted differs by API level. Two emulators disagreeing about
    // whether the list kept moving is exactly the kind of difference that gets
    // written up as the product behaving differently.
    const { runner, calls } = recorder();
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await driver.swipe({ x: 100, y: 200 }, { x: 100, y: 100 }, 900);

    expect(calls[0]?.at(-1)).toBe('900');
  });

  it('rounds every coordinate, because adb takes integers and a float is a parse error on the device', async () => {
    const { runner, calls } = recorder();
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    await driver.swipe({ x: 539.6, y: 1800.4 }, { x: 540.5, y: 600.49 }, 300.7);

    expect(calls[0]?.slice(-5)).toEqual(['540', '1800', '541', '600', '301']);
  });

  it('reports a device that refused the gesture as not ok', async () => {
    const { runner } = recorder(() => ({ stdout: '', stderr: 'Error: Injecting to another application requires INJECT_EVENTS', exitCode: 1 }));
    const driver = new AndroidDeviceDriver({ session: androidSession, runner });

    const result = await driver.swipe({ x: 1, y: 2 }, { x: 1, y: 3 });

    expect(result.ok).toBe(false);
    expect(result.output).toContain('INJECT_EVENTS');
  });

  it('writes iOS as Maestro\'s absolute start/end pair, which its deserializer accepts only without a %', async () => {
    // Maestro reads either a direction or a start/end pair, never both, and
    // refuses a relative coordinate whose `%` is missing. Absolute pixels are
    // what this interface carries, so the absolute form is what is written.
    const flows: string[] = [];
    const runner: DeviceCommandRunner = async (argv) => {
      const path = argv.at(-1);
      if (argv[0] === 'maestro' && argv.includes('test') && path !== undefined) {
        flows.push(await readFile(path, 'utf8'));
      }
      return OK;
    };
    const driver = new IosDeviceDriver({ session: iosSession, runner, maestroAvailable: true });

    await expect(driver.swipe({ x: 200, y: 900 }, { x: 200, y: 300 })).resolves.toMatchObject({ ok: true });

    expect(flows).toHaveLength(1);
    expect(flows[0]).toContain('- swipe:\n    start: 200,900\n    end: 200,300\n    duration: 300\n');
    expect(flows[0]).not.toContain('%');
    expect(flows[0]).not.toContain('direction');
  });

  it('refuses on an iOS host with no Maestro, rather than reporting a gesture it never made', async () => {
    const { runner, calls } = recorder();
    const driver = new IosDeviceDriver({ session: iosSession, runner, maestroAvailable: false });

    const result = await driver.swipe({ x: 1, y: 2 }, { x: 1, y: 3 });

    expect(result.ok).toBe(false);
    expect(result.toolError).toContain('Maestro');
    expect(calls).toEqual([]);
  });
});
