/**
 * Provider-neutral tool interface.
 *
 * Lives above both runtimes so `RunnerQueryConfig` can carry per-run tools
 * (the target-facing `http_request` and browser tools, which only exist
 * once a target has been provisioned) without `sdk/client.ts` depending on
 * either provider's module. The Claude path expresses the same tools as
 * in-process MCP servers via `RunnerQueryConfig.mcpServers`; the Gemini
 * path consumes these directly.
 */

import type { Sandbox } from '../sandbox/types.js';

/** Execution context handed to every tool call. */
export interface ToolContext {
  /** Working directory for relative paths — the mounted repository under test. */
  readonly cwd: string;
  /** Hard ceiling on how long one shell command may run, in milliseconds. */
  readonly bashTimeoutMs: number;
  /** Truncation ceiling applied to every tool's output, in characters. */
  readonly maxOutputChars: number;
  /**
   * The session's base child environment — `RunnerQueryConfig.env`, which is
   * the run's injected tenant credentials (PRD FR-2.1). Stated rather than
   * inherited: `sandbox/child-env.ts` builds every child's environment from
   * an allowlist, so a tool that needs the target's test account has to be
   * given it here. The platform's own secrets are never in it.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The run's sandbox — every execution of repository-supplied code goes
   * through it (ADR 0038). Absent means `LocalProcessSandbox`, which isolates
   * nothing and is what every call site did before the seam existed.
   */
  readonly sandbox?: Sandbox;
}

/**
 * An image a tool hands back to the model alongside its text.
 *
 * This exists because for two years the visual dimension was scored by a model
 * that had never seen a rendering. Every tool in this runtime returned a
 * string, so `browser_screenshot` captured a PNG, stored it, and told the
 * model an evidence id — and `scoring/weights.go` anchors a dimension with no
 * findings at 5. A model asked to grade a page it cannot see does not report
 * that it cannot see it; it reports that the page is fine. Every visual score
 * this platform ever published came out that way.
 *
 * The bytes here are the same bytes that went to the evidence store, after the
 * same secret masking, and that identity is load-bearing: an image the model
 * judged that differs from the image a reader can open is a finding nobody can
 * check.
 */
export interface ToolImage {
  /** An image type the provider accepts — `image/png` for everything this runner captures. */
  readonly mimeType: string;
  /** Base64-encoded bytes, unprefixed. */
  readonly data: string;
  /** One line naming what the image shows, mirrored into the evidence caption. */
  readonly caption?: string;
}

/**
 * What a tool hands back. A bare string is the common case and stays legal —
 * most tools have nothing but text to give.
 */
export interface ToolResult {
  /** The text the model sees. */
  readonly text: string;
  /**
   * Images to place in the model's context beside that text. Providers that
   * cannot carry them drop them and keep the text, so a tool may attach one
   * without knowing which runtime it is running under.
   */
  readonly images?: readonly ToolImage[];
}

/** A tool the runtime can dispatch: a declaration the model sees plus its implementation. */
export interface AgentTool {
  readonly name: string;
  readonly description: string;
  /** OpenAPI-subset JSON Schema — the shape a provider's function declaration expects. */
  readonly parameters: Record<string, unknown>;
  /**
   * Executes the call. Returns the text the model sees, or a `ToolResult`
   * carrying that text plus images; throwing is caught by the dispatcher and
   * returned as an error result.
   */
  run(input: Record<string, unknown>, context: ToolContext): Promise<string | ToolResult>;
}

/** Normalises either return shape to a `ToolResult`, so dispatchers handle one. */
export function asToolResult(value: string | ToolResult): ToolResult {
  return typeof value === 'string' ? { text: value } : value;
}
