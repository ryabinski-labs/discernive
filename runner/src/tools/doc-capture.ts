/**
 * `capture_doc` — the producer that makes `doc` evidence a real artifact
 * rather than a promise.
 *
 * `models.EvidenceKind`'s doc states the rule this exists to satisfy: every
 * value in the evidence vocabulary has a producer in the runner, and `har`,
 * `trace` and `email` were removed in #212 precisely because they did not.
 * `doc` was added with this tool, in the same change, for the same reason.
 *
 * # Why a documentation finding needs it
 *
 * `finding.schema.json` sets `evidence` `minItems: 1`, so a finding with no
 * admissible evidence is dropped — and until `doc` existed there was no
 * medium a documentation finding could cite at all. That is not a limit on
 * how such a finding could be phrased. `internal/scoring` derives a
 * dimension's score from the severity mix of its findings and anchors "no
 * findings" at 5, so a D4 producer whose findings were all inadmissible would
 * have reported a perfect documentation score for every product it ever
 * looked at. The missing vocabulary entry was a false 100, not a missing
 * sentence.
 *
 * # Why it captures rather than references
 *
 * A path is not evidence. The report is read by people who do not have the
 * repository — and, for a `github_pat` project, may not have access to it at
 * all — at a commit that has since moved. Storing the excerpt means the claim
 * "this file does not document the page parameter" can be checked against the
 * bytes the run actually read, hashed the same way every screenshot and API
 * response is. `EvidenceRecorder.record` redacts before it hashes, so a
 * credential pasted into a README does not become a durable artifact.
 */
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { AgentTool, ToolContext } from '../sdk/agent-tool.js';
import type { EvidenceRecorder } from '../evidence/recorder.js';

/** Ceiling on the stored excerpt. A whole 400KB reference manual is not evidence for one claim, and the hand-off is JSON. */
export const DOC_CAPTURE_LIMIT = 20_000;
/** How much of the excerpt is echoed back to the model. It already knows what it asked for; the id is the part it needs. */
const PREVIEW_LIMIT = 2_000;

export interface DocCaptureConfig {
  readonly recorder: EvidenceRecorder;
  /** The mounted repository root. Every capture must resolve inside it. */
  readonly repoRoot: string;
  /** Injectable for tests; defaults to reading the real filesystem. */
  readonly readFileImpl?: (path: string) => Promise<string>;
}

/**
 * Slices `content` to the requested inclusive 1-based line range, or returns
 * it whole when no range was asked for. Out-of-range endpoints are clamped
 * rather than rejected: a model that asks for lines 40-60 of a 12-line file
 * has still identified the file it means, and answering with an error would
 * cost the finding over an off-by-something in a citation.
 */
export function sliceLines(content: string, startLine?: number, endLine?: number): { text: string; from: number; to: number } {
  const lines = content.split('\n');
  if (startLine === undefined && endLine === undefined) {
    return { text: content, from: 1, to: lines.length };
  }
  const from = Math.max(1, Math.min(startLine ?? 1, lines.length));
  const to = Math.max(from, Math.min(endLine ?? lines.length, lines.length));
  return { text: lines.slice(from - 1, to).join('\n'), from, to };
}

/**
 * Resolves `candidate` inside `repoRoot`, or returns null if it escapes.
 *
 * The model chooses this path, and the tool runs with the runner's own
 * filesystem access — the same access that holds this platform's deployment
 * manifests and, in a pod, its mounted secrets. `../../` is the whole attack,
 * and an absolute path is the same attack written differently. Both are
 * refused here rather than filtered downstream, because a capture that
 * succeeded and was then rejected would already have read the bytes.
 */
export function resolveInsideRepo(repoRoot: string, candidate: string): string | null {
  if (candidate.trim() === '') return null;
  const root = resolve(repoRoot);
  const target = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return target;
}

/** Builds the `capture_doc` tool bound to one run's recorder and repository. */
export function createCaptureDocTool(config: DocCaptureConfig): AgentTool {
  const readFileImpl = config.readFileImpl ?? ((path: string) => readFile(path, 'utf8'));

  return {
    name: 'capture_doc',
    description:
      'Captures an excerpt of a documentation file from the repository under test as evidence, and returns an evidence_id. ' +
      'Cite that evidence_id in any finding this document supports — including a finding about what the document does NOT say, ' +
      'where the excerpt is the proof you looked in the right place. ' +
      'Paths are relative to the repository root; files outside it cannot be captured.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository-relative path, e.g. "README.md" or "docs/api/orders.md".' },
        start_line: { type: 'integer', description: 'First line to capture, 1-based and inclusive. Omit to capture from the start.' },
        end_line: { type: 'integer', description: 'Last line to capture, 1-based and inclusive. Omit to capture to the end.' },
        summary: { type: 'string', description: 'What this excerpt shows, in one line — it is the caption a reader sees beside the artifact.' },
      },
      required: ['path', 'summary'],
    },

    async run(input: Record<string, unknown>, _context: ToolContext): Promise<string> {
      const path = input.path;
      const summary = input.summary;
      if (typeof path !== 'string' || typeof summary !== 'string' || summary.trim() === '') {
        return 'capture_doc: "path" and a non-empty "summary" are both required. Nothing was captured.';
      }

      const resolved = resolveInsideRepo(config.repoRoot, path);
      if (resolved === null) {
        return `capture_doc: "${path}" is outside the repository under test. Only files inside it can be captured, and nothing was read.`;
      }

      let content: string;
      try {
        content = await readFileImpl(resolved);
      } catch (error) {
        // Deliberately not captured. A file that could not be read produced no
        // bytes, and storing the runner's own errno under `doc` would put a
        // platform failure in front of a reader as if it were the document.
        //
        // This is still a usable answer for the model: "docs/api/orders.md
        // does not exist" is often the finding, and the tool saying so is how
        // it learns that without guessing.
        return `capture_doc: "${path}" could not be read (${error instanceof Error ? error.message : String(error)}). Nothing was captured.`;
      }

      const sliced = sliceLines(content, typeof input.start_line === 'number' ? input.start_line : undefined, typeof input.end_line === 'number' ? input.end_line : undefined);
      const truncated = sliced.text.length > DOC_CAPTURE_LIMIT;
      const stored = truncated ? `${sliced.text.slice(0, DOC_CAPTURE_LIMIT)}\n\n[truncated at ${String(DOC_CAPTURE_LIMIT)} bytes]` : sliced.text;

      const captured = config.recorder.record({
        kind: 'doc',
        contentType: 'text/plain',
        summary,
        body: stored,
        // The same question `http-capture` and `cli-capture` answer with a URL
        // and an argv: what did the runner do to obtain this. The repo-relative
        // path and the line range are that, and neither is a path on the
        // runner's own disk.
        call: { path: `${path}:${String(sliced.from)}-${String(sliced.to)}` },
      });

      // Built from the *stored* body, not from what was read. `record`
      // redacts before it hashes, so `captured.body` is the redacted text and
      // `stored` is not — previewing `stored` would hand the model a
      // credential the artifact itself was careful not to keep, and put it in
      // the transcript on the way. The recorder's whole point is that the
      // bytes it kept are the bytes that exist.
      const redacted = captured.body;
      const preview = redacted.length > PREVIEW_LIMIT ? `${redacted.slice(0, PREVIEW_LIMIT)}\n[preview truncated]` : redacted;
      return [
        `captured ${path} lines ${String(sliced.from)}-${String(sliced.to)}`,
        `evidence_id: ${captured.evidence_id}`,
        'Cite this exact evidence_id in any finding this document supports.',
        '',
        preview,
      ].join('\n');
    },
  };
}
