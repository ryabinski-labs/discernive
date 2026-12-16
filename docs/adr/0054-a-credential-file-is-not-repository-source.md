# 0054 — A credential file is not repository source

Status: accepted

## Context

`runner/src/repo/blocked-paths.ts` held two rules, both about the same risk:
`.claude/**` and `CLAUDE.md` are agent-directed content, and a model that
reads them may obey them. That is hard invariant 4, and it is a complete
statement of what the file was for.

It was also, until now, a complete statement of what a `RepoSource` refuses.
Everything else in the working copy was readable, and #344 measured what that
meant. `LocalPathRepoSource.prepare()` copied the *directory* rather than the
repository, so a gitignored `.env` was copied into the working copy along with
everything else, and `readFile('.env')` returned it. On this repository that
file holds `GITHUB_PAT` and `DNSCOVE_API_TOKEN` — the first org-wide across
`ryabinski-labs`, both live.

PR #346 fixed the selection: when `sourcePath` is a git work-tree root, the
file list now comes from `git ls-files --cached --others --exclude-standard`,
so an ignored `.env` is never selected. That closes the case that produced the
measurement and leaves the general one open, because the fix works by asking
the checkout, and three real paths have no checkout to ask:

- `whole-directory` selection — a plain fixture directory, a *subdirectory* of
  a repository (`rev-parse --show-toplevel` answers with the enclosing repo, so
  the root check deliberately declines it), or a machine with no `git`.
- A credential file that is **committed**. `.gitignore` is a statement about
  what the developer chose to exclude, not about what is secret, and a
  committed `.env` or `*.pem` arrives intact through `shallow-clone` and
  `snapshot` as well.
- Any future `RepoSource`. The GitHub App (PRD M2/M5) is a new implementation
  of this interface, and nothing in the interface said this.

### Filtering a listing is not blocking a file

The obvious fix — add the names to `blocked-paths.ts` and let
`listRepoFiles`/`readRepoFile` refuse them — does not hold, and it is worth
being exact about why, because it looks like it does.

A `RepoSource` is the only way *phase code* reads the repository. It is not the
only thing in the run with a filesystem. The platform hands the model a `Bash`
tool on purpose, in the working copy, and `cat .env` never passes through
`readFile`. ADR 0053 is the same lesson from the other direction: an allowlist
that produced a genuinely clean `process.env` did nothing about
`/proc/<pid>/environ`, because the guarantee was being made in the wrong place.

A filtered listing over a file that is still on disk states that the platform
declines to name it. That is not the property anyone wants.

## Decision

**Two things, and the second is the load-bearing one.**

**1. `blocked-paths.ts` now carries a second class of rule.** Three named
rules, each stating its own reason:

| rule | matches |
|------|---------|
| `no-dotenv-values` | `.env`, `.env.<anything>`, `.envrc`, `*.env` |
| `no-private-key-material` | `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` |
| `no-credential-store` | `.npmrc`, `.netrc`, `_netrc`, `.pgpass`, `.git-credentials`, `.htpasswd`, `.secrets`, `secrets.json`/`.yml`/`.yaml`, `.aws/credentials` |

**2. `pruneBlockedPaths` removes every blocked path from the working copy**
during `prepare()`, before `makeTreeReadOnly` — a read-only directory will not
let its entries be unlinked. Every source calls it, so the guarantee is that
the file is *not there*, not that one API declines to name it. It is safe
precisely because every source prepares into a temp directory it created with
`createTempWorkDir`: `local-path` copies specifically so that `prepare()` never
touches the caller's original directory, and a test asserts that the source
directory still has its `.env` afterwards. Nothing here may ever be pointed at
a caller-supplied path.

This also closes the same hole for `.claude/` and `CLAUDE.md`, which were
filtered but present, and therefore `cat`-able, for as long as invariant 4 has
existed.

### What is deliberately not blocked

Three exclusions carry the weight of this being usable rather than merely safe:

- **`.env.example` and its siblings** (`.sample`, `.template`, `.dist`,
  `.defaults`, `.schema`). These are committed on purpose, hold placeholders,
  and are often the clearest statement a repository makes about its own
  configuration surface — `phases/comprehension.ts` asks for `.env.example` by
  name at digest tier 5. The *last* suffix decides, so `.env.local.example` is
  a placeholder and `.env.example.local` is not.
- **`*.pub`.** A public key is not a secret, and `id_rsa.pub` differs from
  `id_rsa` by exactly the thing that matters.
- **A bare `credentials` basename.** `.aws/credentials` matches as a path; a
  `src/credentials/` module does not. Hiding a whole source directory to catch
  one filename would blind a run to the surface it exists to assess — and an
  auth product is precisely the product most likely to have that directory.

The close call was `.envrc`. Its committed form is usually direnv directives
rather than values, so blocking it costs some signal; its secret-bearing form
is usually gitignored, so `git-tracked` selection already excludes it. It is
blocked anyway, because the asymmetry runs one way: a leaked token cannot be
un-leaked, and a missing `.envrc` costs a paragraph of comprehension.

### This is a backstop, not a secret scanner

The rules name files whose *entire purpose* is to carry a credential. They
cannot see a token pasted into `config/settings.py`, a key committed as
`deploy/prod-2024.txt`, or a password in a test fixture, and no list of names
ever will. That is the same guessing game `local-path.ts` declined when it took
its file list from git rather than from a denylist of directory names.

Nothing here licenses the claim that a working copy holds no secrets. The
load-bearing protections against that remain the checkout's own ignore rules
(#344) and `internal/redact` before anything is persisted (invariant 8). This
rule set is the third layer, and it is the only one of the three that works on
a directory nobody has configured.

## Consequences

A run against a repository with a committed `.env` now reports less than it
did, and says so: `RepoSource.blockedPaths` names every removal and the rule
that decided it, after `prepare()`. An exclusion that is not reported is the
absence-rendered-as-completeness this platform exists to find, so a caller that
ingests a working copy is expected to state what was withheld — the same
obligation `skippedSymlinks` and `excludedByIgnoreRules` already carry.

`listRepoFilesWithExclusions` returns the same information from a listing. After
a prune it comes back empty, which is the point: it is the defence-in-depth
check that the removal happened, and it is what the tests assert against.

A product whose configuration genuinely is its interface — a CLI that is
configured entirely through `.env`, say — will be assessed with less context
than a reader might assume from a file count. `blockedPaths` is how that reader
finds out. The alternative was reading the file, and this platform stores what
it sees.
