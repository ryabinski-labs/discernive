import { describe, expect, it } from 'vitest';

import { MemoryNonceStore } from './nonce.js';

describe('MemoryNonceStore', () => {
  it('reports a key as unseen the first time and seen thereafter', async () => {
    const store = new MemoryNonceStore(() => 1000);

    await expect(store.checkAndRemember('k1', 60_000)).resolves.toBe(false);
    await expect(store.checkAndRemember('k1', 60_000)).resolves.toBe(true);
  });

  it('two different keys do not collide', async () => {
    const store = new MemoryNonceStore(() => 1000);

    await expect(store.checkAndRemember('a', 60_000)).resolves.toBe(false);
    await expect(store.checkAndRemember('b', 60_000)).resolves.toBe(false);
  });

  it('a key ages out of the window and is treated as unseen again', async () => {
    let now = 0;
    const store = new MemoryNonceStore(() => now);

    now = 1000;
    await expect(store.checkAndRemember('k1', 500)).resolves.toBe(false);

    now = 1000 + 500 + 1; // just past the window
    await expect(store.checkAndRemember('k1', 500)).resolves.toBe(false);
  });

  it('a key within the window is still seen', async () => {
    let now = 0;
    const store = new MemoryNonceStore(() => now);

    now = 1000;
    await expect(store.checkAndRemember('k1', 500)).resolves.toBe(false);

    now = 1000 + 500; // exactly at the boundary — still within
    await expect(store.checkAndRemember('k1', 500)).resolves.toBe(true);
  });

  it('checking a key refreshes its expiry regardless of the result', async () => {
    let now = 0;
    const store = new MemoryNonceStore(() => now);

    now = 1000;
    await store.checkAndRemember('k1', 500); // unseen, recorded at t=1000

    now = 1300;
    await expect(store.checkAndRemember('k1', 500)).resolves.toBe(true); // still within window, refreshes to t=1300

    now = 1600; // 300ms after the refresh — within 500ms of the refreshed timestamp
    await expect(store.checkAndRemember('k1', 500)).resolves.toBe(true);
  });
});
