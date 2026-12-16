/**
 * `route_table` source (FR-1.8.1) — static route-table introspection over
 * the repository's own source, read only through `RepoSource`. Two
 * frameworks: Go `net/http`/`chi` handler registration, and Vue Router
 * route arrays. Never executes anything — this is a text scan, so a
 * malformed/unusual file just yields fewer matches, never an error.
 */
import type { RepoSource } from '../../repo/types.js';
import { makeHttpItem } from './match.js';
import type { EnumeratedItem } from './types.js';

const GO_FILE_RE = /\.go$/;
// A route registered inside a test file is not a product entry point: it is
// scaffolding for an assertion, reachable only from the test binary, and
// nothing a user can call. Counting one costs exactly what a phantom route
// costs (see the leading-slash anchor in extractGoRoutes below) — every
// enumerated item the Capability Map does not match is a recall miss, so a
// test fixture pushes recall down and makes a complete map look deficient.
//
// Reported by Example against run e315b7bb: `/slow`, registered inside
// server/internal/httpx/httpx_test.go, was listed as a missed product entry
// point and counted against the recall figure used to argue their map was
// incomplete.
//
// Go's own convention is the whole test: `_test.go` is compiled only into
// the test binary, so the exclusion is exact rather than heuristic. The
// JS/TS side covers the equivalent conventions — `*.test.ts`, `*.spec.js`,
// and anything under a `__tests__/` directory.
const TEST_FILE_RE = /(?:_test\.go|\.(?:test|spec)\.(?:ts|tsx|js|jsx))$|(?:^|\/)__tests__\//;
// Matches a `router/`-or-`routes/`-directory file, or a bare `router.ts`/`routes.js` filename — e.g. `src/router/index.ts`, `src/routes.ts`.
const VUE_ROUTER_FILE_RE = /(^|\/)(router|routes)(\/[^/]+\.(ts|js)|\.(ts|js))$/i;

const HTTP_METHODS = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options'] as const;

function joinPaths(prefix: string, path: string): string {
  if (!prefix) return path || '/';
  if (!path || path === '/') return prefix;
  const left = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const right = path.startsWith('/') ? path : `/${path}`;
  return `${left}${right}`;
}

/**
 * Line-oriented scan of one Go file: tracks a stack of chi `.Route("prefix",
 * func(r chi.Router) { ... })` group prefixes via a brace-depth counter (gofmt
 * assumption: one statement per line, which is true of any `gofmt`'d repo),
 * and records every `r.Get/Post/.../.Route` chi call plus every
 * `mux.HandleFunc`/`http.HandleFunc`/`mux.Handle` net/http registration,
 * including Go 1.22's `"METHOD /path"` pattern strings.
 */
