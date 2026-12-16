import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReadOnlyError, UnsafeRepoEntryError } from './errors.js';
import { SnapshotRepoSource } from './snapshot.js';

function writeString(target: Buffer, offset: number, length: number, value: string): void {
  Buffer.from(value, 'utf8').copy(target, offset, 0, Math.min(Buffer.byteLength(value), length));
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, '0');
  writeString(target, offset, length, `${encoded}\0`);
}

function tarEntry(path: string, contents: string, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  writeString(header, 0, 100, path);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, Buffer.byteLength(contents));
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  writeString(header, 156, 1, type);
  writeString(header, 257, 6, 'ustar\0');
  writeString(header, 263, 2, '00');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeOctal(header, 148, 8, checksum);
  const body = Buffer.from(contents, 'utf8');
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

function rewriteChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  writeOctal(header, 148, 8, header.subarray(0, 512).reduce((sum, byte) => sum + byte, 0));
}

function snapshot(entries: readonly Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

function requestUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

describe('SnapshotRepoSource', () => {
  let workDir: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (workDir !== undefined) {
      await rm(workDir, { recursive: true, force: true });
      workDir = undefined;
    }
  });

  it('downloads the encoded run source with a bearer token, verifies its digest, and exposes a read-only tree', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const archive = snapshot([tarEntry('src/', '', '5'), tarEntry('src/index.ts', 'export const answer = 42;\n')]);
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    const source = new SnapshotRepoSource({
      runId: 'run/id #1',
      controlPlaneUrl: 'https://control.example/',
      token: 'opaque token',
      expectedSha256: createHash('sha256').update(archive).digest('hex'),
      workDir,
      fetch: (input, init) => {
        calls.push({ input: requestUrl(input), init });
        return Promise.resolve(new Response(archive, { status: 200 }));
      },
    });

    await source.prepare();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('https://control.example/internal/runs/run%2Fid%20%231/source');
    expect(calls[0]?.init?.headers).toEqual({ Authorization: 'Bearer opaque token' });
    expect(await source.listFiles()).toEqual(['src/index.ts']);
    expect(await source.readFile('src/index.ts')).toBe('export const answer = 42;\n');
    await expect(source.writeFile('src/index.ts', 'changed')).rejects.toBeInstanceOf(ReadOnlyError);
    await source.dispose();
    expect(await readdir(workDir)).toEqual([]);
  });

  it('rejects a digest mismatch and removes the partial snapshot', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const archive = snapshot([tarEntry('safe.txt', 'safe')]);
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'opaque token',
      expectedSha256: '0'.repeat(64),
      workDir,
      fetch: () => Promise.resolve(new Response(archive)),
    });

    await expect(source.prepare()).rejects.toThrow(/SHA-256 digest/);
    expect(await readdir(workDir)).toEqual([]);
  });

  it('rejects unsafe tar entries before they can be written', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'opaque token',
      workDir,
      fetch: () => Promise.resolve(new Response(snapshot([tarEntry('linked', '', '2')]))),
    });

    await expect(source.prepare()).rejects.toBeInstanceOf(UnsafeRepoEntryError);
    expect(await readdir(workDir)).toEqual([]);
  });

  it('accepts Git archive global PAX metadata without allowing path overrides', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'opaque token',
      workDir,
      fetch: () =>
        Promise.resolve(
          new Response(snapshot([tarEntry('pax_global_header', '27 comment=generated by git\n', 'g'), tarEntry('safe.txt', 'safe')])),
        ),
    });

    await source.prepare();
    expect(await source.readFile('safe.txt')).toBe('safe');
    await source.dispose();
  });

  it('refuses insecure non-local control-plane URLs before fetching', async () => {
    const fetch = () => Promise.resolve(new Response());
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'http://control.example',
      token: 'opaque token',
      fetch,
    });

    await expect(source.prepare()).rejects.toThrow(/must use HTTPS/);
  });

  it('allows the Compose backend service over HTTP only in the local environment', async () => {
    vi.stubEnv('APP_ENV', 'local');
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const archive = snapshot([tarEntry('safe.txt', 'safe')]);
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'http://backend:8080',
      token: 'opaque token',
      workDir,
      fetch: () => Promise.resolve(new Response(archive)),
    });

    await source.prepare();
    expect(await source.readFile('safe.txt')).toBe('safe');
    await source.dispose();
  });

  it('allows the in-cluster control-plane Service over HTTP in production', async () => {
    // Production reaches the API through Kubernetes Service DNS, not through
    // https://api.discernive.com — that name resolves to the cluster's own
    // PROXY-protocol ingress LoadBalancer and hairpin traffic never connects.
    vi.stubEnv('APP_ENV', 'production');
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const archive = snapshot([tarEntry('safe.txt', 'safe')]);
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'http://discernive-api.default.svc.cluster.local',
      token: 'opaque token',
      workDir,
      fetch: () => Promise.resolve(new Response(archive)),
    });

    await source.prepare();
    expect(await source.readFile('safe.txt')).toBe('safe');
    await source.dispose();
  });

  it('does not extend the cluster-internal exemption to lookalike public hosts', async () => {
    vi.stubEnv('APP_ENV', 'production');
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'http://svc.cluster.local.attacker.example',
      token: 'opaque token',
      fetch: () => Promise.resolve(new Response()),
    });

    await expect(source.prepare()).rejects.toThrow(/must use HTTPS/);
  });

  it('requires HTTPS for the Compose backend service outside the local environment', async () => {
    vi.stubEnv('APP_ENV', 'production');
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'http://backend:8080',
      token: 'opaque token',
      fetch: () => Promise.resolve(new Response()),
    });

    await expect(source.prepare()).rejects.toThrow(/must use HTTPS/);
  });

  it.each([
    [{}, /CONTROL_PLANE_URL is required/],
    [{ controlPlaneUrl: 'not a URL' }, /absolute URL/],
    [{ controlPlaneUrl: 'https://user:pass@control.example', token: 'token' }, /must not include credentials/],
    [{ controlPlaneUrl: 'https://control.example?query=yes', token: 'token' }, /must not include a query string/],
    [{ controlPlaneUrl: 'https://control.example', token: '   ' }, /RUNNER_SNAPSHOT_TOKEN is required/],
    [{ controlPlaneUrl: 'https://control.example', token: 'token', expectedSha256: 'not-a-digest' }, /64-character SHA-256/],
  ])('rejects invalid snapshot configuration: %o', async (config, message) => {
    const source = new SnapshotRepoSource({ runId: 'run-123', fetch: () => Promise.resolve(new Response()), ...config });

    await expect(source.prepare()).rejects.toThrow(message);
  });

  it('rejects failed and bodyless snapshot responses before extraction', async () => {
    const failed = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      fetch: () => Promise.resolve(new Response('not available', { status: 503, statusText: 'Unavailable' })),
    });
    await expect(failed.prepare()).rejects.toThrow(/HTTP 503 Unavailable/);

    const bodyless = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    });
    await expect(bodyless.prepare()).rejects.toThrow(/empty response body/);
  });

  it('rejects malformed USTAR data and duplicate archive entries', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const invalidHeader = tarEntry('safe.txt', 'safe');
    invalidHeader[0] = 0xff;
    const malformed = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      workDir,
      fetch: () => Promise.resolve(new Response(gzipSync(Buffer.concat([invalidHeader, Buffer.alloc(1024)])))),
    });
    await expect(malformed.prepare()).rejects.toThrow(/checksum/);

    const duplicate = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      workDir,
      fetch: () => Promise.resolve(new Response(snapshot([tarEntry('safe.txt', 'one'), tarEntry('safe.txt', 'two')]))),
    });
    await expect(duplicate.prepare()).rejects.toBeInstanceOf(UnsafeRepoEntryError);
  });

  it('strips GitHubs generated top-level directory only when it is unambiguous', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      stripTopLevelDirectory: true,
      workDir,
      fetch: () => Promise.resolve(new Response(snapshot([tarEntry('acme-sha/', '', '5'), tarEntry('acme-sha/index.ts', 'ok')]))),
    });
    await source.prepare();
    expect(await source.listFiles()).toEqual(['index.ts']);
    await source.dispose();

    const invalid = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      stripTopLevelDirectory: true,
      workDir,
      fetch: () => Promise.resolve(new Response(snapshot([tarEntry('one.txt', 'one'), tarEntry('two.txt', 'two')]))),
    });
    await expect(invalid.prepare()).rejects.toThrow(/exactly one top-level directory/);
  });

  it.each([
    ['unsafe path', () => Buffer.concat([tarEntry('../escape.txt', 'no'), Buffer.alloc(1024)]), /unsafe-path/],
    ['non-empty directory', () => Buffer.concat([tarEntry('dir/', 'not empty', '5'), Buffer.alloc(1024)]), /non-empty-directory/],
    [
      'invalid USTAR magic',
      () => {
        const entry = tarEntry('safe.txt', 'safe');
        entry.fill(0, 257, 263);
        rewriteChecksum(entry);
        return Buffer.concat([entry, Buffer.alloc(1024)]);
      },
      /must be a USTAR archive/,
    ],
    [
      'invalid octal size',
      () => {
        const entry = tarEntry('safe.txt', 'safe');
        entry[124] = 0x38;
        rewriteChecksum(entry);
        return Buffer.concat([entry, Buffer.alloc(1024)]);
      },
      /Invalid USTAR size field/,
    ],
    [
      'invalid UTF-8 name',
      () => {
        const entry = tarEntry('safe.txt', 'safe');
        entry[0] = 0xff;
        rewriteChecksum(entry);
        return Buffer.concat([entry, Buffer.alloc(1024)]);
      },
      /Invalid UTF-8 USTAR name field/,
    ],
    ['incomplete end marker', () => Buffer.concat([tarEntry('safe.txt', 'safe'), Buffer.alloc(512)]), /before a complete USTAR archive/],
    ['data after end marker', () => Buffer.concat([tarEntry('safe.txt', 'safe'), Buffer.alloc(1024), Buffer.from('not zero')]), /data after the USTAR end marker/],
    [
      'nonzero file padding',
      () => {
        const entry = tarEntry('safe.txt', 'a');
        entry[513] = 1;
        return Buffer.concat([entry, Buffer.alloc(1024)]);
      },
      /padding must be zero-filled/,
    ],
  ])('rejects %s', async (_name, buildArchive, message) => {
    workDir = await mkdtemp(join(tmpdir(), 'snapshot-repo-source-'));
    const source = new SnapshotRepoSource({
      runId: 'run-123',
      controlPlaneUrl: 'https://control.example',
      token: 'token',
      workDir,
      fetch: () => Promise.resolve(new Response(gzipSync(buildArchive()))),
    });
    await expect(source.prepare()).rejects.toThrow(message);
    expect(await readdir(workDir)).toEqual([]);
  });
});
