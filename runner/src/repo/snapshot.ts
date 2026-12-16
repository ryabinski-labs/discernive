/**
 * `snapshot` `RepoSource` downloads the immutable archive assigned to a run
 * by the control plane. The archive is deliberately parsed here rather than
 * delegated to a system `tar` binary: only a small, verified USTAR subset is
 * accepted and no archive entry can create a link or escape the temp root.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { createTempWorkDir, disposeWorkingCopy, listRepoFiles, makeTreeReadOnly, pruneBlockedPaths, readRepoFile, refuseWrite, validateRepoTree } from './fs-helpers.js';
import type { BlockedPathExclusion } from './fs-helpers.js';
import { UnsafeRepoEntryError } from './errors.js';
import type { RepoRelativePath, RepoSource } from './types.js';

const TAR_BLOCK_SIZE = 512;
const MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024 * 1024;

export interface SnapshotRepoSourceConfig {
  /** Run whose control-plane snapshot endpoint will be downloaded. */
  readonly runId: string;
  /** Control-plane base URL. Defaults to CONTROL_PLANE_URL. */
  readonly controlPlaneUrl?: string;
  /** Bearer token for this one snapshot. Defaults to RUNNER_SNAPSHOT_TOKEN. */
  readonly token?: string;
  /** Expected SHA-256 hex digest of the compressed response. Defaults to RUNNER_SNAPSHOT_SHA256. */
  readonly expectedSha256?: string;
  /** Base directory the extracted working copy is created under; defaults to os.tmpdir(). */
  readonly workDir?: string;
  /** Injectable only so this source can be tested without a network listener. */
  readonly fetch?: typeof globalThis.fetch;
  /** GitHub tarballs contain one generated top-level directory. */
  readonly stripTopLevelDirectory?: boolean;
}

/**
 * Whether `url` addresses the control plane over the cluster's own Service
 * network (`http://<service>.<namespace>.svc.cluster.local`), which is
 * treated the same way `localhost` is: plaintext is permitted because the
 * name is not resolvable or routable outside the cluster, the hop never
 * leaves the pod network, and every snapshot/event/result request is
 * already integrity-protected by the signed envelope
 * (`transport/hmac-http.ts`).
 *
 * This exemption exists because the alternative is worse, not because
 * plaintext is preferable. `https://api.discernive.com` resolves to the
 * cluster's *own* ingress LoadBalancer, whose Service runs with
 * `do-loadbalancer-enable-proxy-protocol: true` and
 * `externalTrafficPolicy: Cluster` — so a pod dialling that address is
 * DNAT'd straight to an ingress-nginx pod that expects a PROXY-protocol
 * preamble the connection does not carry, and every request fails with a
 * bare `fetch failed`. Routing runner→control-plane traffic out to the
 * public internet and back would be the wrong shape regardless; the
 * hardening path from here is mTLS on the internal hop
 * (`transport/mtls.ts`), not a public hostname.
 */
function isClusterInternalHttp(url: URL): boolean {
  return url.protocol === 'http:' && url.hostname.endsWith('.svc.cluster.local');
}

function requireSnapshotUrl(rawUrl: string | undefined): URL {
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    throw new Error('CONTROL_PLANE_URL is required for --repo-kind snapshot.');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('CONTROL_PLANE_URL must be an absolute URL for --repo-kind snapshot.');
  }
  const isLocalHttp =
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '[::1]' ||
      (process.env.APP_ENV === 'local' && url.hostname === 'backend'));
  if (url.protocol !== 'https:' && !isLocalHttp && !isClusterInternalHttp(url)) {
    throw new Error(
      'CONTROL_PLANE_URL must use HTTPS for snapshot downloads (http is allowed only for local control planes and cluster-internal Service DNS names).',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('CONTROL_PLANE_URL must not include credentials for snapshot downloads.');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('CONTROL_PLANE_URL must not include a query string or fragment for snapshot downloads.');
  }
  return url;
}

function requireToken(token: string | undefined): string {
  if (token === undefined || token.trim().length === 0) {
    throw new Error('RUNNER_SNAPSHOT_TOKEN is required for --repo-kind snapshot.');
  }
  return token;
}

function parseExpectedDigest(value: string | undefined): Buffer | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  if (!/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error('RUNNER_SNAPSHOT_SHA256 must be a 64-character SHA-256 hex digest.');
  }
  return Buffer.from(value, 'hex');
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) {
    if (byte !== 0) {
      return false;
    }
  }
  return true;
}

function parseOctal(field: Buffer, name: string): number {
  let value = '';
  let sawDigit = false;
  let finished = false;
  for (const byte of field) {
    if (byte >= 0x30 && byte <= 0x37 && !finished) {
      value += String.fromCharCode(byte);
      sawDigit = true;
    } else if (byte === 0 || byte === 0x20) {
      finished = true;
    } else {
      throw new Error(`Invalid USTAR ${name} field.`);
    }
  }
  if (!sawDigit) {
    return 0;
  }
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`USTAR ${name} exceeds the supported range.`);
  }
  return parsed;
}

