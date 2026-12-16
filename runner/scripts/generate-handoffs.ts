/**
 * Regenerates every recorded fixture pair's `handoff.json` — the hand-off a
 * replayed run of that pair actually produces.
 *
 * Why this file exists
 * --------------------
 * A fixture's `messages.ndjson` is a faithful recording of what the model
 * said, and that is deliberately *not* the same thing as what the product
 * returns. Between the two sits `phases/comprehension-reconcile.ts`, which
 * repairs a final Capability Map against the run's own `CAPABILITY_FOUND`
 * checkpoints — a repair that matters because the map is sometimes badly
 * lossy: one recorded target-web run serialised 1 capability out of the 15
 * it had discovered and checkpointed.
 *
 * `backend/cmd/harness` used to read the raw stream, so it measured the
 * model's unrepaired answer while the pipeline scored the repaired one. On
 * that 1-of-15 recording the two disagreed enough that the harness could not
 * score the pair at all — the testing phase's dimension_results referenced
 * capabilities the raw map did not contain, and the harness exited with
 * `dimension result references unknown capability_key "web:auth:login"`.
 *
 * So the runner writes down what the pipeline produced, and the harness reads
 * that. The repair stays in TypeScript where it is implemented and tested
 * once; the scoring arithmetic stays in Go (docs/CONVENTIONS.md hard
 * invariant 1). See docs/adr/0019-gates-score-the-pipeline-handoff.md.
 *
 * This never makes a model call: every dispatch is served by
 * `createFixtureSdkClient`, the same replay client `runner run --replay`
 * uses, so the hand-off written here is byte-for-byte the one a replayed run
 * of this fixture returns.
 *
 * Usage: npm run generate:handoffs [-- --check]
 *   --check  exits non-zero if any handoff.json is missing or stale, and
 *            writes nothing. This is the CI-safe mode.
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { AuditLog } from '../src/sdk/client.js';
import { createFixtureSdkClient } from '../src/record/fixture-sdk-client.js';
import { LocalPathRepoSource } from '../src/repo/local-path.js';
import { runPipeline } from '../src/pipeline.js';
import type { EnvironmentProvider, ProvisionedTargetEnv } from '../src/env/types.js';

const RUNNER_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PIPELINE_DIR = join(RUNNER_ROOT, 'fixtures', 'pipeline');

/**
 * A fixed, obviously-synthetic ready target.
 *
 * Replay never reaches a real target — the testing phase's answers are
 * already in the recording — but the phase still refuses to run against an
 * unprovisioned environment, and rightly so: that refusal is what stops a
 * run reporting `blocked` capabilities as tested ones. Every field here is
 * constant so the generated hand-off is deterministic.
 */
const READY_TARGET_ENV: ProvisionedTargetEnv = {
  status: 'ready',
  baseUrl: 'http://127.0.0.1:28080',
  authState: { kind: 'anonymous', loginVerified: false },
  nonProductionAttestation: {
    signedBy: 'fixture-replay',
    signedAt: '2026-01-01T00:00:00.000Z',
    statement: 'This is a non-production test deployment.',
  },
  readinessChecks: [{ kind: 'http', ok: true, detail: '200 OK from /healthz', durationMs: 12 }],
};

function readyProvider(): EnvironmentProvider {
  return { kind: 'mode-b', provision: () => Promise.resolve(READY_TARGET_ENV), teardown: () => Promise.resolve() };
}

