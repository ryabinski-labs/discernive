import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { CAPTURED_EVIDENCE_KINDS, EvidenceRecorder, redactSecrets } from './recorder.js';

const AT = () => new Date('2026-08-11T00:00:00.000Z');

describe('redactSecrets', () => {
  it('removes every occurrence of a known secret', () => {
    expect(redactSecrets('key=abc123 retry with abc123', ['abc123'])).toBe('key=[REDACTED] retry with [REDACTED]');
  });

  it('leaves content alone when nothing was injected', () => {
    expect(redactSecrets('{"ok":true}', [])).toBe('{"ok":true}');
  });

  it('ignores an empty secret rather than replacing between every character', () => {
    expect(redactSecrets('hello', [''])).toBe('hello');
  });
});

describe('EvidenceRecorder', () => {
  it('hashes what it will actually serve, not what it was handed', () => {
    const recorder = new EvidenceRecorder(['s3cr3t'], AT);
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'application/json',
      summary: 'GET /x → 200',
      body: '{"token":"s3cr3t"}',
    });

    // An id computed over unredacted bytes would not match the artifact the
    // viewer serves, and the hash would verify nothing.
    expect(captured.body).toBe('{"token":"[REDACTED]"}');
    expect(captured.size_bytes).toBe(Buffer.byteLength(captured.body, 'utf8'));
    expect(captured.evidence_id).toBe(captured.sha256.slice(0, 32));
  });

  it('collapses an identical capture instead of storing it twice', () => {
    const recorder = new EvidenceRecorder([], AT);
    const first = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same' });
    const second = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same' });

    // A model that repeats a request while reproducing a defect should not
    // multiply storage, and the finding and its reproduction should be able to
    // cite one id and mean the same bytes.
    expect(second.evidence_id).toBe(first.evidence_id);
    expect(recorder.all()).toHaveLength(1);
  });

  it('keeps different captures apart', () => {
    const recorder = new EvidenceRecorder([], AT);
    recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 'a', body: 'one' });
    recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 'b', body: 'two' });
    expect(recorder.all()).toHaveLength(2);
  });

  it('knows which ids it actually captured', () => {
    const recorder = new EvidenceRecorder([], AT);
    const captured = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'x' });

    expect(recorder.has(captured.evidence_id)).toBe(true);
    // The check that keeps a model-invented ref out of a finding.
    expect(recorder.has('evidence/response.json')).toBe(false);
  });

  it('redacts the summary too', () => {
    const recorder = new EvidenceRecorder(['tok3n'], AT);
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 'GET /x?key=tok3n → 200',
      body: 'ok',
    });
    expect(captured.summary).not.toContain('tok3n');
  });
});

