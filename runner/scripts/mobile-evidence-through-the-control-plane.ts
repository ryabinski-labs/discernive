/**
 * The second half of #275: a device artifact reaches the control plane and
 * comes back out by its `evidence_id`.
 *
 * `mobile-bringup-spike.ts` drives a scenario on a live emulator and checks
 * the chain as far as it owns it — id -> artifact -> bytes -> digest, inside
 * the runner's own `EvidenceRecorder`. That is where its evidence stops, and
 * saying so was the reason #275 stayed open after the scenario was driven:
 * "persisted and retrievable" was proven only as far as `recorder.all()` and
 * files on disk. Nothing had handed a device artifact to the control plane,
 * stored it in the evidence bucket, and served it back.
 *
 * This script is that leg, and it is deliberately not a new harness. The
 * envelope, signature and POST are `ResultsTransportClient` over `HMACHTTP` —
 * the two classes the runner uses in production — and the receiving end is
 * whatever `CONTROL_PLANE_URL` points at, which is a real `cmd/api` process
 * with a real `artifacts.S3Store`. The only thing supplied here is the
 * hand-off's non-evidence fields, taken from a recorded fixture, because a
 * bring-up spike is not a pipeline run and has no capability map of its own.
 *
 * What it checks, per artifact:
 *
 *   - the bytes served are byte-identical to the ones the emulator produced,
 *   - the digest over those served bytes equals the digest shown beside them,
 *   - the `evidence_id` is that digest's prefix,
 *   - and, for the device log, that the canary the spike wrote into logcat is
 *     not in the served text while the redaction marker is.
 *
 * The last one is transitive and worth stating: this script does not know the
 * spike's canary, which is generated per run. The spike proved the canary
 * reached the raw log and left every recorded artifact; byte-identity here
 * proves the artifact served is that same redacted artifact.
 *
 * Usage, after a spike run that wrote SPIKE_EVIDENCE_DIR:
 *
 *   SPIKE_EVIDENCE_DIR=... CONTROL_PLANE_URL=http://127.0.0.1:8080 \
 *   RUN_ID=... RUNNER_HMAC_SECRET=... SESSION_TOKEN=... \
 *   npx tsx scripts/mobile-evidence-through-the-control-plane.ts
 *
 * Exits non-zero when any check fails, so it can gate a bring-up job. Every
 * result is printed either way — a failed check is a stated outcome carrying
 * its evidence, the treatment SC-M02-b prescribes for builds.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createTransport } from '../src/transport/registry.js';
import { ResultsTransportClient } from '../src/transport/results-client.js';

/** One row of the spike's `index.json`, which carries every recorder field except the body. */
interface IndexItem {
  readonly evidence_id: string;
  readonly kind: string;
  readonly sha256: string;
  readonly content_type: string;
  readonly size_bytes: number;
  readonly captured_at: string;
  readonly summary: string;
  readonly encoding: 'utf8' | 'base64';
  readonly call: { readonly path: string } | null;
}

/** What `GET /runs/{id}/evidence/{evidenceID}` returns. Exactly one of `body` and `body_base64` is set. */
interface ServedEvidence {
  readonly evidence_id: string;
  readonly kind: string;
  readonly content_type: string;
  readonly sha256?: string;
  readonly size_bytes?: number;
  readonly body?: string;
  readonly body_base64?: string;
}

/**
 * The extension `persistArtifacts` gave each artifact. Kept in step with that
 * function rather than inferred from the bytes: a `.txt` that is really a PNG
 * would still be read, and the mismatch is worth failing on.
 */
function extensionFor(contentType: string): string {
  return contentType === 'image/png' ? 'png' : contentType === 'text/xml' ? 'xml' : 'txt';
}

