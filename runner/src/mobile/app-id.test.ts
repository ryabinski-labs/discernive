import { describe, expect, it } from 'vitest';
import {
  androidSdkRoots,
  compareBuildToolsVersions,
  readApplicationIdFromApk,
  resolveAapt2,
  PACKAGE_NAME_RE,
} from './app-id.js';

/** A host whose SDK layout is fixed, so the test does not depend on this machine's. */
function fakeSdk(files: readonly string[], dirs: Record<string, readonly string[]> = {}) {
  const present = new Set(files);
  return {
    exists: (path: string) => Promise.resolve(present.has(path)),
    listDir: (path: string) => {
      const entries = dirs[path];
      return entries === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(entries);
    },
    // Nothing on PATH, so a resolution that gets this far is a genuine miss
    // rather than this machine's own aapt2 answering.
    runner: () => Promise.resolve({ stdout: '', stderr: 'not found', exitCode: 127 }),
  };
}

describe('androidSdkRoots — the environment is where a CI image says its SDK is', () => {
  it('puts ANDROID_HOME and ANDROID_SDK_ROOT ahead of the conventional paths', () => {
    const roots = androidSdkRoots({ ANDROID_HOME: '/ci/sdk', ANDROID_SDK_ROOT: '/ci/other' }, '/home/u');

    expect(roots.slice(0, 2)).toEqual(['/ci/sdk', '/ci/other']);
    expect(roots).toContain('/home/u/Library/Android/sdk');
    expect(roots).toContain('/home/u/Android/Sdk');
  });

  it('lists a root once when the environment names the conventional path', () => {
    // Otherwise the second pass reports the same directory as a second place
    // aapt2 was missing from, which reads as a wider search than happened.
    const roots = androidSdkRoots({ ANDROID_HOME: '/home/u/Library/Android/sdk' }, '/home/u');

    expect(roots.filter((root) => root === '/home/u/Library/Android/sdk')).toHaveLength(1);
  });

  it('ignores an empty environment variable rather than searching the filesystem root', () => {
    expect(androidSdkRoots({ ANDROID_HOME: '', ANDROID_SDK_ROOT: undefined }, '/home/u')).not.toContain('');
  });
});

describe('compareBuildToolsVersions — newest first, and not as strings', () => {
  it('sorts 35.0.0 above 9.0.0, which a string sort does not', () => {
    expect(['9.0.0', '35.0.0', '28.0.3'].sort(compareBuildToolsVersions)).toEqual(['35.0.0', '28.0.3', '9.0.0']);
  });

  it('separates versions that differ only in a later segment', () => {
    expect(['36.0.0', '36.1.0'].sort(compareBuildToolsVersions)).toEqual(['36.1.0', '36.0.0']);
  });

  it('sorts a non-numeric directory name below every real version', () => {
    expect(['33.0.1', 'preview'].sort(compareBuildToolsVersions)).toEqual(['33.0.1', 'preview']);
  });
});

describe('resolveAapt2 — aapt2 is in the SDK, not on PATH', () => {
  it('picks the newest build-tools that actually has one', async () => {
    const host = fakeSdk(['/sdk/build-tools/36.1.0/aapt2', '/sdk/build-tools/34.0.0/aapt2'], {
      '/sdk/build-tools': ['34.0.0', '36.1.0', '9.0.0'],
    });

    const result = await resolveAapt2({ roots: ['/sdk'], ...host });

    expect(result.path).toBe('/sdk/build-tools/36.1.0/aapt2');
    expect(result.detail).toContain('36.1.0');
  });

  it('skips a build-tools version that has no aapt2 and takes the next one down', async () => {
    // Real shape: a partially installed build-tools directory exists but the
    // binary in it does not, and taking the newest *name* would resolve to a
    // path that fails at exec time with no useful reason.
    const host = fakeSdk(['/sdk/build-tools/34.0.0/aapt2'], { '/sdk/build-tools': ['34.0.0', '37.0.0'] });

    expect((await resolveAapt2({ roots: ['/sdk'], ...host })).path).toBe('/sdk/build-tools/34.0.0/aapt2');
  });

  it('falls back to PATH, and probes it with `version` rather than `--version`', async () => {
    // aapt2 answers an unrecognised option by printing usage and exiting 0, so
    // `--version` would clear a host that has no working aapt2 at all.
    const calls: (readonly string[])[] = [];
    const result = await resolveAapt2({
      roots: [],
      exists: () => Promise.resolve(false),
      listDir: () => Promise.reject(new Error('ENOENT')),
      runner: (argv) => {
        calls.push(argv);
        return Promise.resolve({ stdout: 'Android Asset Packaging Tool (aapt) 2.20-15087165\n', stderr: '', exitCode: 0 });
      },
    });

    expect(calls[0]).toEqual(['aapt2', 'version']);
    expect(result.path).toBe('aapt2');
  });

  it('refuses a PATH `aapt2` that exits 0 without identifying itself', async () => {
    // A stub or a wrapper on PATH satisfies exit 0 and says nothing. Accepting
    // it would put a path into the run that fails at `dump packagename` with
    // no reason a reader can act on.
    const result = await resolveAapt2({
      roots: [],
      exists: () => Promise.resolve(false),
      listDir: () => Promise.reject(new Error('ENOENT')),
      runner: () => Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
    });

    expect(result.path).toBeNull();
  });

  it('names the host, not the app, when there is no SDK anywhere', async () => {
    const result = await resolveAapt2({
      roots: ['/sdk'],
      exists: () => Promise.resolve(false),
      listDir: () => Promise.reject(new Error('ENOENT')),
      runner: () => Promise.resolve({ stdout: '', stderr: '', exitCode: 127 }),
    });

    expect(result.path).toBeNull();
    expect(result.detail).toContain('this runner');
  });
});

