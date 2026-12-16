import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface PackageJson {
  readonly version?: string;
}

/**
 * Reads the runner's own version out of `package.json` at runtime, so
 * `dist/index.js` and `tsx src/index.ts` both report the same value without
 * a build-time codegen step. Falls back to "0.0.0-unknown" rather than
 * throwing — `--version` should never be the thing that crashes the CLI.
 */
export function readRunnerVersion(): string {
  try {
    const packageJsonUrl = new URL('../../package.json', import.meta.url);
    const raw = readFileSync(fileURLToPath(packageJsonUrl), 'utf8');
    const pkg = JSON.parse(raw) as PackageJson;
    return pkg.version ?? '0.0.0-unknown';
  } catch {
    return '0.0.0-unknown';
  }
}
