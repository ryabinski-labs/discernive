import { access } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import type { SDKMessage } from '../sdk/protocol.js';
import type { CommandSpec } from '../cli/types.js';
import { loadEnvConfig } from '../config/env.js';
import { UsageError } from '../errors.js';
import { FIXTURE_META_FILE } from './fixture.js';
import { createReplaySource } from './replay-source.js';
import { extractStructuredOutputs } from './structured-output.js';

/** True if `path` looks like a fixture directory already (has meta.json directly under it). */
async function isFixtureDir(path: string): Promise<boolean> {
  try {
    await access(join(path, FIXTURE_META_FILE));
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the `<fixture>` argument to a fixture directory: an explicit
 * path that already contains `meta.json` is used as-is; otherwise it's
 * treated as a bare fixture id and resolved under the configured
 * `fixturesDir` (`RUNNER_FIXTURES_DIR`, default "fixtures").
 */
async function resolveFixtureDir(fixtureArg: string, fixturesDir: string): Promise<string> {
  if (await isFixtureDir(fixtureArg)) {
    return fixtureArg;
  }
  const underFixturesDir = join(fixturesDir, fixtureArg);
  if (await isFixtureDir(underFixturesDir)) {
    return underFixturesDir;
  }
  throw new UsageError(
    `"${fixtureArg}" is not a fixture directory (no ${FIXTURE_META_FILE} found at "${resolvePath(fixtureArg)}" ` +
      `or "${resolvePath(underFixturesDir)}").`,
  );
}

/**
 * `runner replay <fixture>` — replays a recorded `SDKMessage` fixture
 * end-to-end with **no network call and no API spend**: it reads
 * `messages.ndjson`/`meta.json` from disk (`createReplaySource`), drains
 * the resulting `Query` exactly as a live consumer would, and extracts
 * every phase's `structured_output` — the same boundary a real pipeline
 * consumes (docs/CONVENTIONS.md hard invariant 2). This is what `vitest`
 * drives for every fixture-backed test and what `make record`'s companion
 * developer workflow runs by hand to eyeball a fixture's contents.
 */
export const replayCommand: CommandSpec = {
  name: 'replay',
  summary: 'Replay a recorded fixture through the phase pipeline shell. No network call, no API spend.',
  positional: {
    name: 'fixture',
    description: 'Fixture id (resolved under fixtures/) or a direct path to a fixture directory',
    required: true,
  },
  flags: [
    {
      name: 'verbose',
      alias: 'V',
      description: 'Print every replayed message, not just the summary',
      isBoolean: true,
    },
    {
      name: 'json',
      description: 'Print extracted structured outputs as JSON instead of the human-readable summary',
      isBoolean: true,
    },
  ],
  handler: async (parsed) => {
    const fixtureArg = parsed.positionals[0];
    if (fixtureArg === undefined) {
      throw new UsageError('Missing required argument <fixture>.');
    }
    const verbose = parsed.values.verbose === true;
    const asJson = parsed.values.json === true;

    const env = loadEnvConfig();
    const fixtureDir = await resolveFixtureDir(fixtureArg, env.fixturesDir);
    const source = await createReplaySource(fixtureDir);

    const replayed: SDKMessage[] = [];
    const counts = new Map<string, number>();
    let index = 0;
    for await (const message of source.query) {
      replayed.push(message);
      const type = (message as { type: string }).type;
      counts.set(type, (counts.get(type) ?? 0) + 1);
      if (verbose && !asJson) {
        console.log(`[${index}] ${type}`);
      }
      index += 1;
    }

    const structuredOutputs = extractStructuredOutputs(source.fixture.messages);

    if (asJson) {
      console.log(JSON.stringify(structuredOutputs));
      return 0;
    }

    console.log(`Replayed ${replayed.length} message(s) from "${fixtureDir}"`);
    console.log(`  project: ${source.meta.project}`);
    console.log(`  run_id:  ${source.meta.run_id}`);
    console.log(`  model:   ${source.meta.model}`);
    console.log(`  bundle_version: ${source.meta.bundle_version}`);
    console.log(`  cost_usd: ${source.meta.cost_usd}`);
    console.log(`  recorded: ${source.meta.started_at} -> ${source.meta.completed_at}`);
    for (const [type, count] of [...counts.entries()].sort()) {
      console.log(`  ${type}: ${count}`);
    }
    console.log(`  structured_output(s): ${structuredOutputs.length}`);

    return 0;
  },
};
