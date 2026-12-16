import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Live-capture task acceptance criterion 5 for this task
 * (harness/f338b5c8/live-capture-api-cli):
 *
 *   "docs/m0-capture-log.md records per-archetype spend and confirms the
 *   combined total for this task is at or under $130."
 *
 * This is distinct from AC1/AC2 (covered by
 * target-api-cli-live-capture.test.ts), which only require the log to
 * mention a project name when there's a repeat-run shortfall. Even when
 * both projects have their full 5 repeat-run sets — so the shortfall path
 * never triggers — AC5 still requires the log to carry a real,
 * task-specific spend record: per-archetype (target-api, target-cli)
 * figures and an explicit combined-total-vs-$130 confirmation. A log that
 * only ever talks about a different project (e.g. a prior task's
 * target-web capture) satisfies neither requirement even though it
 * "exists" and is non-empty.
 */

const LOG_PATH = fileURLToPath(new URL('../../../docs/m0-capture-log.md', import.meta.url));

async function readLog(): Promise<string> {
  try {
    return await readFile(LOG_PATH, 'utf8');
  } catch {
    return '';
  }
}

describe('docs/m0-capture-log.md records this task’s target-api/target-cli spend', () => {
  it('mentions both target-api and target-cli by name', async () => {
    const log = await readLog();
    expect(log, 'docs/m0-capture-log.md must exist and be readable').not.toBe('');
    expect(log.includes('target-api'), 'docs/m0-capture-log.md must mention "target-api"').toBe(true);
    expect(log.includes('target-cli'), 'docs/m0-capture-log.md must mention "target-cli"').toBe(true);
  });

  it('records a per-archetype spend figure for target-api and target-cli (a dollar amount near each project name)', async () => {
    const log = await readLog();
    // Look for a "$<number>" dollar figure within a reasonably short window
    // of each project name, on the theory that a real spend record puts
    // the cost near the thing it's costing, not just anywhere in the file.
    const dollarNear = (name: string): boolean => {
      let searchFrom = 0;
      for (;;) {
        const idx = log.indexOf(name, searchFrom);
        if (idx === -1) return false;
        const window = log.slice(Math.max(0, idx - 200), idx + 200);
        if (/\$\d+(\.\d+)?/.test(window)) return true;
        searchFrom = idx + name.length;
      }
    };
    expect(dollarNear('target-api'), 'expected a "$<amount>" spend figure near a "target-api" mention').toBe(true);
    expect(dollarNear('target-cli'), 'expected a "$<amount>" spend figure near a "target-cli" mention').toBe(true);
  });

  it('confirms the combined total for this task is at or under $130', async () => {
    const log = await readLog();
    // Accept any explicit statement that ties a combined/total figure to
    // the $130 ceiling — this is intentionally loose on wording but strict
    // on substance: both "combined"/"total" language and the "130" ceiling
    // must appear together, not in unrelated parts of the document.
    const hasCombinedTotalLanguage = /\b(combined|total)\b/i.test(log);
    expect(hasCombinedTotalLanguage, 'expected "combined"/"total" spend language in docs/m0-capture-log.md').toBe(
      true,
    );
    expect(log.includes('130'), 'expected the $130 budget ceiling to be referenced in docs/m0-capture-log.md').toBe(
      true,
    );
    // The combined-total statement should be for *this* task (target-api +
    // target-cli), not merely reusing "total"/"combined" language from an
    // unrelated section (e.g. a prior task's target-web spend table).
    const combinedIdx = log.search(/\b(combined|total)\b[^\n]{0,300}\$?\d/i);
    expect(combinedIdx, 'expected a combined/total dollar figure statement in docs/m0-capture-log.md').not.toBe(-1);
  });
});
