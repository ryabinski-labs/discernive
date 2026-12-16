/**
 * `npm run generate` (`make generate`) — regenerates TypeScript types from
 * the three canonical Appendix A/B/C JSON Schemas in `src/schemas/` using
 * json-schema-to-typescript, and writes the *identical* output to:
 *
 *   - runner/src/schemas/types.gen.ts
 *   - frontend/src/api/types.gen.ts
 *
 * Both apps import these generated interfaces instead of hand-typing wire
 * shapes (docs/CONVENTIONS.md: "wire and stored JSON is snake_case ...
 * TypeScript interfaces are generated from the same JSON Schemas, never
 * hand-typed"). Hand-editing either output file is forbidden — see the
 * header this script writes into each one. Re-running this script against
 * an unchanged schema directory must be a no-op (`git diff --exit-code`
 * clean).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

interface SchemaSpec {
  readonly file: string;
  readonly typeName: string;
}

// capability map -> dimension result -> finding -> hand-off, mirroring the directory listing.
const SCHEMAS: readonly SchemaSpec[] = [
  { file: 'capability_map.schema.json', typeName: 'CapabilityMap' },
  { file: 'dimension_result.schema.json', typeName: 'DimensionResult' },
  { file: 'finding.schema.json', typeName: 'Finding' },
  { file: 'handoff.schema.json', typeName: 'HandoffResult' },
];

const SCHEMAS_DIR = fileURLToPath(new URL('../src/schemas', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

const OUTPUT_TARGETS = [
  join(REPO_ROOT, 'runner/src/schemas/types.gen.ts'),
  join(REPO_ROOT, 'frontend/src/api/types.gen.ts'),
];

function buildHeader(): string {
  const sourceFiles = SCHEMAS.map((s) => `runner/src/schemas/${s.file}`).join(', ');
  return [
    '/**',
    ' * generated from runner/src/schemas — do not edit.',
    ' *',
    ` * Source schemas: ${sourceFiles}`,
    ' *',
    ' * Regenerate with `make generate` (json-schema-to-typescript). This file',
    ' * is consumed identically by runner/ and frontend/ — see',
    ' * docs/CONVENTIONS.md ("TypeScript interfaces are generated from the',
    ' * same JSON Schemas, never hand-typed"). Hand-editing this file is',
    ' * forbidden: changes belong in the JSON Schema listed above.',
    ' */',
    '/* eslint-disable */',
    '',
  ].join('\n');
}

async function compileOne(spec: SchemaSpec): Promise<string> {
  const raw = await readFile(join(SCHEMAS_DIR, spec.file), 'utf8');
  const schema = JSON.parse(raw) as Record<string, unknown>;

  const ts = await compile(schema, spec.typeName, {
    cwd: SCHEMAS_DIR,
    bannerComment: '',
    additionalProperties: false,
    style: { singleQuote: true },
    unknownAny: false,
  });

  return ts.trim();
}

async function main(): Promise<void> {
  const sections = await Promise.all(SCHEMAS.map(compileOne));
  const body = sections.join('\n\n');
  const output = `${buildHeader()}${body}\n`;

  for (const target of OUTPUT_TARGETS) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, output, 'utf8');
    console.log(`wrote ${target}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
