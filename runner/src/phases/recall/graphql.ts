/**
 * `graphql` source (FR-1.8.2) — finds `*.graphql`/`*.gql` schema files via
 * `RepoSource` and enumerates every field on the root `Query` and
 * `Mutation` types. Regex-based rather than a full GraphQL SDL parser:
 * good enough for a top-level field list, which is all recall needs (field
 * *arguments* aren't entry points on their own).
 */
import type { RepoSource } from '../../repo/types.js';
import { makeGraphqlItem } from './match.js';
import type { EnumeratedItem } from './types.js';

const GRAPHQL_FILE_RE = /\.(graphql|gql)$/i;

function extractTypeBody(content: string, typeName: 'Query' | 'Mutation'): string | null {
  const re = new RegExp(`type\\s+${typeName}\\s*\\{([^}]*)\\}`, 's');
  const match = re.exec(content);
  return match?.[1] ?? null;
}

const FIELD_LINE_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(\(|:)/;

function extractFieldNames(body: string): string[] {
  const names: string[] = [];
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const match = FIELD_LINE_RE.exec(line);
    if (match?.[1]) names.push(match[1]);
  }
  return names;
}

/** Parses one GraphQL schema document's text and enumerates its Query/Mutation fields. Throws on nothing — an absent `Query`/`Mutation` type simply yields no items for that operation kind. */
export function extractGraphqlOperations(content: string, filePath: string): EnumeratedItem[] {
  const items: EnumeratedItem[] = [];
  for (const opType of ['query', 'mutation'] as const) {
    const typeName = opType === 'query' ? 'Query' : 'Mutation';
    const body = extractTypeBody(content, typeName);
    if (!body) continue;
    for (const name of extractFieldNames(body)) {
      items.push(makeGraphqlItem('graphql', opType, name, `${filePath}: ${typeName}.${name}`));
    }
  }
  return items;
}

/** Enumerates every GraphQL schema document under the repository. Never throws — a file whose content doesn't parse into a recognizable `type Query {}` / `type Mutation {}` block simply contributes nothing. */
export async function enumerateGraphql(repoSource: RepoSource): Promise<EnumeratedItem[]> {
  const files = await repoSource.listFiles();
  const schemaFiles = files.filter((file) => GRAPHQL_FILE_RE.test(file));
  const items: EnumeratedItem[] = [];
  for (const file of schemaFiles) {
    try {
      const content = await repoSource.readFile(file);
      items.push(...extractGraphqlOperations(content, file));
    } catch {
      // best-effort per-file.
    }
  }
  return items;
}
