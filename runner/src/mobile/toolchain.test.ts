import { describe, expect, it } from 'vitest';
import { classifyBuildFailure } from './build.js';
import { DEFAULT_JDK_RANGE, JDK_SEARCH_PATHS, jdkRangeFor, readAgpMajor, resolveJdk } from './toolchain.js';

/** A host with a fixed set of JDKs, so the test does not depend on which ones this machine has. */
function fakeHost(jdks: Record<string, number>) {
  const releases = new Map(Object.entries(jdks).map(([home, version]) => [`${home}/release`, `JAVA_VERSION="${String(version)}.0.1"\n`]));
  return {
    searchPaths: Object.keys(jdks),
    exists: (path: string) => Promise.resolve(releases.has(path)),
    listDir: () => Promise.resolve([]),
    readRelease: (path: string) => {
      const text = releases.get(path);
      return text === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(text);
    },
  };
}

describe('readAgpMajor — the project says which JDKs it can build under', () => {
  it('reads a classpath declaration', () => {
    expect(readAgpMajor("classpath 'com.android.tools.build:gradle:8.7.2'")).toBe(8);
  });

  it('reads a plugins-block declaration', () => {
    expect(readAgpMajor('id("com.android.application") version "8.5.0" apply false')).toBe(8);
  });

  it('reads a version catalog entry', () => {
    expect(readAgpMajor('[versions]\nagp = "9.0.0"\nkotlin = "2.0.0"\n')).toBe(9);
  });

  it('returns null when the project does not say', () => {
    expect(readAgpMajor('android { namespace "com.example" }')).toBeNull();
  });
});

describe('jdkRangeFor — AGP pins the JDK hard, so this is a range and not a maximum', () => {
  it('gives AGP 8 the 17–21 range', () => {
    expect(jdkRangeFor(8)).toEqual({ min: 17, max: 21 });
  });

  it('gives AGP 7 a lower ceiling', () => {
    expect(jdkRangeFor(7)).toEqual({ min: 11, max: 17 });
  });

  it('falls back to the two current LTS releases when AGP is unknown', () => {
    expect(jdkRangeFor(null)).toEqual({ ...DEFAULT_JDK_RANGE });
  });
});

describe('resolveJdk — the host default is exactly what must not be trusted', () => {
  it('picks a supported JDK over a newer unsupported one', async () => {
    // This is the development host's actual shape: `/usr/libexec/java_home`
    // reports JDK 26, and the only JDK in AGP's range is Android Studio's
    // bundled JBR. A resolver that trusted the OS default picks the one that
    // fails `JdkImageTransform` 237 tasks into the build.
    const host = fakeHost({ '/jdk-26': 26, '/Applications/Android Studio.app/Contents/jbr/Contents/Home': 21 });

    const result = await resolveJdk({ min: 17, max: 21 }, host);

    expect(result.javaHome).toBe('/Applications/Android Studio.app/Contents/jbr/Contents/Home');
    expect(result.detail).toContain('JDK 21');
  });

  it('picks the highest JDK inside the range, not the lowest', async () => {
    const result = await resolveJdk({ min: 17, max: 21 }, fakeHost({ '/jdk-17': 17, '/jdk-21': 21 }));
    expect(result.javaHome).toBe('/jdk-21');
  });

  it('names the missing prerequisite rather than choosing an unsupported JDK', async () => {
    const result = await resolveJdk({ min: 17, max: 21 }, fakeHost({ '/jdk-26': 26 }));

    expect(result.javaHome).toBeNull();
    // "this runner", in those words. A reader must never be left thinking the
    // app is what failed.
    expect(result.detail).toContain('this runner has JDK 26');
    expect(result.detail).toContain('needs 17–21');
  });

  it('says so plainly when the host has no JDK at all', async () => {
    const result = await resolveJdk({ min: 17, max: 21 }, fakeHost({}));
    expect(result.javaHome).toBeNull();
    expect(result.detail).toContain('no JDK on any known path');
  });

  it('looks in Android Studio\'s bundled runtime first', () => {
    expect(JDK_SEARCH_PATHS[0]).toContain('Android Studio');
  });
});

/**
 * Measured on the #247 bring-up host: `actions/setup-java` had installed
 * Temurin 17 into the runner tool cache and exported `JAVA_HOME`, the project
 * wanted 17-21, and the build was refused with "no JDK on any known path"
 * because none of `JDK_SEARCH_PATHS` exists on a minimal Ubuntu image.
 *
 * Both directions matter and they pull against each other, so both are pinned:
 * ignoring `JAVA_HOME` refuses a host that is correctly provisioned, and
 * obeying it builds under a JDK the project's AGP rejects.
 */
