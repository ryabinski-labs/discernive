import { describe, expect, it } from 'vitest';
import {
  containsSecretShape,
  mustRedactBeforeWrite,
  RedactionFailedError,
  redactString,
  redactValue,
} from './redact.js';

describe('redactString — shape patterns', () => {
  it('redacts a private key block', () => {
    const block = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----';
    const out = redactString(`before ${block} after`);
    expect(out).not.toContain('MIIEow==');
    expect(out).toContain('[redacted:private_key_block]');
  });

  it('redacts basic-auth credentials in a URL but keeps the scheme and host', () => {
    const out = redactString('connect to postgres://admin:hunter2@db.internal:5432/app');
    expect(out).not.toContain('hunter2');
    expect(out).toBe('connect to postgres://[redacted:basic_auth_url]@db.internal:5432/app');
  });

  it('redacts a bearer token but keeps the "Bearer " prefix', () => {
    const out = redactString('Authorization: Bearer abc123.def456-token');
    expect(out).toBe('Authorization: Bearer [redacted:bearer_token]');
  });

  it('redacts a bare JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dQw4w9WgXcQ_abcdefghijk';
    const out = redactString(`token=${jwt}`);
    expect(out).not.toContain(jwt);
  });

  it('redacts an AWS access key id', () => {
    const out = redactString('AKIAABCDEFGHIJKLMNOP is the key');
    expect(out).toBe('[redacted:aws_access_key_id] is the key');
  });

  it('redacts a GitHub token', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    expect(redactString(token)).toBe('[redacted:github_token]');
  });

  it('redacts a fine-grained GitHub PAT', () => {
    const token = `github_pat_${'a'.repeat(24)}_${'b'.repeat(32)}`;
    expect(redactString(`token=${token}`)).toBe('token=[redacted:github_token]');
  });

  it('redacts a Stripe test key', () => {
    const key = `sk_test_${'a'.repeat(24)}`;
    expect(redactString(key)).toBe('[redacted:stripe_key]');
  });

  it('redacts a generic key=value secret by key-name shape', () => {
    const out = redactString('DB_PASSWORD=superSecret123 ready');
    expect(out).not.toContain('superSecret123');
    expect(out).toContain('DB_PASSWORD=[redacted:key_value_secret]');
  });

  it('redacts a quoted api_key value', () => {
    const out = redactString('config: { "api_key": "abcdef123456" }');
    expect(out).not.toContain('abcdef123456');
  });

  it('is idempotent — redacting already-redacted text changes nothing', () => {
    // The failure this prevents is not a leak, it is a false one. Every marker
    // has to survive a second pass unchanged, because `containsSecretShape`
    // asks exactly "would redacting this again change it?", and
    // `record/fixture-secret-scan.test.ts` runs that question over every
    // committed fixture. A marker that re-matches reports a clean fixture as
    // one carrying a secret — and the way to make that failure go away is to
    // delete a recording that was never unsafe.
    //
    // Live case: a testing fixture said "evidence of multiple tokens: <value>".
    // The value was redacted on write; on the next pass the bare-value class
    // matched "[redacted:key_value_secret" — the marker itself, minus its
    // closing bracket — and produced "...secret]]".
    for (const input of [
      'evidence of multiple tokens: 6e42edd5ddc96864ca562683c683f3bb, and more',
      'DB_PASSWORD=superSecret123 ready',
      'config: { "api_key": "abcdef123456" }',
      "token='abcdef123456'",
      'https://user:pass@example.com/path',
      `Authorization: Bearer ${'a'.repeat(40)}`,
      `ghp_${'a'.repeat(36)}`,
      `github_pat_${'a'.repeat(24)}_${'b'.repeat(32)}`,
      `sk_test_${'a'.repeat(24)}`,
    ]) {
      const once = redactString(input);
      expect(once, `first pass must redact: ${input}`).not.toBe(input);
      expect(redactString(once), `second pass must be a no-op: ${once}`).toBe(once);
    }
  });

  it('leaves unrelated text untouched', () => {
    const text = 'The quick brown fox jumps over the lazy dog. Status: 200 OK.';
    expect(redactString(text)).toBe(text);
  });
});

