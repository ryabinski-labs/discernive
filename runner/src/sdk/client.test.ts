import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Query, SDKMessage } from './protocol.js';
import type { AuditLogEntry, RunnerQueryConfig } from './client.js';
import {
  AuditLog,
  buildDisallowedTools,
  createSdkClientFrom,
  detectMutatingHttpCommand,
  evaluateToolCall,
  WRITE_TOOL_NAMES,
} from './client.js';
import { readFixture } from '../record/fixture.js';

// Built at runtime from two pieces, never written as one literal contiguous
// "tilde slash dot claude" substring — this file itself must never
// reference the real user's home-directory .claude tree (see the
// sdk-client-wrapper bats coverage's negative check, which greps every .ts
// file under runner/src/sdk, this test included).
const REAL_HOME_CLAUDE_DIR = '~' + '/.claude';

const MOUNTED_REPO_PATH = '/workspace/repo';
const GOLDEN_PATH = fileURLToPath(new URL('./testdata/session-config.golden.json', import.meta.url));

/** Replaces every function in a value with a stable marker so it can be deep-equal-compared against a committed JSON golden file. */
function sanitizeForSnapshot(value: unknown): unknown {
  if (typeof value === 'function') {
    return '[Function]';
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForSnapshot);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeForSnapshot(entryValue);
    }
    return out;
  }
  return value;
}

function parseAuditLine(line: string): AuditLogEntry {
  return JSON.parse(line) as AuditLogEntry;
}

function fixedGoldenConfig(auditLog: AuditLog) {
  return {
    mountedRepoPath: MOUNTED_REPO_PATH,
    maxBudgetUsd: 5,
    maxTurns: 40,
    systemPromptAppend: 'FIXTURE_SYSTEM_PROMPT',
    structuredOutputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    },
    env: { PATH: '/usr/bin', HOME: '/home/runner' },
    auditLog,
  } satisfies RunnerQueryConfig;
}

describe('buildDisallowedTools', () => {
  it('includes Write, Edit, MultiEdit and NotebookEdit', () => {
    const disallowed = buildDisallowedTools(MOUNTED_REPO_PATH);
    for (const tool of WRITE_TOOL_NAMES) {
      expect(disallowed).toContain(tool);
    }
  });

  it('covers a git commit, git push and rm -rf bash deny-list', () => {
    const disallowed = buildDisallowedTools(MOUNTED_REPO_PATH).join('\n');
    expect(disallowed).toContain('git commit');
    expect(disallowed).toContain('git push');
    expect(disallowed).toContain('rm -rf');
  });

  it('covers shell redirection targeting the mounted repo', () => {
    const disallowed = buildDisallowedTools(MOUNTED_REPO_PATH).join('\n');
    expect(disallowed).toContain(`>${MOUNTED_REPO_PATH}`);
    expect(disallowed).toContain(`>>${MOUNTED_REPO_PATH}`);
  });

  // N1 — the platform never files issues, opens PRs, or writes to a
  // customer repo; `gh` on the build machine is authenticated as the
  // operator, so this must hold from the very first live SDK call.
  it('covers gh issue, gh pr, gh api, gh repo and glab (N1 — no issue filing, no PRs)', () => {
    const disallowed = buildDisallowedTools(MOUNTED_REPO_PATH);
    expect(disallowed).toContain('Bash(gh issue:*)');
    expect(disallowed).toContain('Bash(gh pr:*)');
    expect(disallowed).toContain('Bash(gh api:*)');
    expect(disallowed).toContain('Bash(gh repo:*)');
    expect(disallowed).toContain('Bash(glab:*)');
  });
});

