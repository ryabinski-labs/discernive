import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../errors.js';
import { containsSecretShape } from '../redact/redact.js';
import { readFixture, writeFixture, FIXTURE_EVIDENCE_FILE, FIXTURE_META_FILE, FIXTURE_MESSAGES_FILE } from './fixture.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { CapturedEvidence } from '../evidence/recorder.js';
import type { FixtureMeta, RecordedMessage } from './fixture-schema.js';

const SAMPLE_META: FixtureMeta = {
  fixture_version: 1,
  fixture_id: 'test-run',
  project: 'samples/target-cli',
  run_id: 'test-run',
  model: 'claude-opus-4-6-20261101',
  bundle_version: '1.0.0',
  options_hash: 'a'.repeat(64),
  cost_usd: 0.0123,
  message_count: 2,
  started_at: '2026-08-05T00:00:00.000Z',
  completed_at: '2026-08-05T00:00:01.000Z',
  capture: 'synthetic',
};

const SAMPLE_MESSAGES: RecordedMessage[] = [
  { type: 'system', subtype: 'init' },
  { type: 'result', subtype: 'success', is_error: false },
];

const EXAMPLE_FIXTURE_DIR = fileURLToPath(new URL('../../fixtures/example-run', import.meta.url));

describe('fixture read/write round trip', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'runner-fixture-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes and reads back an identical fixture', async () => {
    const fixtureDir = join(dir, 'roundtrip');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES });
    const loaded = await readFixture(fixtureDir);
    expect(loaded.meta).toEqual(SAMPLE_META);
    expect(loaded.messages).toEqual(SAMPLE_MESSAGES);
  });

  it('writes messages.ndjson as one JSON object per line and meta.json separately', async () => {
    const fixtureDir = join(dir, 'shape');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES });

    const ndjson = await readFile(join(fixtureDir, FIXTURE_MESSAGES_FILE), 'utf8');
    const lines = ndjson.split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(SAMPLE_MESSAGES.length);
    for (const line of lines) {
      expect(() => {
        JSON.parse(line);
      }).not.toThrow();
    }

    const meta = JSON.parse(await readFile(join(fixtureDir, FIXTURE_META_FILE), 'utf8')) as FixtureMeta;
    expect(meta.model).toBe(SAMPLE_META.model);
    expect(meta.bundle_version).toBe(SAMPLE_META.bundle_version);
    expect(meta.options_hash).toBe(SAMPLE_META.options_hash);
    expect(meta.cost_usd).toBe(SAMPLE_META.cost_usd);
  });

  it('rejects a fixture whose meta is missing a required field', async () => {
    const invalid = { ...SAMPLE_META, run_id: undefined };
    await expect(
      writeFixture(join(dir, 'bad'), { meta: invalid as unknown as FixtureMeta, messages: SAMPLE_MESSAGES }),
    ).rejects.toThrow(ConfigError);
  });

  it('rejects a fixture whose message_count does not match the message list', async () => {
    const mismatched = { ...SAMPLE_META, message_count: 99 };
    await expect(
      writeFixture(join(dir, 'mismatch'), { meta: mismatched, messages: SAMPLE_MESSAGES }),
    ).rejects.toThrow(ConfigError);
  });

  it('throws a clear error when the fixture directory does not exist', async () => {
    await expect(readFixture(join(dir, 'missing'))).rejects.toThrow(/Fixture not found/);
  });

  it('throws a clear error on malformed JSON in meta.json', async () => {
    const fixtureDir = join(dir, 'malformed');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES });
    await writeFile(join(fixtureDir, FIXTURE_META_FILE), '{ not valid json', 'utf8');
    await expect(readFixture(fixtureDir)).rejects.toThrow(/not valid JSON/);
  });

  it('replays the committed example fixture', async () => {
    const loaded = await readFixture(EXAMPLE_FIXTURE_DIR);
    expect(loaded.messages.length).toBeGreaterThan(0);
    expect(loaded.meta.run_id).toBe('example-run');
    expect(loaded.meta.fixture_id).toBe('example-run');
  });
});

// ---------------------------------------------------------------------------
// evidence.json — the artifacts a recording run's tools actually captured.
//
// Replay never re-executes a tool, so a replayed run's recorder is empty by
// construction. Until this file existed, that emptiness was indistinguishable
// from a run that captured nothing, and every golden hand-off in this
// repository recorded the second while the first was true.
// ---------------------------------------------------------------------------

