/**
 * Resolves `runner run --project <path>`'s replay fixtures: which recorded
 * comprehension/testing fixture directories back a fixture-mode pipeline run
 * against a given checked-out project. Convention over configuration, so
 * `runner run --project samples/target-api ...` with no API key works with
 * zero extra flags once a fixture has been recorded for "target-api" (see
 * `fixtures/pipeline/target-api/comprehension/` and `fixtures/pipeline/target-api/testing/`
 * in this package — the single convention `runner record` writes, per
 * docs/CONVENTIONS.md's "Testing" section).
 *
 * The legacy top-level `fixtures/comprehension/<name>` and
 * `fixtures/testing/<name>` layouts are checked as a fallback, in that
 * order, purely so fixtures committed before this convention landed keep
 * replaying — `runner record` never writes there.
 */
import { access } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { FIXTURE_META_FILE } from './fixture.js';

/** True if `dir` looks like a fixture directory (has meta.json directly under it). */
async function isFixtureDir(dir: string): Promise<boolean> {
  try {
    await access(join(dir, FIXTURE_META_FILE));
    return true;
  } catch {
    return false;
  }
}

async function firstExisting(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await isFixtureDir(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** The fixture directories (if any) resolved for one project, in the order `runPipeline`'s phases dispatch them. */
export interface ProjectReplayFixtures {
  readonly comprehension: string | undefined;
  readonly testing: string | undefined;
}

/**
 * Resolves a project path (e.g. `samples/target-api`) to its recorded
 * fixture directories under `fixturesDir`, keyed by the project directory's
 * own basename (`target-api`). Both are optional: a project with no
 * comprehension fixture cannot replay at all (the caller should treat that
 * as a usage error); a project with no testing fixture still replays fully —
 * `runPipeline` degrades every capability to blocked when no environment
 * provider/testing dispatch is configured, exactly as `fixtures/pipeline/api`,
 * `.../cli`, `.../web`'s golden hand-offs already demonstrate.
 */
export async function resolveProjectReplayFixtures(fixturesDir: string, projectPath: string): Promise<ProjectReplayFixtures> {
  const name = basename(projectPath.replace(/[/\\]+$/, ''));

  const comprehension = await firstExisting([
    join(fixturesDir, 'pipeline', name, 'comprehension'),
    join(fixturesDir, 'comprehension', name),
  ]);
  const testing = await firstExisting([join(fixturesDir, 'pipeline', name, 'testing'), join(fixturesDir, 'testing', name)]);

  return { comprehension, testing };
}
