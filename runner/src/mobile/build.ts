/**
 * FR-M2 — turning the repository under test into something a device can
 * install.
 *
 * Why the repository is copied first
 * ---------------------------------
 * PRD AR-4 mounts the customer repo read-only, and `repo/fs-helpers.ts`
 * enforces it with `makeTreeReadOnly`. Gradle does not accept that: it writes
 * `app/build/`, `.gradle/`, and a lock file into the project tree, so
 * `assembleDebug` against the mounted copy fails on permissions before it
 * reaches a single line of the app. The build therefore runs against its own
 * writable copy, and the read-only mount stays exactly as read-only as it was.
 *
 * That is not a workaround for the invariant, it is the invariant working: a
 * build that could write into the mounted repo could also change what a later
 * phase reads, and a run whose recall phase sees a tree its own build edited
 * is measuring itself.
 *
 * Why it goes through the sandbox
 * -------------------------------
 * `./gradlew` is a *script in the customer's repository*, and `build.gradle`
 * is arbitrary Groovy that runs at configuration time. This is the largest
 * piece of repository-supplied code the platform has ever executed — far
 * larger than `<cli> --help` — so it goes through the `Sandbox` seam (ADR
 * 0038) like every other execution of repo code, with `buildChildEnv`'s
 * allowlist plus the named toolchain locations and nothing else (SC-M02-a).
 *
 * Why a failure is a finding
 * --------------------------
 * A build that does not produce an artifact is the single most likely outcome
 * on a repository the platform has never seen — OQ-M2 says as much, and says
 * the corpus to estimate it does not exist yet. The wrong response is to skip
 * the capability, because a skipped capability is invisible and a run that
 * quietly drops the mobile surface reports a clean number over an unmeasured
 * product. So a build failure returns its output as evidence for a D4
 * bring-up finding, and the capabilities stay in the map — blocked, per
 * ADR 0040, and counted as the coverage gap they are.
 */
import type { Dirent } from 'node:fs';
import { chmod, cp, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LocalProcessSandbox } from '../sandbox/local-process.js';
import type { Sandbox } from '../sandbox/types.js';
import type { RepoSource } from '../repo/types.js';
import { toolchainEnv } from './device.js';
import { jdkRangeFor, readAgpMajor, resolveJdk } from './toolchain.js';
import type { BuildStep, MobileTarget } from './detect.js';

/** Wall-clock ceiling for one build step. A cold Gradle daemon on a first run genuinely takes this long. */
export const BUILD_STEP_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Bytes of build output kept *in the artifact*.
 *
 * Well under the control plane's 1 MiB `MaxArtifactBytes`, for the reason
 * `tools/cli-capture.ts` states: a stated truncation is evidence and a dropped
 * artifact is a dead badge. `truncateLog` keeps both ends, because a build's
 * useful line is at the end and the failing task is usually near the top.
 */
export const BUILD_LOG_LIMIT = 256 * 1024;

/**
 * Bytes read from the build *process* before its output stops being collected.
 *
 * Deliberately much larger than `BUILD_LOG_LIMIT`, and the gap between them is
 * the point. The sandbox's ceiling drops whatever arrives after it — it keeps
 * the *head* — so capping collection at the artifact size threw away the end
 * of every long build, which is exactly where the failure is. A real iOS build
 * failed this way: `xcodebuild` exited 65 and the stored log ended mid-way
 * through a compiler invocation, with no error message anywhere in it, because
 * a React Native pod build prints well over 256 KiB of compile commands before
 * it reaches the line that matters.
 *
 * So collection gets room and `truncateLog` does the narrowing afterwards,
 * keeping both ends. 8 MiB is a ceiling on memory rather than on meaning: a
 * build that prints more than that has already told the reader everything the
 * artifact could hold.
 */
export const BUILD_CAPTURE_LIMIT = 8 * 1024 * 1024;

export interface BuildStepResult {
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly output: string;
  readonly skipped?: string;
}

export interface BuildOutcome {
  readonly platform: MobileTarget['platform'];
  readonly ok: boolean;
  /** Absolute path to the installable artifact. Present only when `ok`. */
  readonly artifactPath?: string;
  /** Every step that ran, in order, for the D4 finding's evidence. */
  readonly steps: readonly BuildStepResult[];
  /** The full, truncated build log — what a bring-up finding rests on. */
  readonly log: string;
  /** Why there is no artifact, stated for a reader. Present only when not `ok`. */
  readonly reason?: string;
  /**
   * Whether the failure belongs to this host or to the repository. Present
   * only when not `ok`, and read by the caller to decide whether the D4
   * finding is about the app or about the platform's own bring-up.
   */
  readonly failure?: BuildFailureClassification;
  /** Where the build ran, so teardown can remove it. */
  readonly workspacePath: string;
}

