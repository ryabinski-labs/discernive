/**
 * The application id, read out of the binary that is about to be installed.
 *
 * ## Why reading the device was not enough
 *
 * `session.ts`'s `resolveInstalledApplicationId` answers the same question by
 * taking the device's package set either side of the install and keeping the
 * package that appeared. That is a reading rather than an inference, and it
 * fixed the bug it was written for (#335): Example's `applicationId` is a
 * Gradle ternary, so `detect.ts` infers `io.example.app` while every built binary
 * declares `io.example.app.direct`, and launching the inference answers
 * `io.example.app has no launchable activity on this device` — a sentence a reader
 * takes as a defect in the app, on a run where the app installed perfectly.
 *
 * It also races, and #339 measured how much. Five identical runs of
 * `scripts/mobile-bringup-spike.ts` against a freshly booted AVD: three ended
 * with *"the install reported success, yet the device holds no new package"*
 * while `adb install` had answered `Success` in about four seconds and the app
 * was sitting on the device. `pm list packages` queried immediately after a
 * streamed install does not always include the new package yet, the two reads
 * return equal sets, and the run reports that absence as a fact about the app:
 * *"its application id could not be determined"*. The same shape as the bug
 * above, one layer along.
 *
 * A file does not race. `aapt2 dump packagename` reads the manifest of the APK
 * this run is holding, which for an AGP build is the `applicationId` and is
 * therefore the package the device ends up with. It answers *before* anything
 * touches the device, which fixes a second defect in passing: the pre-install
 * uninstall targeted the **inferred** id, so on exactly the runs where the
 * inference was wrong it removed nothing and left the previous session's
 * install — with its database and its logged-in session — in place, on a
 * device that is shared host state.
 *
 * ## Nothing is installed to find out
 *
 * `aapt2` ships inside the SDK's versioned `build-tools/` and is not on
 * `PATH`. This module finds it or reports that it did not; it never installs
 * one, for the reason `toolchain.ts` gives about JDKs — naming a missing
 * prerequisite is honest, and silently acquiring one hides how often the fleet
 * is under-provisioned. A host without it falls back to the device read, which
 * is what runs today, and the run says which of the two answered.
 */
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { DeviceCommandRunner } from './device.js';
import { defaultDeviceCommandRunner } from './device.js';

/**
 * Where an Android SDK lives, in the order it is worth looking.
 *
 * The environment comes first and is never merely a fallback:
 * `ANDROID_HOME`/`ANDROID_SDK_ROOT` are how a CI image points at a
 * non-standard location, and `device.ts`'s `TOOLCHAIN_ENV_NAMES` already
 * carries both into every device command this runner spawns — so a host that
 * sets them is already relying on them being read.
 */
export function androidSdkRoots(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): readonly string[] {
  const roots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    join(home, 'Library', 'Android', 'sdk'), // macOS, Android Studio's default
    join(home, 'Android', 'Sdk'), // Linux, Android Studio's default
    '/usr/local/lib/android/sdk', // GitHub-hosted runner images
    '/opt/android-sdk',
  ].filter((root): root is string => root !== undefined && root.length > 0);
  // A host whose ANDROID_HOME *is* the conventional path would otherwise be
  // searched twice, and the second search would be reported as a second place
  // aapt2 was missing from.
  return [...new Set(roots)];
}

/**
 * Orders build-tools directory names newest first.
 *
 * Numeric per segment rather than lexicographic, because as strings `9.0.0`
 * sorts above `35.0.0`: a comparator that got this wrong would pick a
 * decade-old build-tools over the current one on any host that kept both, and
 * would keep working right up until it didn't.
 */
