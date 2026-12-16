import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli/run-cli.js';
import { createReplaySource } from './replay-source.js';
import { extractStructuredOutputs } from './structured-output.js';

/**
 * Acceptance criterion 2: "Replaying a recorded fixture produces structured
 * outputs byte-identical to the recorded run, asserted by a golden test."
 *
 * Three levels of proof, from most to least direct:
 *   1. Replaying the committed `fixtures/example-run/` fixture and
 *      extracting its structured output produces the exact JSON committed
 *      at `testdata/example-run.expected-structured-output.json` — a
 *      change to `structured-output.ts` or to the fixture that alters the
 *      recorded output is caught here.
 *   2. Replaying the same fixture twice, independently, produces
 *      byte-identical serialized output both times — replay has no hidden
 *      state, clock read, or nondeterminism.
 *   3. Driving the exact `runner replay --json` CLI path end to end
 *      produces stdout byte-identical to the same golden file — proves the
 *      whole disk-to-stdout path, not just the pure extraction function.
 */

const FIXTURE_DIR = fileURLToPath(new URL('../../fixtures/example-run', import.meta.url));
const GOLDEN_PATH = fileURLToPath(new URL('./testdata/example-run.expected-structured-output.json', import.meta.url));

async function loadGolden(): Promise<unknown> {
  return JSON.parse(await readFile(GOLDEN_PATH, 'utf8'));
}

describe('replay golden test — structured output is byte-identical to the recorded run', () => {
  it('extracting structured output from the committed fixture matches the golden file exactly', async () => {
    const golden = await loadGolden();
    const source = await createReplaySource(FIXTURE_DIR);
    const outputs = extractStructuredOutputs(source.fixture.messages);

    // Byte-identical, not just deep-equal: compare canonical serializations.
    expect(JSON.stringify(outputs)).toBe(JSON.stringify(golden));
    expect(outputs).toEqual(golden);
  });

  it('replaying the same fixture twice, independently, produces byte-identical serialized output', async () => {
    const first = await createReplaySource(FIXTURE_DIR);
    const firstMessages = [];
    for await (const message of first.query) {
      firstMessages.push(message);
    }
    const firstOutputs = extractStructuredOutputs(first.fixture.messages);

    const second = await createReplaySource(FIXTURE_DIR);
    const secondMessages = [];
    for await (const message of second.query) {
      secondMessages.push(message);
    }
    const secondOutputs = extractStructuredOutputs(second.fixture.messages);

    expect(JSON.stringify(firstMessages)).toBe(JSON.stringify(secondMessages));
    expect(JSON.stringify(firstOutputs)).toBe(JSON.stringify(secondOutputs));
  });

  it('`runner replay --json` end to end prints structured output byte-identical to the golden file', async () => {
    const golden = await loadGolden();
    const logLines: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      logLines.push(line);
    });

    const code = await runCli(['replay', 'fixtures/example-run', '--json']);
    logSpy.mockRestore();

    expect(code).toBe(0);
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toBe(JSON.stringify(golden));

    const parsed: unknown = JSON.parse(logLines[0]!);
    expect(parsed).toEqual(golden);
  });
});