function decodeName(field: Buffer, name: string): string {
  const nul = field.indexOf(0);
  const bytes = nul === -1 ? field : field.subarray(0, nul);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Invalid UTF-8 USTAR ${name} field.`);
  }
}

function parseEntryPath(header: Buffer, isDirectory: boolean): string {
  const name = decodeName(header.subarray(0, 100), 'name');
  const prefix = decodeName(header.subarray(345, 500), 'prefix');
  const rawPath = prefix.length === 0 ? name : `${prefix}/${name}`;
  // POSIX tar commonly records a directory as `dirname/`; normalize that
  // spelling before validating it, while keeping a trailing slash illegal on files.
  const path = isDirectory ? rawPath.replace(/\/+$/, '') : rawPath;
  const segments = path.split('/');
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || segment === '.git')
  ) {
    throw new UnsafeRepoEntryError(path || '<empty>', 'unsafe-path');
  }
  return path;
}

function validateHeaderChecksum(header: Buffer): void {
  const expected = parseOctal(header.subarray(148, 156), 'checksum');
  let actual = 0;
  for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : header[index] ?? 0;
  }
  if (actual !== expected) {
    throw new Error('Invalid USTAR header checksum.');
  }
}

class UstarExtractor {
  private buffer = Buffer.alloc(0);
  private remainingFileBytes = 0;
  private remainingPaddingBytes = 0;
  private file: FileHandle | undefined;
  private seenEndBlocks = 0;
  private ended = false;
  private totalBytes = 0;
  private readonly entries = new Set<string>();

  constructor(private readonly rootPath: string) {}

  async write(chunk: Uint8Array): Promise<void> {
    const input = Buffer.from(chunk);
    this.totalBytes += input.length;
    if (this.totalBytes > MAX_SNAPSHOT_BYTES) {
      throw new Error(`Snapshot exceeds the ${String(MAX_SNAPSHOT_BYTES)} byte uncompressed limit.`);
    }
    this.buffer = Buffer.concat([this.buffer, input]);
    while (this.buffer.length > 0) {
      if (this.ended) {
        if (!isZeroBlock(this.buffer)) {
          throw new Error('Snapshot contains data after the USTAR end marker.');
        }
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.remainingFileBytes > 0) {
        const length = Math.min(this.remainingFileBytes, this.buffer.length);
        await this.file?.write(this.buffer.subarray(0, length));
        this.buffer = this.buffer.subarray(length);
        this.remainingFileBytes -= length;
        if (this.remainingFileBytes === 0) {
          await this.closeFile();
        }
        continue;
      }
      if (this.remainingPaddingBytes > 0) {
        if (this.buffer.length < this.remainingPaddingBytes) {
          return;
        }
        const padding = this.buffer.subarray(0, this.remainingPaddingBytes);
        if (!isZeroBlock(padding)) {
          throw new Error('USTAR file padding must be zero-filled.');
        }
        this.buffer = this.buffer.subarray(this.remainingPaddingBytes);
        this.remainingPaddingBytes = 0;
        continue;
      }
      if (this.buffer.length < TAR_BLOCK_SIZE) {
        return;
      }
      const header = this.buffer.subarray(0, TAR_BLOCK_SIZE);
      this.buffer = this.buffer.subarray(TAR_BLOCK_SIZE);
      if (isZeroBlock(header)) {
        this.seenEndBlocks += 1;
        if (this.seenEndBlocks === 2) {
          this.ended = true;
        }
        continue;
      }
      if (this.seenEndBlocks !== 0) {
        throw new Error('USTAR archive has an incomplete end marker.');
      }
      await this.readHeader(header);
    }
  }

  finish(): Promise<void> {
    if (this.remainingFileBytes !== 0 || this.remainingPaddingBytes !== 0 || this.buffer.length !== 0 || !this.ended) {
      return Promise.reject(new Error('Snapshot ended before a complete USTAR archive was received.'));
    }
    return Promise.resolve();
  }

  async close(): Promise<void> {
    await this.closeFile();
  }

  private async readHeader(header: Buffer): Promise<void> {
    validateHeaderChecksum(header);
    if (!header.subarray(257, 263).equals(Buffer.from('ustar\0')) || !header.subarray(263, 265).equals(Buffer.from('00'))) {
      throw new Error('Snapshot must be a USTAR archive; extended tar formats are not accepted.');
    }
    const type = header[156] ?? 0;
    const path = parseEntryPath(header, type === 0x35);
    if (this.entries.has(path)) {
      throw new UnsafeRepoEntryError(path, 'duplicate-entry');
    }
    this.entries.add(path);
    const size = parseOctal(header.subarray(124, 136), 'size');
    if (size > MAX_SNAPSHOT_FILE_BYTES) {
      throw new Error(`Snapshot file "${path}" exceeds the ${String(MAX_SNAPSHOT_FILE_BYTES)} byte limit.`);
    }
    const outputPath = join(this.rootPath, ...path.split('/'));
    if (type === 0 || type === 0x30) {
      await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
      this.file = await open(outputPath, 'wx', 0o600);
      this.remainingFileBytes = size;
      this.remainingPaddingBytes = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      if (size === 0) {
        await this.closeFile();
      }
      return;
    }
    if (type === 0x35) {
      if (size !== 0) {
        throw new UnsafeRepoEntryError(path, 'non-empty-directory');
      }
      await mkdir(outputPath, { recursive: true, mode: 0o700 });
      return;
    }
    // git archive can emit global PAX metadata. Consume it without enabling
    // PAX path, link, or size overrides for any following archive entry.
    if (type === 0x67 && path === 'pax_global_header') {
      this.remainingFileBytes = size;
      this.remainingPaddingBytes = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      return;
    }
    throw new UnsafeRepoEntryError(path, `tar-entry-type-${String.fromCharCode(type)}`);
  }

  private async closeFile(): Promise<void> {
    if (this.file !== undefined) {
      await this.file.close();
      this.file = undefined;
    }
  }
}

export class SnapshotRepoSource implements RepoSource {
  readonly kind = 'snapshot' as const;

  private _rootPath: string | undefined;
  private workingCopyPath: string | undefined;

  private _blockedPaths: readonly BlockedPathExclusion[] = [];

  constructor(private readonly config: SnapshotRepoSourceConfig) {}

  get rootPath(): string {
    if (this._rootPath === undefined) {
      throw new Error('SnapshotRepoSource.rootPath read before prepare() resolved.');
    }
    return this._rootPath;
  }

  /**
   * Credential-bearing and agent-directed files removed from the working copy
   * by `pruneBlockedPaths`, with the rule that decided each. Removed rather
   * than merely hidden, because the model is handed a `Bash` tool and `cat
   * .env` never goes through `readFile` — see `blocked-paths.ts`.
   *
   * Read after `prepare()`.
   */
  get blockedPaths(): readonly BlockedPathExclusion[] {
    return this._blockedPaths;
  }

  async prepare(): Promise<void> {
    if (this._rootPath !== undefined) {
      return;
    }
    const url = requireSnapshotUrl(this.config.controlPlaneUrl ?? process.env.CONTROL_PLANE_URL);
    const token = requireToken(this.config.token ?? process.env.RUNNER_SNAPSHOT_TOKEN);
    const expectedDigest = parseExpectedDigest(this.config.expectedSha256 ?? process.env.RUNNER_SNAPSHOT_SHA256);
    const fetchSnapshot = this.config.fetch ?? globalThis.fetch;
    const endpoint = `${url.toString().replace(/\/$/, '')}/internal/runs/${encodeURIComponent(this.config.runId)}/source`;
    const dest = await createTempWorkDir('repo-source-snapshot-', this.config.workDir);
    try {
      const response = await fetchSnapshot(endpoint, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) {
        throw new Error(`Snapshot download failed with HTTP ${String(response.status)} ${response.statusText}.`);
      }
      if (response.body === null) {
        throw new Error('Snapshot download returned an empty response body.');
      }
      const digest = createHash('sha256');
      const hasher = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          digest.update(chunk);
          callback(null, chunk);
        },
      });
      const extractor = new UstarExtractor(dest);
      const archive = Readable.fromWeb(response.body).pipe(hasher).pipe(createGunzip());
      try {
        for await (const chunk of archive as AsyncIterable<Uint8Array>) {
          await extractor.write(chunk);
        }
        await extractor.finish();
      } finally {
        await extractor.close();
      }
      const actualDigest = digest.digest();
      if (expectedDigest !== undefined && !timingSafeEqual(expectedDigest, actualDigest)) {
        throw new Error('Snapshot SHA-256 digest did not match RUNNER_SNAPSHOT_SHA256.');
      }
      await validateRepoTree(dest);
      const rootPath = this.config.stripTopLevelDirectory ? await topLevelDirectory(dest) : dest;
      await validateRepoTree(rootPath);
      this._blockedPaths = await pruneBlockedPaths(rootPath);
      await makeTreeReadOnly(rootPath);
      this.workingCopyPath = dest;
      this._rootPath = rootPath;
    } catch (error) {
      await disposeWorkingCopy(dest);
      throw error;
    }
  }

  async listFiles(): Promise<readonly RepoRelativePath[]> {
    return listRepoFiles(this.rootPath);
  }

  async readFile(relPath: RepoRelativePath): Promise<string> {
    return readRepoFile(this.rootPath, relPath);
  }

  writeFile(relPath: RepoRelativePath, _contents: string): Promise<never> {
    return refuseWrite(this.kind, this._rootPath ?? '<not prepared>', relPath);
  }

  async dispose(): Promise<void> {
    await disposeWorkingCopy(this.workingCopyPath ?? this._rootPath);
    this._rootPath = undefined;
    this._blockedPaths = [];
    this.workingCopyPath = undefined;
  }
}

async function topLevelDirectory(root: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0]?.isDirectory()) {
    throw new Error('GitHub snapshot must contain exactly one top-level directory.');
  }
  return join(root, entries[0].name);
}
