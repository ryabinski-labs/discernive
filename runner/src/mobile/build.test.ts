import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHILD_ENV_ALLOWLIST, buildChildEnv } from '../sandbox/child-env.js';
import { LocalProcessSandbox } from '../sandbox/local-process.js';
import type { Sandbox, SandboxExecOptions, SandboxExecResult } from '../sandbox/types.js';
import type { RepoSource } from '../repo/types.js';
import { BUILD_CAPTURE_LIMIT, BUILD_LOG_LIMIT, buildMobileTarget, disposeBuildWorkspace, truncateLog } from './build.js';
import type { MobileTarget } from './detect.js';

const OK: SandboxExecResult = { stdout: '', stderr: '', combined: '', exitCode: 0, timedOut: false };

/** Records every exec, so a test can assert the environment a build was actually given. */
class RecordingSandbox implements Sandbox {
  readonly kind = 'recording';
  readonly isolation = 'none — a test double';
  readonly calls: { argv: readonly string[]; options: SandboxExecOptions }[] = [];

  constructor(private readonly respond: (argv: readonly string[]) => SandboxExecResult = () => OK) {}

  exec(argv: readonly string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
    this.calls.push({ argv, options });
    return Promise.resolve(this.respond(argv));
  }

  destroy(): Promise<void> {
    return Promise.resolve();
  }
}

/** A repo whose root is a real, writable temp tree — enough for the workspace copy to be real. */
async function fakeRepo(files: Record<string, string>): Promise<RepoSource> {
  const root = await mkdtemp(join(tmpdir(), 'mobile-build-src-'));
  for (const [path, contents] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, contents);
  }
  return {
    kind: 'local-path',
    rootPath: root,
    prepare: () => Promise.resolve(),
    listFiles: () => Promise.resolve(Object.keys(files)),
    readFile: (relPath: string) => readFile(join(root, relPath), 'utf8'),
    writeFile: () => Promise.reject(new Error('read only')),
    dispose: () => Promise.resolve(),
  } as unknown as RepoSource;
}

const androidTarget: MobileTarget = {
  platform: 'android',
  projectPath: 'android',
  buildSteps: [{ argv: ['./gradlew', ':app:assembleDebug'], cwd: 'android' }],
  artifactGlob: 'android/app/build/outputs/apk/debug/*.apk',
  artifactRoot: 'workspace',
  evidence: ['android/app/build.gradle'],
};

const iosTarget: MobileTarget = {
  platform: 'ios',
  projectPath: 'ios',
  buildSteps: [
    { argv: ['pod', 'install'], cwd: 'ios', optional: true },
    { argv: ['xcodebuild', '-workspace', 'App.xcworkspace', '-scheme', 'App', 'build'], cwd: 'ios' },
  ],
  artifactGlob: 'Build/Products/Debug-iphonesimulator/*.app',
  artifactRoot: 'derived-data',
  evidence: ['ios/App.xcodeproj/project.pbxproj'],
};