function required(name: string): string {
  const value = process.env[name] ?? '';
  if (value === '') {
    console.error(`[evidence] ${name} is required. This script proves a device artifact reaches a control plane; without one there is nothing to prove it against.`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  const evidenceDir = required('SPIKE_EVIDENCE_DIR');
  const baseUrl = required('CONTROL_PLANE_URL').replace(/\/+$/, '');
  const runId = required('RUN_ID');
  const secret = required('RUNNER_HMAC_SECRET');
  const sessionToken = required('SESSION_TOKEN');
  const baseHandoff = process.env.BASE_HANDOFF ?? 'fixtures/pipeline/target-api/handoff.json';

  const index = JSON.parse(await readFile(join(evidenceDir, 'index.json'), 'utf8')) as IndexItem[];
  if (index.length === 0) {
    console.error('[evidence] the spike evidence directory holds no artifacts, so this run would pass without checking anything');
    process.exit(2);
  }

  // The bytes as the emulator produced them, keyed by id — the thing every
  // assertion below is *against*, so they are read once and never re-derived.
  const captured = new Map<string, Buffer>();
  for (const item of index) {
    captured.set(item.evidence_id, await readFile(join(evidenceDir, `${item.evidence_id}.${extensionFor(item.content_type)}`)));
  }

  const handoff = JSON.parse(await readFile(baseHandoff, 'utf8')) as Record<string, unknown>;
  handoff.run_id = runId;
  handoff.evidence = index.map((item) => {
    const bytes = captured.get(item.evidence_id) as Buffer;
    return {
      evidence_id: item.evidence_id,
      kind: item.kind,
      sha256: item.sha256,
      content_type: item.content_type,
      size_bytes: item.size_bytes,
      captured_at: item.captured_at,
      summary: item.summary,
      encoding: item.encoding,
      body: item.encoding === 'base64' ? bytes.toString('base64') : bytes.toString('utf8'),
      ...(item.call === null ? {} : { call: item.call }),
    };
  });

  // The fixture's findings cite the fixture's own evidence ids. Left alone
  // they would make this a test of dangling references rather than of the
  // device path, so each is re-pointed at a device screenshot.
  const shot = index.find((item) => item.kind === 'screenshot');
  if (Array.isArray(handoff.findings) && shot !== undefined) {
    for (const finding of handoff.findings as Record<string, unknown>[]) {
      if (Array.isArray(finding.evidence)) finding.evidence = [{ kind: 'screenshot', ref: shot.evidence_id }];
    }
  }

  await new ResultsTransportClient({
    baseUrl,
    runId,
    transport: createTransport({ kind: 'hmac-http', secret: Buffer.from(secret, 'utf8') }),
  }).post(handoff);

  const authed = { headers: { authorization: `Bearer ${sessionToken}` } };
  const listResponse = await fetch(`${baseUrl}/runs/${runId}/evidence`, authed);
  if (!listResponse.ok) {
    console.error(`[evidence] GET /runs/${runId}/evidence answered ${String(listResponse.status)}`);
    process.exit(1);
  }
  const listed = ((await listResponse.json()) as { evidence: { evidence_id: string }[] }).evidence;

  const artifacts: Record<string, unknown>[] = [];
  for (const item of index) {
    const response = await fetch(`${baseUrl}/runs/${runId}/evidence/${item.evidence_id}`, authed);
    if (!response.ok) {
      artifacts.push({ evidence_id: item.evidence_id, retrieved: false, status: response.status });
      continue;
    }
    const served = (await response.json()) as ServedEvidence;
    // A binary artifact must arrive in `body_base64`. Go's JSON encoder
    // replaces invalid UTF-8 with U+FFFD, so a PNG in `body` would be silently
    // corrupt — and would fail against the digest printed beside it.
    const bytes =
      served.body_base64 !== undefined && served.body_base64 !== ''
        ? Buffer.from(served.body_base64, 'base64')
        : Buffer.from(served.body ?? '', 'utf8');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const row: Record<string, unknown> = {
      evidence_id: item.evidence_id,
      retrieved: true,
      kind: served.kind,
      content_type: served.content_type,
      carrier: served.body_base64 !== undefined && served.body_base64 !== '' ? 'body_base64' : 'body',
      served_bytes: bytes.byteLength,
      byte_identical_to_the_device_capture: bytes.equals(captured.get(item.evidence_id) as Buffer),
      digest_over_served_bytes_matches_the_one_shown: digest === served.sha256,
      id_is_the_digest_prefix: (served.sha256 ?? '').startsWith(item.evidence_id),
      size_bytes_agrees: served.size_bytes === bytes.byteLength,
    };
    if (served.content_type === 'text/plain') {
      const text = bytes.toString('utf8');
      row.device_log_carries_no_canary = !text.includes('discernive-spike-canary-');
      row.device_log_shows_the_scrubber_ran = text.includes('[REDACTED]');
    }
    artifacts.push(row);
  }

  const passed =
    artifacts.length === index.length &&
    listed.length === index.length &&
    artifacts.every((row) => Object.values(row).every((value) => typeof value !== 'boolean' || value === true));

  console.log(
    JSON.stringify(
      { run_id: runId, posted: index.length, listed: listed.length, retrieved: artifacts.length, all_checks_passed: passed, artifacts },
      null,
      2,
    ),
  );
  process.exit(passed ? 0 : 1);
}

await main();
