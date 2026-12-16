/**
 * #247 M6a — the measurement the mobile epic shipped code for and never took.
 *
 * Deliberately calls the platform's own modules rather than driving `adb` and
 * `emulator` from shell. A shell script would measure the *host*; the question
 * is whether *this code* can detect, build, boot and reach an app, and how long
 * that costs (NFR-M3). Anything measured another way answers a different
 * question.
 *
 * Every stage records its own wall clock and every failure is reported rather
 * than thrown away, because a stage that did not run must be visible as
 * unmeasured instead of absent — the same rule the run report itself follows.
 *
 * Usage:
 *   npx tsx scripts/mobile-bringup-spike.ts            # acceleration + boot only
 *   APP_PATH=/path/to/repo npx tsx scripts/mobile-bringup-spike.ts
 *
 * `APP_PATH` takes an ordinary working checkout. It did not until #337: any
 * symlink — one `node_modules/.bin/*` entry, one `.venv/bin/python` — voided
 * the snapshot for the whole repository, and the run then degraded to "no
 * mobile project was found", which names the repository rather than the
 * snapshot. `LocalPathRepoSource` now skips symlinked entries and reports them
 * as `skippedSymlinks`. A checkout whose *tracked* sources include symlinks
 * will therefore be missing them here; `git archive HEAD` into a clean
 * directory is the exact stand-in for the clone production would make.
 *
 * Optional:
 *   AVD_NAME=...             boot a named AVD instead of the host's first
 *   SUPPLIED_ARTIFACT=...    install this .apk instead of building (FR-M3)
 *   SPIKE_EVIDENCE_DIR=...   where captured artifacts are written
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { CapturedEvidence } from '../src/evidence/recorder.js';
import { EvidenceRecorder } from '../src/evidence/recorder.js';
import type { AgentTool, ToolContext } from '../src/sdk/agent-tool.js';
import { asToolResult } from '../src/sdk/agent-tool.js';
import { AndroidDeviceProvider, defaultDeviceCommandRunner, probeAcceleration } from '../src/mobile/device.js';
import { detectMobileProject } from '../src/mobile/detect.js';
import { AndroidDeviceDriver } from '../src/mobile/driver.js';
import { startMobileSession } from '../src/mobile/session.js';
import { LocalPathRepoSource } from '../src/repo/local-path.js';

interface Stage {
  readonly name: string;
  readonly ms: number | null;
  readonly ok: boolean;
  readonly detail: string;
}

const stages: Stage[] = [];

/** Records a stage's wall clock whether it succeeded or not — a failed stage still cost time. */
async function stage<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  const started = performance.now();
  try {
    const value = await fn();
    stages.push({ name, ms: Math.round(performance.now() - started), ok: true, detail: 'ok' });
    return value;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    stages.push({ name, ms: Math.round(performance.now() - started), ok: false, detail });
    console.error(`[spike] ${name} FAILED after ${String(Math.round(performance.now() - started))}ms: ${detail}`);
    return null;
  }
}

/**
 * Times one call and records it beside the stages, whether it threw or not.
 *
 * Distinct from `stage` above, which swallows the error and returns `null`.
 * These wrap driver calls that report failure in their return value rather
 * than by throwing, so an exception here is genuinely exceptional and must not
 * be turned into a quiet `null` halfway through a session.
 */
async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  let ok = true;
  try {
    return await fn();
  } catch (error) {
    ok = false;
    throw error;
  } finally {
    stages.push({ name, ms: Math.round(performance.now() - started), ok, detail: ok ? 'ok' : 'threw' });
  }
}

/**
 * The provider and driver, timed, and otherwise exactly the shipped ones.
 *
 * `startMobileSession` runs detect, build, boot, uninstall, install, launch and
 * readiness in a single call and reports none of their durations — it has no
 * reason to, since a run report cares whether the app was reached and not how
 * long each part took. This spike exists to produce NFR-M3's terms, so the
 * stages have to come apart. The config's own `providerFor` and `driverFor`
 * seams do that without instrumenting product code for a measurement, which is
 * the same rule the rest of this script follows: measure the shipped path, not
 * a shell reimplementation of it.
 */
class TimedAndroidProvider extends AndroidDeviceProvider {
  /** Held because `driverFor` is handed the provider, and the driver needs the session it acquired. */
  acquired: Awaited<ReturnType<AndroidDeviceProvider['acquire']>> | null = null;