describe('redactString — known secrets', () => {
  it('redacts a literal known secret value wherever it appears', () => {
    const out = redactString('the api key is s3cr3t-value-xyz and it works', ['s3cr3t-value-xyz']);
    expect(out).not.toContain('s3cr3t-value-xyz');
    expect(out).toContain('[redacted:known_secret]');
  });

  it('redacts the base64-encoded form of a known secret too', () => {
    const secret = 'my-known-secret-value';
    const encoded = Buffer.from(secret, 'utf8').toString('base64');
    const out = redactString(`Basic ${encoded}`, [secret]);
    expect(out).not.toContain(encoded);
    expect(out).toContain('[redacted:known_secret_base64]');
  });

  it('ignores known secrets shorter than the minimum length so they cannot blow away unrelated text', () => {
    const out = redactString('ok this is fine', ['ok']);
    expect(out).toBe('ok this is fine');
  });

  it('escapes regex-special characters in a known secret literal', () => {
    const secret = 'a.b+c(d)$e';
    const out = redactString(`value is ${secret} end`, [secret]);
    expect(out).not.toContain(secret);
  });
});

describe('redactString — idempotence', () => {
  it('redacting an already-redacted string is a no-op', () => {
    const once = redactString('Bearer abc.def.ghijklmnop', []);
    const twice = redactString(once, []);
    expect(twice).toBe(once);
  });

  it('is idempotent for known secrets too', () => {
    const once = redactString('key=topsecretvalue', ['topsecretvalue']);
    const twice = redactString(once, ['topsecretvalue']);
    expect(twice).toBe(once);
  });
});

describe('containsSecretShape', () => {
  it('is true for text containing a secret shape', () => {
    expect(containsSecretShape('AKIAABCDEFGHIJKLMNOP')).toBe(true);
  });

  it('is false for text with no secret shape', () => {
    expect(containsSecretShape('just a normal sentence')).toBe(false);
  });

  it('is true for a known secret with no matching shape pattern', () => {
    expect(containsSecretShape('the value plainword123456 appears here', ['plainword123456'])).toBe(true);
  });
});

describe('redactValue — deep structural redaction', () => {
  it('redacts strings nested in objects and arrays, leaving structure and non-strings intact', () => {
    const input = {
      type: 'assistant',
      count: 3,
      ok: true,
      nested: { note: 'token=abc123def456ghijk here' },
      list: ['fine', 'AKIAABCDEFGHIJKLMNOP', 42, null],
    };
    const out = redactValue(input);
    expect(out.count).toBe(3);
    expect(out.ok).toBe(true);
    expect(out.type).toBe('assistant');
    expect(out.nested.note).not.toContain('abc123def456ghijk');
    expect(out.list[0]).toBe('fine');
    expect(out.list[1]).toBe('[redacted:aws_access_key_id]');
    expect(out.list[2]).toBe(42);
    expect(out.list[3]).toBeNull();
  });

  it('applies knownSecrets recursively too', () => {
    const input = { a: { b: ['the secret is my-runtime-secret ok'] } };
    const out = redactValue(input, ['my-runtime-secret']);
    expect(JSON.stringify(out)).not.toContain('my-runtime-secret');
  });
});

describe('mustRedactBeforeWrite', () => {
  it('returns the redacted value when nothing survives', () => {
    const out = mustRedactBeforeWrite({ text: 'AKIAABCDEFGHIJKLMNOP' });
    expect(out.text).toBe('[redacted:aws_access_key_id]');
  });

  it('throws RedactionFailedError if a known secret somehow survives redaction', () => {
    // Simulate a pattern-set gap: a value structurally incapable of being
    // matched by redactValue (a Map, which JSON.stringify serializes as
    // "{}" and which redactValue does not descend into) still carries the
    // secret when the caller serializes it themselves — mustRedactBeforeWrite
    // must not be fooled by redactValue reporting success on a shape it
    // never actually inspected.
    const secret = 'unreachable-secret-value';
    const sneaky = { toJSON: () => ({ text: `contains ${secret} verbatim` }) };
    expect(() => mustRedactBeforeWrite(sneaky as unknown as Record<string, unknown>, [secret])).toThrow(
      RedactionFailedError,
    );
  });

  it('never includes the secret value itself in the thrown error message', () => {
    const secret = 'unreachable-secret-value';
    const sneaky = { toJSON: () => ({ text: `contains ${secret} verbatim` }) };
    try {
      mustRedactBeforeWrite(sneaky as unknown as Record<string, unknown>, [secret]);
      expect.unreachable('expected mustRedactBeforeWrite to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(RedactionFailedError);
      expect((error as Error).message).not.toContain(secret);
    }
  });
});