describe('readApplicationIdFromApk — #339: the binary answers and the device races', () => {
  const tool = () => Promise.resolve({ path: '/sdk/build-tools/37.0.0/aapt2', detail: 'aapt2 from build-tools 37.0.0' });

  it('reads the id the binary declares', async () => {
    const calls: (readonly string[])[] = [];
    const result = await readApplicationIdFromApk('/tmp/example-app-1.0.180.apk', {
      resolveTool: tool,
      runner: (argv) => {
        calls.push(argv);
        return Promise.resolve({ stdout: 'io.example.app.direct\n', stderr: '', exitCode: 0 });
      },
    });

    expect(calls[0]).toEqual(['/sdk/build-tools/37.0.0/aapt2', 'dump', 'packagename', '/tmp/example-app-1.0.180.apk']);
    expect(result.applicationId).toBe('io.example.app.direct');
    expect(result.detail).toContain('io.example.app.direct');
  });

  it('reports a reason instead of an id when the host has no aapt2', async () => {
    const result = await readApplicationIdFromApk('/tmp/app.apk', {
      resolveTool: () => Promise.resolve({ path: null, detail: 'this runner has no Android SDK on any known path' }),
      runner: () => Promise.reject(new Error('aapt2 must not be spawned when it was not found')),
    });

    expect(result.applicationId).toBeNull();
    expect(result.detail).toBe('this runner has no Android SDK on any known path');
  });

  it('reports the tool error when the file is not a zip', async () => {
    const result = await readApplicationIdFromApk('/tmp/broken.apk', {
      resolveTool: tool,
      runner: () =>
        Promise.resolve({ stdout: '', stderr: '/tmp/broken.apk: error: failed opening zip: Invalid file.\n', exitCode: 1 }),
    });

    expect(result.applicationId).toBeNull();
    expect(result.detail).toContain('failed opening zip');
    expect(result.detail).toContain('broken.apk');
  });

  it('ignores a warning printed alongside the package name', async () => {
    const result = await readApplicationIdFromApk('/tmp/app.apk', {
      resolveTool: tool,
      runner: () => Promise.resolve({ stdout: 'W: something odd\ncom.example.app\n', stderr: '', exitCode: 0 }),
    });

    expect(result.applicationId).toBe('com.example.app');
  });

  it('refuses to choose when the output names two packages', async () => {
    // None and several are both "not an answer". Taking the first would be a
    // guess wearing a reading's clothes, which is the failure the device read
    // was written to avoid.
    const result = await readApplicationIdFromApk('/tmp/app.apk', {
      resolveTool: tool,
      runner: () => Promise.resolve({ stdout: 'com.example.app\ncom.example.other\n', stderr: '', exitCode: 0 }),
    });

    expect(result.applicationId).toBeNull();
    expect(result.detail).toContain('did not name exactly one package');
  });

  it('refuses output that is not a package name at all', async () => {
    const result = await readApplicationIdFromApk('/tmp/app.apk', {
      resolveTool: tool,
      runner: () => Promise.resolve({ stdout: 'error: no manifest\n', stderr: '', exitCode: 0 }),
    });

    expect(result.applicationId).toBeNull();
  });

  it('survives a spawn that throws rather than exiting', async () => {
    const result = await readApplicationIdFromApk('/tmp/app.apk', {
      resolveTool: tool,
      runner: () => Promise.reject(new Error('aapt2 is not installed on this host')),
    });

    expect(result.applicationId).toBeNull();
    expect(result.detail).toContain('not installed on this host');
  });
});

describe('PACKAGE_NAME_RE — what may be launched by name', () => {
  it('accepts the ids this platform has actually installed', () => {
    for (const id of ['io.example.app.direct', 'com.android.internal.emulation.pixel_10_pro_xl', 'a.b']) {
      expect(PACKAGE_NAME_RE.test(id)).toBe(true);
    }
  });

  it('rejects a single segment, a sentence and a path', () => {
    for (const id of ['example-app', 'error: no manifest', '/tmp/app.apk', 'W: something odd']) {
      expect(PACKAGE_NAME_RE.test(id)).toBe(false);
    }
  });
});