describe('fixture evidence — what the run captured has to survive being recorded', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'runner-fixture-evidence-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** One artifact as the EvidenceRecorder produces it — id and digest over the real bytes. */
  function artifact(body: string): CapturedEvidence {
    const recorder = new EvidenceRecorder([], () => new Date('2026-08-20T00:00:00.000Z'));
    return recorder.record({ kind: 'api_response', contentType: 'application/json', summary: 'GET /orders → 200', body });
  }

  it('round-trips captured artifacts beside the message stream', async () => {
    const fixtureDir = join(dir, 'with-evidence');
    const evidence = [artifact('{"orders":[]}')];

    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES, evidence });

    const loaded = await readFixture(fixtureDir);
    expect(loaded.evidence).toEqual(evidence);
  });

  // Undefined and empty are different answers and both are real: one says the
  // fixture predates evidence persistence, the other that a recorder was
  // watching and produced nothing. Collapsing them would state on an old
  // fixture's behalf that its run captured nothing.
  it('reports no evidence for a fixture that carries none, rather than an empty list', async () => {
    const fixtureDir = join(dir, 'no-evidence');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES });

    const loaded = await readFixture(fixtureDir);
    expect(loaded.evidence).toBeUndefined();
  });

  it('distinguishes a recorder that captured nothing from a fixture nobody watched', async () => {
    const fixtureDir = join(dir, 'watched-but-empty');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES, evidence: [] });

    const loaded = await readFixture(fixtureDir);
    expect(loaded.evidence).toEqual([]);
  });

  // A fixture that claims to carry artifacts and cannot produce them would
  // replay as though it never had any — the silent degradation this file
  // exists to end.
  it('refuses a fixture whose evidence file is not readable as an array', async () => {
    const fixtureDir = join(dir, 'broken-evidence');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES });
    await writeFile(join(fixtureDir, FIXTURE_EVIDENCE_FILE), '{"not":"an array"}', 'utf8');

    await expect(readFixture(fixtureDir)).rejects.toThrow(ConfigError);
  });

  it('refuses a fixture whose evidence file is not valid JSON', async () => {
    const fixtureDir = join(dir, 'invalid-json-evidence');
    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES });
    await writeFile(join(fixtureDir, FIXTURE_EVIDENCE_FILE), '{', 'utf8');

    await expect(readFixture(fixtureDir)).rejects.toThrow(ConfigError);
  });
});

describe('EvidenceRecorder.hydrate — seeding a replay with what the live run captured', () => {
  function artifact(body: string): CapturedEvidence {
    const recorder = new EvidenceRecorder([], () => new Date('2026-08-20T00:00:00.000Z'));
    return recorder.record({ kind: 'api_response', contentType: 'application/json', summary: 's', body });
  }

  it('makes a persisted artifact resolvable again', () => {
    const captured = artifact('{"orders":[]}');
    const replayed = new EvidenceRecorder();

    expect(replayed.has(captured.evidence_id)).toBe(false);
    const { seeded, rejected } = replayed.hydrate([captured]);

    expect({ seeded, rejected }).toEqual({ seeded: 1, rejected: 0 });
    expect(replayed.has(captured.evidence_id)).toBe(true);
    expect(replayed.all()).toEqual([captured]);
  });

  // The id *is* the digest. An artifact that does not hash to its own name is
  // refused by the control plane on ingest, and a recorder that handed out
  // that id would promise a reader bytes nobody can serve.
  it('drops an artifact whose body no longer hashes to its own id', () => {
    const tampered = { ...artifact('{"orders":[]}'), body: '{"orders":[{"id":"injected"}]}' };
    const replayed = new EvidenceRecorder();

    const { seeded, rejected } = replayed.hydrate([tampered]);

    expect({ seeded, rejected }).toEqual({ seeded: 0, rejected: 1 });
    expect(replayed.has(tampered.evidence_id)).toBe(false);
  });

  it('does not re-hydrate an artifact the recorder already holds', () => {
    const captured = artifact('{"orders":[]}');
    const replayed = new EvidenceRecorder();

    replayed.hydrate([captured]);
    const second = replayed.hydrate([captured]);

    expect(second).toEqual({ seeded: 0, rejected: 0 });
    expect(replayed.all()).toHaveLength(1);
  });
});

describe('fixture evidence — hard invariant 8 still holds for a file that cannot be redacted', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'runner-fixture-secret-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Every other fixture byte goes through `mustRedactBeforeWrite`, whose
  // unconditional shape layer catches a credential the caller forgot to
  // declare. An artifact cannot take that layer — its id is the digest of its
  // bytes, so rewriting one byte leaves something that no longer hashes to its
  // own name. Writing it unscrubbed instead put a live-looking key into a
  // committed file.
  it('drops an artifact still carrying secret-shaped content rather than committing it', async () => {
    const fixtureDir = join(dir, 'leaky');
    // Deliberately not declared to the recorder, so only the shape layer sees it.
    const undeclared = `sk-ant-api03-${'A'.repeat(95)}`;
    const recorder = new EvidenceRecorder([]);
    const leaky = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 'GET /me',
      body: `authorization: Bearer ${undeclared}`,
    });
    const clean = recorder.record({
      kind: 'api_response',
      contentType: 'application/json',
      summary: 'GET /orders',
      body: '{"orders":[]}',
    });

    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES, evidence: [leaky, clean] });

    const raw = await readFile(join(fixtureDir, FIXTURE_EVIDENCE_FILE), 'utf8');
    expect(raw).not.toContain(undeclared);
    expect(containsSecretShape(raw)).toBe(false);
    // The paid recording survives, minus the one exhibit. Throwing here would
    // discard the whole run over a single artifact.
    const loaded = await readFixture(fixtureDir);
    expect(loaded.evidence).toEqual([clean]);
  });

  // The surviving artifacts must still hash to their own ids, which is the
  // reason the scrubber is not simply run over them.
  it('leaves the artifacts it keeps byte-identical, so they still hash to their own ids', async () => {
    const fixtureDir = join(dir, 'intact');
    const recorder = new EvidenceRecorder(['declared-secret-value']);
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 'GET /me',
      body: 'token: declared-secret-value',
    });

    await writeFixture(fixtureDir, { meta: SAMPLE_META, messages: SAMPLE_MESSAGES, evidence: [captured] });
    const loaded = await readFixture(fixtureDir);

    const rehydrated = new EvidenceRecorder();
    expect(rehydrated.hydrate(loaded.evidence ?? [])).toEqual({ seeded: 1, rejected: 0 });
    expect(loaded.evidence?.[0]?.body).toContain('[REDACTED]');
  });
});
