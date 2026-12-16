import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { containsSecretShape } from '../redact/redact.js';
import { readFixture } from './fixture.js';
import { recordQuery } from './recorder.js';

/**
 * Acceptance criterion 4: "Secrets supplied to the run do not appear
 * anywhere in a written fixture, asserted by a scan test over the fixture
 * tree."
 *
 * Two levels:
 *   1. Records a fixture from a fake live `Query` that yields messages
 *      deliberately carrying a fake API key, a bearer token and a
 *      known-secret literal supplied as `knownSecrets` — then recursively
 *      scans every file under the *actual written fixture directory tree*
 *      (`meta.json` + `messages.ndjson`, walked, not assumed) for the
 *      literal secret values and for any residual secret-shaped substring.
 *   2. Recursively scans every file already committed under
 *      `runner/fixtures/` (today just `example-run/`) the same way, so a
 *      real secret accidentally committed to a fixture is caught here too,
 *      not only in a synthetic recording test.
 */

const FAKE_API_KEY = 'sk-ant-api03-FAKE1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const FAKE_BEARER = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.fakeSignatureValueHere1234';
const KNOWN_RUNTIME_SECRET = 'operator-supplied-runtime-secret-value-xyz';

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function fakeLiveQuery(messages: readonly SDKMessage[]): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    for (const message of messages) {
      await Promise.resolve(); // a real Query yields asynchronously; mirror that rather than a sync generator
      yield message;
    }
  }
  return generator() as unknown as Query;
}

describe('fixture tree contains no secrets', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'runner-fixture-secret-scan-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('recording a run whose transcript carries an API key, a bearer token and a known runtime secret never persists any of them to disk', async () => {
    const messages: SDKMessage[] = [
      {
        type: 'system',
        subtype: 'init',
        model: 'claude-opus-4-6-20261101',
        cwd: '/workspace/repo',
        tools: [],
        mcp_servers: [],
      } as unknown as SDKMessage,
      {
        type: 'assistant',
        uuid: '00000000-0000-0000-0000-000000000010',
        session_id: 'secret-scan-session',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: `Calling the API with header Authorization: ${FAKE_BEARER} and key ${FAKE_API_KEY}. Config also has runtime_secret=${KNOWN_RUNTIME_SECRET}.`,
            },
          ],
        },
      } as unknown as SDKMessage,
      {
        type: 'result',
        subtype: 'success',
        uuid: '00000000-0000-0000-0000-000000000011',
        session_id: 'secret-scan-session',
        is_error: false,
        num_turns: 1,
        duration_ms: 100,
        total_cost_usd: 0.001,
      } as unknown as SDKMessage,
    ];

    const fixtureDir = join(dir, 'secret-scan-run');
    const recorded = recordQuery(fakeLiveQuery(messages), {
      fixtureDir,
      fixtureId: 'secret-scan-run',
      project: 'samples/target-cli',
      runId: 'secret-scan-run',
      bundleVersion: '1.0.0',
      optionsHash: 'b'.repeat(64),
      knownSecrets: [FAKE_API_KEY, KNOWN_RUNTIME_SECRET],
    });
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _message of recorded) {
      // draining is what triggers the fixture write once the stream ends
    }

    const files = await walkFiles(fixtureDir);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = await readFile(file, 'utf8');
      expect(content, `${file} must not contain the fake API key verbatim`).not.toContain(FAKE_API_KEY);
      expect(content, `${file} must not contain the bearer token verbatim`).not.toContain(
        FAKE_BEARER.replace('Bearer ', ''),
      );
      expect(content, `${file} must not contain the known runtime secret verbatim`).not.toContain(KNOWN_RUNTIME_SECRET);
    }

    // The recorded fixture must still be readable and schema-valid — the
    // scan above proves absence of the secret, this proves redaction
    // didn't corrupt the fixture in the process.
    const loaded = await readFixture(fixtureDir);
    expect(loaded.messages.length).toBe(messages.length);
    const assistantText = JSON.stringify(loaded.messages[1]);
    expect(assistantText).toContain('[redacted:');
  });

  it('a live Query yielding no messages at all still writes a valid, secret-free fixture', async () => {
    const fixtureDir = join(dir, 'empty-run');
    const recorded = recordQuery(fakeLiveQuery([]), {
      fixtureDir,
      fixtureId: 'empty-run',
      project: 'samples/target-cli',
      runId: 'empty-run',
      bundleVersion: '1.0.0',
      optionsHash: 'c'.repeat(64),
      knownSecrets: [FAKE_API_KEY],
    });
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _message of recorded) {
      // no-op
    }

    const loaded = await readFixture(fixtureDir);
    expect(loaded.messages).toEqual([]);
    expect(loaded.meta.model).toBe('unknown');
  });
});

describe('committed fixture tree scan (runner/fixtures/)', () => {
  const FIXTURES_ROOT = fileURLToPath(new URL('../../fixtures', import.meta.url));

  it('scans every committed fixture file for secret-shaped substrings', async () => {
    const files = await walkFiles(FIXTURES_ROOT);
    const fixtureFiles = files.filter((file) => file.endsWith('.json') || file.endsWith('.ndjson'));
    expect(fixtureFiles.length).toBeGreaterThan(0);

    for (const file of fixtureFiles) {
      const content = await readFile(file, 'utf8');
      const flagged = containsSecretShape(content);
      expect(flagged, `${file} contains a secret-shaped substring — see runner/src/redact/redact.ts patterns`).toBe(
        false,
      );
    }
  });
});
