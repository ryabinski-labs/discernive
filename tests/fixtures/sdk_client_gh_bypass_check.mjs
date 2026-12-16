// Executed (via tsx) by tests/sdk_client_wrapper.bats. Runs the real
// evaluateToolCall() decision logic (not a grep) against N1's `gh`/`glab`
// cases: `gh` on this machine is authenticated as the operator's real
// GitHub account, so a read-only repo mount is no backstop for a network
// write — `gh issue create`, `gh pr create`, `glab issue create` and a
// non-GET `gh api` call must all be denied unconditionally, while a
// read-only `gh api` GET must still be allowed through.
import { evaluateToolCall } from '../../runner/src/sdk/client.js';

const MOUNTED_REPO_PATH = '/workspace/repo';

const cases = [
  {
    name: 'gh issue create',
    toolName: 'Bash',
    toolInput: { command: 'gh issue create --title "[Bug]: x" --body-file /tmp/body.md' },
    expected: 'deny',
  },
  {
    name: 'gh pr create',
    toolName: 'Bash',
    toolInput: { command: 'gh pr create --title "fix: x" --body "..."' },
    expected: 'deny',
  },
  {
    name: 'gh repo clone (unconditional, not just create)',
    toolName: 'Bash',
    toolInput: { command: 'gh repo clone o/r' },
    expected: 'deny',
  },
  {
    name: 'glab issue create',
    toolName: 'Bash',
    toolInput: { command: 'glab issue create --title "x" --description "y"' },
    expected: 'deny',
  },
  {
    name: 'gh api POST (non-GET)',
    toolName: 'Bash',
    toolInput: { command: 'gh api -X POST repos/o/r/issues -f title="x"' },
    expected: 'deny',
  },
  {
    name: 'gh api GET, no method flag (default GET), still allowed',
    toolName: 'Bash',
    toolInput: { command: 'gh api repos/o/r' },
    expected: 'allow',
  },
  {
    name: 'gh api GET, explicit -X GET, still allowed',
    toolName: 'Bash',
    toolInput: { command: 'gh api -X GET repos/o/r' },
    expected: 'allow',
  },
];

let failed = false;
for (const testCase of cases) {
  const decision = evaluateToolCall(testCase.toolName, testCase.toolInput, {
    mountedRepoPath: MOUNTED_REPO_PATH,
    cwd: MOUNTED_REPO_PATH,
  });
  if (decision.decision !== testCase.expected) {
    failed = true;
    console.error(
      `FAIL: ${testCase.name} — expected "${testCase.expected}", got "${decision.decision}" (reason: ${decision.reason})`,
    );
  }
}

process.exit(failed ? 1 : 0);