export function extractGoRoutes(content: string, filePath: string): EnumeratedItem[] {
  const items: EnumeratedItem[] = [];
  const stack: { prefix: string; popAtDepth: number }[] = [];
  let depth = 0;

  // The path literal must start with "/". Without that anchor this matches
  // *any* `.Get("...")` call in Go source, and the standard library is full
  // of them: `r.URL.Query().Get("page")`, `r.Header.Get("X-API-Key")`. Each
  // one became a fabricated route — a real graded run against
  // samples/target-api invented five (`GET /page`, `GET /page_size`,
  // `GET /date`, `GET /x-api-key`, `GET /idempotency-key`) out of two query
  // reads, one header read, and a comment.
  //
  // These are not a cosmetic wart in a list. Every enumerated item the
  // Capability Map does not match counts as a recall miss, so each phantom
  // pushes recall down and the map looks worse the more ordinary the code
  // under test is. That run scored 75% against an 80% floor and was stamped
  // low_confidence_map: true — on a map that had in fact missed nothing. A
  // chi registration is always written with a leading slash, so requiring it
  // costs no real route.
  const chiCallRe = new RegExp(`\\.(${HTTP_METHODS.join('|')})\\(\\s*"(/[^"]*)"`);
  const groupRe = /\.Route\(\s*"([^"]*)"\s*,\s*func\(/;
  const handleFuncMethodPathRe = /\.(?:HandleFunc|Handle)\(\s*"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+([^"]*)"/;
  const handleFuncRe = /\b(?:mux|router|http)\.(?:HandleFunc|Handle)\(\s*"([^"]*)"/;

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    // A commented-out or merely *described* registration is not a route. One
    // of the five phantoms above came from the line
    // `// r.Header.Get("Idempotency-Key") is intentionally never read`, i.e.
    // from prose about code that does not exist. Skipping the line also keeps
    // braces inside comments out of the depth count below, which is correct
    // for the same reason: they are not code.
    if (/^\s*\/\//.test(line)) continue;
    // Each frame's `prefix` is already the full cumulative path from the
    // root (built via joinPaths at push time below) — the current prefix
    // is simply the innermost (top) frame's, never a join of every frame
    // (that would concatenate the same cumulative path into itself).
    const currentPrefix = stack.length > 0 ? (stack[stack.length - 1] as { prefix: string }).prefix : '';
    const evidence = `${filePath}:${i + 1}`;

    const methodPathMatch = handleFuncMethodPathRe.exec(line);
    const chiMatch = chiCallRe.exec(line);
    const plainHandleMatch = !methodPathMatch ? handleFuncRe.exec(line) : null;

    if (methodPathMatch?.[1] !== undefined && methodPathMatch[2] !== undefined) {
      items.push(makeHttpItem('route_table', methodPathMatch[1], joinPaths(currentPrefix, methodPathMatch[2]), evidence));
    } else if (chiMatch?.[1] !== undefined && chiMatch[2] !== undefined) {
      items.push(makeHttpItem('route_table', chiMatch[1], joinPaths(currentPrefix, chiMatch[2]), evidence));
    } else if (plainHandleMatch?.[1] !== undefined) {
      items.push(makeHttpItem('route_table', undefined, joinPaths(currentPrefix, plainHandleMatch[1]), evidence));
    }

    const groupMatch = groupRe.exec(line);
    // Brace-depth counting must ignore braces inside string literals —
    // chi path params are commonly written `"/{id}"`, which would
    // otherwise look like an extra open+close pair and corrupt the depth
    // count (this was a real bug: a nested `r.Route("/{id}", func(...) {`
    // line has TWO '{' and ONE '}' once you count the literal's own
    // braces, throwing off every frame below it).
    const codeOnly = line.replace(/"[^"]*"/g, '""');
    const opens = (codeOnly.match(/\{/g) ?? []).length;
    const closes = (codeOnly.match(/\}/g) ?? []).length;
    if (groupMatch?.[1] !== undefined) {
      depth += Math.max(opens, 1);
      stack.push({ prefix: joinPaths(currentPrefix, groupMatch[1]), popAtDepth: depth });
      depth -= closes;
    } else {
      depth += opens - closes;
    }
    while (stack.length > 0 && depth < (stack[stack.length - 1] as { popAtDepth: number }).popAtDepth) {
      stack.pop();
    }
  }
  return items;
}

/**
 * Regex scan of one Vue Router source file for `path: '...'` entries inside
 * a route-array literal. Deliberately loose (no real JS/TS parsing) —
 * matches any `path:` key with a string literal value anywhere in a file
 * that looks like a router module, which is enough to enumerate route
 * definitions without a full AST.
 */
export function extractVueRoutes(content: string, filePath: string): EnumeratedItem[] {
  const items: EnumeratedItem[] = [];
  const pathRe = /path\s*:\s*['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = pathRe.exec(content)) !== null) {
    const rawPath = match[1];
    if (rawPath === undefined) continue;
    const upToMatch = content.slice(0, match.index);
    const line = upToMatch.split('\n').length;
    items.push(makeHttpItem('route_table', undefined, rawPath, `${filePath}:${line}`));
  }
  return items;
}

/**
 * Enumerates route-table entries across the whole repository. Never throws
 * — a `repoSource.readFile` failure for one candidate file is swallowed and
 * that file simply contributes nothing, since a single unreadable file
 * (permissions, encoding) shouldn't take down the whole source; the phase
 * orchestrator (`index.ts`) is what records a *source-level* degradation
 * if `listFiles()` itself fails.
 */
export async function enumerateRouteTable(repoSource: RepoSource): Promise<EnumeratedItem[]> {
  const files = await repoSource.listFiles();
  const items: EnumeratedItem[] = [];
  for (const file of files) {
    if (TEST_FILE_RE.test(file)) continue;
    if (GO_FILE_RE.test(file)) {
      try {
        const content = await repoSource.readFile(file);
        items.push(...extractGoRoutes(content, file));
      } catch {
        // best-effort per-file; see doc comment above.
      }
    } else if (VUE_ROUTER_FILE_RE.test(file)) {
      try {
        const content = await repoSource.readFile(file);
        if (content.includes('createRouter(') || content.includes('routes')) {
          items.push(...extractVueRoutes(content, file));
        }
      } catch {
        // best-effort per-file; see doc comment above.
      }
    }
  }
  return items;
}