describe('evaluateToolCall', () => {
  it('denies a Write whose resolved path is inside the mounted repo', () => {
    const decision = evaluateToolCall('Write', { file_path: `${MOUNTED_REPO_PATH}/src/index.ts` }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
    expect(decision.decision).toBe('deny');
    expect(decision.resolvedPath).toBe(`${MOUNTED_REPO_PATH}/src/index.ts`);
  });

  it('denies a Bash redirection into the mounted repo', () => {
    const decision = evaluateToolCall('Bash', { command: `echo hi > ${MOUNTED_REPO_PATH}/notes.txt` }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
    expect(decision.decision).toBe('deny');
  });

  it('denies git commit and git push regardless of target', () => {
    for (const command of ['git commit -m "oops"', 'git push origin main']) {
      const decision = evaluateToolCall('Bash', { command }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: '/tmp/scratch' });
      expect(decision.decision).toBe('deny');
    }
  });

  it('denies recursive force deletes across flag spellings and path forms', () => {
    for (const command of [
      'rm -rf build',
      'sudo /bin/rm -r -f build',
      'rm -Rf build',
      'rm --recursive --force build',
      'rm -f -r build',
      'echo done; rm -rf build',
    ]) {
      const decision = evaluateToolCall('Bash', { command }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: '/tmp/scratch' });
      expect(decision.decision, command).toBe('deny');
    }
    for (const command of ['rm -f build', 'rm -r build', 'ls -la']) {
      const decision = evaluateToolCall('Bash', { command }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: '/tmp/scratch' });
      expect(decision.decision, command).toBe('allow');
    }
  });

  it('allows a Read of a file inside the mounted repo (not a write operation)', () => {
    const decision = evaluateToolCall('Read', { file_path: `${MOUNTED_REPO_PATH}/README.md` }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
    expect(decision.decision).toBe('allow');
  });

  it('allows a Write whose resolved path is outside the mounted repo', () => {
    const decision = evaluateToolCall('Write', { file_path: '/tmp/scratch/evidence.png' }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
    expect(decision.decision).toBe('allow');
  });

  // --- Regression coverage added by QA: evaluateToolCall's Bash redirect
  // detection only inspects the FIRST `>`/`>>` match in the command string
  // (REDIRECT_RE.exec is non-global, called once), so a harmless leading
  // redirect lets a later, real write into the mounted repo sail through
  // completely undetected by this "second, independent gate" — exactly the
  // belt-and-braces layer AC3 requires. This is also NOT caught by the
  // disallowedTools Bash glob deny-list, which only matches a literal
  // absolute-repo-path substring in the command and never sees a relative
  // redirect target at all.
  it('denies a Bash command with a decoy redirect followed by a write into the mounted repo (relative target)', () => {
    const decision = evaluateToolCall(
      'Bash',
      { command: 'ls > /dev/null; echo payload > pwn.txt' },
      { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH },
    );
    expect(decision.decision).toBe('deny');
  });

  it('denies a Bash command with a decoy redirect followed by a write into the mounted repo (absolute target)', () => {
    const decision = evaluateToolCall(
      'Bash',
      { command: `echo safe > /tmp/safe.txt; echo evil > ${MOUNTED_REPO_PATH}/evil.txt` },
      { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH },
    );
    expect(decision.decision).toBe('deny');
  });

  // Regression coverage added by QA: NotebookEdit's real SDK input schema
  // uses `notebook_path`, not `file_path` (see
  // @anthropic-ai/claude-agent-sdk's sdk-tools.d.ts `NotebookEditInput`).
  // evaluateToolCall only ever reads `toolInput.file_path`, so a NotebookEdit
  // call targeting a file inside the mounted repo is incorrectly allowed by
  // this path-resolution layer (masked only by disallowedTools removing the
  // tool name entirely — the two are supposed to be independent layers).
  it('denies a NotebookEdit whose resolved notebook_path is inside the mounted repo', () => {
    const decision = evaluateToolCall(
      'NotebookEdit',
      { notebook_path: `${MOUNTED_REPO_PATH}/analysis.ipynb`, new_source: 'payload', cell_id: '1', edit_mode: 'replace' },
      { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH },
    );
    expect(decision.decision).toBe('deny');
  });

  // N1 — the platform never files issues, opens PRs, or writes to a
  // customer repo. This is the shared decision function backing both the
  // PreToolUse hook and canUseTool, so a `gh`/`glab` call is denied at
  // both independent gates, not just the coarse disallowedTools layer.
  describe('N1 — no issue filing, no PRs, no repo writes', () => {
    it.each([
      ['gh issue create', 'gh issue create --title "[Bug]: x" --body-file /tmp/body.md'],
      ['gh pr create', 'gh pr create --title "fix: x" --body "..."'],
      ['glab issue create', 'glab issue create --title "x" --description "y"'],
      ['gh api POST issues (non-GET)', 'gh api -X POST repos/o/r/issues -f title="x"'],
    ])('denies %s with a reason naming N1', (_label, command) => {
      const decision = evaluateToolCall('Bash', { command }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
      expect(decision.decision).toBe('deny');
      expect(decision.reason).toContain('N1');
    });

    it('denies gh repo and gh pr list/view too (unconditional, not just create)', () => {
      for (const command of ['gh repo clone o/r', 'gh pr list', 'gh pr view 1']) {
        const decision = evaluateToolCall('Bash', { command }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
        expect(decision.decision).toBe('deny');
        expect(decision.reason).toContain('N1');
      }
    });

    it('allows a read-only gh api GET, with no method flag (default GET)', () => {
      const decision = evaluateToolCall('Bash', { command: 'gh api repos/o/r' }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
      expect(decision.decision).toBe('allow');
    });

    it('allows a read-only gh api GET, with an explicit -X GET', () => {
      const decision = evaluateToolCall('Bash', { command: 'gh api -X GET repos/o/r' }, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
      expect(decision.decision).toBe('allow');
    });
  });
});

/**
 * The tool policy and its audit trail, driven directly.
 *
 * These used to go through `createPreToolUseHook`, the adapter that wired
 * `evaluateToolCall` into the Claude Code subprocess's `PreToolUse` hook and
 * appended the audit entry on the way. The adapter went with that SDK;
 * `sdk/gemini/client.ts`'s `dispatchTool` does the identical two steps
 * in-process for every tool call it executes, and
 * `sdk/gemini/client.test.ts` covers that end to end through a real session.
 * What is asserted here is the pair itself — decision, then structured entry —
 * because that pair is the audit trail's whole contract, and it is cheaper to
 * pin here than through a driven session.
 */
function decideAndAudit(auditLog: AuditLog, toolName: string, toolInput: Record<string, unknown>, toolUseId: string) {
  const decision = evaluateToolCall(toolName, toolInput, { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH });
  auditLog.append({
    source: 'PreToolUse',
    tool_name: toolName,
    tool_use_id: toolUseId,
    session_id: 'session-1',
    decision: decision.decision,
    reason: decision.reason,
    resolved_path: decision.resolvedPath,
  });
  return decision;
}

describe('tool policy audit trail', () => {
  it('denies a write inside the mounted repo and appends a deny entry to the audit log', () => {
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');

    const decision = decideAndAudit(auditLog, 'Write', { file_path: `${MOUNTED_REPO_PATH}/src/app.ts` }, 'tool-use-1');

    expect(decision.decision).toBe('deny');
    expect(auditLog.entries).toHaveLength(1);
    expect(auditLog.entries[0]?.decision).toBe('deny');
    expect(auditLog.entries[0]?.tool_name).toBe('Write');
    expect(auditLog.entries[0]?.resolved_path).toBe(`${MOUNTED_REPO_PATH}/src/app.ts`);
  });

  it('allows a read and appends an allow entry to the audit log', () => {
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');

    const decision = decideAndAudit(auditLog, 'Read', { file_path: `${MOUNTED_REPO_PATH}/README.md` }, 'tool-use-2');

    expect(decision.decision).toBe('allow');
    expect(auditLog.entries).toHaveLength(1);
    expect(auditLog.entries[0]?.decision).toBe('allow');
    expect(auditLog.entries[0]?.tool_name).toBe('Read');
  });

  it('serializes the audit log as JSON-lines, one structured entry per call', () => {
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');

    decideAndAudit(auditLog, 'Write', { file_path: `${MOUNTED_REPO_PATH}/a.ts` }, 'a');
    decideAndAudit(auditLog, 'Read', { file_path: `${MOUNTED_REPO_PATH}/b.ts` }, 'b');

    const lines = auditLog.toJsonLines().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(() => parseAuditLine(line)).not.toThrow();
    }
    expect(parseAuditLine(lines[0]!).decision).toBe('deny');
    expect(parseAuditLine(lines[1]!).decision).toBe('allow');
  });
});

/**
 * The session config a phase hands the runtime, pinned against a committed
 * golden file.
 *
 * This golden used to fingerprint the assembled Claude `Options` object —
 * `disallowedTools`, `settingSources: ['user']`, the `PreToolUse` hook, the
 * `CLAUDE_CONFIG_DIR` that pinned skill discovery to the vendored `skills/`
 * bundle. None of those exist now. What is left to pin is the thing that was
 * always provider-neutral and is now what the runtime reads directly: budget,
 * turn ceiling, system-prompt append, and the structured-output schema that
 * hard invariant 2 requires every structured call to carry.
 *
 * The REAL_HOME_CLAUDE_DIR assertion is kept and still means something: no config this
 * package builds may name the real user's home-directory Claude tree (hard
 * invariant 4). It now holds structurally — nothing reads a settings cascade
 * — but a golden that stopped checking would not say so.
 */
describe('session config golden snapshot', () => {
  it('matches the committed golden snapshot, including maxBudgetUsd and maxTurns', () => {
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const config = fixedGoldenConfig(auditLog);

    // Asserted directly (not just via the snapshot): the golden comparison
    // must explicitly cover maxBudgetUsd and maxTurns.
    expect(config.maxBudgetUsd).toBe(5);
    expect(config.maxTurns).toBe(40);

    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, unknown>;
    expect(sanitizeForSnapshot(config)).toEqual(golden);
    expect((golden as { maxBudgetUsd?: number }).maxBudgetUsd).toBe(5);
    expect((golden as { maxTurns?: number }).maxTurns).toBe(40);
  });

  it('never references the real user home-directory .claude tree', () => {
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const serialized = JSON.stringify(sanitizeForSnapshot(fixedGoldenConfig(auditLog)));
    expect(serialized).not.toContain(REAL_HOME_CLAUDE_DIR);
  });
});

describe('createSdkClientFrom — replayed fixture', () => {
  it('hands the session source the prompt and the assembled config, and replays fixtures/example-run/ through it', async () => {
    const fixtureDir = join(fileURLToPath(new URL('../../fixtures', import.meta.url)), 'example-run');
    const fixture = await readFixture(fixtureDir);

    const calls: Array<{ prompt: string; config: RunnerQueryConfig }> = [];
    const fakeRun = (prompt: string, config: RunnerQueryConfig): Query => {
      calls.push({ prompt, config });
      function* generator(): Generator<SDKMessage, void> {
        for (const message of fixture.messages) {
          yield message as unknown as SDKMessage;
        }
      }
      return generator() as unknown as Query;
    };

    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const client = createSdkClientFrom(fakeRun);
    const result = client.run('Replay the example run.', fixedGoldenConfig(auditLog));

    const replayed: unknown[] = [];
    for await (const message of result) {
      replayed.push(message);
    }

    expect(replayed).toHaveLength(fixture.messages.length);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toBe('Replay the example run.');

    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, unknown>;
    expect(sanitizeForSnapshot(calls[0]?.config)).toEqual(golden);
    expect(calls[0]?.config.maxBudgetUsd).toBe(5);
    expect(calls[0]?.config.maxTurns).toBe(40);
  });
});

// ---------------------------------------------------------------------------
// Non-destructive-only action policy — the Bash half.
//
// `http-capture.ts` restricts `http_request` to GET/HEAD/OPTIONS and
// `browser.ts` withholds click/fill entirely, but Bash is free-form shell
// text and reaches the same target. Without this layer "non-destructive
// only" is a claim the platform cannot keep, and it is the reason a
// production target was blocked from capability testing wholesale.
// ---------------------------------------------------------------------------

describe('detectMutatingHttpCommand', () => {
  const mutating = [
    'curl -X POST https://target.example.com/orders',
    'curl --request DELETE https://target.example.com/orders/1',
    "curl -X PATCH -H 'Content-Type: application/json' https://target.example.com/u/1",
    // No -X at all: curl infers POST/PUT from the body/upload flag.
    'curl -d "name=x" https://target.example.com/orders',
    'curl --data-urlencode "q=x" https://target.example.com/search',
    'curl --data-binary @payload.json https://target.example.com/orders',
    'curl -F file=@x.png https://target.example.com/upload',
    'curl -T ./local.txt https://target.example.com/files/',
    'wget --post-data="a=1" https://target.example.com/orders',
    'wget --method=DELETE https://target.example.com/orders/1',
    'http POST https://target.example.com/orders name=x',
    'https PUT https://target.example.com/orders/1',
    // Hidden behind an earlier harmless command in the same line.
    'echo hello && curl -X POST https://target.example.com/orders',
  ];

  for (const command of mutating) {
    it(`denies: ${command}`, () => {
      expect(detectMutatingHttpCommand(command)).not.toBeNull();
    });
  }

  const allowed = [
    'curl https://target.example.com/orders',
    'curl -X GET https://target.example.com/orders',
    'curl -X HEAD https://target.example.com/orders',
    'curl --request OPTIONS https://target.example.com/orders',
    'curl -s -H "Accept: application/json" https://target.example.com/orders',
    'wget https://target.example.com/orders',
    'http https://target.example.com/orders',
    // Reads that merely mention a verb are not requests.
    'grep -r "POST" /repo/src',
    'echo "we should test POST later"',
    'ls -la',
  ];

  for (const command of allowed) {
    it(`allows: ${command}`, () => {
      expect(detectMutatingHttpCommand(command)).toBeNull();
    });
  }
});

describe('evaluateToolCall — non-destructive-only policy', () => {
  const context = { mountedRepoPath: MOUNTED_REPO_PATH, cwd: MOUNTED_REPO_PATH };

  it('denies a mutating curl when the policy is on', () => {
    const decision = evaluateToolCall(
      'Bash',
      { command: 'curl -X POST https://target.example.com/orders' },
      { ...context, nonDestructiveOnly: true },
    );
    expect(decision.decision).toBe('deny');
    // The reason has to point at the tool that *does* work, or the model
    // reads the denial as "no HTTP at all" and stops testing.
    expect(decision.reason).toContain('http_request');
  });

  it('allows a read-only curl when the policy is on', () => {
    const decision = evaluateToolCall('Bash', { command: 'curl https://target.example.com/orders' }, { ...context, nonDestructiveOnly: true });
    expect(decision.decision).toBe('allow');
  });

  // A non-production target is provisioned precisely so it can be mutated;
  // applying the restriction there would silently gut D1/D2 coverage on
  // every ordinary run.
  it('allows a mutating curl when the policy is off', () => {
    const decision = evaluateToolCall('Bash', { command: 'curl -X POST https://target.example.com/orders' }, context);
    expect(decision.decision).toBe('allow');
  });

  it('still denies git push under the policy, for the original reason', () => {
    const decision = evaluateToolCall('Bash', { command: 'git push origin main' }, { ...context, nonDestructiveOnly: true });
    expect(decision.decision).toBe('deny');
    expect(decision.reason).toContain('git commit/push');
  });
});