export interface BuildConfig {
  readonly repoSource: RepoSource;
  readonly target: MobileTarget;
  readonly sandbox?: Sandbox;
  /** Overrides the temp root; the tests point it somewhere they can inspect. */
  readonly workspaceRoot?: string;
  readonly stepTimeoutMs?: number;
  /** Reads the toolchain locations. Injectable so a test does not depend on the host's SDK. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Resolves the JDK an Android build runs under. Injectable so a test does
   * not depend on which JDKs this host happens to have installed; omit to
   * search the host. Pass `null` to skip resolution entirely and use whatever
   * `env` supplies — which is what the iOS path does, since Xcode has no
   * equivalent constraint.
   */
  readonly resolveJdkFor?: ((text: string) => Promise<{ javaHome: string | null; detail: string }>) | null;
}


/**
 * Whether a build failed because of this *host* or because of the *app*.
 *
 * Why this distinction is worth code
 * ----------------------------------
 * A build failure becomes a D4 bring-up finding, and a finding that says "your
 * app does not build" when the truth is "our runner has the wrong JDK" is
 * worse than no finding: it is the platform reporting its own gap as the
 * customer's defect, which is the same class of error as scoring a capability
 * nothing measured. The first live run against a real React Native app failed
 * exactly this way — 237 Gradle tasks in, on `JdkImageTransform` — because the
 * host's default JDK was newer than the Android Gradle Plugin supports.
 *
 * The classification is coarse on purpose. It is not trying to diagnose the
 * build; it is trying to decide who the finding is *about*, and it fails
 * towards `project` so an unrecognised failure is still reported rather than
 * quietly excused as somebody else's problem.
 */
export type BuildFailureKind = 'host-toolchain' | 'project' | 'budget';

/**
 * A build that neither failed nor finished.
 *
 * Measured on [run 32634855559](https://github.com/ryabinski-labs/discernive/actions/runs/32634855559):
 * `assembleDebug` ran for the full twenty minutes, was killed at
 * `BUILD_STEP_TIMEOUT_MS`, and its log ends on a run of *successful* Gradle
 * tasks with no error anywhere in it. `classifyBuildFailure` had nothing to
 * match, fell through to `'project'`, and the platform told the customer their
 * repository was broken because the platform ran out of its own budget.
 *
 * Neither existing kind is honest about that. It is not a toolchain mismatch,
 * and it is not a defect in the repository — the build may well succeed here
 * given more time, and whether it would is exactly what was not measured. So it
 * gets its own kind, set at the timeout itself rather than inferred from a log
 * that cannot carry the signal, and `session.ts` raises no D4 finding for it.
 */
const BUDGET_FAILURE: BuildFailureClassification = {
  kind: 'budget',
  explain:
    'the build was still running when this platform stopped it at its own time ceiling; it had not failed, and whether it would have succeeded is unmeasured',
};

/** Signatures that name the runner's own environment rather than the repository. */
const HOST_TOOLCHAIN_SIGNATURES: readonly { pattern: RegExp; explain: string }[] = [
  {
    pattern: /JdkImageTransform|core-for-system-modules\.jar|Unsupported class file major version/,
    explain:
      "the JDK this runner used is not one the project's Android Gradle Plugin supports — a host toolchain mismatch, not a defect in the app",
  },
  {
    pattern: /SDK location not found|ANDROID_HOME|ANDROID_SDK_ROOT is not set|Failed to find target with hash string/,
    explain: 'the Android SDK or a required platform is missing from this runner, not from the repository',
  },
  {
    pattern: /xcode-select: error|Unable to find a destination matching|requires Xcode|SDK "iphonesimulator" cannot be located/,
    explain: 'the Xcode toolchain or an SDK is missing from this runner, not from the repository',
  },
  {
    pattern: /No space left on device|Java heap space|OutOfMemoryError|Cannot allocate memory/,
    explain: 'this runner ran out of disk or memory, which says nothing about whether the app builds',
  },
  {
    pattern: /Could not (?:GET|HEAD|resolve).*(?:Connection refused|timed out|UnknownHost|Network is unreachable)/,
    explain: 'this runner could not reach a dependency repository, which says nothing about whether the app builds',
  },
];

