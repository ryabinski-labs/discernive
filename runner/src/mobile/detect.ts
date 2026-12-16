/**
 * FR-M1 — what mobile project this repository ships, and what would have to
 * run to turn it into something a device can install.
 *
 * Why detection is its own module
 * -------------------------------
 * The five mechanical recall sources in `../phases/recall/` each answer "what
 * does this product expose"; none of them can see an app, which is half of
 * why `mobile` was a legal `surface` with no producer (see `./types.ts`). This
 * module answers the prior question — *is there an app here at all, and how is
 * it built* — and it is deliberately separate from both, because three
 * different callers need the answer and none of them should re-derive it:
 * `./build.ts` needs the build command, `../phases/recall/mobile-nav.ts` needs
 * the manifest to enumerate against, and `../phases/testing.ts` needs to know
 * whether to ask for a device at all.
 *
 * Static only
 * -----------
 * Nothing here runs a process. Detection reads the repository through
 * `RepoSource` and nothing else, so it is safe to call on every run — a repo
 * with no app costs one file listing and returns `'none'`. Running Gradle to
 * find out whether Gradle is there would be the same mistake as reading
 * `MainActivity.kt` and calling the capability tested.
 *
 * What it deliberately does not read
 * ----------------------------------
 * No keystore, no `*.p12`, no `*.mobileprovision`, no `*.p8`, no
 * `keystore.properties`, no Play or App Store Connect credential — not to
 * decide the stack, not to name the application id, not ever. The platform
 * tests an app; it never ships one, so there is no build it could do that
 * needs a customer's signing identity, and the way to keep that true is for
 * the code to have no path that reads one. `SIGNING_MATERIAL` below is the
 * explicit statement of that, and `detect.test.ts` asserts against it rather
 * than against a comment.
 */
import type { RepoSource, RepoRelativePath } from '../repo/types.js';

export type MobilePlatform = 'android' | 'ios';

/**
 * The toolchain that owns the build, which is a different question from which
 * platforms ship. A React Native repo has both an `android/` and an `ios/`
 * directory, and both are built through Gradle and Xcode respectively — but
 * *which* Gradle task and whether CocoaPods has to run first are facts about
 * the stack, not about the platform.
 */
export type MobileStack =
  | 'none'
  | 'react-native'
  | 'expo'
  | 'flutter'
  | 'capacitor'
  | 'kmp'
  | 'native'
  | 'native-android'
  | 'native-ios';

/** One invocation in a build plan. An argv array, never a command string — same rule as `../tools/cli-capture.ts`. */
export interface BuildStep {
  readonly argv: readonly string[];
  /** Repo-relative directory to run it in. */
  readonly cwd: string;
  /**
   * A step whose failure is a stated degradation rather than a failed build.
   * `pod install` is the case: a repo that vendors `Pods/` does not need it,
   * and a repo that does need it and cannot run it fails at `xcodebuild`
   * anyway — with a better message than CocoaPods produces.
   */
  readonly optional?: boolean;
}

export interface MobileTarget {
  readonly platform: MobilePlatform;
  /** Repo-relative directory holding the platform project — `mobile/android`, not the repo root. */
  readonly projectPath: string;
  /** Ordered; each runs only if the previous succeeded or was optional. */
  readonly buildSteps: readonly BuildStep[];
  /**
   * Where the installable artifact lands, as a glob relative to
   * `artifactRoot`. Resolved after the build rather than predicted: a Gradle
   * variant rename moves the file, and a plan that named one exact path would
   * report a successful build with nothing to install.
   */
  readonly artifactGlob: string;
  /**
   * What `artifactGlob` is relative to.
   *
   * `workspace` — the build's writable copy of the repository. Gradle writes
   * its outputs back into the project tree, so an APK lands beside its module.
   * `derived-data` — the run's own DerivedData directory. Xcode writes nowhere
   * near the project by default, and pointing it at the workspace instead
   * would be pretending the two toolchains agree when they do not.
   */
  readonly artifactRoot: 'workspace' | 'derived-data';
  /**
   * `com.example.app` / the bundle identifier, when the project states one
   * statically. Absent is normal — a Gradle flavour can compute it — and
   * absent is why `./device.ts` also reads it back off the installed package
   * rather than trusting this.
   */
  readonly applicationId?: string;
  /** The repo-relative files that decided this target, so a reader can check the claim. */
  readonly evidence: readonly RepoRelativePath[];
}

