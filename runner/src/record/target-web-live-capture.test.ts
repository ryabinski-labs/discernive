import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Live-capture task acceptance criterion 1: at least 5 repeat-run fixture
 * sets exist under runner/fixtures/pipeline/target-web, each meta.json
 * reading "capture": "live" with a non-zero real total_cost_usd.
 *
 * A "repeat-run set" here is one live comprehension+testing pair for the
 * project: the canonical `comprehension/`+`testing/` pair plus `run-2`
 * through `run-N` siblings. This test counts every comprehension meta.json
 * found directly under the target-web fixture root (canonical or `run-*`)
 * and asserts each such set's fixtures are live-captured with real spend,
 * independent of any particular repeat count or naming scheme, so it
 * doesn't need editing if more repeats are captured later.
 */

const FIXTURES_ROOT = fileURLToPath(new URL('../../fixtures/pipeline/target-web', import.meta.url));

interface FixtureMeta {
  readonly capture?: string;
  readonly cost_usd?: number;
  readonly message_count?: number;
}

async function readMeta(dir: string): Promise<FixtureMeta> {
  const raw = await readFile(join(dir, 'meta.json'), 'utf8');
  return JSON.parse(raw) as FixtureMeta;
}

async function findRepeatSetDirs(): Promise<string[]> {
  const entries = await readdir(FIXTURES_ROOT, { withFileTypes: true });
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'comprehension' || entry.name === 'testing') {
      // canonical repeat set lives directly at the root
      if (!dirs.includes(FIXTURES_ROOT)) dirs.push(FIXTURES_ROOT);
      continue;
    }
    // a run-N style sibling directory containing its own comprehension/testing pair
    dirs.push(join(FIXTURES_ROOT, entry.name));
  }
  return dirs;
}

describe('target-web live-capture repeat runs', () => {
  it('has at least 5 repeat-run sets, each live-captured with real non-zero spend', async () => {
    const setDirs = await findRepeatSetDirs();
    expect(setDirs.length).toBeGreaterThanOrEqual(5);

    for (const setDir of setDirs) {
      const comprehensionMeta = await readMeta(join(setDir, 'comprehension'));
      expect(comprehensionMeta.capture, `${setDir}/comprehension/meta.json`).toBe('live');
      expect(comprehensionMeta.cost_usd, `${setDir}/comprehension/meta.json`).toBeGreaterThan(0);

      const testingMeta = await readMeta(join(setDir, 'testing'));
      expect(testingMeta.capture, `${setDir}/testing/meta.json`).toBe('live');
      expect(testingMeta.cost_usd, `${setDir}/testing/meta.json`).toBeGreaterThan(0);
    }
  });

  it('every fixture message_count matches the number of transcript lines actually written', async () => {
    const setDirs = await findRepeatSetDirs();
    for (const setDir of setDirs) {
      for (const phase of ['comprehension', 'testing']) {
        const meta = await readMeta(join(setDir, phase));
        const raw = await readFile(join(setDir, phase, 'messages.ndjson'), 'utf8');
        const lineCount = raw.split('\n').filter((line) => line.trim().length > 0).length;
        expect(lineCount, `${setDir}/${phase}/messages.ndjson`).toBe(meta.message_count);
      }
    }
  });

  it('every fixture transcript contains at least one real assistant message', async () => {
    const setDirs = await findRepeatSetDirs();
    for (const setDir of setDirs) {
      for (const phase of ['comprehension', 'testing']) {
        const raw = await readFile(join(setDir, phase, 'messages.ndjson'), 'utf8');
        const lines = raw.split('\n').filter((line) => line.trim().length > 0);
        const assistantCount = lines.filter((line) => (JSON.parse(line) as { type?: string }).type === 'assistant').length;
        expect(assistantCount, `${setDir}/${phase}/messages.ndjson`).toBeGreaterThan(0);
      }
    }
  });
});