  override async acquire(): Promise<Awaited<ReturnType<AndroidDeviceProvider['acquire']>>> {
    const session = await timed('device.acquire', () => super.acquire());
    this.acquired = session;
    return session;
  }

  override teardown(): Promise<Awaited<ReturnType<AndroidDeviceProvider['teardown']>>> {
    return timed('device.teardown', () => super.teardown());
  }
}

/**
 * Held so the harness can read the device log *unredacted*, which is the
 * positive half of the redaction check below. Without it, "the canary is not
 * in the artifact" is satisfied just as well by a capture that returned
 * nothing at all.
 */
let drivenBy: AndroidDeviceDriver | null = null;

class TimedAndroidDriver extends AndroidDeviceDriver {
  override uninstall(applicationId: string): ReturnType<AndroidDeviceDriver['uninstall']> {
    return timed('app.uninstall', () => super.uninstall(applicationId));
  }

  override install(artifactPath: string): ReturnType<AndroidDeviceDriver['install']> {
    return timed('app.install', () => super.install(artifactPath));
  }

  override launch(applicationId: string): ReturnType<AndroidDeviceDriver['launch']> {
    return timed('app.launch', () => super.launch(applicationId));
  }
}

/**
 * #275 — the verb #247 asked for and never performed.
 *
 * The M6a spike ended with `launchFailure: null` and six tools *constructed*.
 * A constructed tool list is not a driven scenario: nothing had established
 * that `device_inspect` returns a usable tree from a live app rather than a
 * fixture, that `device_tap` addresses the element the hierarchy named, or
 * that the capture -> redact -> digest -> retrieve chain survives a real
 * device. `SC-M05-a`..`c` and `SC-M06-a`..`d` are unit-tested against stubs,
 * and this repository's own record is that a green suite cannot vouch for a
 * path no run has taken (`tools/browser.ts:9`).
 *
 * What this drives is the shipped tool set from `startMobileSession`, called
 * exactly as the dispatcher calls it — `tool.run(input, context)`. What it
 * does **not** drive is the model's selection loop: the steps below are fixed,
 * so this proves the tools work against a device, not that an agent chooses
 * them well. That distinction belongs in the report and not in a footnote.
 */
interface ScenarioStep {
  readonly tool: string;
  readonly ms: number;
  readonly ok: boolean;
  readonly evidenceIds: readonly string[];
  /** The tool's own first line, or the reason it did not run. Never discarded. */
  readonly detail: string;
}

interface ScenarioResult {
  readonly name: string;
  readonly ms: number;
  readonly steps: readonly ScenarioStep[];
  /** `null` when every step ran. Otherwise the sentence a report shows in place of a score. */
  readonly failure: string | null;
  readonly evidenceIds: readonly string[];
}

/** The context the dispatcher hands a tool. Mobile tools read none of it; passing a real one keeps the call shape honest. */
const spikeToolContext: ToolContext = { cwd: process.cwd(), bashTimeoutMs: 120_000, maxOutputChars: 200_000 };

/** Every `evidence_id: <id>` a tool announced. The ids are what a finding cites, so they are what gets checked. */
function evidenceIdsIn(output: string): string[] {
  return [...output.matchAll(/evidence_id: ([0-9a-f]{32})/g)].map((match) => match[1] ?? '');
}

/**
 * The centre of the first node the device itself reports as clickable.
 *
 * Taken from the recorded hierarchy rather than from a guess, which is the
 * whole point of the criterion: a tap at a hardcoded coordinate would pass on
 * any screen and prove nothing about `device_inspect`. Returns `null` when the
 * screen genuinely has nothing to tap — a real outcome, not an error.
 */
function firstTappable(hierarchy: string): { x: number; y: number; label: string } | null {
  for (const node of hierarchy.matchAll(/<node\b[^>]*>/g)) {
    const tag = node[0];
    if (!/clickable="true"/.test(tag)) continue;
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
    if (bounds === null) continue;
    const [x1, y1, x2, y2] = [Number(bounds[1]), Number(bounds[2]), Number(bounds[3]), Number(bounds[4])];
    if (x2 <= x1 || y2 <= y1) continue;
    const text = /text="([^"]*)"/.exec(tag)?.[1] ?? '';
    const id = /resource-id="([^"]*)"/.exec(tag)?.[1] ?? '';
    return {
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
      label: text.length > 0 ? text : id.length > 0 ? id : 'an unnamed clickable node',
    };
  }
  return null;
}