export interface MobileDetection {
  readonly stack: MobileStack;
  readonly targets: readonly MobileTarget[];
  /**
   * Why the answer may be incomplete. Shaped like
   * `../phases/recall/types.ts`'s `DegradedSource` on purpose: detection is
   * one more mechanical read of the repository, and a mechanical read that
   * fails states the reason and returns what it has. It never throws — a
   * repository the platform cannot parse is a fact about coverage, not a
   * reason to take out the run.
   */
  readonly degraded?: { readonly reason: string };
}

/**
 * Path fragments this module refuses to open, whatever a repository names its
 * files. Exported so `detect.test.ts` asserts the rule rather than trusting
 * that no future edit adds a read — SC-M02-c is about the absence of a code
 * path, and an absence is only testable if it is named.
 */
export const SIGNING_MATERIAL = /(^|\/)([^/]*\.(jks|keystore|p12|p8|mobileprovision|cer|certSigningRequest)|keystore\.properties|.*\.pepk)$/i;

/** True for any path carrying customer signing material. Never read; only skipped. */
export function isSigningMaterial(path: string): boolean {
  return SIGNING_MATERIAL.test(path);
}

/** `mobile/android/app/build.gradle` → `mobile/android`. Returns `''` for a repo-root project. */
function dirOf(path: string, depth: number): string {
  const parts = path.split('/');
  return parts.slice(0, Math.max(0, parts.length - depth)).join('/');
}

function joinRepo(dir: string, rest: string): string {
  return dir.length === 0 ? rest : `${dir}/${rest}`;
}

/**
 * Reads a file and returns `null` on any failure.
 *
 * Every read here is an *improvement* to an answer already decided by the
 * file listing — an application id, a scheme name. A repository whose
 * `build.gradle` is unreadable (SC-M01-d) still has an Android project, and
 * the honest result is that project with a stated degradation, not an
 * exception that costs the run every other surface it could have measured.
 */
