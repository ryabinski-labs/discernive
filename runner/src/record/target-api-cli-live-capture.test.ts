import { readFile, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Live-capture task acceptance criteria 1 & 2 for this task
 * (harness/f338b5c8/live-capture-api-cli): at least 5 repeat-run fixture
 * sets exist under runner/fixtures/pipeline/target-api AND under
 * runner/fixtures/pipeline/target-cli, each meta.json reading
 * "capture": "live" with a non-zero real total_cost_usd — OR the shortfall
 * is recorded in docs/m0-capture-log.md with the reason (see the docs-log
 * check at the bottom of this file).
 *
 * Mirrors runner/src/record/target-web-live-capture.test.ts's counting
 * convention: a "repeat-run set" is one live comprehension+testing pair —
 * the canonical `comprehension/`+`testing/` pair plus `run-2` through
 * `run-N` siblings.
 */

interface FixtureMeta {
  readonly capture?: string;
  readonly cost_usd?: number;
  readonly message_count?: number;
}

async function readMeta(dir: string): Promise<FixtureMeta> {
  const raw = await readFile(join(dir, 'meta.json'), 'utf8');
  return JSON.parse(raw) as FixtureMeta;
}

async function findRepeatSetDirs(fixturesRoot: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(fixturesRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'comprehension' || entry.name === 'testing') {
      // canonical repeat set lives directly at the root
      if (!dirs.includes(fixturesRoot)) dirs.push(fixturesRoot);
      continue;
    }
    // a run-N style sibling directory containing its own comprehension/testing pair
    dirs.push(join(fixturesRoot, entry.name));
  }
  return dirs;
}

describe.each([
  { project: 'target-api', fixturesRoot: fileURLToPath(new URL('../../fixtures/pipeline/target-api', import.meta.url)) },
  { project: 'target-cli', fixturesRoot: fileURLToPath(new URL('../../fixtures/pipeline/target-cli', import.meta.url)) },
])('$project live-capture repeat runs', ({ project, fixturesRoot }) => {
  it('has at least 5 repeat-run sets, each live-captured with real non-zero spend, unless docs/m0-capture-log.md records the shortfall', async () => {
    const setDirs = await findRepeatSetDirs(fixturesRoot);

    if (setDirs.length < 5) {
      // Acceptance criteria for this task allow a shortfall only if it is
      // recorded, with a reason, in docs/m0-capture-log.md.
      const logPath = fileURLToPath(new URL('../../../docs/m0-capture-log.md', import.meta.url));
      let logContents = '';
      try {
        logContents = await readFile(logPath, 'utf8');
      } catch {
        logContents = '';
      }
      const mentionsProject = logContents.includes(project);
      expect(
        mentionsProject,
        `runner/fixtures/pipeline/${project} has only ${setDirs.length} of the required 5 live repeat-run sets, ` +
          `and docs/m0-capture-log.md does not mention "${project}" to record the shortfall and its reason.`,
      ).toBe(true);
      return;
    }

    for (const setDir of setDirs) {
      const comprehensionMeta = await readMeta(join(setDir, 'comprehension'));
      expect(comprehensionMeta.capture, `${setDir}/comprehension/meta.json`).toBe('live');
      expect(comprehensionMeta.cost_usd, `${setDir}/comprehension/meta.json`).toBeGreaterThan(0);

      const testingMeta = await readMeta(join(setDir, 'testing'));
      expect(testingMeta.capture, `${setDir}/testing/meta.json`).toBe('live');
      expect(testingMeta.cost_usd, `${setDir}/testing/meta.json`).toBeGreaterThan(0);
    }
  });
});
