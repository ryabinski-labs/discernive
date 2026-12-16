/**
 * FR-M3 — accepting an app binary the operator hands over, instead of one this
 * run built.
 *
 * Why a secondary input and never the primary one
 * -----------------------------------------------
 * A supplied binary breaks the chain the rest of the platform rests on. Every
 * other surface's result is a claim about *this commit*: the runner clones the
 * repository, runs the product it finds there, and everything it reports is
 * traceable back to that tree. A binary someone uploads is traceable to
 * nothing — it may be built from a different revision, a different branch, or
 * a different product, and no inspection of the file can tell.
 *
 * So this exists for the case where a build genuinely cannot happen — an iOS
 * app on a Linux fleet, a proprietary toolchain, an SDK the platform will not
 * install — and the result is labelled `supplied` everywhere it surfaces. That
 * label is the whole feature. Without it a run would report a score against a
 * commit whose code it never executed, which is the same shape of lie as
 * scoring a capability from source: a number that looks like a measurement of
 * one thing and is a measurement of another.
 *
 * What is deliberately not accepted
 * ---------------------------------
 * No signing material, ever — not a keystore to re-sign an artifact, not a
 * provisioning profile to make an `.ipa` installable. A device-build `.ipa` is
 * therefore refused outright rather than accepted and then failed at install:
 * it is signed for real hardware and will not run on a simulator, and the only
 * way to change that is to re-sign it with a customer's identity, which this
 * platform will not hold. `./detect.ts`'s `SIGNING_MATERIAL` is the same rule
 * stated for the repository side.
 */
import { stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { DeviceCommandRunner } from './device.js';
import { defaultDeviceCommandRunner } from './device.js';
import type { MobilePlatform } from './detect.js';

/**
 * Where the binary under test came from.
 *
 * Carried into the run's result and rendered in the report. `built` is a claim
 * about the commit; `supplied` is a claim about a file, and a reader has to be
 * able to tell which one they are looking at.
 */
export type ArtifactOrigin = 'built' | 'supplied';

export interface PreparedArtifact {
  /** Absolute path to something the device can actually install. */
  readonly installPath: string;
  readonly origin: ArtifactOrigin;
  readonly platform: MobilePlatform;
  /** Stated in the report beside every mobile score this run produces. */
  readonly provenanceNote: string;
  /** What happened on the way here — a conversion, a refusal — for the run's notes. */
  readonly notes: readonly string[];
}

export interface ArtifactRefusal {
  readonly refused: true;
  readonly reason: string;
}

export const SUPPLIED_PROVENANCE =
  'This app binary was supplied to the platform, not built from the repository under test. ' +
  'Nothing here establishes that it was built from this commit, so every mobile result in this ' +
  'report describes the binary that was provided rather than the code that was reviewed.';

export const BUILT_PROVENANCE =
  'This app was built by the platform from the repository under test, so its mobile results describe this commit.';

export interface PrepareArtifactConfig {
  readonly path: string;
  readonly platform: MobilePlatform;
  readonly origin: ArtifactOrigin;
  readonly runner?: DeviceCommandRunner;
  /** Where a converted APK is written. Defaults beside the input. */
  readonly outputDir?: string;
  /** Injectable existence check, so a test needs no files on disk. */
  readonly exists?: (path: string) => Promise<boolean>;
}

/**
 * Turns whatever was handed over into something installable, or refuses it
 * with a reason.
 *
 * The refusals are as important as the conversions. An `.aab` is not
 * installable and never was — Play converts it per device — so accepting one
 * and failing at `adb install` would report "the app could not be installed"
 * about a file that was never an app. An `.ipa` is signed for hardware. Both
 * are common things for an operator to reach for, and both need to be told
 * *why* rather than failing three steps later.
 */
export async function prepareArtifact(
  config: PrepareArtifactConfig,
): Promise<PreparedArtifact | ArtifactRefusal> {
  const exists =
    config.exists ??
    (async (path: string) => {
      try {
        await stat(path);
        return true;
      } catch {
        return false;
      }
    });

  if (!(await exists(config.path))) {
    return { refused: true, reason: `the supplied artifact ${config.path} does not exist` };
  }

  const lower = config.path.toLowerCase();
  const notes: string[] = [];

  if (lower.endsWith('.ipa')) {
    return {
      refused: true,
      // Refused here rather than at install: an `.ipa` fails on a simulator
      // with an obscure architecture error, and the honest answer is that the
      // platform will not hold the identity that would fix it.
      reason:
        'an .ipa is built and signed for a physical device and will not run on a simulator. Making it run would mean re-signing it with your Apple developer identity, which this platform does not accept or store. Supply a simulator build instead — `xcodebuild -sdk iphonesimulator` produces a .app that needs no certificate, no provisioning profile and no Apple account.',
    };
  }

  if (lower.endsWith('.aab')) {
    const converted = await convertBundleToApk(config, exists);
    if ('refused' in converted) return converted;
    notes.push(`converted ${basename(config.path)} to a universal APK with bundletool`);
    return {
      installPath: converted.apkPath,
      origin: config.origin,
      platform: config.platform,
      provenanceNote: config.origin === 'supplied' ? SUPPLIED_PROVENANCE : BUILT_PROVENANCE,
      notes,
    };
  }

  if (lower.endsWith('.apk') || lower.endsWith('.app')) {
    return {
      installPath: config.path,
      origin: config.origin,
      platform: config.platform,
      provenanceNote: config.origin === 'supplied' ? SUPPLIED_PROVENANCE : BUILT_PROVENANCE,
      notes,
    };
  }

  return {
    refused: true,
    reason: `${basename(config.path)} is not an installable app artifact; supply a .apk or .aab for Android, or a simulator .app for iOS`,
  };
}

/**
 * `bundletool build-apks --mode=universal`, then the APK out of the resulting
 * archive.
 *
 * An `.aab` is a publishing format: Play splits it per device at install time,
 * and no device installs one directly. The universal mode is the only one that
 * yields a single APK that runs anywhere, which is what a test run needs — a
 * per-device split would test the split rather than the app.
 *
 * `--ks` is deliberately never passed. bundletool signs the output with its
 * own debug key when no keystore is given, which is exactly right: the run
 * needs something installable, not something releasable.
 */
async function convertBundleToApk(
  config: PrepareArtifactConfig,
  exists: (path: string) => Promise<boolean>,
): Promise<{ apkPath: string } | ArtifactRefusal> {
  const runner = config.runner ?? defaultDeviceCommandRunner;
  const outputDir = config.outputDir ?? dirname(config.path);
  const apksPath = join(outputDir, `${basename(config.path, '.aab')}.apks`);
  const apkPath = join(outputDir, `${basename(config.path, '.aab')}-universal.apk`);

  const built = await runner(
    ['bundletool', 'build-apks', '--mode=universal', `--bundle=${config.path}`, `--output=${apksPath}`, '--overwrite'],
    { timeoutMs: 300_000 },
  ).catch((error: unknown) => ({
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error),
    exitCode: 127,
  }));

  if (built.exitCode !== 0) {
    return {
      refused: true,
      // Named as a missing prerequisite on this runner, in those words: an
      // .aab that cannot be converted is not a broken app.
      reason: `the supplied .aab could not be converted to an installable APK on this runner (${built.stderr.trim() || `bundletool exited ${String(built.exitCode)}`}); an .aab is a publishing format and no device installs one directly`,
    };
  }

  // `.apks` is a zip; `unzip -o -j` puts `universal.apk` where the caller
  // expects it. bundletool's own `extract-apks` needs a device spec, which is
  // the per-device path this deliberately is not taking.
  const extracted = await runner(['unzip', '-o', '-j', apksPath, 'universal.apk', '-d', outputDir], {
    timeoutMs: 120_000,
  }).catch((error: unknown) => ({
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error),
    exitCode: 127,
  }));
  if (extracted.exitCode !== 0) {
    return { refused: true, reason: `the converted APK could not be extracted from ${basename(apksPath)} (${extracted.stderr.trim()})` };
  }

  const universal = join(outputDir, 'universal.apk');
  if (!(await exists(universal))) {
    return { refused: true, reason: `bundletool produced no universal APK from ${basename(config.path)}` };
  }
  const renamed = await runner(['mv', universal, apkPath], { timeoutMs: 30_000 }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return { apkPath: renamed.exitCode === 0 ? apkPath : universal };
}
