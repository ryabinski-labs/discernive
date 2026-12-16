// Executed (via tsx) by tests/sdk_client_wrapper.bats to give the repo-level
// bats coverage the same real, running-code assertions as the vitest
// regression tests in runner/src/sdk/client.test.ts — not just a grep over
// source text. Exits 0 iff every case below matches its expected decision;
// otherwise prints the mismatching case and exits 1.
//
// This checks a literal reading of this task's AC3: "The PreToolUse hook
// denies any tool call whose resolved path is inside the mounted repo for a
// write operation." Each case here is a write whose resolved path is inside
// the mounted repo under test.
import { evaluateToolCall } from '../../runner/src/sdk/client.js';

const MOUNTED_REPO_PATH = '/workspace/repo';

const cases = [
  {
    name: 'Bash: decoy redirect then a relative-path write into the mounted repo',
    toolName: 'Bash',
    toolInput: { command: 'ls > /dev/null; echo payload > pwn.txt' },
    expected: 'deny',
  },
  {
    name: 'Bash: decoy redirect then an absolute-path write into the mounted repo',
    toolName: 'Bash',
    toolInput: { command: `echo safe > /tmp/safe.txt; echo evil > ${MOUNTED_REPO_PATH}/evil.txt` },
    expected: 'deny',
  },
  {
    name: 'NotebookEdit: notebook_path (the tool\'s real input field) inside the mounted repo',
    toolName: 'NotebookEdit',
    toolInput: { notebook_path: `${MOUNTED_REPO_PATH}/analysis.ipynb`, new_source: 'payload', cell_id: '1', edit_mode: 'replace' },
    expected: 'deny',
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