describe('resolveJdk — JAVA_HOME is a candidate, never an override', () => {
  /** A host where nothing in `JDK_SEARCH_PATHS` exists, so only `env` can supply a root. */
  function bareHost(jdks: Record<string, number>) {
    const releases = new Map(
      Object.entries(jdks).map(([home, version]) => [`${home}/release`, `JAVA_VERSION="${String(version)}.0.1"\n`]),
    );
    return {
      exists: (path: string) => Promise.resolve(releases.has(path)),
      listDir: () => Promise.reject(new Error('ENOENT')),
      readRelease: (path: string) => {
        const text = releases.get(path);
        return text === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(text);
      },
    };
  }

  const toolCache = '/home/runner/_work/_tool/Java_Temurin-Hotspot_jdk/17.0.20-101/x64';

  it('finds a setup-java JDK that no hard-coded search path could reach', async () => {
    const result = await resolveJdk(
      { min: 17, max: 21 },
      { ...bareHost({ [toolCache]: 17 }), env: { JAVA_HOME: toolCache } },
    );

    expect(result.javaHome).toBe(toolCache);
  });

  it('still refuses a JAVA_HOME outside the project\'s range', async () => {
    const result = await resolveJdk(
      { min: 17, max: 21 },
      { ...bareHost({ '/opt/jdk-24': 24 }), env: { JAVA_HOME: '/opt/jdk-24' } },
    );

    // The 237-tasks-in `JdkImageTransform` failure is what this prevents.
    expect(result.javaHome).toBeNull();
    expect(result.detail).toContain('this runner has JDK 24');
  });

  it('prefers a supported search-path JDK over an unsupported JAVA_HOME', async () => {
    const result = await resolveJdk(
      { min: 17, max: 21 },
      { ...fakeHost({ '/opt/jdk-24': 24, '/usr/lib/jvm/temurin-21': 21 }), env: { JAVA_HOME: '/opt/jdk-24' } },
    );

    expect(result.javaHome).toBe('/usr/lib/jvm/temurin-21');
  });

  it('is unaffected by the ambient JAVA_HOME when searchPaths are given', async () => {
    // What keeps every test above hermetic: an injected root list means the
    // machine running the suite cannot influence the answer.
    const result = await resolveJdk({ min: 17, max: 21 }, fakeHost({ '/jdk-21': 21 }));
    expect(result.javaHome).toBe('/jdk-21');
  });

  it('tolerates an unset or empty JAVA_HOME', async () => {
    expect((await resolveJdk({ min: 17, max: 21 }, { ...bareHost({}), env: {} })).javaHome).toBeNull();
    expect((await resolveJdk({ min: 17, max: 21 }, { ...bareHost({}), env: { JAVA_HOME: '' } })).javaHome).toBeNull();
  });
});

describe('classifyBuildFailure — who is the finding about?', () => {
  it('classifies the JdkImageTransform failure as this host\'s, not the app\'s', () => {
    // The exact failure from the first live run against a real React Native app.
    const log = `Execution failed for task ':notifee_react-native:compileDebugJavaWithJavac'.
> Could not resolve all files for configuration ':notifee_react-native:androidJdkImage'.
   > Failed to transform core-for-system-modules.jar to match attributes
      > Execution failed for JdkImageTransform: /Users/x/Library/Android/sdk/platforms/android-36/core-for-system-modules.jar.`;

    const result = classifyBuildFailure(log);

    expect(result.kind).toBe('host-toolchain');
    // A finding that says "your app does not build" when the truth is "our
    // runner has the wrong JDK" is the platform reporting its own gap as the
    // customer's defect.
    expect(result.explain).toContain('not a defect in the app');
  });

  it('classifies a missing Android SDK as this host\'s', () => {
    expect(classifyBuildFailure('SDK location not found. Define a valid SDK location').kind).toBe('host-toolchain');
  });

  it('classifies a missing Xcode SDK as this host\'s', () => {
    expect(classifyBuildFailure('xcode-select: error: tool \'xcodebuild\' requires Xcode').kind).toBe('host-toolchain');
  });

  it('classifies an out-of-disk failure as this host\'s', () => {
    expect(classifyBuildFailure('java.io.IOException: No space left on device').kind).toBe('host-toolchain');
  });

  it('classifies a genuine compile error as the project\'s', () => {
    const log = 'e: file:///src/Main.kt:12:5 Unresolved reference: doesNotExist';
    expect(classifyBuildFailure(log).kind).toBe('project');
  });

  it('fails towards the project, so an unrecognised failure is still reported', () => {
    // The alternative — defaulting to "host problem" — quietly excuses every
    // build failure the platform does not recognise as somebody else's.
    expect(classifyBuildFailure('something nobody has seen before').kind).toBe('project');
  });
});
