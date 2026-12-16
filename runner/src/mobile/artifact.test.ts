import { describe, expect, it } from 'vitest';
import { BUILT_PROVENANCE, SUPPLIED_PROVENANCE, prepareArtifact } from './artifact.js';
import type { DeviceCommandResult, DeviceCommandRunner } from './device.js';

const OK: DeviceCommandResult = { stdout: '', stderr: '', exitCode: 0 };

function recorder(
  respond: (argv: readonly string[]) => DeviceCommandResult = () => OK,
): { runner: DeviceCommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, runner: (argv) => { calls.push([...argv]); return Promise.resolve(respond(argv)); } };
}

const anythingExists = () => Promise.resolve(true);

describe('prepareArtifact — SC-M03-a: an AAB is converted to a universal APK before install', () => {
  it('runs bundletool over the .aab and installs the APK that came out', async () => {
    const { runner, calls } = recorder();

    const prepared = await prepareArtifact({
      path: '/tmp/app-release.aab',
      platform: 'android',
      origin: 'supplied',
      runner,
      outputDir: '/tmp/out',
      exists: anythingExists,
    });

    expect('refused' in prepared).toBe(false);
    if ('refused' in prepared) return;
    // An .aab is a publishing format — Play splits it per device at install
    // time and no device installs one directly.
    expect(prepared.installPath.endsWith('.apk')).toBe(true);
    const bundletool = calls.find((argv) => argv[0] === 'bundletool');
    expect(bundletool).toBeDefined();
    expect(bundletool?.some((arg) => arg.endsWith('app-release.aab'))).toBe(true);
    // Universal, not per-device: a split APK would test the split.
    expect(bundletool).toContain('--mode=universal');
  });

  it('never passes a keystore to bundletool', async () => {
    const { runner, calls } = recorder();
    await prepareArtifact({
      path: '/tmp/app.aab',
      platform: 'android',
      origin: 'supplied',
      runner,
      exists: anythingExists,
    });
    // bundletool signs with its own debug key when none is given, which is
    // exactly right: the run needs something installable, not releasable.
    expect(calls.flat().some((arg) => arg.startsWith('--ks'))).toBe(false);
    expect(calls.flat().some((arg) => /keystore|\.jks/i.test(arg))).toBe(false);
  });

  it('names the missing prerequisite when bundletool is not on this runner', async () => {
    const { runner } = recorder((argv) =>
      argv[0] === 'bundletool' ? { stdout: '', stderr: 'command not found', exitCode: 127 } : OK,
    );

    const prepared = await prepareArtifact({
      path: '/tmp/app.aab',
      platform: 'android',
      origin: 'supplied',
      runner,
      exists: anythingExists,
    });

    expect('refused' in prepared).toBe(true);
    if (!('refused' in prepared)) return;
    // An .aab that cannot be converted is not a broken app.
    expect(prepared.reason).toContain('on this runner');
    expect(prepared.reason).toContain('no device installs one directly');
  });
});

describe('prepareArtifact — SC-M03-b: the report states the artifact was supplied', () => {
  it('labels a supplied binary as describing the file rather than the commit', async () => {
    const prepared = await prepareArtifact({
      path: '/tmp/app.apk',
      platform: 'android',
      origin: 'supplied',
      exists: anythingExists,
    });

    if ('refused' in prepared) throw new Error('unexpected refusal');
    expect(prepared.origin).toBe('supplied');
    expect(prepared.provenanceNote).toBe(SUPPLIED_PROVENANCE);
    // The label is the whole feature: without it a run reports a score against
    // a commit whose code it never executed.
    expect(prepared.provenanceNote).toContain('not built from the repository under test');
    expect(prepared.provenanceNote).toContain('rather than the code that was reviewed');
  });

  it('labels a built binary as describing this commit', async () => {
    const prepared = await prepareArtifact({
      path: '/tmp/app-debug.apk',
      platform: 'android',
      origin: 'built',
      exists: anythingExists,
    });

    if ('refused' in prepared) throw new Error('unexpected refusal');
    expect(prepared.origin).toBe('built');
    expect(prepared.provenanceNote).toBe(BUILT_PROVENANCE);
    expect(prepared.provenanceNote).toContain('describe this commit');
  });

  it('keeps the two provenance statements distinguishable', () => {
    // A reader has to be able to tell which kind of claim they are looking at.
    expect(SUPPLIED_PROVENANCE).not.toBe(BUILT_PROVENANCE);
  });
});

describe('prepareArtifact — what is refused, and why it is refused here', () => {
  it('refuses an .ipa with the reason, rather than failing at install', async () => {
    const prepared = await prepareArtifact({
      path: '/tmp/App.ipa',
      platform: 'ios',
      origin: 'supplied',
      exists: anythingExists,
    });

    expect('refused' in prepared).toBe(true);
    if (!('refused' in prepared)) return;
    // Failing at install would say "the app could not be installed" about a
    // file that was never going to run on a simulator.
    expect(prepared.reason).toContain('signed for a physical device');
    // And it names the thing the platform will not do, plus the way round it.
    expect(prepared.reason).toContain('does not accept or store');
    expect(prepared.reason).toContain('iphonesimulator');
  });

  it('accepts a simulator .app', async () => {
    const prepared = await prepareArtifact({
      path: '/tmp/Example.app',
      platform: 'ios',
      origin: 'supplied',
      exists: anythingExists,
    });
    expect('refused' in prepared).toBe(false);
  });

  it('refuses a file that is not an app artifact at all', async () => {
    const prepared = await prepareArtifact({
      path: '/tmp/notes.txt',
      platform: 'android',
      origin: 'supplied',
      exists: anythingExists,
    });
    expect('refused' in prepared).toBe(true);
  });

  it('refuses a path that does not exist, before running anything', async () => {
    const { runner, calls } = recorder();
    const prepared = await prepareArtifact({
      path: '/tmp/missing.aab',
      platform: 'android',
      origin: 'supplied',
      runner,
      exists: () => Promise.resolve(false),
    });
    expect('refused' in prepared).toBe(true);
    expect(calls).toEqual([]);
  });
});