describe('buildMobileTarget — SC-M02-a: the build inherits only the allowlisted child environment', () => {
  it('passes the toolchain locations and nothing the runner holds as a secret', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox();

    const outcome = await buildMobileTarget({
      repoSource: repo,
      target: androidTarget,
      sandbox,
      resolveJdkFor: () => Promise.resolve({ javaHome: '/opt/java', detail: 'JDK 21' }),
      env: {
        ANDROID_HOME: '/opt/android',
        JAVA_HOME: '/opt/wrong-jdk',
        RUNNER_HMAC_SECRET: 'NOT-A-REAL-SECRET',
        GEMINI_API_KEY: 'NOT-A-REAL-KEY',
        TARGET_BASE_URL: 'https://example.test',
      },
    });
    await disposeBuildWorkspace(outcome);

    const [call] = sandbox.calls;
    // JAVA_HOME is the *resolved* one, not the host's: inheriting the host
    // default is what made a real build fail 237 tasks in on JdkImageTransform.
    expect(call?.options.env).toEqual({ ANDROID_HOME: '/opt/android', JAVA_HOME: '/opt/java' });
    // Nothing prefixed RUNNER_, no model credential, no target provisioning
    // var — the build does not address the target, the tools do.
    expect(Object.keys(call?.options.env ?? {}).some((name) => name.startsWith('RUNNER_'))).toBe(false);
    expect(Object.keys(call?.options.env ?? {}).some((name) => name.startsWith('TARGET_'))).toBe(false);
  });

  it('is layered onto buildChildEnv rather than onto process.env', () => {
    // The sandbox is what applies the allowlist, and this asserts the property
    // the build depends on: a RUNNER_* name cannot survive even if a caller
    // passes it deliberately.
    const child = buildChildEnv({ ANDROID_HOME: '/opt/android', RUNNER_HMAC_SECRET: 'NOT-A-REAL-SECRET' });
    expect(child.ANDROID_HOME).toBe('/opt/android');
    expect(child.RUNNER_HMAC_SECRET).toBeUndefined();
    expect(CHILD_ENV_ALLOWLIST).not.toContain('ANDROID_HOME');
  });

  it('runs every build step through the sandbox seam, never through a bare spawn', async () => {
    // `./gradlew` is a script in the customer's repository and `build.gradle`
    // is arbitrary Groovy that runs at configuration time — the largest piece
    // of repo-supplied code the platform executes.
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox();
    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);
    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0]?.argv).toEqual(['./gradlew', ':app:assembleDebug']);
  });
});

describe('buildMobileTarget — SC-M02-b: a build failure is a stated outcome, not a silent skip', () => {
  it('returns ok:false with the build output kept as evidence', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox(() => ({
      stdout: '',
      stderr: 'FAILURE: Could not resolve com.example:missing:1.0',
      combined: 'FAILURE: Could not resolve com.example:missing:1.0',
      exitCode: 1,
      timedOut: false,
    }));

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('exited with code 1');
    // The output is what a D4 bring-up finding rests on. A failure with no log
    // is a finding a reader cannot act on.
    expect(outcome.log).toContain('Could not resolve com.example:missing:1.0');
    expect(outcome.steps).toHaveLength(1);
    expect(outcome.steps[0]?.exitCode).toBe(1);
  });

  it('treats a build that succeeded but produced no artifact as a failure', async () => {
    // The alternative — ok:true with no artifact — is the shape that lets a run
    // continue as though it had an app.
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox();

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(outcome.ok).toBe(false);
    expect(outcome.artifactPath).toBeUndefined();
    expect(outcome.reason).toContain('no artifact matched');
  });

  it('records an optional step that failed rather than dropping it from the report', async () => {
    const repo = await fakeRepo({ 'ios/App.xcodeproj/project.pbxproj': '' });
    const sandbox = new RecordingSandbox((argv) =>
      argv[0] === 'pod'
        ? { stdout: '', stderr: 'pod: command not found', combined: 'pod: command not found', exitCode: 127, timedOut: false }
        : OK,
    );

    const outcome = await buildMobileTarget({ repoSource: repo, target: iosTarget, sandbox });
    await disposeBuildWorkspace(outcome);

    const podStep = outcome.steps.find((step) => step.argv[0] === 'pod');
    expect(podStep?.skipped).toContain('exited with code 127');
    // It carried on to xcodebuild: a repo that vendors Pods/ does not need it.
    expect(sandbox.calls.some((call) => call.argv[0] === 'xcodebuild')).toBe(true);
  });

  it('states a timeout as a terminated step rather than as a build that produced nothing', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox(() => ({ ...OK, timedOut: true, combined: 'partial output' }));

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, stepTimeoutMs: 1_000, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('did not finish within 1000ms');
    // The step that consumed the build is in the record, like the spawn-failure
    // and non-zero-exit steps beside it. Measured absent on run 32634855559.
    expect(outcome.steps.map((step) => step.argv.join(' '))).toEqual(['./gradlew :app:assembleDebug']);
    expect(outcome.steps[0]?.output).toBe('partial output');
  });

  it('does not blame the repository for this platform running out of time', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    // A log with no error in it, which is what a terminated build actually
    // produces: successful Gradle tasks up to the moment it was killed.
    const sandbox = new RecordingSandbox(() => ({
      ...OK,
      timedOut: true,
      combined: '> Task :app:preBuild\n> Task :app:compileDebugKotlin',
    }));

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, stepTimeoutMs: 1_000, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(outcome.failure?.kind).toBe('budget');
    expect(outcome.failure?.explain).toContain('had not failed');
    // The two kinds that would each state something unmeasured as fact.
    expect(outcome.failure?.kind).not.toBe('project');
    expect(outcome.failure?.kind).not.toBe('host-toolchain');
  });

  it('blames the host, not the repository, when no JDK could be resolved', async () => {
    // #267. This refusal happens *before* Gradle is invoked, so there is no
    // build log for `classifyBuildFailure` to read. It saw an empty string,
    // matched no host-toolchain signature, and fell through to `'project'` —
    // telling a customer their repository was broken because our runner had no
    // usable JDK. Classified at the refusal for the same reason `'budget'` is:
    // a log that was never written cannot carry the signal.
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox();

    const outcome = await buildMobileTarget({
      repoSource: repo,
      target: androidTarget,
      sandbox,
      resolveJdkFor: () => Promise.resolve({ javaHome: null, detail: 'no JDK on this host' }),
    });
    await disposeBuildWorkspace(outcome);

    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.kind).toBe('host-toolchain');
    expect(outcome.failure?.kind).not.toBe('project');
    expect(outcome.failure?.explain).toContain('not in the repository under test');
    // And nothing was run, which is what makes the log unreadable as evidence.
    expect(outcome.steps).toHaveLength(0);
  });

  it('never throws, whatever the build does', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox: Sandbox = {
      kind: 'exploding',
      isolation: 'none',
      exec: () => Promise.reject(new Error('ENOENT: gradlew is not executable')),
      destroy: () => Promise.resolve(),
    };

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('could not be started');
  });
});

