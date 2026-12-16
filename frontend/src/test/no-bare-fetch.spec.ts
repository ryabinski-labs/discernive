import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Regression guard for acceptance criteria 3 & 4 of the frontend scaffold task:
 *   - src/api/client.ts is the only module referencing fetch.
 *   - src/pages and src/components contain no bare fetch call.
 *
 * The task's completion probe (`! rg -q 'fetch\(' frontend/src/pages
 * frontend/src/components`) only runs externally and isn't wired into `npm
 * test`, so nothing in the committed suite would catch a regression if a
 * future change added a stray fetch() call to a page or component. This test
 * walks the real src/ tree on disk (not a fixture) and fails if `fetch(`
 * appears anywhere outside the one file allowed to use it.
 */

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED_FETCH_FILE = 'api/client.ts'
const FETCH_CALL = /\bfetch\s*\(/

function walk(dir: string): string[] {
  const entries = readdirSync(dir)
  const files: string[] = []

  for (const entry of entries) {
    const full = join(dir, entry)
    const stat = statSync(full)

    if (stat.isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist') continue
      files.push(...walk(full))
      continue
    }

    if (/\.(ts|vue)$/.test(entry)) files.push(full)
  }

  return files
}

describe('no bare fetch outside the API client', () => {
  const files = walk(SRC_DIR).map((absolute) => ({
    absolute,
    relativePath: relative(SRC_DIR, absolute).split('\\').join('/'),
  }))

  it('found source files to scan (sanity check that the walk is not vacuous)', () => {
    expect(files.length).toBeGreaterThan(0)
    expect(files.some((f) => f.relativePath === ALLOWED_FETCH_FILE)).toBe(true)
  })

  it('src/api/client.ts is the only file under src/ that calls fetch()', () => {
    const offenders = files
      .filter((f) => f.relativePath !== ALLOWED_FETCH_FILE)
      .filter((f) => !f.relativePath.endsWith('.spec.ts') && !f.relativePath.startsWith('test/'))
      .filter((f) => FETCH_CALL.test(readFileSync(f.absolute, 'utf-8')))
      .map((f) => f.relativePath)

    expect(offenders).toEqual([])
  })

  it('specifically, src/pages and src/components contain no bare fetch call', () => {
    const offenders = files
      .filter((f) => f.relativePath.startsWith('pages/') || f.relativePath.startsWith('components/'))
      .filter((f) => FETCH_CALL.test(readFileSync(f.absolute, 'utf-8')))
      .map((f) => f.relativePath)

    expect(offenders).toEqual([])
  })
})
