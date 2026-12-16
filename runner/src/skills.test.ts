import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadBundle, SkillBundleError, SkillNotFoundError } from './skills.js';

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

describe('loadBundle against the real committed bundle', () => {
  it('verifies skills/bundle.json and exposes the bundle version', async () => {
    const bundle = await loadBundle();
    expect(bundle.version).toBeTruthy();

    const pm = bundle.skill('product-manager');
    expect(pm.name).toBe('product-manager');
    expect(pm.files.length).toBeGreaterThan(0);

    const qa = bundle.skill('qa-agent');
    expect(qa.name).toBe('qa-agent');

    const skillMd = bundle.skillFile('product-manager', 'SKILL.md');
    expect(skillMd).toContain('Product Manager');

    const rubric = bundle.skillFile('qa-agent', 'references/triage-rubric.md');
    expect(rubric).toContain('Triage Rubric');
  });

  it('throws SkillNotFoundError for a skill absent from bundle.json', async () => {
    const bundle = await loadBundle();
    expect(() => bundle.skill('does-not-exist')).toThrow(SkillNotFoundError);
  });

  it('throws SkillNotFoundError for a skill file absent from bundle.json', async () => {
    const bundle = await loadBundle();
    expect(() => bundle.skillFile('does-not-exist', 'SKILL.md')).toThrow(SkillNotFoundError);
    expect(() => bundle.skillFile('qa-agent', 'does/not/exist.md')).toThrow(SkillNotFoundError);
  });
});

describe('loadBundle failure modes against a scratch bundle', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'skills-bundle-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeScratchSkill(content = 'hello world\n') {
    const skillDir = join(dir, 'sample-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), content, 'utf8');

    const manifest = {
      bundle_version: '0.1.0',
      captured_at: '2026-08-05',
      skills: [
        {
          name: 'sample-skill',
          version: '1.0.0',
          source_path: '~/.claude/skills/sample-skill',
          files: [{ path: 'SKILL.md', sha256: sha256Hex('hello world\n') }],
        },
      ],
    };
    await writeFile(join(dir, 'bundle.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }

  it('succeeds on a consistent scratch bundle', async () => {
    await writeScratchSkill();
    const bundle = await loadBundle(dir);
    expect(bundle.version).toBe('0.1.0');
    expect(bundle.skillFile('sample-skill', 'SKILL.md')).toBe('hello world\n');
  });

  it('fails on a sha256 mismatch', async () => {
    await writeScratchSkill();
    await writeFile(join(dir, 'sample-skill', 'SKILL.md'), 'tampered content\n', 'utf8');

    await expect(loadBundle(dir)).rejects.toThrow(SkillBundleError);
    await expect(loadBundle(dir)).rejects.toThrow(/sha256 mismatch/);
  });

  it('fails when a listed file is missing on disk', async () => {
    await writeScratchSkill();
    await rm(join(dir, 'sample-skill', 'SKILL.md'));

    await expect(loadBundle(dir)).rejects.toThrow(/missing on disk/);
  });

  it('fails when an unlisted file is present on disk', async () => {
    await writeScratchSkill();
    await mkdir(join(dir, 'sample-skill', 'references'), { recursive: true });
    await writeFile(join(dir, 'sample-skill', 'references', 'extra.md'), 'surprise\n', 'utf8');

    await expect(loadBundle(dir)).rejects.toThrow(/not listed in bundle\.json/);
  });

  it('fails when bundle_version is missing', async () => {
    await mkdir(join(dir, 'sample-skill'), { recursive: true });
    await writeFile(join(dir, 'sample-skill', 'SKILL.md'), 'hello world\n', 'utf8');
    const manifest = {
      skills: [
        {
          name: 'sample-skill',
          version: '1.0.0',
          source_path: '~/.claude/skills/sample-skill',
          files: [{ path: 'SKILL.md', sha256: sha256Hex('hello world\n') }],
        },
      ],
    };
    await writeFile(join(dir, 'bundle.json'), JSON.stringify(manifest, null, 2), 'utf8');

    await expect(loadBundle(dir)).rejects.toThrow(/bundle_version is required/);
  });
});
