import { describe, expect, it } from 'vitest';
import {
  BLOCKED_PATH_RULES,
  CLAUDE_DIR_RULE,
  CLAUDE_MD_RULE,
  CREDENTIAL_STORE_RULE,
  DOTENV_RULE,
  findBlockingRule,
  isBlockedPath,
  normalizeRelPath,
  PRIVATE_KEY_RULE,
} from './blocked-paths.js';

describe('normalizeRelPath', () => {
  it('strips a leading "./"', () => {
    expect(normalizeRelPath('./README.md')).toBe('README.md');
  });

  it('strips a leading "/"', () => {
    expect(normalizeRelPath('/README.md')).toBe('README.md');
  });

  it('converts backslashes to forward slashes', () => {
    expect(normalizeRelPath('src\\nested\\CLAUDE.md')).toBe('src/nested/CLAUDE.md');
  });
});

describe('isBlockedPath / findBlockingRule', () => {
  it('blocks the root .claude directory and everything under it, naming CLAUDE_DIR_RULE', () => {
    expect(findBlockingRule('.claude')).toBe(CLAUDE_DIR_RULE);
    expect(findBlockingRule('.claude/settings.json')).toBe(CLAUDE_DIR_RULE);
    expect(findBlockingRule('.claude/agents/qa.md')).toBe(CLAUDE_DIR_RULE);
  });

  it('blocks a nested .claude directory', () => {
    expect(findBlockingRule('packages/app/.claude/settings.json')).toBe(CLAUDE_DIR_RULE);
  });

  it('blocks root and nested CLAUDE.md, naming CLAUDE_MD_RULE', () => {
    expect(findBlockingRule('CLAUDE.md')).toBe(CLAUDE_MD_RULE);
    expect(findBlockingRule('src/nested/CLAUDE.md')).toBe(CLAUDE_MD_RULE);
  });

  it('does not block an ordinary file whose name merely contains "claude"', () => {
    expect(findBlockingRule('src/claude-helpers.ts')).toBeUndefined();
    expect(findBlockingRule('docs/CLAUDE_MIGRATION_NOTES.md')).toBeUndefined();
    expect(isBlockedPath('src/claude-helpers.ts')).toBe(false);
  });

  it('does not block README.md or ordinary source files', () => {
    expect(isBlockedPath('README.md')).toBe(false);
    expect(isBlockedPath('src/index.ts')).toBe(false);
  });

  it('BLOCKED_PATH_RULES is exactly the five named rules, in order', () => {
    expect(BLOCKED_PATH_RULES).toEqual([CLAUDE_DIR_RULE, CLAUDE_MD_RULE, DOTENV_RULE, PRIVATE_KEY_RULE, CREDENTIAL_STORE_RULE]);
  });
});

/**
 * #344 measured the leak these rules exist to close: a gitignored `.env`
 * holding a live `GITHUB_PAT` was copied into a working copy, and
 * `readFile('.env')` returned it. The tests that matter most here are the
 * negative ones — a rule that blocks everything credential-shaped is easy and
 * useless, because it takes `.env.example` and `id_rsa.pub` with it.
 */
describe('credential-bearing files', () => {
  it('blocks a populated dotenv file at any depth, naming DOTENV_RULE', () => {
    expect(findBlockingRule('.env')).toBe(DOTENV_RULE);
    expect(findBlockingRule('.env.local')).toBe(DOTENV_RULE);
    expect(findBlockingRule('.env.production')).toBe(DOTENV_RULE);
    expect(findBlockingRule('.envrc')).toBe(DOTENV_RULE);
    expect(findBlockingRule('services/api/.env')).toBe(DOTENV_RULE);
    expect(findBlockingRule('config/production.env')).toBe(DOTENV_RULE);
  });

  it('does NOT block the documented placeholder dotenv forms', () => {
    // `phases/comprehension.ts` asks for `.env.example` by name at digest tier
    // 5. Blocking it would silently cost the digest its clearest statement of
    // the product's configuration surface.
    for (const placeholder of ['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.schema']) {
      expect(isBlockedPath(placeholder)).toBe(false);
      expect(isBlockedPath(`packages/web/${placeholder}`)).toBe(false);
    }
  });

  it('reads the last suffix, so .env.local.example is a placeholder and .env.example.local is not', () => {
    expect(isBlockedPath('.env.local.example')).toBe(false);
    expect(findBlockingRule('.env.example.local')).toBe(DOTENV_RULE);
  });

  it('blocks private key material, naming PRIVATE_KEY_RULE', () => {
    expect(findBlockingRule('certs/server.pem')).toBe(PRIVATE_KEY_RULE);
    expect(findBlockingRule('deploy/prod.key')).toBe(PRIVATE_KEY_RULE);
    expect(findBlockingRule('android/release.keystore')).toBe(PRIVATE_KEY_RULE);
    expect(findBlockingRule('android/app/upload.jks')).toBe(PRIVATE_KEY_RULE);
    expect(findBlockingRule('.ssh/id_rsa')).toBe(PRIVATE_KEY_RULE);
    expect(findBlockingRule('id_ed25519')).toBe(PRIVATE_KEY_RULE);
  });

  it('does NOT block a public key, or a source file whose name merely contains "key"', () => {
    expect(isBlockedPath('.ssh/id_rsa.pub')).toBe(false);
    expect(isBlockedPath('id_ed25519.pub')).toBe(false);
    expect(isBlockedPath('src/keyboard.ts')).toBe(false);
    expect(isBlockedPath('src/api-key-rotation.ts')).toBe(false);
    expect(isBlockedPath('docs/keys.md')).toBe(false);
  });

  it('blocks a credential store, naming CREDENTIAL_STORE_RULE', () => {
    expect(findBlockingRule('.npmrc')).toBe(CREDENTIAL_STORE_RULE);
    expect(findBlockingRule('.netrc')).toBe(CREDENTIAL_STORE_RULE);
    expect(findBlockingRule('.git-credentials')).toBe(CREDENTIAL_STORE_RULE);
    expect(findBlockingRule('k8s/secrets.yaml')).toBe(CREDENTIAL_STORE_RULE);
    expect(findBlockingRule('.aws/credentials')).toBe(CREDENTIAL_STORE_RULE);
  });

  it('does NOT block a source directory called credentials/', () => {
    // A bare `credentials` match would hide an auth product's own module —
    // exactly the surface a run is there to assess.
    expect(isBlockedPath('src/credentials')).toBe(false);
    expect(isBlockedPath('src/credentials/rotate.ts')).toBe(false);
    expect(isBlockedPath('.aws/config')).toBe(false);
  });

  it('every rule states its own reason, because the refusal message quotes it', () => {
    for (const rule of BLOCKED_PATH_RULES) {
      expect(rule.description.length).toBeGreaterThan(40);
    }
  });
});
