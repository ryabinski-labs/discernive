import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LocalPathRepoSource } from '../repo/local-path.js';
import type { RepoSource, RepoRelativePath } from '../repo/types.js';
import { detectMobileProject, emulatorAbi, isSigningMaterial, type MobileStack } from './detect.js';

const TESTDATA_DIR = fileURLToPath(new URL('./testdata', import.meta.url));

function repoAt(dir: string): RepoSource {
  return new LocalPathRepoSource({ sourcePath: `${TESTDATA_DIR}/${dir}` });
}

/**
 * Wraps a real fixture repo and records every path opened, so a test can
 * assert what was *never* read. SC-M02-c is an absence, and an absence is only
 * testable if something watches for it.
 */
function watchReads(inner: RepoSource): { repo: RepoSource; opened: string[] } {
  const opened: string[] = [];
  const repo: RepoSource = {
    kind: inner.kind,
    get rootPath() {
      return inner.rootPath;
    },
    prepare: () => inner.prepare(),
    listFiles: () => inner.listFiles(),
    readFile: (relPath: RepoRelativePath) => {
      opened.push(relPath);
      return inner.readFile(relPath);
    },
    writeFile: (relPath: RepoRelativePath, contents: string) => inner.writeFile(relPath, contents),
    dispose: () => inner.dispose(),
  };
  return { repo, opened };
}

describe('detectMobileProject — SC-M01-a: each supported stack is detected from a fixture repo', () => {
  const cases: { dir: string; stack: MobileStack }[] = [
    { dir: 'native-android', stack: 'native-android' },
    { dir: 'native-ios', stack: 'native-ios' },
    { dir: 'react-native', stack: 'react-native' },
    { dir: 'expo', stack: 'expo' },
    { dir: 'flutter', stack: 'flutter' },
    { dir: 'capacitor', stack: 'capacitor' },
    { dir: 'kmp', stack: 'kmp' },
  ];

  for (const { dir, stack } of cases) {
    it(`detects ${stack} with at least one buildable target`, async () => {
      const result = await detectMobileProject(repoAt(dir));
      expect(result.stack).toBe(stack);
      expect(result.targets.length).toBeGreaterThanOrEqual(1);
      // A target with no build plan is a detection that cannot be acted on,
      // which is the same dead end as not detecting at all.
      for (const target of result.targets) {
        expect(target.buildSteps.length).toBeGreaterThanOrEqual(1);
        expect(target.artifactGlob.length).toBeGreaterThan(0);
      }
    });
  }

  it('reads Expo before React Native, since every Expo repo is also a React Native repo', async () => {
    // Ordering bug this pins: `react-native` is in an Expo project's own
    // dependency tree, so a detector that checks it first hands an Expo repo a
    // bare Gradle plan and never runs `expo prebuild` — which is what
    // generates the `android/` project the plan is pointing at.
    const result = await detectMobileProject(repoAt('expo'));
    expect(result.stack).toBe('expo');
    const android = result.targets.find((target) => target.platform === 'android');
    expect(android?.buildSteps.some((step) => step.argv.includes('prebuild'))).toBe(true);
  });

  it('ignores a mobile project vendored inside node_modules', async () => {
    // A dependency shipping its own `android/` fixture is not the product, and
    // detecting it would put the run's build and its device on someone else's app.
    const result = await detectMobileProject(repoAt('react-native'));
    expect(result.targets.map((target) => target.projectPath)).not.toContain('node_modules/some-lib/android');
  });
});