async function tryRead(repo: RepoSource, path: string, failures: string[]): Promise<string | null> {
  try {
    return await repo.readFile(path);
  } catch (error) {
    failures.push(`${path} (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

const ANDROID_APP_ID = /applicationId\s*(?:=\s*)?["']([A-Za-z0-9_.]+)["']/;
/**
 * The Gradle `namespace`, used only when `applicationId` is not a literal.
 *
 * Example's own `app/build.gradle` is the case this exists for: its
 * `applicationId` is a ternary on a Gradle property, so there is no literal to
 * read, while `namespace "io.example.app"` is right there and is what Gradle falls
 * back to when no `applicationId` is set. A fallback, not an equal source —
 * the two genuinely differ under a product flavour, which is why
 * `./session.ts`'s `resolveInstalledApplicationId` reads the id back off the
 * installed package and treats that as the truth.
 *
 * That read-back did not exist until #275 drove a real device with a supplied
 * binary: this comment claimed it for months while `device.ts` named no package
 * at all, and Example — the repository named above — is exactly where the claim
 * failed. A comment asserting a safeguard is not a safeguard.
 */
const ANDROID_NAMESPACE = /\bnamespace\s*(?:=\s*)?["']([A-Za-z0-9_.]+)["']/;
const MANIFEST_PACKAGE = /\bpackage\s*=\s*["']([A-Za-z0-9_.]+)["']/;
const IOS_BUNDLE_ID = /PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([A-Za-z0-9_.$()-]+)"?\s*;/;

/**
 * Finds every Android project root in the repository.
 *
 * Keyed on `settings.gradle{,.kts}` beside an `app/build.gradle{,.kts}`
 * rather than on a directory literally named `android`: Example nests one at
 * `mobile/android`, a native app usually has it at the repo root, and a
 * monorepo can have several. Naming the marker rather than the convention is
 * what makes all three the same case.
 */
function androidRoots(files: readonly string[]): string[] {
  const settings = new Set<string>();
  for (const file of files) {
    const name = file.split('/').pop() ?? '';
    if (name === 'settings.gradle' || name === 'settings.gradle.kts') {
      settings.add(dirOf(file, 1));
    }
  }
  const roots: string[] = [];
  for (const root of settings) {
    const hasApp = files.some(
      (file) => file === joinRepo(root, 'app/build.gradle') || file === joinRepo(root, 'app/build.gradle.kts'),
    );
    if (hasApp) roots.push(root);
  }
  return roots.sort();
}

/** Finds every Xcode project root — the directory holding a `.xcworkspace` or `.xcodeproj`. */
function iosRoots(files: readonly string[]): { root: string; workspace?: string; project?: string }[] {
  const found = new Map<string, { root: string; workspace?: string; project?: string }>();
  for (const file of files) {
    const wsMatch = /^(.*?)([^/]+\.xcworkspace)\/contents\.xcworkspacedata$/.exec(file);
    if (wsMatch !== null) {
      const root = (wsMatch[1] ?? '').replace(/\/$/, '');
      const entry = found.get(root) ?? { root };
      // A `.xcodeproj` contains its own inner `project.xcworkspace`; that is
      // not the workspace a build targets, and passing it to `-workspace`
      // fails with a scheme that does not exist. Only a sibling counts.
      if (!wsMatch[0].includes('.xcodeproj/')) entry.workspace = wsMatch[2];
      found.set(root, entry);
      continue;
    }
    const projMatch = /^(.*?)([^/]+\.xcodeproj)\/project\.pbxproj$/.exec(file);
    if (projMatch !== null) {
      const root = (projMatch[1] ?? '').replace(/\/$/, '');
      const entry = found.get(root) ?? { root };
      entry.project = projMatch[2];
      found.set(root, entry);
    }
  }
  return [...found.values()].filter((entry) => entry.workspace !== undefined || entry.project !== undefined).sort((a, b) => a.root.localeCompare(b.root));
}

/**
 * Which toolchain owns the build.
 *
 * Order matters and is not arbitrary. Expo is React Native, so the Expo
 * marker has to be read before the React Native one or every Expo repo
 * reports as React Native and gets a Gradle plan where it needed
 * `expo prebuild`. Capacitor and Flutter own their platform directories
 * outright, so they precede the native fallback.
 */
async function detectStack(
  repo: RepoSource,
  files: readonly string[],
  failures: string[],
): Promise<CrossPlatformStack | null> {
  const has = (name: string): boolean => files.some((file) => file === name || file.endsWith(`/${name}`));

  if (has('pubspec.yaml')) {
    const path = files.find((file) => file === 'pubspec.yaml' || file.endsWith('/pubspec.yaml'));
    const text = path === undefined ? null : await tryRead(repo, path, failures);
    if (text !== null && /^\s*flutter\s*:/m.test(text)) return 'flutter';
  }
  if (files.some((file) => /(^|\/)capacitor\.config\.(ts|js|json)$/.test(file))) return 'capacitor';

  for (const path of files.filter((file) => file === 'package.json' || file.endsWith('/package.json'))) {
    if (path.includes('node_modules/')) continue;
    const text = await tryRead(repo, path, failures);
    if (text === null) continue;
    let parsed: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      failures.push(`${path} is not valid JSON`);
      continue;
    }
    const deps = { ...parsed.dependencies, ...parsed.devDependencies };
    if (deps.expo !== undefined) return 'expo';
    if (deps['react-native'] !== undefined) return 'react-native';
  }

  for (const path of files.filter((file) => /(^|\/)build\.gradle\.kts$/.test(file))) {
    const text = await tryRead(repo, path, failures);
    if (text !== null && /kotlin\(\s*["']multiplatform["']\s*\)/.test(text)) return 'kmp';
  }
  return null;
}

/** The Gradle plan. `assembleDebug`, never `bundleRelease`: a debuggable APK installs on an emulator and needs no signing identity the platform would have to hold. */
/**
 * The one ABI this platform can actually run.
 *
 * `assembleDebug` builds every architecture in the project's
 * `reactNativeArchitectures` — React Native's own template lists four — and
 * this platform installs the result on an emulator whose system image has to
 * match the host architecture to be hardware-accelerated at all (ADR 0042).
 * Three of the four are compiled and thrown away.
 *
 * That is not a small tax. Measured on
 * [run 32634855559](https://github.com/ryabinski-labs/discernive/actions/runs/32634855559):
 * a tree with `nitro-modules`, `worklets`, `reanimated` and `vision-camera` was
 * still running CMake through its *second* ABI when the twenty-minute build
 * ceiling killed it, with no error anywhere in its log.
 *
 * What this narrows is stated rather than hidden. A repository whose arm64
 * native code does not compile now builds green here. That is the right trade
 * for a surface whose question is "can this app be put on the device we are
 * about to test", and the wrong one for a surface asking "does this app build
 * for its users". The mobile epic asks the first: `assembleDebug` and never
 * `bundleRelease`, a simulator `.app` and never a signed archive.
 */
export function emulatorAbi(arch: string = process.arch): string {
  return arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
}

function androidSteps(root: string, stack: MobileStack, jsRoot: string | null, abi: string): BuildStep[] {
  const steps: BuildStep[] = [];
  if ((stack === 'react-native' || stack === 'expo' || stack === 'capacitor') && jsRoot !== null) {
    // The JS half has to exist before Gradle bundles it. `--ignore-scripts`
    // is deliberate: `npm install` runs repository-supplied lifecycle
    // scripts, and this one is the earliest point at which any repo code
    // would run. The build below runs repo code too, but under the sandbox
    // and with the build's own failure reporting — an install script failing
    // silently at step one and surfacing as a Gradle error at step two is
    // the shape of an unreadable bring-up report.
    steps.push({ argv: ['npm', 'ci', '--ignore-scripts'], cwd: jsRoot, optional: true });
  }
  if (stack === 'expo') {
    steps.push({ argv: ['npx', '--no-install', 'expo', 'prebuild', '--platform', 'android'], cwd: jsRoot ?? root, optional: true });
  }
  const gradle = ['./gradlew', ':app:assembleDebug', '--no-daemon', '--console=plain'];
  // Only on the stacks that define the property. Gradle ignores an unknown
  // `-P`, so appending it everywhere would be harmless and unreadable — a flag
  // in the log that does nothing is one a reader has to disprove.
  if (stack === 'react-native' || stack === 'expo') gradle.push(`-PreactNativeArchitectures=${abi}`);
  steps.push({ argv: gradle, cwd: root });
  return steps;
}

/** The Xcode plan. `-sdk iphonesimulator` is the whole reason iOS is tractable — a simulator `.app` needs no certificate, no profile and no Apple account. */
function iosSteps(
  entry: { root: string; workspace?: string; project?: string },
  stack: MobileStack,
  jsRoot: string | null,
  scheme: string,
): BuildStep[] {
  const steps: BuildStep[] = [];
  if ((stack === 'react-native' || stack === 'expo' || stack === 'capacitor') && jsRoot !== null) {
    steps.push({ argv: ['npm', 'ci', '--ignore-scripts'], cwd: jsRoot, optional: true });
  }
  if (stack === 'expo') {
    steps.push({ argv: ['npx', '--no-install', 'expo', 'prebuild', '--platform', 'ios'], cwd: jsRoot ?? entry.root, optional: true });
  }
  steps.push({ argv: ['pod', 'install'], cwd: entry.root, optional: true });
  const container = entry.workspace !== undefined ? ['-workspace', entry.workspace] : ['-project', entry.project ?? ''];
  steps.push({
    argv: [
      'xcodebuild',
      ...container,
      '-scheme',
      scheme,
      '-configuration',
      'Debug',
      '-sdk',
      'iphonesimulator',
      // Without this the build's own output buries its failure. `xcodebuild`
      // echoes every compiler invocation in full — a React Native pod build
      // prints hundreds of megabytes of them — so the collection ceiling is
      // reached long before the error, and the stored log ends mid-invocation
      // with no diagnostic anywhere in it. A real run failed exactly that way:
      // exit 65, 264 KiB of clang command lines, and nothing a reader could
      // act on. `-quiet` keeps warnings, errors and the summary and drops the
      // echo, which is precisely the part that is not evidence.
      '-quiet',
      // Not a workaround: there is no signing identity to use. A simulator
      // build needs none, and the platform holds none — see SIGNING_MATERIAL.
      'CODE_SIGNING_ALLOWED=NO',
      'build',
    ],
    cwd: entry.root,
  });
  return steps;
}

/**
 * The stacks a repository declares in its own files, as against the ones that
 * are inferred from a platform directory being present. Only these can be
 * known without an `android/` or `ios/` directory to find, which is exactly
 * the case `detectMobileProject` has to report rather than discard.
 */
type CrossPlatformStack = Exclude<MobileStack, 'none' | 'native' | 'native-android' | 'native-ios'>;

/** How each cross-platform stack reads in a sentence a customer sees. */
const STACK_LABEL: Record<CrossPlatformStack, string> = {
  'react-native': 'a React Native',
  expo: 'an Expo',
  flutter: 'a Flutter',
  capacitor: 'a Capacitor',
  kmp: 'a Kotlin Multiplatform',
};

/**
 * Says that the app exists and its platform directory does not, and names the
 * command that would create it.
 *
 * The command is the part that carries the information. Without it the sentence
 * is indistinguishable from a build failure, and the two call for opposite
 * responses: a Capacitor repository missing `android/` is one documented
 * command away from a target, while a repository with no mobile code is not a
 * coverage gap at all. For the stacks that normally *do* commit their platform
 * directories, no command is named, because there is no standard one to name —
 * saying so is more useful than inventing a plausible instruction.
 */
function generatedPlatformNote(stack: CrossPlatformStack): string {
  const how =
    stack === 'capacitor'
      ? 'Capacitor generates them with `npx cap add android` / `npx cap add ios`, and the community templates gitignore the result'
      : stack === 'expo'
        ? 'the managed workflow generates them with `npx expo prebuild`, so their absence is the workflow rather than an incomplete checkout'
        : 'this stack normally commits its platform directory, so the checkout may be partial';
  return `${STACK_LABEL[stack]} project was detected, but no android/ or ios/ platform directory is committed, so there was no target to build: ${how}`;
}

/**
 * Detects the repository's mobile project, its platforms, and how each would
 * be built. Never throws: every failure becomes `degraded.reason`.
 */
export async function detectMobileProject(repo: RepoSource): Promise<MobileDetection> {
  const failures: string[] = [];
  let files: readonly string[];
  try {
    // Idempotent by the `RepoSource` contract, and cheap on an already-prepared
    // source. Called here so detection is safe to invoke from any phase
    // without each one having to know whether it is first.
    await repo.prepare();
    files = await repo.listFiles();
  } catch (error) {
    return {
      stack: 'none',
      targets: [],
      degraded: {
        reason: `the repository could not be listed, so no mobile project could be detected (${error instanceof Error ? error.message : String(error)})`,
      },
    };
  }

  // Never opened. Dependency directories are excluded first so a vendored
  // sample app inside `node_modules` is not detected as the product.
  const visible = files.filter(
    (file) => !file.includes('node_modules/') && !file.includes('/Pods/') && !isSigningMaterial(file),
  );

  const cross = await detectStack(repo, visible, failures);
  const androids = androidRoots(visible);
  const ioses = iosRoots(visible);

  if (androids.length === 0 && ioses.length === 0) {
    const unread =
      failures.length === 0 ? '' : `; ${String(failures.length)} file(s) could not be read: ${failures.join('; ')}`;
    // `cross` used to be discarded here, and discarding it made a claim the
    // repository does not support. Not committing the platform directory is the
    // *normal* shape for two of the stacks above: Capacitor writes `android/`
    // on `npx cap add android` and the community templates gitignore it, and
    // the Expo managed workflow has no `android/` at all until `expo prebuild`
    // runs — that absence is the defining property of the workflow, not a
    // broken checkout. So the stack list offers `'expo'` and `'capacitor'` as
    // first-class values and this function answered `'none'` for the most
    // common way each of them is stored.
    //
    // The difference is not cosmetic. `../mobile/session.ts` reads this answer
    // to decide whether to ask for a device at all, and `'none'` with no
    // `degraded` field says "this product has no app" rather than "this product
    // has an app nothing here could build". The run skipped the mobile surface
    // and the report showed the mobile dimensions *absent* instead of withheld,
    // which is the omission invariant 14 and ADR 0030 exist to prevent.
    //
    // Whether the platform should then run the prebuild to obtain a target is a
    // separate decision with real consequences — it executes the repository's
    // own package scripts — and is deliberately not taken here. Naming the
    // stack and the command that would create the directory is what lets a
    // reader tell an unbuildable app from no app.
    if (cross !== null) {
      return { stack: cross, targets: [], degraded: { reason: `${generatedPlatformNote(cross)}${unread}` } };
    }
    return failures.length === 0
      ? { stack: 'none', targets: [] }
      : { stack: 'none', targets: [], degraded: { reason: `no mobile project was found${unread}` } };
  }

  const jsRoot =
    cross === 'react-native' || cross === 'expo' || cross === 'capacitor'
      ? (visible
          .filter((file) => file === 'package.json' || file.endsWith('/package.json'))
          .map((file) => dirOf(file, 1))
          .sort((a, b) => a.length - b.length)
          .find((dir) => androids.some((root) => root.startsWith(dir)) || ioses.some((entry) => entry.root.startsWith(dir))) ?? null)
      : null;

  const stack: MobileStack =
    cross ?? (androids.length > 0 && ioses.length > 0 ? 'native' : androids.length > 0 ? 'native-android' : 'native-ios');

  const targets: MobileTarget[] = [];

  for (const root of androids) {
    const gradlePath = visible.find(
      (file) => file === joinRepo(root, 'app/build.gradle') || file === joinRepo(root, 'app/build.gradle.kts'),
    );
    const manifestPath = visible.find((file) => file === joinRepo(root, 'app/src/main/AndroidManifest.xml'));
    const gradle = gradlePath === undefined ? null : await tryRead(repo, gradlePath, failures);
    const manifest = manifestPath === undefined ? null : await tryRead(repo, manifestPath, failures);
    const applicationId =
      (gradle === null ? null : ANDROID_APP_ID.exec(gradle)?.[1] ?? null) ??
      (manifest === null ? null : MANIFEST_PACKAGE.exec(manifest)?.[1] ?? null) ??
      (gradle === null ? null : ANDROID_NAMESPACE.exec(gradle)?.[1] ?? null);
    targets.push({
      platform: 'android',
      projectPath: root,
      buildSteps: androidSteps(root, stack, jsRoot, emulatorAbi()),
      artifactGlob: joinRepo(root, 'app/build/outputs/apk/debug/*.apk'),
      artifactRoot: 'workspace',
      ...(applicationId === null ? {} : { applicationId }),
      evidence: [gradlePath, manifestPath, joinRepo(root, 'settings.gradle')].filter(
        (path): path is string => path !== undefined && visible.includes(path),
      ),
    });
  }

  for (const entry of ioses) {
    const pbxPath = visible.find((file) => file.startsWith(joinRepo(entry.root, entry.project ?? '')) && file.endsWith('project.pbxproj'));
    const pbx = pbxPath === undefined ? null : await tryRead(repo, pbxPath, failures);
    const bundleId = pbx === null ? null : IOS_BUNDLE_ID.exec(pbx)?.[1] ?? null;
    // The scheme name is the container's own name in every project the RN,
    // Expo, Flutter and Capacitor templates generate. It is a guess, and
    // `./build.ts` corrects it from `xcodebuild -list` rather than failing —
    // a wrong scheme is the single most common reason an otherwise correct
    // iOS plan produces nothing.
    const scheme = (entry.workspace ?? entry.project ?? '').replace(/\.(xcworkspace|xcodeproj)$/, '');
    targets.push({
      platform: 'ios',
      projectPath: entry.root,
      buildSteps: iosSteps(entry, stack, jsRoot, scheme),
      artifactGlob: 'Build/Products/Debug-iphonesimulator/*.app',
      artifactRoot: 'derived-data',
      ...(bundleId === null || bundleId.includes('$') ? {} : { applicationId: bundleId }),
      evidence: [pbxPath].filter((path): path is string => path !== undefined),
    });
  }

  return failures.length === 0
    ? { stack, targets }
    : {
        stack,
        targets,
        degraded: {
          reason: `${String(targets.length)} target(s) were detected, but ${String(failures.length)} file(s) could not be read, so the plan may be incomplete: ${failures.join('; ')}`,
        },
      };
}