/**
 * The largest scrollable region on screen, or `null` when nothing scrolls.
 *
 * A screen with no clickable node is not necessarily a screen with nothing to
 * do. Example's Community Standards gate is one `ScrollView` holding zero
 * `clickable="true"` nodes, because its accept control is below the fold —
 * which is what #336 was filed about. Largest rather than first: a screen can
 * carry a small scrollable chip row above the content region, and swiping in
 * that one moves nothing the run needs.
 */
function firstScrollable(hierarchy: string): { x: number; y: number; top: number; bottom: number } | null {
  let best: { x: number; y: number; top: number; bottom: number; area: number } | null = null;
  for (const node of hierarchy.matchAll(/<node\b[^>]*>/g)) {
    const tag = node[0];
    if (!/scrollable="true"/.test(tag)) continue;
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
    if (bounds === null) continue;
    const [x1, y1, x2, y2] = [Number(bounds[1]), Number(bounds[2]), Number(bounds[3]), Number(bounds[4])];
    if (x2 <= x1 || y2 <= y1) continue;
    const area = (x2 - x1) * (y2 - y1);
    if (best !== null && area <= best.area) continue;
    best = { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), top: y1, bottom: y2, area };
  }
  return best === null ? null : { x: best.x, y: best.y, top: best.top, bottom: best.bottom };
}

/**
 * Runs one tool and records what it cost and what it produced.
 *
 * A tool that reports failure in its return value is not an exception, and a
 * step that fails still carries the evidence captured up to that point — the
 * treatment `SC-M02-b` prescribes for builds, applied to scenarios.
 */
async function step(
  tools: readonly AgentTool[],
  name: string,
  input: Record<string, unknown>,
  steps: ScenarioStep[],
): Promise<string | null> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    steps.push({ tool: name, ms: 0, ok: false, evidenceIds: [], detail: 'the session did not construct this tool' });
    return null;
  }
  const started = performance.now();
  try {
    // Tools may now hand back images alongside their text; this spike only
    // reads the text, so it normalises and drops the rest.
    const output = asToolResult(await tool.run(input, spikeToolContext)).text;
    const ms = Math.round(performance.now() - started);
    // A mobile tool reports its own failure by returning `"<name>: <reason>"`
    // rather than throwing, so the prefix is the signal, not the absence of an
    // exception.
    const ok = !output.startsWith(`${name}:`);
    const ids = evidenceIdsIn(output);
    steps.push({ tool: name, ms, ok, evidenceIds: ids, detail: output.split('\n')[0] ?? '' });
    console.log(`[spike] ${name} ${ok ? 'ok' : 'FAILED'} in ${String(ms)}ms — ${output.split('\n')[0] ?? ''}`);
    return output;
  } catch (error) {
    const ms = Math.round(performance.now() - started);
    const detail = error instanceof Error ? error.message : String(error);
    steps.push({ tool: name, ms, ok: false, evidenceIds: [], detail });
    console.error(`[spike] ${name} THREW after ${String(ms)}ms: ${detail}`);
    return null;
  }
}

/**
 * Drives one scenario end to end and returns what it cost.
 *
 * Deliberately app-agnostic: inspect, photograph, read the log, scroll if the
 * screen has no clickable node but does scroll, tap what the device said is
 * tappable, photograph again, go back. Any Android app answers it, which is
 * what makes the wall clock a per-scenario number M6b can be planned against
 * rather than a property of one repository. The scroll makes the number vary
 * by screen, so a scenario that took one is marked as having taken one.
 */