describe('EvidenceRecorder — the call that produced the artifact', () => {
  const call = { method: 'GET', path: '/api/notes', status: 200, authenticated: true };

  it('records the call alongside the bytes', () => {
    const recorder = new EvidenceRecorder([], AT);
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'application/json',
      summary: 'GET /api/notes → 200',
      body: '{"notes":[]}',
      call,
    });

    expect(captured.call).toEqual(call);
  });

  it('leaves the field absent when no call was supplied, rather than inventing an empty one', () => {
    const recorder = new EvidenceRecorder([], AT);
    const captured = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'x' });

    expect(captured.call).toBeUndefined();
    expect('call' in captured).toBe(false);
  });

  it('keeps the call when the identical call is captured twice', () => {
    const recorder = new EvidenceRecorder([], AT);
    const first = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same', call });
    const second = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same', call });

    expect(first.evidence_id).toBe(second.evidence_id);
    expect(second.call).toEqual(call);
    expect(recorder.all()).toHaveLength(1);
  });

  it('withdraws the call when two different calls produced identical bytes', () => {
    const recorder = new EvidenceRecorder([], AT);
    // Two screenshots of pages that render the same pixels hash the same. The
    // artifact cannot name one of them, and naming the first would be wrong.
    const bytes = Buffer.from('identical-png');
    recorder.recordBinary({
      kind: 'screenshot',
      contentType: 'image/png',
      summary: 'a',
      bytes,
      call: { path: '/notes' },
    });
    const second = recorder.recordBinary({
      kind: 'screenshot',
      contentType: 'image/png',
      summary: 'b',
      bytes,
      call: { path: '/archive' },
    });

    expect(second.call).toBeUndefined();
    expect(recorder.all()).toHaveLength(1);
    expect(recorder.all()[0]?.call).toBeUndefined();
  });

  it('withdraws the call when the same bytes arrive with no call at all', () => {
    const recorder = new EvidenceRecorder([], AT);
    const bytes = Buffer.from('identical-png');
    recorder.recordBinary({ kind: 'screenshot', contentType: 'image/png', summary: 'a', bytes, call: { path: '/notes' } });
    const second = recorder.recordBinary({ kind: 'screenshot', contentType: 'image/png', summary: 'b', bytes });

    expect(second.call).toBeUndefined();
  });

  it('says the call was withdrawn, so absent-because-withdrawn is not absent-because-never-recorded', () => {
    // #340. A live screenshot came back with `call: null` between two siblings
    // that kept theirs, and nothing in the record said why — so the artifact
    // read as one that never had a call, which is a different and weaker fact
    // than "two actions produced these exact pixels".
    const recorder = new EvidenceRecorder([], AT);
    const bytes = Buffer.from('identical-png');
    const first = recorder.recordBinary({
      kind: 'screenshot',
      contentType: 'image/png',
      summary: 'after reveal the content below the fold',
      bytes,
      call: { path: 'swipe@(540,1800)->(540,600)' },
    });
    expect(first.call_withdrawn).toBeUndefined();

    const second = recorder.recordBinary({
      kind: 'screenshot',
      contentType: 'image/png',
      summary: 'after tap Accept',
      bytes,
      call: { path: 'tap@(540,1200)' },
    });

    expect(second.call).toBeUndefined();
    expect(second.call_withdrawn).toBe(true);
    // The stored record is the first capture's — same id, same summary — which
    // is exactly the shape #340 observed live: the swipe's caption on an
    // artifact naming no action.
    expect(second.evidence_id).toBe(first.evidence_id);
    expect(second.summary).toBe('after reveal the content below the fold');
    expect(recorder.all()[0]?.call_withdrawn).toBe(true);
  });

  it('leaves the flag absent on an artifact that never named a call', () => {
    // The other half of the distinction: a browser page has no call of its own
    // and has withdrawn nothing.
    const recorder = new EvidenceRecorder([], AT);
    const captured = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'b' });

    expect('call_withdrawn' in captured).toBe(false);
  });

  it('leaves the flag absent when an identical call repeats', () => {
    const recorder = new EvidenceRecorder([], AT);
    recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same', call });
    const second = recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same', call });

    expect(second.call).toEqual(call);
    expect(second.call_withdrawn).toBeUndefined();
  });

  it('treats a differing auth mode as a different call', () => {
    const recorder = new EvidenceRecorder([], AT);
    recorder.record({ kind: 'api_response', contentType: 'text/plain', summary: 's', body: 'same', call });
    const second = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 's',
      body: 'same',
      call: { ...call, authenticated: false },
    });

    expect(second.call).toBeUndefined();
  });
});

describe('carriesKnownSecret', () => {
  it('finds a credential embedded in bytes that are not valid UTF-8', () => {
    const recorder = new EvidenceRecorder(['sess-abc123']);
    // A decode-then-search would have replaced the surrounding bytes and could
    // still find this one; the scan is on the bytes so it holds either way.
    const bytes = Buffer.concat([Buffer.from([0x00, 0xff, 0xc0]), Buffer.from('sess-abc123'), Buffer.from([0xfe])]);

    expect(recorder.carriesKnownSecret(bytes)).toBe(true);
  });

  it('does not flag bytes that merely resemble one', () => {
    const recorder = new EvidenceRecorder(['sess-abc123']);

    expect(recorder.carriesKnownSecret(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0xff]))).toBe(false);
  });

  it('finds a credential announced after the run started', () => {
    const recorder = new EvidenceRecorder([]);
    expect(recorder.carriesKnownSecret(Buffer.from('minted-mid-run'))).toBe(false);

    recorder.addSecret('minted-mid-run');

    expect(recorder.carriesKnownSecret(Buffer.from('minted-mid-run'))).toBe(true);
  });
});

describe('CAPTURED_EVIDENCE_KINDS — the producible list and the schema are one list', () => {
  it('matches handoff.schema.json exactly', async () => {
    const schema = JSON.parse(
      await readFile(new URL('../schemas/handoff.schema.json', import.meta.url), 'utf8'),
    ) as { properties: { evidence: { items: { properties: { kind: { enum: string[] } } } } } };

    // Two hand-maintained lists that must agree, with nothing but this holding
    // them together — the seam #212 is about, on the runner's side of it. A
    // kind here and not there is an artifact the hand-off refuses; a kind
    // there and not here is a promise with no producer.
    expect([...CAPTURED_EVIDENCE_KINDS].sort()).toEqual([...schema.properties.evidence.items.properties.kind.enum].sort());
  });
});
