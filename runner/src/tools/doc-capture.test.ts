import { describe, expect, it } from 'vitest';
import { asToolResult, type ToolResult } from '../sdk/agent-tool.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { ToolContext } from '../sdk/agent-tool.js';
import { createCaptureDocTool, DOC_CAPTURE_LIMIT, resolveInsideRepo, sliceLines } from './doc-capture.js';

const FIXED_NOW = new Date('2026-08-26T00:00:00.000Z');
const CONTEXT: ToolContext = { cwd: '/repo', bashTimeoutMs: 1_000, maxOutputChars: 100_000 };
const REPO = '/repo';

function toolWith(files: Record<string, string>, recorder = new EvidenceRecorder([], () => FIXED_NOW)) {
  const tool = createCaptureDocTool({
    recorder,
    repoRoot: REPO,
    readFileImpl: (path: string) => {
      const content = files[path];
      if (content === undefined) return Promise.reject(new Error(`ENOENT: no such file or directory, open '${path}'`));
      return Promise.resolve(content);
    },
  });
  return { tool, recorder };
}

describe('resolveInsideRepo — the repository is the boundary', () => {
  it('resolves a repository-relative path', () => {
    expect(resolveInsideRepo(REPO, 'README.md')).toBe('/repo/README.md');
    expect(resolveInsideRepo(REPO, 'docs/api/orders.md')).toBe('/repo/docs/api/orders.md');
  });

  /**
   * The model chooses this path and the tool runs with the runner's own
   * filesystem access — in a pod, the same access that reaches its mounted
   * secrets. Traversal and absolute paths are the same attack written two
   * ways, and both are refused before anything is read.
   */
  it('refuses to escape the repository', () => {
    for (const escape of ['../secrets.env', '../../etc/passwd', 'docs/../../outside.md', '/etc/passwd', '/var/run/secrets/token']) {
      expect(resolveInsideRepo(REPO, escape)).toBeNull();
    }
  });

  it('refuses the repository root itself and an empty path', () => {
    expect(resolveInsideRepo(REPO, '')).toBeNull();
    expect(resolveInsideRepo(REPO, '.')).toBeNull();
  });

  it('does not treat a sibling directory with a shared prefix as inside', () => {
    expect(resolveInsideRepo('/repo', '../repo-secrets/key.pem')).toBeNull();
  });
});

describe('sliceLines', () => {
  const content = ['one', 'two', 'three', 'four', 'five'].join('\n');

  it('returns the whole file when no range is given', () => {
    expect(sliceLines(content)).toEqual({ text: content, from: 1, to: 5 });
  });

  it('slices an inclusive 1-based range', () => {
    expect(sliceLines(content, 2, 4)).toEqual({ text: 'two\nthree\nfour', from: 2, to: 4 });
  });

  /** A model that miscounts a line number has still named the right file; answering with an error would cost the finding over an off-by-one. */
  it('clamps a range that runs past the end rather than failing', () => {
    expect(sliceLines(content, 4, 99)).toEqual({ text: 'four\nfive', from: 4, to: 5 });
    expect(sliceLines(content, 0, 2)).toEqual({ text: 'one\ntwo', from: 1, to: 2 });
  });
});

describe('capture_doc', () => {
  it('captures an excerpt and returns an evidence_id the finding can cite', async () => {
    const { tool, recorder } = toolWith({ '/repo/README.md': '# Product\n\nGET /guide returns a guide.\n' });

    const output = await tool.run({ path: 'README.md', summary: 'README section on GET /guide' }, CONTEXT);

    expect(output).toMatch(/evidence_id: [0-9a-f]{32}/);
    const stored = recorder.all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.kind).toBe('doc');
    expect(stored[0]?.summary).toBe('README section on GET /guide');
    expect(stored[0]?.body).toContain('GET /guide returns a guide.');
  });

  it('records the repository-relative path and line range it captured, never a runner disk path', async () => {
    const { tool, recorder } = toolWith({ '/repo/docs/orders.md': ['a', 'b', 'c', 'd'].join('\n') });

    await tool.run({ path: 'docs/orders.md', start_line: 2, end_line: 3, summary: 'orders reference' }, CONTEXT);

    expect(recorder.all()[0]?.call?.path).toBe('docs/orders.md:2-3');
    expect(JSON.stringify(recorder.all()[0])).not.toContain('/repo/');
  });

  it('refuses a path outside the repository and captures nothing', async () => {
    const { tool, recorder } = toolWith({ '/etc/passwd': 'root:x:0:0' });

    const output = await tool.run({ path: '../../etc/passwd', summary: 'passwd' }, CONTEXT);

    expect(output).toMatch(/outside the repository under test/);
    expect(output).toMatch(/nothing was read/);
    expect(recorder.all()).toHaveLength(0);
  });

  /**
   * "docs/api/orders.md does not exist" is frequently the finding. The tool
   * says so plainly so the model learns it instead of guessing — and captures
   * nothing, because a runner errno stored under `doc` would be put in front
   * of a reader as though it were the document.
   */
  it('reports a missing file without capturing the runner error as evidence', async () => {
    const { tool, recorder } = toolWith({});

    const output = await tool.run({ path: 'docs/api/orders.md', summary: 'orders reference' }, CONTEXT);

    expect(output).toMatch(/could not be read/);
    expect(output).toMatch(/Nothing was captured/);
    expect(recorder.all()).toHaveLength(0);
  });

  it('redacts a known secret before the artifact is hashed or stored', async () => {
    const recorder = new EvidenceRecorder(['super-secret-token'], () => FIXED_NOW);
    const { tool } = toolWith({ '/repo/README.md': 'Set API_KEY=super-secret-token to begin.\n' }, recorder);

    const output = await tool.run({ path: 'README.md', summary: 'setup' }, CONTEXT);

    expect(recorder.all()[0]?.body).not.toContain('super-secret-token');
    expect(output).not.toContain('super-secret-token');
  });

  it('truncates an oversized document rather than putting a manual in the hand-off', async () => {
    const { tool, recorder } = toolWith({ '/repo/BIG.md': 'x'.repeat(DOC_CAPTURE_LIMIT + 5_000) });

    await tool.run({ path: 'BIG.md', summary: 'big' }, CONTEXT);

    const body = recorder.all()[0]?.body ?? '';
    expect(body).toMatch(/\[truncated at 20000 bytes\]/);
    expect(body.length).toBeLessThan(DOC_CAPTURE_LIMIT + 200);
  });

  it('rejects a call with no summary, since the summary is the caption a reader sees', async () => {
    const { tool, recorder } = toolWith({ '/repo/README.md': 'hello' });

    expect(await tool.run({ path: 'README.md', summary: '  ' }, CONTEXT)).toMatch(/non-empty "summary"/);
    expect(await tool.run({ summary: 'x' }, CONTEXT)).toMatch(/required/);
    expect(recorder.all()).toHaveLength(0);
  });

  it('collapses two identical captures to one content-addressed artifact', async () => {
    const { tool, recorder } = toolWith({ '/repo/README.md': 'same bytes' });

    const first = await tool.run({ path: 'README.md', summary: 'a' }, CONTEXT);
    const second = await tool.run({ path: 'README.md', summary: 'a' }, CONTEXT);

    expect(recorder.all()).toHaveLength(1);
    const idOf = (result: string | ToolResult): string | undefined => asToolResult(result).text.match(/evidence_id: (\w+)/)?.[1];
    expect(idOf(first)).toBe(idOf(second));
  });
});