async function driveScenario(
  tools: readonly AgentTool[],
  recorder: EvidenceRecorder,
  canary: string,
  serial: string,
): Promise<ScenarioResult> {
  const name = 'inspect, capture, scroll if nothing is clickable, tap the first clickable element, and go back';
  const steps: ScenarioStep[] = [];
  const started = performance.now();

  const inspected = await step(tools, 'device_inspect', {}, steps);
  await step(tools, 'device_screenshot', { summary: 'the first screen the app reached after launch' }, steps);

  // Written into logcat by the harness, not by product code, and written
  // *before* the capture so the canary is genuinely in the bytes `device_log`
  // reads. Absence in the artifact then means redaction ran, rather than
  // meaning the log was empty.
  //
  // `-p e` is load-bearing. `device_log` reads `logcat -d -v time *:W`, so
  // anything below Warning never reaches the capture at all — the first run of
  // this check wrote the canary at the `log` default (Info) and measured
  // nothing, while reporting the same empty leak set a working scrubber would.
  // That is the failure mode this whole file exists to avoid, reproduced
  // inside the check meant to detect it.
  await defaultDeviceCommandRunner(['adb', '-s', serial, 'shell', 'log', '-p', 'e', '-t', 'discernive-spike', canary], {
    timeoutMs: 15_000,
  }).catch(() => undefined);
  await step(tools, 'device_log', {}, steps);

  // A screen with nothing clickable on it is the case #336 was filed about, and
  // the two readings of it are not the same claim: the product may have shipped
  // a screen with nothing to tap, or its primary control may simply be below
  // the fold. Scrolling once and looking again is what tells them apart, and
  // until `device_swipe` existed this run could only report the first.
  let hierarchy = readHierarchy(recorder, steps, inspected ?? '');
  let target = firstTappable(hierarchy);
  let scrolled = false;

  if (target === null) {
    const scrollable = firstScrollable(hierarchy);
    if (scrollable !== null) {
      // Inside the scrollable region and clear of its edges: a gesture that
      // starts on the very bottom pixel is a system navigation swipe on modern
      // Android, not a scroll of the content.
      const margin = Math.round((scrollable.bottom - scrollable.top) * 0.15);
      const from = { x: scrollable.x, y: scrollable.bottom - margin };
      const to = { x: scrollable.x, y: scrollable.top + margin };
      console.log(`[spike] nothing clickable; swiping (${String(from.y)} → ${String(to.y)}) inside the scrollable region`);
      await step(
        tools,
        'device_swipe',
        { from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y, summary: 'reveal the content below the fold' },
        steps,
      );
      scrolled = true;
      await step(tools, 'device_inspect', {}, steps);
      hierarchy = readHierarchy(recorder, steps, hierarchy);
      target = firstTappable(hierarchy);
    }
  }

  if (target === null) {
    steps.push({
      tool: 'device_tap',
      ms: 0,
      ok: false,
      evidenceIds: [],
      detail: scrolled
        ? 'no clickable node with usable bounds, before or after scrolling the screen\'s scrollable region — nothing was tapped'
        : 'the recorded hierarchy reported no clickable node with usable bounds, and nothing on screen scrolls — nothing was tapped',
    });
  } else {
    console.log(`[spike] tapping (${String(target.x)}, ${String(target.y)}) — ${target.label}`);
    await step(tools, 'device_tap', { x: target.x, y: target.y, summary: `tap ${target.label}` }, steps);
  }

  await step(tools, 'device_back', {}, steps);

  const failed = steps.filter((s) => !s.ok);
  return {
    name,
    ms: Math.round(performance.now() - started),
    steps,
    failure:
      failed.length === 0
        ? null
        : `${String(failed.length)} of ${String(steps.length)} steps did not complete: ${failed.map((s) => `${s.tool} (${s.detail})`).join('; ')}`,
    evidenceIds: steps.flatMap((s) => s.evidenceIds),
  };
}

/** The artifact as it will actually be served, whichever way it travelled. */
/**
 * The most recent hierarchy this scenario recorded, read out of the artifact
 * rather than out of the tool's return value.
 *
 * The preview a tool returns truncates; the artifact does not. Reading it back
 * is also the first half of the retrievability check: an id that cannot be
 * resolved is not evidence. Most recent, not first, because a scenario that
 * scrolls inspects again afterwards and the whole point of the second look is
 * that the screen changed.
 */
function readHierarchy(recorder: EvidenceRecorder, steps: readonly ScenarioStep[], fallback: string): string {
  const id = [...steps].reverse().find((entry) => entry.tool === 'device_inspect')?.evidenceIds[0];
  if (id === undefined) return fallback;
  const decoded = decodeArtifact(recorder.all().find((item) => item.evidence_id === id));
  return decoded === '' ? fallback : decoded;
}

function decodeArtifact(item: CapturedEvidence | undefined): string {
  if (item === undefined) return '';
  return item.encoding === 'base64' ? Buffer.from(item.body, 'base64').toString('utf8') : item.body;
}

/**
 * Checks the chain #275 says has never run: id -> artifact -> bytes -> digest.
 *
 * A green unit test proves the recorder hashes what it is handed. It cannot
 * prove that an id a live tool printed resolves to bytes that hash back to it,
 * because no live tool had ever printed one.
 */
