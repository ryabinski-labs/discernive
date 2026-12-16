/**
 * `MTLS` is a documented seam, not a working implementation — PRD §8.2 names
 * mTLS as the production job/event ingest channel, but certificate
 * provisioning and the client/server TLS config are a later task. Every
 * method must fail loudly, naming "mtls" as the production channel, rather
 * than silently no-op or fall back to an insecure path.
 */
import { describe, expect, it } from 'vitest';

import { encodePayload } from './envelope.js';
import type { Envelope } from './envelope.js';
import { TransportNotImplementedError } from './errors.js';
import { MTLS } from './mtls.js';

const ENVELOPE: Envelope = {
  version: '1',
  runId: 'RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6',
  issuedAt: 1_751_000_000,
  nonce: 'n-test-nonce',
  payload: encodePayload({ event_type: 'run_started', message: 'hi' }),
};

describe('MTLS', () => {
  it('kind is "mtls"', () => {
    expect(new MTLS().kind).toBe('mtls');
  });

  it('sign() rejects with TransportNotImplementedError naming mtls as the production channel', async () => {
    await expect(new MTLS().sign(ENVELOPE)).rejects.toBeInstanceOf(TransportNotImplementedError);
    await expect(new MTLS().sign(ENVELOPE)).rejects.toThrow(/mtls/i);
    await expect(new MTLS().sign(ENVELOPE)).rejects.toThrow(/production/i);
  });

  it('verify() rejects with TransportNotImplementedError naming mtls as the production channel', async () => {
    await expect(new MTLS().verify(ENVELOPE, 'sig', '1751000000')).rejects.toBeInstanceOf(TransportNotImplementedError);
    await expect(new MTLS().verify(ENVELOPE, 'sig', '1751000000')).rejects.toThrow(/mtls/i);
  });

  it('the thrown error carries transportName so a caller/log can identify the seam programmatically', async () => {
    try {
      await new MTLS().sign(ENVELOPE);
      throw new Error('unreachable: sign() should have rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(TransportNotImplementedError);
      expect((err as TransportNotImplementedError).transportName).toBe('mtls');
    }
  });
});
