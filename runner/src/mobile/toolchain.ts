/**
 * Choosing the JDK an Android build runs under.
 *
 * Why this is not just `JAVA_HOME`
 * --------------------------------
 * The first live run of `./build.ts` against a real React Native app got 237
 * Gradle tasks in and failed on `JdkImageTransform`, because the host's
 * default `JAVA_HOME` was a JDK newer than the project's Android Gradle Plugin
 * supports. The build was correct, the app was fine, and the report would have
 * said the customer's app does not build.
 *
 * That is the failure mode this module exists to prevent, and it is the same
 * one ADR 0040 is about one layer up: the platform must not describe its own
 * gap as a fact about the product. So the JDK is *resolved* against what the
 * project asks for rather than inherited, and when no suitable one is present
 * the build says so in those words instead of failing obscurely.
 *
 * Deliberately not a JDK installer
 * --------------------------------
 * Nothing here downloads a JDK. A runner that provisions toolchains
 * mid-run has a different failure surface and a different cost model, and
 * OQ-M2 already says the build success rate over a real corpus is unknown.
 * Naming the missing prerequisite is honest; silently acquiring one hides how
 * often the fleet is under-provisioned.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The newest JDK feature version the Android Gradle Plugin is known to build
 * under, by AGP major version.
 *
 * AGP pins this hard: it runs Gradle's `JdkImageTransform` over the platform's
 * `core-for-system-modules.jar`, and a JDK past the supported ceiling fails
 * that transform outright rather than warning. The floor matters too — AGP 8
 * requires 17 — so this is a range, not a maximum.
 */
export const AGP_JDK_RANGE: readonly { agpMajor: number; min: number; max: number }[] = [
  { agpMajor: 7, min: 11, max: 17 },
  { agpMajor: 8, min: 17, max: 21 },
  { agpMajor: 9, min: 17, max: 21 },
];

/** Used when the project's AGP version cannot be read. 17 and 21 are the two LTS releases every current AGP accepts. */
export const DEFAULT_JDK_RANGE = { min: 17, max: 21 } as const;