function verifyRetrievable(recorder: EvidenceRecorder, ids: readonly string[]): Record<string, unknown>[] {
  return ids.map((id) => {
    const item = recorder.all().find((candidate) => candidate.evidence_id === id);
    if (item === undefined) {
      return { evidence_id: id, retrievable: false, reason: 'no artifact is stored under this id' };
    }
    const bytes = Buffer.from(item.body, item.encoding === 'base64' ? 'base64' : 'utf8');
    const digest = createHash('sha256').update(bytes).digest('hex');
    return {
      evidence_id: id,
      retrievable: recorder.has(id),
      kind: item.kind,
      content_type: item.content_type,
      size_bytes: item.size_bytes,
      // Taken over the *decoded* bytes, which is the criterion's wording and
      // the only digest that matches what a reader downloads.
      digest_matches_decoded_bytes: digest === item.sha256,
      id_derives_from_digest: item.sha256.slice(0, 32) === id,
      size_matches: bytes.byteLength === item.size_bytes,
      call: item.call ?? null,
    };
  });
}

/**
 * The redaction check `SC-M06-c` cannot make: it asserts against a stub, and a
 * device log is the highest-density credential surface on this platform after
 * a HAR because an app logs its own request headers.
 *
 * Both halves are required. The canary must be in the raw log (or the negative
 * proves nothing), and absent from every stored artifact (or redaction did not
 * run on this path).
 */
async function verifyRedaction(
  recorder: EvidenceRecorder,
  canary: string,
): Promise<Record<string, unknown>> {
  const raw = drivenBy === null ? '' : await drivenBy.deviceLog().catch(() => '');
  const leaked = recorder
    .all()
    .filter((item) => decodeArtifact(item).includes(canary) || item.summary.includes(canary))
    .map((item) => item.evidence_id);
  return {
    canary_reached_the_device_log: raw.includes(canary),
    artifacts_scanned: recorder.all().length,
    artifacts_leaking_the_canary: leaked,
    // The whole check, in one field a reader can act on. `false` when the
    // canary never made it into the log, because then nothing was tested.
    redaction_verified_on_the_device_path: raw.includes(canary) && leaked.length === 0,
  };
}

/** Writes every artifact to disk, so "retrievable by its evidence_id" is a file a reader can open rather than a claim. */
async function persistArtifacts(recorder: EvidenceRecorder, dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const written: string[] = [];
  for (const item of recorder.all()) {
    const extension = item.content_type === 'image/png' ? 'png' : item.content_type === 'text/xml' ? 'xml' : 'txt';
    const path = join(dir, `${item.evidence_id}.${extension}`);
    await writeFile(path, Buffer.from(item.body, item.encoding === 'base64' ? 'base64' : 'utf8'));
    written.push(path);
  }
  // The index carries every field except `body`: the bytes are already on
  // disk under their own id, and duplicating them here would put a redacted
  // artifact's content in two places that can drift.
  const index = recorder.all().map((item) => ({
    evidence_id: item.evidence_id,
    kind: item.kind,
    sha256: item.sha256,
    content_type: item.content_type,
    size_bytes: item.size_bytes,
    captured_at: item.captured_at,
    summary: item.summary,
    encoding: item.encoding,
    call: item.call ?? null,
  }));
  await writeFile(join(dir, 'index.json'), JSON.stringify(index, null, 2));
  return written;
}

