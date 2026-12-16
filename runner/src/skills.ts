/**
 * Loads the vendored, pinned skill bundle from skills/ at the repository
 * root and verifies it against skills/bundle.json before any caller can read
 * a skill file. This module never reads ~/.claude/skills or any path
 * outside skills/ — see docs/CONVENTIONS.md hard invariant 5 and PRD §8.3
 * ("Skill versioning"). It is the TypeScript twin of
 * backend/internal/skills; both loaders verify the same bundle.json the
 * same way.
 *
 * bundle.json records a semver bundle_version plus, per skill, its own
 * version, its original ~/.claude/skills source path, and a files[] list of
 * {path, sha256} pairs relative to the skill's directory. loadBundle
 * verifies that every listed file exists on disk with the recorded hash,
 * and that no extra (unlisted) file exists under a vendored skill
 * directory — either mismatch means the bundle was hand-edited out of band
 * with bundle.json and must fail closed rather than silently re-score every
 * customer (PRD risk R8).
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Thrown when a caller asks for a skill or skill file absent from bundle.json. */
export class SkillNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillNotFoundError';
  }
}

/** Thrown when bundle.json itself is malformed or fails hash verification. */
export class SkillBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillBundleError';
  }
}

/** One vendored file's manifest entry: path relative to the skill's own directory. */
export interface SkillManifestFile {
  readonly path: string;
  readonly sha256: string;
}

/** One vendored skill's manifest entry. */
export interface SkillManifestEntry {
  readonly name: string;
  readonly version: string;
  readonly source_path: string;
  readonly files: readonly SkillManifestFile[];
}

interface Manifest {
  readonly bundle_version: string;
  readonly captured_at: string;
  readonly skills: readonly SkillManifestEntry[];
}

/** Default location of skills/ — the repo root, two levels up from this file. */
const DEFAULT_SKILLS_DIR = fileURLToPath(new URL('../../skills', import.meta.url));

/**
 * A verified, loaded skill bundle. Every file referenced by bundle.json has
 * already been read and hash-checked by the time loadBundle resolves one —
 * skillFile never touches disk again.
 */
export class SkillBundle {
  readonly version: string;
  private readonly skillsByName: ReadonlyMap<string, SkillManifestEntry>;
  private readonly content: ReadonlyMap<string, string>;

  constructor(version: string, skillsByName: ReadonlyMap<string, SkillManifestEntry>, content: ReadonlyMap<string, string>) {
    this.version = version;
    this.skillsByName = skillsByName;
    this.content = content;
  }

  /** Returns the manifest entry for name, or throws SkillNotFoundError. */
  skill(name: string): SkillManifestEntry {
    const entry = this.skillsByName.get(name);
    if (!entry) {
      throw new SkillNotFoundError(`skill "${name}" is not present in bundle.json`);
    }
    return entry;
  }

  /**
   * Returns the verified contents of path within skill, or throws
   * SkillNotFoundError if either the skill or the file is absent from
   * bundle.json.
   */
  skillFile(skill: string, path: string): string {
    if (!this.skillsByName.has(skill)) {
      throw new SkillNotFoundError(`skill "${skill}" is not present in bundle.json`);
    }
    const data = this.content.get(`${skill}/${path}`);
    if (data === undefined) {
      throw new SkillNotFoundError(`skill "${skill}" file "${path}" is not present in bundle.json`);
    }
    return data;
  }
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

/** Recursively lists every regular file under dir, relative to dir, POSIX-separated. */
async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await listFilesRecursive(full);
      results.push(...nested.map((p) => join(entry.name, p)));
    } else if (entry.isFile()) {
      results.push(entry.name);
    }
  }
  return results.map((p) => p.split(sep).join('/'));
}

/**
 * Reads skills/bundle.json under skillsDir (defaults to the repository
 * root's skills/), verifies every listed file's sha256 against disk, and
 * verifies that no unlisted file exists under any vendored skill directory.
 * Never reads ~/.claude/skills or anything outside skillsDir.
 */
export async function loadBundle(skillsDir: string = DEFAULT_SKILLS_DIR): Promise<SkillBundle> {
  const manifestPath = join(skillsDir, 'bundle.json');
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (error) {
    throw new SkillBundleError(`reading ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let manifest: Manifest;
  try {
    manifest = JSON.parse(raw) as Manifest;
  } catch (error) {
    throw new SkillBundleError(`parsing ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!manifest.bundle_version) {
    throw new SkillBundleError(`${manifestPath}: bundle_version is required`);
  }

  const skillsByName = new Map<string, SkillManifestEntry>();
  const content = new Map<string, string>();

  for (const s of manifest.skills ?? []) {
    if (!s.name) {
      throw new SkillBundleError(`${manifestPath}: a skill entry is missing name`);
    }
    const skillDir = join(skillsDir, s.name);

    const listed = new Set<string>();
    for (const f of s.files) {
      listed.add(f.path);

      const fullPath = join(skillDir, ...f.path.split('/'));
      let data: string;
      try {
        data = await readFile(fullPath, 'utf8');
      } catch (error) {
        throw new SkillBundleError(
          `skill "${s.name}": listed file "${f.path}" is missing on disk: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const gotHex = sha256Hex(data);
      if (gotHex !== f.sha256) {
        throw new SkillBundleError(
          `skill "${s.name}" file "${f.path}": sha256 mismatch: bundle.json says ${f.sha256}, disk has ${gotHex}`,
        );
      }

      content.set(`${s.name}/${f.path}`, data);
    }

    const onDisk = await listFilesRecursive(skillDir);
    for (const rel of onDisk) {
      if (!listed.has(rel)) {
        throw new SkillBundleError(`skill "${s.name}": file "${rel}" exists on disk but is not listed in bundle.json`);
      }
    }

    skillsByName.set(s.name, s);
  }

  return new SkillBundle(manifest.bundle_version, skillsByName, content);
}
