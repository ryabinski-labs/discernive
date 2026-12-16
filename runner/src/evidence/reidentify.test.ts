import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { mustRedactBeforeWrite } from '../redact/redact.js';

import type { CapturedEvidence } from './recorder.js';
import { reidentifyEvidence, reidentifyNote, remapCitations } from './reidentify.js';

/** Builds an artifact named the way the recorder names one: id = digest of its own bytes. */
function capture(body: string, overrides: Partial<CapturedEvidence> = {}): CapturedEvidence {
  const encoding = overrides.encoding ?? 'utf8';
  const bytes = Buffer.from(body, encoding === 'base64' ? 'base64' : 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    evidence_id: sha256.slice(0, 32),
    kind: 'api_response',
    sha256,
    content_type: 'application/json',
    size_bytes: bytes.length,
    captured_at: '2026-08-24T20:08:00.000Z',
    summary: 'GET /app/settings',
    body,
    encoding,
    ...overrides,
  };
}

/** The check `backend/internal/runs/evidence.go` performs before storing anything. */
function controlPlaneAccepts(item: CapturedEvidence): boolean {
  if (item.encoding === 'base64' && !/^[A-Za-z0-9+/]*={0,2}$/.test(item.body)) {
    // Go's base64.StdEncoding.DecodeString is strict where Node's decoder is
    // lenient, so an artifact carrying a redaction marker inside base64 text
    // is refused one step earlier than the digest check.
    return false;
  }
  const bytes = Buffer.from(item.body, item.encoding === 'base64' ? 'base64' : 'utf8');
  const computed = createHash('sha256').update(bytes).digest('hex');
  return item.sha256 === computed && item.evidence_id === computed.slice(0, 32);
}

describe('reidentifyEvidence', () => {
  // The production defect, end to end. Run 29803e2d lost 71 of 92 artifacts
  // here: the recorder named each one after its bytes, the payload-wide
  // redaction gate then rewrote those bytes, and the control plane refused
  // every artifact it had touched. Without the re-identification step this
  // test fails at the first expect, which is the state that shipped.
  it('keeps an artifact storable after the payload redaction pass rewrites its body', () => {
    const original = capture(JSON.stringify({ status: 200, body: { csrf_token: 'abc123def456xyz', theme: 'dark' } }));
    const cited = { capability_key: 'web:account:view-settings', evidence: [{ kind: 'api_response', ref: original.evidence_id }] };

    const redacted = mustRedactBeforeWrite({ evidence: [original], findings: [cited] }, []);
    expect(controlPlaneAccepts(redacted.evidence[0]!)).toBe(false);

    const { evidence, remap, tally } = reidentifyEvidence(redacted.evidence);
    expect(tally.changed).toBe(1);
    expect(controlPlaneAccepts(evidence[0]!)).toBe(true);

    // The secret is still gone — re-identification renames, it never restores.
    expect(evidence[0]!.body).not.toContain('abc123def456xyz');
    expect(evidence[0]!.body).toContain('[redacted:');

    // And the finding still resolves to its exhibit.
    const [finding] = remapCitations(redacted.findings, remap);
    expect(finding!.evidence[0]!.ref).toBe(evidence[0]!.evidence_id);
    expect(finding!.evidence[0]!.ref).not.toBe(original.evidence_id);
  });

  it('leaves an untouched artifact identity exactly as captured', () => {
    const original = capture(JSON.stringify({ status: 200, body: { theme: 'dark' } }));
    const redacted = mustRedactBeforeWrite({ evidence: [original] }, []);

    const { evidence, remap, tally } = reidentifyEvidence(redacted.evidence);
    expect(tally.changed).toBe(0);
    expect(remap.size).toBe(0);
    expect(evidence[0]!.evidence_id).toBe(original.evidence_id);
    expect(evidence[0]!.sha256).toBe(original.sha256);
  });

  it('canonicalises a base64 body so the strict decoder on the other side accepts it', () => {
    // A screenshot whose base64 text happens to contain a known secret's own
    // base64 encoding: redactValue replaces it, splicing a marker into what
    // must remain valid base64.
    const png = Buffer.from('\x89PNG\r\n\x1a\nsecret-value-here-padding', 'utf8');
    const original = capture(png.toString('base64'), { encoding: 'base64', kind: 'screenshot', content_type: 'image/png' });

    const mangled = { ...original, body: original.body.slice(0, 8) + '[redacted:known_secret]' + original.body.slice(8) };
    expect(controlPlaneAccepts(mangled)).toBe(false);

    const { evidence } = reidentifyEvidence([mangled]);
    expect(controlPlaneAccepts(evidence[0]!)).toBe(true);
    expect(evidence[0]!.size_bytes).toBe(Buffer.from(evidence[0]!.body, 'base64').length);
  });

  it('merges two artifacts that differ only by the secret now redacted out of both', () => {
    const a = capture(JSON.stringify({ api_key: 'AAAAAAAAAAAAAAAAAAAA', path: '/app' }));
    const b = capture(JSON.stringify({ api_key: 'BBBBBBBBBBBBBBBBBBBB', path: '/app' }));
    expect(a.evidence_id).not.toBe(b.evidence_id);

    const findings = [
      { evidence: [{ kind: 'api_response', ref: a.evidence_id }] },
      { evidence: [{ kind: 'api_response', ref: b.evidence_id }] },
    ];
    const redacted = mustRedactBeforeWrite({ evidence: [a, b], findings }, []);
    const { evidence, remap, tally } = reidentifyEvidence(redacted.evidence);

    expect(evidence).toHaveLength(1);
    expect(tally.merged).toBe(1);
    const remapped = remapCitations(redacted.findings, remap);
    expect(remapped[0]!.evidence[0]!.ref).toBe(evidence[0]!.evidence_id);
    expect(remapped[1]!.evidence[0]!.ref).toBe(evidence[0]!.evidence_id);
  });

  it('leaves a ref naming no artifact alone rather than quietly repairing it', () => {
    const original = capture(JSON.stringify({ token: 'aaaaaaaaaaaaaaaaaaaa' }));
    const redacted = mustRedactBeforeWrite({ evidence: [original] }, []);
    const { remap } = reidentifyEvidence(redacted.evidence);

    const [finding] = remapCitations([{ evidence: [{ kind: 'log', ref: 'ffffffffffffffffffffffffffffffff' }] }], remap);
    expect(finding!.evidence[0]!.ref).toBe('ffffffffffffffffffffffffffffffff');
  });
});

describe('reidentifyNote', () => {
  it('says nothing when nothing moved', () => {
    expect(reidentifyNote({ total: 12, changed: 0, merged: 0 })).toBe('');
  });

  it('states the denominator, so a reader can tell a stray artifact from most of the run', () => {
    const note = reidentifyNote({ total: 92, changed: 71, merged: 0 });
    expect(note).toContain('71 of 92');
    expect(note).not.toContain('merged');
  });

  it('reports merges separately from renames', () => {
    expect(reidentifyNote({ total: 92, changed: 71, merged: 3 })).toContain('3 of them became byte-identical');
  });
});