describe('buildMobileTarget — the read-only mount stays read-only', () => {
  it('builds in a copy, never in the mounted repository', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox();

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });

    // A build that could write into the mounted repo could change what a later
    // phase reads, and a run whose recall phase sees a tree its own build
    // edited is measuring itself.
    expect(sandbox.calls[0]?.options.cwd.startsWith(repo.rootPath)).toBe(false);
    expect(outcome.workspacePath).not.toBe(repo.rootPath);
    expect(sandbox.calls[0]?.options.cwd.startsWith(outcome.workspacePath)).toBe(true);
    await disposeBuildWorkspace(outcome);
  });

  it('produces a workspace Gradle can actually write into', async () => {
    // The copy inherits the read-only mount's modes, so without an explicit
    // restore the first thing Gradle does fails with a permissions error
    // naming a file in the customer's app — which reads like a broken repo.
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new LocalProcessSandbox();
    const outcome = await buildMobileTarget({
      repoSource: repo,
      target: {
        ...androidTarget,
        buildSteps: [{ argv: ['/bin/sh', '-c', 'echo built > app/build-probe.txt'], cwd: 'android' }],
      },
      sandbox,
      resolveJdkFor: null,
    });

    expect(outcome.steps[0]?.exitCode).toBe(0);
    await expect(readFile(join(outcome.workspacePath, 'android/app/build-probe.txt'), 'utf8')).resolves.toContain('built');
    await disposeBuildWorkspace(outcome);
  });

  it('resolves the artifact through the glob after the build, not before it', async () => {
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new LocalProcessSandbox();
    const outcome = await buildMobileTarget({
      repoSource: repo,
      target: {
        ...androidTarget,
        buildSteps: [
          {
            argv: ['/bin/sh', '-c', 'mkdir -p app/build/outputs/apk/debug && echo apk > app/build/outputs/apk/debug/app-debug.apk'],
            cwd: 'android',
          },
        ],
      },
      sandbox,
      resolveJdkFor: null,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.artifactPath).toMatch(/app-debug\.apk$/);
    await disposeBuildWorkspace(outcome);
  });
});

