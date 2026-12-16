import { describe, expect, it } from 'vitest';

import { HMACHTTP } from './hmac-http.js';
import { MTLS } from './mtls.js';
import { createTransport } from './registry.js';
import { TRANSPORT_IMPLEMENTATIONS } from './types.js';

describe('TRANSPORT_IMPLEMENTATIONS', () => {
  it('lists exactly hmac-http and mtls — nothing else', () => {
    expect(TRANSPORT_IMPLEMENTATIONS).toEqual(['hmac-http', 'mtls']);
  });
});

describe('createTransport', () => {
  it('hmac-http returns an HMACHTTP', () => {
    const transport = createTransport({ kind: 'hmac-http', secret: new Uint8Array([1, 2, 3]) });
    expect(transport).toBeInstanceOf(HMACHTTP);
    expect(transport.kind).toBe('hmac-http');
  });

  it('mtls returns an MTLS', () => {
    const transport = createTransport({ kind: 'mtls' });
    expect(transport).toBeInstanceOf(MTLS);
    expect(transport.kind).toBe('mtls');
  });
});