export interface BuildFailureClassification {
  readonly kind: BuildFailureKind;
  /** A sentence for the finding, so a reader is told who the problem belongs to. */
  readonly explain: string;
}

export function classifyBuildFailure(log: string): BuildFailureClassification {
  for (const { pattern, explain } of HOST_TOOLCHAIN_SIGNATURES) {
    if (pattern.test(log)) return { kind: 'host-toolchain', explain };
  }
  return {
    kind: 'project',
    explain: 'the build failed in the repository under test; the output below is what the build printed',
  };
}

/** Keeps both ends of a long log: Gradle's useful line is usually the last one, and the failing task is usually near the top. */
export function truncateLog(text: string, limit = BUILD_LOG_LIMIT): string {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 120) / 2);
  return `${text.slice(0, half)}\n\n[... ${String(text.length - half * 2)} bytes of build output omitted; ${String(limit)}-byte ceiling ...]\n\n${text.slice(-half)}`;
}

/** Expands a one-level `*` glob. Deliberately not a glob library — one wildcard in one segment is the whole requirement. */
async function resolveGlob(root: string, pattern: string): Promise<string | null> {
  const segments = pattern.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    if (!segment.includes('*')) {
      current = join(current, segment);
      continue;
    }
    const expression = new RegExp(`^${segment.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      return null;
    }
    const matches = entries.filter((entry) => expression.test(entry)).sort();
    const first = matches[0];
    if (first === undefined) return null;
    current = join(current, first);
  }
  try {
    await stat(current);
  } catch {
    return null;
  }
  return current;
}

/**
 * Copies the repository into a writable workspace for the build.
 *
 * The whole tree, not just the platform directory: a React Native `android/`
 * project reads `../node_modules` and a Gradle `settings.gradle` can include
 * modules from anywhere above it, so a partial copy produces a build failure
 * that describes the copy rather than the app.
 */
export async function createBuildWorkspace(repoSource: RepoSource, workspaceRoot?: string): Promise<string> {
  const dir = await mkdtemp(join(workspaceRoot ?? tmpdir(), 'mobile-build-'));
  await cp(repoSource.rootPath, dir, { recursive: true });
  // The mount is read-only, so the copy inherits read-only modes and the build
  // fails twice over: Gradle cannot write `app/build/`, and — the one that
  // took a live run to find — `./gradlew` cannot be executed at all.
  // `repo/fs-helpers.ts` chmods every file to 0o444, so the repository's own
  // build wrapper arrives without its executable bit and `spawn` answers
  // EACCES with no output whatsoever.
  //
  // Restoring owner rwx across the copy is the honest repair: the missing bit
  // is a property of the *mount*, not of the repository, and this workspace
  // exists precisely to run the repository's build. It grants nothing new in
  // practice — the build already executes repo-supplied code through the
  // sandbox, and a `build.gradle` that wanted to run a non-executable file
  // could always have passed it to an interpreter.
  await makeWorkspaceExecutable(dir);
  return dir;
}

/**
 * Grants owner read, write and execute across the build workspace.
 *
 * Depth-first, so a directory is still traversable while its children are
 * being changed. Failures are ignored per entry: a mode that cannot be set is
 * a file the build will fail on anyway, with a better message than this could
 * produce.
 */
async function makeWorkspaceExecutable(path: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    // A file, or something unreadable. The `chmod` below is still worth trying.
    entries = [];
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await makeWorkspaceExecutable(child);
    } else if (entry.isFile()) {
      await grantOwnerFull(child);
    }
  }
  await grantOwnerFull(path);
}

async function grantOwnerFull(path: string): Promise<void> {
  try {
    const info = await stat(path);
    await chmod(path, info.mode | 0o700);
  } catch {
    // Ignored on purpose — see makeWorkspaceExecutable.
  }
}

/**
 * Runs a target's build plan and resolves its artifact.
 *
 * Never throws. Every failure is a `BuildOutcome` with `ok: false` and a
 * stated reason, because the caller's next move is the same either way: emit
 * the D4 finding, keep the capabilities, and let ADR 0040 block them.
 */
export async function buildMobileTarget(config: BuildConfig): Promise<BuildOutcome> {
  const { target } = config;
  const sandbox = config.sandbox ?? new LocalProcessSandbox();
  const steps: BuildStepResult[] = [];
  const chunks: string[] = [];

  let workspace: string;
  try {
    workspace = await createBuildWorkspace(config.repoSource, config.workspaceRoot);
  } catch (error) {
    return {
      platform: target.platform,
      ok: false,
      steps,
      log: '',
      reason: `a writable build workspace could not be created, so nothing was built (${error instanceof Error ? error.message : String(error)})`,
      workspacePath: '',
    };
  }

  // Xcode's outputs go here rather than anywhere near the project, which is
  // both what Xcode wants and what keeps two concurrent runs of the same repo
  // from sharing a build directory.
  const derivedData = join(workspace, '.mobile-build', 'derived-data');
  // Only the toolchain locations, layered onto `buildChildEnv`'s allowlist by
  // the sandbox. No tenant credential: a build does not address the target,
  // and no platform secret, which is the point of the allowlist (ADR 0037).
  const env = toolchainEnv(config.env ?? process.env);

  // The JDK is resolved against what the project asks for rather than
  // inherited from the host. The live run that made this necessary got 237
  // Gradle tasks in before failing on `JdkImageTransform`, because the host's
  // default JAVA_HOME was newer than the project's AGP supports — a result
  // that would have been reported as "your app does not build".
  if (target.platform === 'android' && config.resolveJdkFor !== null) {
    const resolution = await resolveProjectJdk(config, target.projectPath, workspace);
    if (resolution.javaHome === null) {
      // Classified at the refusal, never inferred from the log — for the same
      // reason `'budget'` is. This branch runs *before* Gradle is invoked, so
      // there is no build log for `classifyBuildFailure` to read; it saw an
      // empty string, matched no host-toolchain signature, and fell through to
      // `'project'`. The platform then told a customer their repository was
      // broken because *our* runner had no usable JDK.
      return finish(false, resolution.detail, undefined, {
        kind: 'host-toolchain',
        explain: `no usable JDK was found on this runner, so the build was refused before it started; this is a fault in the host's toolchain, not in the repository under test (${resolution.detail})`,
      });
    }
    env.JAVA_HOME = resolution.javaHome;
    chunks.push(`[toolchain] ${resolution.detail}`);
  }

  for (const step of target.buildSteps) {
    const argv = withDerivedData(step, target, derivedData);
    const cwd = resolve(workspace, step.cwd);
    let result;
    try {
      result = await sandbox.exec(argv, {
        cwd,
        timeoutMs: config.stepTimeoutMs ?? BUILD_STEP_TIMEOUT_MS,
        env,
        maxBytes: BUILD_CAPTURE_LIMIT,
        captureMode: 'soft',
      });
    } catch (error) {
      const reason = `${argv.join(' ')} could not be started (${error instanceof Error ? error.message : String(error)})`;
      if (step.optional === true) {
        steps.push({ argv, exitCode: -1, output: '', skipped: reason });
        chunks.push(`$ ${argv.join(' ')}\n[skipped: ${reason}]`);
        continue;
      }
      return finish(false, reason);
    }

    const output = result.combined;
    chunks.push(`$ ${argv.join(' ')}\nexit code: ${String(result.exitCode)}\n${output}`);

    // `Sandbox` reports a failure to *start* as a field rather than a throw,
    // and a build that never started looks identical to one that failed
    // instantly: exit -1 and no output. Reading it is what turns "exited with
    // code -1" — which tells a reader nothing — into the actual reason, which
    // is usually a missing toolchain on the host rather than a defect in the
    // app.
    if (result.spawnError !== undefined) {
      const reason = `${argv.join(' ')} could not be started (${result.spawnError.message})`;
      if (step.optional === true) {
        steps.push({ argv, exitCode: -1, output, skipped: reason });
        continue;
      }
      steps.push({ argv, exitCode: -1, output });
      return finish(false, reason);
    }

    if (result.timedOut) {
      const reason = `${argv.join(' ')} did not finish within ${String(config.stepTimeoutMs ?? BUILD_STEP_TIMEOUT_MS)}ms and was terminated`;
      if (step.optional === true) {
        steps.push({ argv, exitCode: -1, output, skipped: reason });
        continue;
      }
      // Recorded, like both sibling branches. Omitting it left the one step
      // that consumed the entire build absent from `steps` -- the field
      // documented above as "every step that ran" -- so a twenty-minute stage
      // reported a two-second `npm ci` and nothing else.
      steps.push({ argv, exitCode: -1, output });
      return finish(false, reason, undefined, BUDGET_FAILURE);
    }

    if (result.exitCode !== 0) {
      const reason = `${argv.join(' ')} exited with code ${String(result.exitCode)}`;
      if (step.optional === true) {
        // A repo that vendors `Pods/` does not need `pod install`, and one that
        // does need it fails at `xcodebuild` with a better message than
        // CocoaPods produces. Recorded either way — a silently skipped step is
        // how a build report stops describing the build.
        steps.push({ argv, exitCode: result.exitCode, output, skipped: reason });
        continue;
      }
      steps.push({ argv, exitCode: result.exitCode, output });
      return finish(false, reason);
    }

    steps.push({ argv, exitCode: 0, output });
  }

  const root = target.artifactRoot === 'derived-data' ? derivedData : workspace;
  const artifactPath = await resolveGlob(root, target.artifactGlob);
  if (artifactPath === null) {
    // The build said it succeeded and produced nothing installable. Reported
    // as a failure rather than as a success with no artifact: the second is
    // exactly the shape that lets a run continue as though it had an app.
    return finish(false, `every build step succeeded but no artifact matched ${target.artifactGlob} under ${root}, so there is nothing to install`);
  }
  return finish(true, undefined, artifactPath);

  /**
   * `failure` is an override for the cases the log cannot speak for.
   * `classifyBuildFailure` reads the build's output, which is the right source
   * when the build produced output that says what went wrong — and useless when
   * it was terminated mid-success or never started at all.
   */
  function finish(
    ok: boolean,
    reason?: string,
    artifactPath?: string,
    failure?: BuildFailureClassification,
  ): BuildOutcome {
    const log = truncateLog(chunks.join('\n\n'));
    return {
      platform: target.platform,
      ok,
      steps,
      log,
      workspacePath: workspace,
      ...(reason === undefined ? {} : { reason }),
      ...(artifactPath === undefined ? {} : { artifactPath }),
      ...(ok ? {} : { failure: failure ?? classifyBuildFailure(`${log}\n${reason ?? ''}`) }),
    };
  }
}