describe('detectMobileProject — SC-M01-b: a repo shipping both platforms reports both separately', () => {
  it('reports one target per platform, not one merged mobile target', async () => {
    const result = await detectMobileProject(repoAt('react-native'));
    expect([...result.targets.map((target) => target.platform)].sort()).toEqual(['android', 'ios']);
  });

  it('gives each platform its own project path and build plan', async () => {
    // ADR 0033's per-surface ground truth applied one level down: Android and
    // iOS are built by different toolchains from different directories, and a
    // single merged answer would have to be wrong about one of them.
    const result = await detectMobileProject(repoAt('react-native'));
    const android = result.targets.find((target) => target.platform === 'android');
    const ios = result.targets.find((target) => target.platform === 'ios');
    expect(android?.projectPath).toBe('android');
    expect(ios?.projectPath).toBe('ios');
    expect(android?.buildSteps.at(-1)?.argv).toContain('./gradlew');
    expect(ios?.buildSteps.at(-1)?.argv).toContain('xcodebuild');
  });

  it('targets the sibling workspace rather than the .xcodeproj\'s inner one', async () => {
    // `Foo.xcodeproj/project.xcworkspace` exists in every Xcode project and is
    // not a build container; passing it to `-workspace` fails on a scheme that
    // does not exist there, which reads like a broken project rather than a
    // wrong flag.
    const result = await detectMobileProject(repoAt('react-native'));
    const ios = result.targets.find((target) => target.platform === 'ios');
    const argv = ios?.buildSteps.at(-1)?.argv ?? [];
    expect(argv).toContain('-workspace');
    expect(argv).toContain('RnFixture.xcworkspace');
  });

  it('quiets xcodebuild, because its echo buries its own failure', async () => {
    // `xcodebuild` echoes every compiler invocation in full. A real run failed
    // with exit 65 and a 264 KiB log that was entirely clang command lines,
    // with no diagnostic in it — the collection ceiling was reached long
    // before the error.
    const result = await detectMobileProject(repoAt('react-native'));
    const ios = result.targets.find((target) => target.platform === 'ios');
    expect(ios?.buildSteps.at(-1)?.argv).toContain('-quiet');
  });
});