async function main(): Promise<void> {
  console.log(`[spike] platform=${process.platform} arch=${process.arch} node=${process.version}`);

  // OQ-M1, from the platform's own probe rather than a hand-written `test -w`.
  const acceleration = await probeAcceleration();
  console.log(`[spike] acceleration.available=${String(acceleration.available)}`);
  console.log(`[spike] acceleration.detail=${acceleration.detail}`);

  const appPath = process.env.APP_PATH;
  const suppliedArtifact = process.env.SUPPLIED_ARTIFACT;
  if (suppliedArtifact !== undefined) console.log(`[spike] installing a supplied artifact rather than building: ${suppliedArtifact}`);
  let sessionSummary: Record<string, unknown> = { ran: false, reason: 'APP_PATH not set' };
  let booted = false;

  // #275: a scenario that never ran must be visible as unmeasured, not absent.
  // Initialised to the reason it did not run, so every exit path says why.
  let scenarioSummary: Record<string, unknown> = { ran: false, reason: 'no app was reached, so no tools existed to drive' };
  let drove = false;

  // A value that is a secret only to this run, announced to the recorder
  // before anything is captured and written into logcat mid-scenario. Nothing
  // real is used: a canary proves the scrubber ran, and a real credential in a
  // spike artifact would be the exact failure this check exists to prevent.
  const canary = `discernive-spike-canary-${createHash('sha256').update(String(process.pid) + String(process.hrtime.bigint())).digest('hex').slice(0, 24)}`;
  const recorder = new EvidenceRecorder([canary]);

  if (appPath !== undefined && appPath.length > 0) {
    const repo = new LocalPathRepoSource({ sourcePath: appPath });
    await stage('repo.prepare', () => repo.prepare());

    // Said out loud, because a snapshot that is quietly missing files is the
    // failure this whole script exists to avoid reporting as a property of the
    // repository. Before #337 these entries did not go missing — they took the
    // entire snapshot with them.
    if (repo.skippedSymlinks.length > 0) {
      console.log(
        `[spike] ${String(repo.skippedSymlinks.length)} symlinked entr` +
          `${repo.skippedSymlinks.length === 1 ? 'y was' : 'ies were'} skipped and are not in the snapshot: ` +
          `${repo.skippedSymlinks.slice(0, 5).join(', ')}` +
          `${repo.skippedSymlinks.length > 5 ? `, and ${String(repo.skippedSymlinks.length - 5)} more` : ''}`,
      );
    }

    // Run once here purely for the log, and again inside the session. It costs
    // tens of milliseconds and it means a run that dies later still says what
    // it thought it was building.
    const detection = await stage('detect', () => detectMobileProject(repo));
    if (detection !== null) {
      console.log(`[spike] stack=${detection.stack} targets=${String(detection.targets.length)}`);
      if (detection.degraded !== undefined) {
        console.log(`[spike] detection degraded: ${detection.degraded.reason}`);
      }
      for (const target of detection.targets) {
        console.log(`[spike]   platform=${target.platform} project=${target.projectPath} steps=${String(target.buildSteps.length)}`);
      }
    }

    // The whole path in one call, which is this run's point. Driving the pieces
    // separately — as this script did while the build was the open question —
    // measures every stage except the ones *between* them, and install is
    // exactly a between-stage: it needs a real artifact on a real device, and
    // it is where a signature mismatch or an unresolvable application id
    // surfaces. Nothing before this run had ever exercised it.
    const provider = new TimedAndroidProvider(process.env.AVD_NAME === undefined ? {} : { avdName: process.env.AVD_NAME });
    const session = await stage('session', () =>
      startMobileSession({
        repoSource: repo,
        recorder,
        platforms: ['android'],
        runId: `spike-${String(process.pid)}`,
        // FR-M3, and the only path that reaches a device on a host with no
        // Android build toolchain. Labelled `supplied` all the way through, so
        // nothing this run produces can be read as describing this commit.
        ...(suppliedArtifact === undefined ? {} : { suppliedArtifactPath: suppliedArtifact }),
        providerFor: () => provider,
        driverFor: () => {
          const acquired = provider.acquired;
          if (acquired === null) throw new Error('driverFor was called before the device was acquired');
          const driver = new TimedAndroidDriver({ session: acquired });
          drivenBy = driver;
          return driver;
        },
      }),
    );

    if (session !== null) {
      const build = session.build;
      booted = session.runtime.launchFailure() === null && session.artifact !== undefined;
      for (const note of session.notes) console.log(`[spike] note: ${note}`);
      sessionSummary = {
        ran: true,
        // `null` means a device was reached and the app was driven; anything
        // else is the sentence the run report would show a reader in place of
        // a score, so it is the single most important field here.
        launchFailure: session.runtime.launchFailure(),
        installPath: session.artifact?.installPath ?? null,
        artifactOrigin: session.artifact?.origin ?? null,
        toolCount: session.tools.length,
        toolNames: session.tools.map((tool) => tool.name),
        findings: session.findings.map((finding) => ({ dimension: finding.dimension, title: finding.title })),
        notes: session.notes,
        build:
          build === undefined
            ? null
            : {
              ok: build.ok,
              artifactPath: build.artifactPath ?? null,
              steps: build.steps.map((step) => ({ argv: step.argv.join(' '), exitCode: step.exitCode, skipped: step.skipped ?? null })),
              reason: build.reason ?? null,
              failureKind: build.failure?.kind ?? null,
              failureExplain: build.failure?.explain ?? null,
              // The tail, not the head: the useful Gradle line is at the end,
              // which is the whole reason BUILD_CAPTURE_LIMIT exists.
              logTail: build.ok ? null : build.log.slice(-4000),
            },
      };
      // #275's acceptance criteria, all of them, and in the only order that
      // makes them mean anything: drive the scenario while the device is still
      // up, then check what it produced before teardown takes the device away.
      //
      // Gated on the app actually having been reached, because tools against a
      // device with no app on it would produce artifacts of a home screen and
      // report them as a driven scenario.
      if (session.tools.length > 0 && session.runtime.launchFailure() === null) {
        const scenario = await driveScenario(session.tools, recorder, canary, provider.acquired?.serial ?? '');
        const retrievable = verifyRetrievable(recorder, scenario.evidenceIds);
        const redaction = await verifyRedaction(recorder, canary);
        const evidenceDir = process.env.SPIKE_EVIDENCE_DIR ?? `spike-evidence/spike-${String(process.pid)}`;
        const files = await persistArtifacts(recorder, evidenceDir).catch((error: unknown) => {
          console.error(`[spike] could not write artifacts: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        });

        // Every criterion is a field, including the ones that failed. A
        // scenario that fails is a stated outcome carrying its evidence.
        drove =
          scenario.failure === null &&
          retrievable.length > 0 &&
          retrievable.every((item) => item.retrievable === true && item.digest_matches_decoded_bytes === true) &&
          redaction.redaction_verified_on_the_device_path === true;

        scenarioSummary = {
          ran: true,
          name: scenario.name,
          // NFR-M3's missing term: the per-scenario number M6b gets planned
          // against, beside the per-run one the M6a spike already produced.
          wall_clock_ms: scenario.ms,
          steps: scenario.steps,
          failure: scenario.failure,
          evidence: retrievable,
          redaction,
          artifacts_written_to: files.length > 0 ? evidenceDir : null,
          // Said plainly rather than left to be inferred from a green result:
          // the steps are fixed, so nothing here measures tool *selection*.
          caveat:
            'The step sequence is fixed by this script. This measures the shipped tools and the capture chain against a live device; it does not measure whether a model chooses them well.',
        };
        console.log(`[spike] scenario ${drove ? 'DROVE' : 'DID NOT COMPLETE'} in ${String(scenario.ms)}ms`);
      } else {
        scenarioSummary = {
          ran: false,
          reason:
            session.tools.length === 0
              ? 'the session constructed no tools, so there was nothing to drive'
              : `the app was not reached: ${session.runtime.launchFailure() ?? 'unknown'}`,
        };
      }

      // Teardown is the session's, so a device this run booted does not outlive
      // it even when the install failed.
      const reports = await stage('session.close', () => session.close());
      for (const report of reports ?? []) {
        if (!report.clean) console.log(`[spike] teardown left something behind: ${report.leftover ?? 'unnamed'}`);
      }
    }
  } else {
    // No repository to build, so the boot is asked for on its own — this is
    // still the run that answers OQ-M1 by actually starting a device.
    const provider = new TimedAndroidProvider(process.env.AVD_NAME === undefined ? {} : { avdName: process.env.AVD_NAME });
    const device = await stage('device.acquire.standalone', () => provider.acquire());
    if (device !== null) {
      booted = true;
      console.log(`[spike] booted: ${device.describe}`);
      console.log(`[spike] serial=${device.serial}`);
    }
    await stage('device.teardown.standalone', () => provider.teardown());
  }

  const summary = {
    host: { platform: process.platform, arch: process.arch, node: process.version },
    acceleration,
    stages,
    session: sessionSummary,
    scenario: scenarioSummary,
    reachedTheApp: booted,
    // Distinct from `reachedTheApp` on purpose. #247 reached the app and
    // stopped there; conflating the two is what made a constructed tool list
    // read as a driven one.
    droveAScenario: drove,
  };
  console.log('[spike] ===== SUMMARY JSON =====');
  console.log(JSON.stringify(summary, null, 2));

  // A spike that never reached the app, or reached it and drove nothing, is a
  // result rather than a crash — but it must not be reported as a pass, so the
  // exit code carries it. `booted` alone was the old bar, and it is the bar
  // that let #247 close over an undriven surface.
  process.exitCode = booted && (drove || sessionSummary.ran !== true) ? 0 : 1;
}

await main();