/**
 * Reads the project's AGP version out of its own Gradle files and resolves a
 * JDK for it. Never throws: an unreadable build file falls back to the range
 * every current AGP accepts, which is a worse guess than reading it and a much
 * better one than the host default.
 */
async function resolveProjectJdk(
  config: BuildConfig,
  projectPath: string,
  workspace: string,
): Promise<{ javaHome: string | null; detail: string }> {
  const { readFile } = await import('node:fs/promises');
  let declared = '';
  for (const relative of ['build.gradle', 'build.gradle.kts', 'gradle/libs.versions.toml', 'settings.gradle', 'settings.gradle.kts']) {
    try {
      declared += `\n${await readFile(resolve(workspace, projectPath, relative), 'utf8')}`;
    } catch {
      // A file this project does not have. The next one may still say.
    }
  }
  if (config.resolveJdkFor !== undefined && config.resolveJdkFor !== null) {
    return config.resolveJdkFor(declared);
  }
  // `config.env` for the same reason the child environment uses it: the build's
  // view of the host is whatever the caller declared, not whatever this process
  // happens to have inherited.
  return resolveJdk(jdkRangeFor(readAgpMajor(declared)), { env: config.env ?? process.env });
}

/**
 * Points `xcodebuild` at the run's own DerivedData.
 *
 * Xcode's default is a shared, user-wide directory keyed by a hash of the
 * project path — so two runs of the same repository share build products, and
 * a run can install an artifact the previous one built. The flag is added here
 * rather than in `./detect.ts` because the path is a property of this build,
 * not of the repository's plan.
 */
function withDerivedData(step: BuildStep, target: MobileTarget, derivedData: string): readonly string[] {
  if (target.platform !== 'ios' || step.argv[0] !== 'xcodebuild') return step.argv;
  return [...step.argv, '-derivedDataPath', derivedData];
}

/** Removes the build workspace. Safe to call twice and on a build that never made one. */
export async function disposeBuildWorkspace(outcome: Pick<BuildOutcome, 'workspacePath'>): Promise<void> {
  if (outcome.workspacePath.length === 0) return;
  await rm(outcome.workspacePath, { recursive: true, force: true });
}
