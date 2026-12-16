/**
 * Whether the "Run tests" control on a project can succeed at all — a
 * client-side gate, not a backend one, because there is no backend check to
 * call. Both `local_path` and `url` projects can run: the dispatcher forwards
 * repo_kind to the runner, which shallow-clones URL repositories read-only.
 *
 * Do not infer run availability from replay fixtures here. A runner holding
 * the model credential for its configured provider executes any valid
 * project live; only an unconfigured runner needs a fixture. Which credential
 * that is belongs to the runner process, not the browser, so a fixture
 * allowlist would incorrectly prevent real projects from starting.
 */

export interface RepoSource {
  kind: string
  value: string
}

export type RunBlockedReason = 'no-repo'

const RUN_BLOCKED_MESSAGES: Record<RunBlockedReason, string> = {
  'no-repo': 'This project has no repo source configured.',
}

export function runBlockedReasonMessage(reason: RunBlockedReason): string {
  return RUN_BLOCKED_MESSAGES[reason]
}

/**
 * Returns null when the run control should be enabled, or the reason it
 * can't be for a missing repo source. Always check this before allowing
 * "Run tests" to be clicked.
 */
export function runBlockedReason(repo: RepoSource | null | undefined): RunBlockedReason | null {
  if (!repo || !repo.value) return 'no-repo'
  return null
}
