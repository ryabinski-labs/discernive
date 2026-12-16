/**
 * The rehearsal against a real Chromium and two real apps.
 *
 * Everything else about this check is asserted off fakes, which is right for
 * the judgement and useless for the thing that actually went wrong: whether a
 * browser hands an encrypted identity over intact. That question is only
 * answerable by minting one and carrying it, so this file does exactly that
 * against two servers built to differ in the one way that matters.
 *
 * Excluded from the default suite (see `vitest.config.ts`) because it starts a
 * real Chromium, which CI's self-hosted hosts are not guaranteed to have. Run
 * it with `npx vitest run --config vitest.probe.config.ts`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, describe, expect, it } from 'vitest';

import { createIdentityMintCheck } from './self-provisioned.js';

/** A client that keeps its identity in the clear — the portable case. */
const PLAIN_APP = `
  localStorage.setItem('app.identity.me', JSON.stringify({ id: 'abc' }));
  document.body.textContent = 'signed in as ' + JSON.parse(localStorage.getItem('app.identity.me')).id +
    ' — here is a rendered application with enough content to measure against.';
`;

/**
 * A client shaped like example-app: the identity blob is encrypted into
 * `localStorage` under an AES-GCM key kept in IndexedDB as a *non-extractable*
 * `CryptoKey`. Minting works; a second browser gets the ciphertext and no key.
 */
const WRAPPED_APP = `
  const idb = () => new Promise((res, rej) => {
    const r = indexedDB.open('secure', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const get = async (k) => { const db = await idb(); return new Promise((res, rej) => {
    const g = db.transaction('keys', 'readonly').objectStore('keys').get(k);
    g.onsuccess = () => res(g.result); g.onerror = () => rej(g.error); }); };
  const put = async (k, v) => { const db = await idb(); return new Promise((res, rej) => {
    const tx = db.transaction('keys', 'readwrite'); tx.objectStore('keys').put(v, k);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); };

  // Example's \`getWrapKey\`: return the stored key, or generate and store one.
  // Benign on a first run and the whole trap on a carried one — the browser
  // that received the ciphertext quietly mints a *different* key, so the
  // decrypt fails with OperationError rather than anything that names a key.
  const wrapKey = async () => {
    const existing = await get('wrap');
    if (existing instanceof CryptoKey) return existing;
    const fresh = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await put('wrap', fresh);
    return fresh;
  };

  (async () => {
    const key = await wrapKey();
    const blob = localStorage.getItem('app.identity.me');
    if (blob === null) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key,
        new TextEncoder().encode(JSON.stringify({ id: 'abc' })));
      localStorage.setItem('app.identity.me', JSON.stringify({ iv: [...iv], ct: [...new Uint8Array(ct)] }));
      document.body.textContent = 'signed in as abc — here is a rendered application with enough content to measure.';
      return;
    }
    const { iv, ct } = JSON.parse(blob);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(iv) }, key, new Uint8Array(ct));
    document.body.textContent = 'signed in as ' + JSON.parse(new TextDecoder().decode(plain)).id;
  })();
`;

function serve(script: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>probe</title><body></body><script type="module">${script}</script>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const servers: { close: () => Promise<void> }[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
});

describe('the hand-off, in a real browser', () => {
  const check = createIdentityMintCheck();
  const credentials = { kind: 'self_provisioned', identityKeys: ['app.identity.*'] } as const;

  it('passes an identity a second browser can actually use', async () => {
    const app = await serve(PLAIN_APP);
    servers.push(app);

    const result = await check(app.url, credentials, new AbortController().signal);

    expect(result.ok).toBe(true);
    expect(result.handoff?.portable).toBe(true);
    expect(result.originState.length).toBe(1);
  }, 60_000);

  it('catches an identity wrapped in a key that cannot come along', async () => {
    const app = await serve(WRAPPED_APP);
    servers.push(app);

    const result = await check(app.url, credentials, new AbortController().signal);

    // The mint itself succeeded, and the old check stopped here — this is the
    // exact state that scored example-app 0/F.
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('app.identity.*');

    // The run knows it cannot carry it.
    expect(result.handoff?.portable).toBe(false);
    expect(result.handoff?.detail).toContain('OperationError');

    // And rather than stopping, it keeps the browser it minted in. This is the
    // assertion the whole change exists for, and the only place it can be made
    // honestly: a fake context proves the wiring, and only a real Chromium
    // proves that the identity is still *usable* in the context that holds it.
    const retained = result.retained;
    expect(retained).toBeDefined();
    if (retained === undefined) throw new Error('unreachable');

    try {
      // A fresh page in the retained context — exactly what a test batch gets.
      // The key never moved, so the app decrypts and renders. Load this same
      // state into any other browser and it throws OperationError instead;
      // that is the case immediately above.
      const page = await retained.context.newPage();
      await page.goto(app.url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3_000);
      // Reaches `globalThis` rather than naming `document`, for the reason
      // `readRenderedChars` does: the runner compiles against Node's lib,
      // where the DOM does not exist, and this callback runs in the page.
      const rendered = await page.evaluate(
        () => (globalThis as unknown as { document: { body: { innerText: string } } }).document.body.innerText,
      );
      expect(rendered).toContain('signed in as abc');
    } finally {
      await retained.close();
    }

    // The snapshot is still carried alongside — real, and on its own not
    // enough. The redaction set needs these values and the reach partition
    // needs their origins.
    expect(result.originState.length).toBe(1);
  }, 60_000);

  it('does not hold a browser open for an identity that travels fine', async () => {
    const app = await serve(PLAIN_APP);
    servers.push(app);

    const result = await check(app.url, credentials, new AbortController().signal);

    // A Chromium per run, for the length of the run, bought nothing here. The
    // rehearsal is what decides, which is what keeps this cost on the runs
    // that need it and off the ones that do not.
    expect(result.retained).toBeUndefined();
  }, 60_000);
});