interface FixturePair {
  /** Directory holding comprehension/ and (optionally) testing/. */
  readonly dir: string;
  /** Path relative to fixtures/pipeline, for log lines. */
  readonly id: string;
  readonly comprehensionDir: string;
  readonly testingDir?: string;
  /** Absolute path to the sample project the pair was recorded against. */
  readonly repoDir: string;
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves a `meta.json` project path to a directory on disk.
 *
 * Two conventions are in the committed corpus: `make record` writes the path
 * it was invoked with, relative to `runner/` ("../samples/target-web"), while
 * older fixtures recorded it relative to the repository root
 * ("samples/target-web"). `backend/cmd/harness`'s `normalizeFixtureProject`
 * reconciles the same two spellings on its side. Returns the runner-relative
 * candidate when neither exists, so the caller reports one missing path
 * rather than two.
 */
async function resolveProject(project: string): Promise<string> {
  const fromRunner = join(RUNNER_ROOT, project);
  if (await isDir(fromRunner)) return fromRunner;
  const fromRepoRoot = join(RUNNER_ROOT, '..', project);
  if (await isDir(fromRepoRoot)) return fromRepoRoot;
  return fromRunner;
}

/**
 * Finds every recorded pair under fixtures/pipeline, at both layouts
 * ADR-0011 defines: `<archetype>/{comprehension,testing}` for run 1 and
 * `<archetype>/run-N/{comprehension,testing}` for the repeats.
 */
async function findPairs(): Promise<FixturePair[]> {
  const pairs: FixturePair[] = [];

  async function visit(dir: string, id: string): Promise<void> {
    const comprehensionDir = join(dir, 'comprehension');
    if (await isDir(comprehensionDir)) {
      const meta = JSON.parse(await readFile(join(comprehensionDir, 'meta.json'), 'utf8')) as {
        project?: string;
        capture?: string;
      };
      const project = meta.project ?? '';
      const repoDir = await resolveProject(project);
      if (meta.capture !== 'live') {
        // The harness opens a non-live fixture's stream for nothing, so
        // there is no gate number here to keep honest.
        console.log(`  skipped  ${id} (capture=${meta.capture ?? 'unset'})`);
      } else if (project === '') {
        console.log(`  skipped  ${id} (meta.json names no project to replay against)`);
      } else if (!(await isDir(repoDir))) {
        // A demo fixture pointing at a repo that was never committed. Real
        // enough to record, not real enough to replay.
        console.log(`  skipped  ${id} (project "${project}" is not on disk)`);
      } else {
        const testingDir = join(dir, 'testing');
        pairs.push({
          dir,
          id,
          comprehensionDir,
          ...((await isDir(testingDir)) ? { testingDir } : {}),
          repoDir,
        });
      }
    }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('run-')) {
        await visit(join(dir, entry.name), `${id}/${entry.name}`);
      }
    }
  }

  for (const entry of await readdir(PIPELINE_DIR, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await visit(join(PIPELINE_DIR, entry.name), entry.name);
    }
  }
  return pairs;
}

async function handoffFor(pair: FixturePair): Promise<unknown> {
  const repoSource = new LocalPathRepoSource({ sourcePath: pair.repoDir });
  try {
    const fixtureDirs = pair.testingDir === undefined ? [pair.comprehensionDir] : [pair.comprehensionDir, pair.testingDir];
    const { handoff } = await runPipeline({
      // Constant, so re-running this script on an unchanged fixture produces
      // an unchanged file and `--check` means what it says.
      runId: 'fixture-replay',
      repoSource,
      sdkClient: createFixtureSdkClient(fixtureDirs),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      // Events are the run's progress narration, not part of the hand-off;
      // a replay for measurement has nowhere to send them.
      eventSink: { send: () => undefined },
      maxBudgetUsd: 100,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      runRecall: false,
      ...(pair.testingDir === undefined ? {} : { environmentProvider: readyProvider() }),
    });
    return handoff;
  } finally {
    await repoSource.dispose();
  }
}

async function main(): Promise<number> {
  const check = process.argv.includes('--check');
  const pairs = await findPairs();
  if (pairs.length === 0) {
    console.error(`no fixture pairs found under ${PIPELINE_DIR}`);
    return 1;
  }

  const stale: string[] = [];
  for (const pair of pairs) {
    const handoff = await handoffFor(pair);
    const serialized = `${JSON.stringify(handoff, null, 2)}\n`;
    const target = join(pair.dir, 'handoff.json');

    let existing: string | null = null;
    try {
      existing = await readFile(target, 'utf8');
    } catch {
      existing = null;
    }

    if (existing === serialized) {
      console.log(`  ok       ${pair.id}`);
      continue;
    }
    if (check) {
      stale.push(pair.id);
      console.log(`  STALE    ${pair.id}`);
      continue;
    }
    await writeFile(target, serialized, 'utf8');
    console.log(`  ${existing === null ? 'written ' : 'updated '} ${pair.id}`);
  }

  if (stale.length > 0) {
    console.error(
      `\n${String(stale.length)} handoff.json file(s) are missing or stale: ${stale.join(', ')}.\n` +
        'Run `npm run generate:handoffs` in runner/ and commit the result — the gates in ' +
        'docs/m0-gates.md are computed from these files, so a stale one publishes a number ' +
        'about a fixture that is no longer on disk.',
    );
    return 1;
  }
  return 0;
}

process.exitCode = await main();