describe('detectMobileProject — SC-M01-c: a repo with no mobile project returns none without error', () => {
  it("returns stack 'none' with no targets and throws nothing", async () => {
    const result = await detectMobileProject(repoAt('no-mobile'));
    expect(result.stack).toBe('none');
    expect(result.targets).toEqual([]);
    expect(result.degraded).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #263. A Capacitor repo generates `android/` with `npx cap add android` and
// the templates gitignore it; an Expo managed repo has no `android/` at all
// until `expo prebuild` runs. Both were answered `stack: 'none'` with no
// `degraded` field — "this repository has no app" — because the detected
// stack was discarded on the no-platform-directory path. The fixture pair
// below pins both directions: the same stack, with and without the committed
// directory, must not produce the same answer.
// ---------------------------------------------------------------------------

describe('detectMobileProject — #263: a stack whose platform directory is generated is still a stack', () => {
  it('reports capacitor, not none, when android/ is not committed', async () => {
    const result = await detectMobileProject(repoAt('capacitor-generated-platform'));

    expect(result.stack).toBe('capacitor');
    expect(result.targets).toEqual([]);
    // Absent `degraded` is the whole defect: it is what turns "nothing here
    // could be built" into "this product has no app."
    expect(result.degraded?.reason ?? '').toContain('no android/ or ios/ platform directory is committed');
  });

  it('names the command that would create the directory, so the reader can tell this from a build failure', async () => {
    const result = await detectMobileProject(repoAt('capacitor-generated-platform'));

    expect(result.degraded?.reason ?? '').toContain('npx cap add android');
  });

  it('reports expo, and names prebuild rather than the Capacitor command', async () => {
    const result = await detectMobileProject(repoAt('expo-managed'));

    expect(result.stack).toBe('expo');
    expect(result.targets).toEqual([]);
    const reason = result.degraded?.reason ?? '';
    expect(reason).toContain('an Expo project was detected');
    expect(reason).toContain('npx expo prebuild');
    expect(reason).not.toContain('cap add');
  });

  it('leaves the committed-directory case alone — the same stack, a real target, no degradation', async () => {
    const result = await detectMobileProject(repoAt('capacitor'));

    expect(result.stack).toBe('capacitor');
    expect(result.targets.length).toBeGreaterThanOrEqual(1);
    expect(result.degraded).toBeUndefined();
  });

  it("still answers 'none' for a repository that really has no mobile code", async () => {
    const result = await detectMobileProject(repoAt('no-mobile'));

    expect(result.stack).toBe('none');
    expect(result.degraded).toBeUndefined();
  });
});

describe('detectMobileProject — SC-M01-d: detection failure degrades to a stated reason', () => {
  it('returns the target it found plus a non-empty reason when a build file cannot be read', async () => {
    const inner = repoAt('native-android');
    await inner.prepare();
    const repo: RepoSource = {
      ...watchReads(inner).repo,
      readFile: (relPath: RepoRelativePath) => {
        if (relPath.endsWith('build.gradle')) {
          const error: NodeJS.ErrnoException = new Error('EACCES: permission denied');
          error.code = 'EACCES';
          return Promise.reject(error);
        }
        return inner.readFile(relPath);
      },
    };

    const result = await detectMobileProject(repo);

    expect(result.degraded?.reason).toBeTypeOf('string');
    expect(result.degraded?.reason.length ?? 0).toBeGreaterThan(0);
    expect(result.degraded?.reason).toContain('EACCES');
    // The project is still there. Degrading to "no mobile project" would be
    // this module rendering absence as completeness one layer earlier.
    expect(result.targets).toHaveLength(1);
    expect(result.stack).toBe('native-android');
  });

  it('states the reason rather than throwing when the repository cannot be listed at all', async () => {
    const repo = {
      kind: 'local-path' as const,
      rootPath: '/nonexistent',
      prepare: () => Promise.resolve(),
      listFiles: () => Promise.reject(new Error('ENOENT: no such file or directory')),
      readFile: () => Promise.reject(new Error('unreachable')),
      writeFile: () => Promise.reject(new Error('read only')),
      dispose: () => Promise.resolve(),
    } as unknown as RepoSource;

    const result = await detectMobileProject(repo);

    expect(result.stack).toBe('none');
    expect(result.degraded?.reason).toContain('ENOENT');
  });
});

describe('detectMobileProject — SC-M02-c: no customer signing material is requested, accepted, or stored', () => {
  it('opens no keystore, provisioning profile, or credential while detecting a repo that has them', async () => {
    const { repo, opened } = watchReads(repoAt('signing-material'));

    const result = await detectMobileProject(repo);

    expect(result.targets.length).toBeGreaterThanOrEqual(1);
    // Not "no secret leaked" — no read at all. The platform tests an app and
    // never ships one, so there is no build it could do that needs a
    // customer's signing identity, and the way that stays true is for no code
    // path to exist that opens one.
    for (const path of opened) {
      expect(isSigningMaterial(path), `detection opened ${path}`).toBe(false);
    }
    expect(opened.some((path) => path.includes('keystore'))).toBe(false);
    expect(opened.some((path) => path.endsWith('.mobileprovision'))).toBe(false);
  });

  it('classifies every signing artifact this module refuses to open', () => {
    for (const path of [
      'app/upload-keystore.jks',
      'keystore.properties',
      'ios/profile.mobileprovision',
      'certs/AuthKey_ABC123.p8',
      'certs/distribution.p12',
      'android/release.keystore',
      'app/upload.pepk',
    ]) {
      expect(isSigningMaterial(path), path).toBe(true);
    }
    for (const path of ['app/build.gradle', 'ios/Widget.xcodeproj/project.pbxproj', 'src/main.ts']) {
      expect(isSigningMaterial(path), path).toBe(false);
    }
  });
});

describe('emulatorAbi — the build produces what the device can run', () => {
  it('maps a host architecture to the ABI its emulator image uses', () => {
    expect(emulatorAbi('x64')).toBe('x86_64');
    expect(emulatorAbi('arm64')).toBe('arm64-v8a');
  });

  it('falls back to x86_64 rather than guessing on an unfamiliar arch', () => {
    // Wrong here is a build that produces nothing installable, which is loud.
    // A thrown error would instead lose the whole detection.
    expect(emulatorAbi('ppc64')).toBe('x86_64');
  });

  it('narrows the React Native Gradle plan to one architecture', async () => {
    const detection = await detectMobileProject(repoAt('react-native'));
    const android = detection.targets.find((target) => target.platform === 'android');
    const gradle = android?.buildSteps.at(-1)?.argv ?? [];
    expect(gradle).toContain('./gradlew');
    expect(gradle).toContain(`-PreactNativeArchitectures=${emulatorAbi()}`);
  });
});