describe('buildMobileTarget — iOS DerivedData is per run', () => {
  it('points xcodebuild at the run\'s own DerivedData rather than the shared default', async () => {
    // Xcode's default is a user-wide directory keyed by a hash of the project
    // path, so two runs of the same repository share build products — and one
    // can install an artifact the other built.
    const repo = await fakeRepo({ 'ios/App.xcodeproj/project.pbxproj': '' });
    const sandbox = new RecordingSandbox();

    const outcome = await buildMobileTarget({ repoSource: repo, target: iosTarget, sandbox });
    await disposeBuildWorkspace(outcome);

    const xcode = sandbox.calls.find((call) => call.argv[0] === 'xcodebuild');
    expect(xcode?.argv).toContain('-derivedDataPath');
    const path = xcode?.argv[(xcode.argv.indexOf('-derivedDataPath') ?? 0) + 1] ?? '';
    expect(path.startsWith(outcome.workspacePath)).toBe(true);
  });

  it('does not add the flag to a non-xcodebuild step', async () => {
    const repo = await fakeRepo({ 'ios/App.xcodeproj/project.pbxproj': '' });
    const sandbox = new RecordingSandbox();
    const outcome = await buildMobileTarget({ repoSource: repo, target: iosTarget, sandbox });
    await disposeBuildWorkspace(outcome);
    expect(sandbox.calls.find((call) => call.argv[0] === 'pod')?.argv).toEqual(['pod', 'install']);
  });
});

describe('build output collection — the tail is what a failure is in', () => {
  it('collects far more than it stores, so a long build\'s ending survives', async () => {
    // The sandbox ceiling drops what arrives *after* it — it keeps the head.
    // Capping collection at the artifact size threw away the end of every long
    // build, and a real iOS build failed exactly this way: xcodebuild exited
    // 65 and the stored log ended mid-compiler-invocation with no error
    // message in it at all.
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox();
    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(sandbox.calls[0]?.options.maxBytes).toBe(BUILD_CAPTURE_LIMIT);
    expect(BUILD_CAPTURE_LIMIT).toBeGreaterThan(BUILD_LOG_LIMIT);
  });

  it('keeps the failing line when the build prints more than the artifact can hold', async () => {
    const noise = 'compiling something\n'.repeat(30_000);
    const repo = await fakeRepo({ 'android/app/build.gradle': 'android {}' });
    const sandbox = new RecordingSandbox(() => ({
      stdout: '',
      stderr: '',
      combined: `${noise}error: the one line that matters`,
      exitCode: 1,
      timedOut: false,
    }));

    const outcome = await buildMobileTarget({ repoSource: repo, target: androidTarget, sandbox, resolveJdkFor: null });
    await disposeBuildWorkspace(outcome);

    expect(outcome.log).toContain('error: the one line that matters');
    expect(outcome.log.length).toBeLessThanOrEqual(BUILD_LOG_LIMIT + 200);
  });
});

describe('truncateLog — a stated truncation is evidence, a dropped artifact is a dead badge', () => {
  it('keeps both ends of an oversized log with the ceiling stated', () => {
    const text = `${'HEAD'.repeat(100_000)}TAIL`;
    const out = truncateLog(text, 1_000);
    expect(out.length).toBeLessThanOrEqual(1_000);
    expect(out).toContain('HEAD');
    // Gradle's useful line is usually the last one; a head-only truncation
    // throws away the failure and keeps the banner.
    expect(out.endsWith('TAIL')).toBe(true);
    expect(out).toContain('bytes of build output omitted');
  });

  it('leaves a log under the ceiling exactly as it was', () => {
    expect(truncateLog('short', BUILD_LOG_LIMIT)).toBe('short');
  });
});
