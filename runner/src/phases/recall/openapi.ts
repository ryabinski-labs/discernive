/**
 * `openapi` source (FR-1.8.2) — finds and parses `openapi.yaml`/`.yml`/
 * `.json` (and `swagger.*`) documents in the repository via `RepoSource`,
 * enumerating every `paths.<path>.<method>` operation. Uses the `yaml`
 * package (a JSON superset parser, so `.json` files parse identically
 * through the same code path).
 */
import { parse as parseYaml } from 'yaml';
import type { RepoSource } from '../../repo/types.js';
import { makeHttpItem } from './match.js';
import type { EnumeratedItem } from './types.js';

const OPENAPI_FILE_RE = /(^|\/)(openapi|swagger)\.(ya?ml|json)$/i;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'] as const;

interface OpenApiOperation {
  readonly operationId?: unknown;
  readonly summary?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses one OpenAPI document's text and enumerates its operations. Throws on unparseable content — the caller (`enumerateOpenApi`) catches per-file so one bad doc degrades that file only, not the whole source. */
export function extractOpenApiOperations(content: string, filePath: string): EnumeratedItem[] {
  const doc: unknown = parseYaml(content);
  if (!isRecord(doc) || !isRecord(doc['paths'])) {
    return [];
  }
  const items: EnumeratedItem[] = [];
  for (const [rawPath, pathItem] of Object.entries(doc['paths'])) {
    if (!isRecord(pathItem)) continue;
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!isRecord(operation)) continue;
      const op = operation as OpenApiOperation;
      const detail =
        typeof op.operationId === 'string' ? `operationId "${op.operationId}"` : typeof op.summary === 'string' ? `"${op.summary}"` : 'no operationId/summary';
      items.push(makeHttpItem('openapi', method, rawPath, `${filePath}: ${method.toUpperCase()} ${rawPath} (${detail})`));
    }
  }
  return items;
}

/**
 * Enumerates every OpenAPI/Swagger document under the repository. Never
 * throws: a file that fails to parse (invalid YAML/JSON, no `paths`) is
 * skipped rather than aborting the whole source, since a repo can carry
 * more than one spec file and one being malformed shouldn't hide the rest.
 */
export async function enumerateOpenApi(repoSource: RepoSource): Promise<EnumeratedItem[]> {
  const files = await repoSource.listFiles();
  const specFiles = files.filter((file) => OPENAPI_FILE_RE.test(file));
  const items: EnumeratedItem[] = [];
  for (const file of specFiles) {
    try {
      const content = await repoSource.readFile(file);
      items.push(...extractOpenApiOperations(content, file));
    } catch {
      // best-effort per-file — see doc comment above.
    }
  }
  return items;
}