// Covers both declaration styles: `classpath 'com.android.tools.build:gradle:8.7.2'`
// and `id("com.android.application") version "8.5.0"` — the closing paren
// between the id and the version is why this is not a simple separator class.
const AGP_VERSION_RE = /com\.android\.(?:tools\.build:gradle|application)["')\s]*(?:version\s*)?["':=\s]*(\d+)\.\d+/;
const AGP_CATALOG_RE = /agp\s*=\s*["'](\d+)\.\d+/;

/** Reads the project's AGP major version from a Gradle build file or version catalog. `null` when it does not say. */
export function readAgpMajor(text: string): number | null {
  const raw = AGP_VERSION_RE.exec(text)?.[1] ?? AGP_CATALOG_RE.exec(text)?.[1];
  if (raw === undefined) return null;
  const major = Number.parseInt(raw, 10);
  return Number.isFinite(major) ? major : null;
}

export function jdkRangeFor(agpMajor: number | null): { min: number; max: number } {
  if (agpMajor === null) return { ...DEFAULT_JDK_RANGE };
  const entry = AGP_JDK_RANGE.find((candidate) => candidate.agpMajor === agpMajor);
  return entry === undefined ? { ...DEFAULT_JDK_RANGE } : { min: entry.min, max: entry.max };
}

export interface JdkCandidate {
  readonly home: string;
  readonly featureVersion: number;
}

/**
 * Where JDKs live on a host, in the order they are worth trying.
 *
 * Android Studio's bundled JBR is first and that is not an accident: on the
 * development host it is the *only* JDK in the supported range, while
 * `/usr/libexec/java_home` reports a newer one that AGP refuses. A resolver
 * that trusted the OS default would pick the broken one every time.
 */
export const JDK_SEARCH_PATHS: readonly string[] = [
  '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
  '/Library/Java/JavaVirtualMachines',
  '/usr/lib/jvm',
  '/opt/java',
];

/**
 * `JAVA_HOME` as a *candidate*, never as an override.
 *
 * The distinction is the whole point. Trusting `JAVA_HOME` outright is what
 * the comment above warns against and what `BuildFailureKind` was written
 * about — a host default outside the project's range fails 237 Gradle tasks
 * later, on `JdkImageTransform`. Ignoring it entirely is the opposite error,
 * and it is the one that was measured: on the #247 bring-up host
 * `actions/setup-java` had installed Temurin 17 into the runner tool cache and
 * pointed `JAVA_HOME` at it, the project wanted 17-21, and the build was
 * refused with "this runner has no JDK on any known path" because none of the
 * four paths above exists on that machine.
 *
 * Returned as one more root, so it goes through the same `release`-file read
 * and the same range filter as everything else. A `JAVA_HOME` on JDK 24 for a
 * 17-21 project is still rejected, exactly as it is today.
 *
 * The tool cache itself is deliberately not searched: its layout is
 * `<cache>/Java_Temurin-Hotspot_jdk/<version>/<arch>/release`, three levels
 * below the root, and the walk below descends one. Half-finding it would be
 * worse than not looking.
 */
export function jdkRootsFromEnv(env: Readonly<Record<string, string | undefined>>): string[] {
  const javaHome = env.JAVA_HOME;
  return javaHome === undefined || javaHome.length === 0 ? [] : [javaHome];
}

/** Reads a JDK's feature version out of its `release` file, which every JDK since 9 ships. */
export async function readJdkVersion(
  home: string,
  readRelease: (path: string) => Promise<string>,
): Promise<number | null> {
  try {
    const text = await readRelease(join(home, 'release'));
    const raw = /JAVA_VERSION="?(\d+)/.exec(text)?.[1];
    if (raw === undefined) return null;
    const version = Number.parseInt(raw, 10);
    return Number.isFinite(version) ? version : null;
  } catch {
    return null;
  }
}

export interface JdkResolution {
  /** The JDK to build under, or `null` when the host has none in range. */
  readonly javaHome: string | null;
  /** Stated for the report either way — a chosen JDK is part of what a build result means. */
  readonly detail: string;
  readonly candidates: readonly JdkCandidate[];
}

/**
 * Picks the highest JDK within the project's supported range.
 *
 * Highest rather than lowest: a newer JDK inside the range compiles faster and
 * is likelier to be the one the project's own CI uses. Outside the range it is
 * not a preference at all — AGP will not run.
 */
export async function resolveJdk(
  range: { min: number; max: number },
  options: {
    /**
     * Explicit roots. When given they are used verbatim and `env` is not
     * consulted, which is what keeps a test that injects them from depending
     * on whichever JDK the machine running the test happens to have.
     */
    readonly searchPaths?: readonly string[];
    /** Defaults to `process.env`. Only `JAVA_HOME` is read; see `jdkRootsFromEnv`. */
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly listDir?: (path: string) => Promise<string[]>;
    readonly readRelease?: (path: string) => Promise<string>;
    readonly exists?: (path: string) => Promise<boolean>;
  } = {},
): Promise<JdkResolution> {
  const listDir = options.listDir ?? ((path: string) => readdir(path));
  const readRelease = options.readRelease ?? (async (path: string) => (await import('node:fs/promises')).readFile(path, 'utf8'));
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

  const homes: string[] = [];
  const roots =
    options.searchPaths ?? [...jdkRootsFromEnv(options.env ?? process.env), ...JDK_SEARCH_PATHS];
  for (const base of roots) {
    if (await exists(join(base, 'release'))) {
      homes.push(base);
      continue;
    }
    // A directory of JDKs, as `/Library/JavaVirtualMachines` and `/usr/lib/jvm`
    // both are. `Contents/Home` is the macOS bundle layout; the bare path is
    // the Linux one.
    let entries: string[];
    try {
      entries = await listDir(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      for (const suffix of ['Contents/Home', '']) {
        const home = suffix.length === 0 ? join(base, entry) : join(base, entry, suffix);
        if (await exists(join(home, 'release'))) homes.push(home);
      }
    }
  }

  const candidates: JdkCandidate[] = [];
  for (const home of homes) {
    const featureVersion = await readJdkVersion(home, readRelease);
    if (featureVersion !== null) candidates.push({ home, featureVersion });
  }

  const usable = candidates
    .filter((candidate) => candidate.featureVersion >= range.min && candidate.featureVersion <= range.max)
    .sort((a, b) => b.featureVersion - a.featureVersion);

  const chosen = usable[0];
  if (chosen === undefined) {
    return {
      javaHome: null,
      // Named as a missing prerequisite on *this runner*, in those words, so a
      // reader is never left thinking the app is what failed.
      detail:
        candidates.length === 0
          ? `this runner has no JDK on any known path, so an Android build cannot run here; the project needs JDK ${String(range.min)}–${String(range.max)}`
          : `this runner has JDK ${candidates.map((candidate) => String(candidate.featureVersion)).sort().join(', ')} but the project needs ${String(range.min)}–${String(range.max)}, so an Android build cannot run here`,
      candidates,
    };
  }
  return {
    javaHome: chosen.home,
    detail: `building under JDK ${String(chosen.featureVersion)} at ${chosen.home} (project supports ${String(range.min)}–${String(range.max)})`,
    candidates,
  };
}