export function compareBuildToolsVersions(a: string, b: string): number {
  const parse = (version: string): number[] =>
    version.split('.').map((part) => {
      const value = Number.parseInt(part, 10);
      return Number.isFinite(value) ? value : -1;
    });
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (right[index] ?? 0) - (left[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export interface Aapt2Resolution {
  /** Path to `aapt2`, or `null` when this host has none. */
  readonly path: string | null;
  /** Stated either way: which build-tools answered is part of what the reading means. */
  readonly detail: string;
}

export interface ResolveAapt2Options {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  /** Explicit roots. When given, `env` and `home` are not consulted, so a test does not depend on this machine's SDK. */
  readonly roots?: readonly string[];
  readonly listDir?: (path: string) => Promise<readonly string[]>;
  readonly exists?: (path: string) => Promise<boolean>;
  readonly runner?: DeviceCommandRunner;
}

/**
 * Finds `aapt2` in the newest build-tools that has one, or on `PATH`.
 *
 * The SDK is searched before `PATH` because it is a filesystem walk with no
 * process spawn and it can name the version it found, which the run reports.
 */
export async function resolveAapt2(options: ResolveAapt2Options = {}): Promise<Aapt2Resolution> {
  const exists =
    options.exists ??
    (async (path: string) => {
      try {
        await stat(path);
        return true;
      } catch {
        return false;
      }
    });
  const listDir = options.listDir ?? ((path: string) => readdir(path));
  const roots = options.roots ?? androidSdkRoots(options.env ?? process.env, options.home ?? homedir());

  const searched: string[] = [];
  for (const root of roots) {
    const buildTools = join(root, 'build-tools');
    let versions: readonly string[];
    try {
      versions = await listDir(buildTools);
    } catch {
      continue;
    }
    searched.push(buildTools);
    for (const version of [...versions].sort(compareBuildToolsVersions)) {
      const candidate = join(buildTools, version, 'aapt2');
      if (await exists(candidate)) {
        return { path: candidate, detail: `aapt2 from build-tools ${version} (${candidate})` };
      }
    }
  }

  // `version`, not `--version`. aapt2 answers an unrecognised option by
  // printing its usage and **exiting 0**, so a probe spelled the usual way
  // would report a working tool on a host that has something else called
  // aapt2 on its PATH entirely.
  const runner = options.runner ?? defaultDeviceCommandRunner;
  const onPath = await runner(['aapt2', 'version'], { timeoutMs: 30_000 }).catch(() => null);
  const banner = onPath?.stdout.trim().split('\n')[0] ?? '';
  if (onPath !== null && onPath.exitCode === 0 && /aapt/i.test(banner)) {
    return { path: 'aapt2', detail: `aapt2 is on PATH (${banner})` };
  }

  return {
    path: null,
    detail:
      searched.length === 0
        ? 'this runner has no Android SDK on any known path and no aapt2 on PATH, so the application id cannot be read from the binary'
        : `this runner has an Android SDK (${searched.join(', ')}) but no aapt2 in any build-tools version, and none on PATH, so the application id cannot be read from the binary`,
  };
}

/**
 * A package name as Android's manifest defines one: two or more dot-separated
 * segments, the first starting with a letter or underscore.
 *
 * Checked rather than trusted, and the thing it guards against is not a
 * malformed id. It is a line of aapt2's own output being launched as one — a
 * wrong id launched silently is precisely the failure
 * `resolveInstalledApplicationId` was written to prevent, and reading the id
 * from a new source must not reintroduce it.
 */
export const PACKAGE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;

export interface ApplicationIdReading {
  /** The id the binary declares, or `null` when it could not be read. */
  readonly applicationId: string | null;
  /** Why, either way — carried into the run's notes when the answer is `null`. */
  readonly detail: string;
}

export interface ReadApplicationIdOptions {
  readonly runner?: DeviceCommandRunner;
  /** Injectable so a test needs no SDK on the machine running it. */
  readonly resolveTool?: () => Promise<Aapt2Resolution>;
}

/** Reads the application id declared by an APK. `null`, with a reason, when it cannot. */
export async function readApplicationIdFromApk(
  apkPath: string,
  options: ReadApplicationIdOptions = {},
): Promise<ApplicationIdReading> {
  const tool = await (options.resolveTool ?? (() => resolveAapt2()))();
  if (tool.path === null) return { applicationId: null, detail: tool.detail };

  const runner = options.runner ?? defaultDeviceCommandRunner;
  const dumped = await runner([tool.path, 'dump', 'packagename', apkPath], { timeoutMs: 60_000 }).catch(
    (error: unknown) => ({
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: 127,
    }),
  );

  if (dumped.exitCode !== 0) {
    const said = (dumped.stderr || dumped.stdout).trim().split('\n').at(-1) ?? '';
    return {
      applicationId: null,
      detail: `aapt2 could not read ${basename(apkPath)} (${said || `exit ${String(dumped.exitCode)}`}), so the application id was not read from the binary`,
    };
  }

  // Every line that could be a package name, rather than the first line.
  // aapt2 makes no promise to print nothing else on stdout, and exactly one
  // candidate is an answer while none or several is not — falling back to the
  // device read says so, where taking the first would be a guess wearing a
  // reading's clothes.
  const candidates = dumped.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => PACKAGE_NAME_RE.test(line));
  const [only] = candidates;
  if (candidates.length !== 1 || only === undefined) {
    return {
      applicationId: null,
      detail: `aapt2 read ${basename(apkPath)} but did not name exactly one package (${dumped.stdout.trim().slice(0, 200) || 'it printed nothing'}), so the application id was not read from the binary`,
    };
  }

  return { applicationId: only, detail: `${basename(apkPath)} declares ${only}, read with ${tool.detail}` };
}
