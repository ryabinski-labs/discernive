import { describe, expect, it, vi } from 'vitest';

import { fetchCapabilityVocabulary } from './capability-vocabulary-client.js';

const CONFIG = { runId: 'run-1', controlPlaneUrl: 'https://control.example', token: 'per-run-token' };

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, statusText: 'x', json: () => Promise.resolve(body) } as unknown as Response;
}

describe('fetchCapabilityVocabulary', () => {
  it('reads the project vocabulary over the per-run source token', async () => {
    const fetch = vi.fn().mockResolvedValue(
      jsonResponse({ capabilities: [{ capability_key: 'api:auth:log-out', entry_points: ['POST /api/auth/logout'] }] }),
    );

    const { vocabulary, unavailable } = await fetchCapabilityVocabulary({ ...CONFIG, fetch: fetch });

    expect(unavailable).toBeUndefined();
    expect(vocabulary).toEqual([{ capability_key: 'api:auth:log-out', entry_points: ['POST /api/auth/logout'] }]);
    const call = fetch.mock.calls[0] as [string, RequestInit];
    const url = call[0];
    const init = call[1];
    // Addressed by run id — the runner never handles a project id, so a token
    // cannot be pointed at another project's vocabulary.
    expect(url).toBe('https://control.example/internal/runs/run-1/capability-vocabulary');
    expect(init.headers).toEqual({ Authorization: 'Bearer per-run-token' });
  });

  // The whole failure contract: key stability is an optimisation, and losing
  // it must cost the run nothing else.
  it('returns an empty vocabulary and a reason when the control plane refuses', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({}, 503));
    const { vocabulary, unavailable } = await fetchCapabilityVocabulary({ ...CONFIG, fetch: fetch });
    expect(vocabulary).toEqual([]);
    expect(unavailable).toContain('503');
  });

  it('returns an empty vocabulary and a reason when the request throws', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    const { vocabulary, unavailable } = await fetchCapabilityVocabulary({ ...CONFIG, fetch: fetch });
    expect(vocabulary).toEqual([]);
    expect(unavailable).toContain('ECONNREFUSED');
  });

  it('reports nothing when there is no control plane at all', async () => {
    // `runner record` and local pipeline runs have none; that is not a failure
    // and must not put a note on the run.
    const fetch = vi.fn();
    const result = await fetchCapabilityVocabulary({ runId: 'run-1', controlPlaneUrl: '', token: '', fetch: fetch });
    expect(result).toEqual({ vocabulary: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('drops malformed rows rather than failing the fetch', async () => {
    const fetch = vi.fn().mockResolvedValue(
      jsonResponse({
        capabilities: [
          { capability_key: 'api:auth:log-out', entry_points: ['POST /api/auth/logout'] },
          { capability_key: '', entry_points: ['GET /x'] },
          { capability_key: 'api:x:view-x' }, // no entry points: can never match
          { capability_key: 'api:y:view-y', entry_points: [] },
          'not an object',
        ],
      }),
    );
    const { vocabulary } = await fetchCapabilityVocabulary({ ...CONFIG, fetch: fetch });
    expect(vocabulary).toEqual([{ capability_key: 'api:auth:log-out', entry_points: ['POST /api/auth/logout'] }]);
  });

  it('treats an unexpected body shape as an empty vocabulary', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    const { vocabulary, unavailable } = await fetchCapabilityVocabulary({ ...CONFIG, fetch: fetch });
    expect(vocabulary).toEqual([]);
    expect(unavailable).toBeUndefined();
  });

  it('gives up on a control plane that never answers', async () => {
    const fetch = vi.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => { reject(new Error('The operation was aborted.')); });
        }),
    );
    const { vocabulary, unavailable } = await fetchCapabilityVocabulary({
      ...CONFIG,
      timeoutMs: 5,
      fetch: fetch,
    });
    expect(vocabulary).toEqual([]);
    expect(unavailable).toContain('abort');
  });
});
