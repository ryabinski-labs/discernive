/**
 * The blocked-path rules every `RepoSource` file-listing and read helper
 * must apply. Two different reasons live here, and they are worth keeping
 * apart because they fail differently.
 *
 * **Agent-directed content** — `.claude/**`, `CLAUDE.md` — is untrusted
 * input inside the customer repository under test, per docs/PRD.md ("the
 * repo's `.claude/` directory, `CLAUDE.md`, and any agent-directed files in
 * it are ignored") and docs/CONVENTIONS.md hard invariant 4. The risk is that
 * the file is read *as instructions*.
 *
 * **Credential-bearing files** — a populated `.env`, private key material, a
 * credential store — are blocked for the opposite reason. Not that the model
 * would obey them, but that it would repeat them: a `RepoSource` hands file
 * contents to a model, into a transcript, and into evidence. #344 measured the
 * concrete case on this repository — a gitignored `.env` holding a live
 * `GITHUB_PAT` was copied into the working copy, and `readFile('.env')`
 * returned it. See docs/adr/0054-a-credential-file-is-not-repository-source.md.
 *
 * This is the single place both rules live — every `RepoSource`
 * implementation calls `findBlockingRule`/`isBlockedPath` rather than
 * re-deriving the exclusion itself.
 */

/** One named exclusion rule. `name` is a stable identifier a `BlockedPathError` can cite. */
export interface BlockedPathRule {
  readonly name: string;
  readonly description: string;
  test(normalizedRelPath: string): boolean;
}

/** POSIX-separated, no leading `./`, no leading `/` — the canonical form every rule matches against. */
export function normalizeRelPath(relPath: string): string {
  return relPath.split('\\').join('/').replace(/^\/+/, '').replace(/^(\.\/)+/, '');
}

/** Last path segment of an already-normalized path. Every credential rule matches on the name, not the directory. */
function basename(normalizedRelPath: string): string {
  const lastSlash = normalizedRelPath.lastIndexOf('/');
  return lastSlash === -1 ? normalizedRelPath : normalizedRelPath.slice(lastSlash + 1);
}

export const CLAUDE_DIR_RULE: BlockedPathRule = {
  name: 'no-dot-claude-dir',
  description:
    'The repository .claude/ directory (at any depth) is never listed or read — it is a prompt-injection vector, not a config source.',
  test(normalizedRelPath) {
    return normalizedRelPath === '.claude' || normalizedRelPath.startsWith('.claude/') || normalizedRelPath.includes('/.claude/') || normalizedRelPath.endsWith('/.claude');
  },
};

export const CLAUDE_MD_RULE: BlockedPathRule = {
  name: 'no-claude-md',
  description: 'CLAUDE.md (at any depth) is never listed or read — same reason as .claude/: agent-directed content is untrusted input.',
  test(normalizedRelPath) {
    return normalizedRelPath === 'CLAUDE.md' || normalizedRelPath.endsWith('/CLAUDE.md');
  },
};

/**
 * Suffixes that mark a dotenv file as the *documented* form rather than the
 * populated one. These are committed on purpose, hold placeholders, and are
 * often the single clearest statement a repository makes about its own
 * configuration surface — `phases/comprehension.ts` asks for `.env.example`
 * by name at digest tier 5. Blocking them would cost real comprehension
 * signal to protect nothing.
 */
const DOTENV_PLACEHOLDER_SUFFIXES = new Set(['example', 'sample', 'template', 'dist', 'defaults', 'schema']);

export const DOTENV_RULE: BlockedPathRule = {
  name: 'no-dotenv-values',
  description:
    'A populated dotenv file (.env, .env.local, .env.production, .envrc, api.env) is never listed or read — its whole purpose is to hold values that must not leave the machine. The documented placeholder forms (.env.example, .env.sample, .env.template, .env.dist, .env.defaults, .env.schema) are deliberately not blocked.',
  test(normalizedRelPath) {
    const name = basename(normalizedRelPath);
    if (name === '.envrc' || name.endsWith('.env')) {
      return true;
    }
    if (!name.startsWith('.env.')) {
      return false;
    }
    // The *last* suffix decides, so `.env.local.example` is a placeholder and
    // `.env.example.local` is not.
    return !DOTENV_PLACEHOLDER_SUFFIXES.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
  },
};

const PRIVATE_KEY_EXTENSIONS = new Set(['pem', 'key', 'p12', 'pfx', 'jks', 'keystore']);
const PRIVATE_KEY_NAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);

export const PRIVATE_KEY_RULE: BlockedPathRule = {
  name: 'no-private-key-material',
  description:
    'Key material (*.pem, *.key, *.p12, *.pfx, *.jks, *.keystore, and id_rsa/id_dsa/id_ecdsa/id_ed25519) is never listed or read. The matching *.pub files are not blocked, because a public key is not a secret.',
  test(normalizedRelPath) {
    const name = basename(normalizedRelPath).toLowerCase();
    if (PRIVATE_KEY_NAMES.has(name)) {
      return true;
    }
    const lastDot = name.lastIndexOf('.');
    return lastDot > 0 && PRIVATE_KEY_EXTENSIONS.has(name.slice(lastDot + 1));
  },
};

const CREDENTIAL_STORE_NAMES = new Set([
  '.npmrc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.git-credentials',
  '.htpasswd',
  '.secrets',
  'secrets.json',
  'secrets.yml',
  'secrets.yaml',
]);

export const CREDENTIAL_STORE_RULE: BlockedPathRule = {
  name: 'no-credential-store',
  description:
    'A file whose format is a credential store (.npmrc, .netrc, _netrc, .pgpass, .git-credentials, .htpasswd, .secrets, secrets.json/yml/yaml, .aws/credentials) is never listed or read.',
  test(normalizedRelPath) {
    if (normalizedRelPath === '.aws/credentials' || normalizedRelPath.endsWith('/.aws/credentials')) {
      return true;
    }
    // Deliberately not a bare `credentials` match: a repository under test may
    // legitimately have a `credentials/` module, and hiding a whole source
    // directory to catch one filename is the wrong trade.
    return CREDENTIAL_STORE_NAMES.has(basename(normalizedRelPath).toLowerCase());
  },
};

/**
 * Applied in order; the first match wins and is what `BlockedPathError` names.
 *
 * The three credential rules are a **backstop, not a secret scanner**. They
 * name files whose entire purpose is to carry a credential. They cannot see a
 * token pasted into `config/settings.py`, a key committed as
 * `deploy/prod-2024.txt`, or a password in a test fixture, and no list of
 * names ever will — that is the same guessing game `local-path.ts` declined
 * when it took the file list from git instead of from a denylist. Nothing
 * here licenses the claim that a working copy holds no secrets. The
 * load-bearing protections against that remain the checkout's own ignore
 * rules (#344) and `internal/redact` before anything is persisted (hard
 * invariant 8).
 */
export const BLOCKED_PATH_RULES: readonly BlockedPathRule[] = [CLAUDE_DIR_RULE, CLAUDE_MD_RULE, DOTENV_RULE, PRIVATE_KEY_RULE, CREDENTIAL_STORE_RULE];

/** Returns the rule that blocks `relPath`, or `undefined` if it is not blocked. */
export function findBlockingRule(relPath: string): BlockedPathRule | undefined {
  const normalized = normalizeRelPath(relPath);
  return BLOCKED_PATH_RULES.find((rule) => rule.test(normalized));
}

export function isBlockedPath(relPath: string): boolean {
  return findBlockingRule(relPath) !== undefined;
}
