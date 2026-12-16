/**
 * Error types for `runner/src/env/` — the `EnvironmentProvider` seam.
 *
 * `provision()` itself never throws (see `types.ts`) — these are for the
 * seams that are genuinely not built yet, mirroring
 * `runner/src/repo/errors.ts`'s `NotImplementedInThisMilestone`.
 */

/**
 * Thrown by the `mode-a` `EnvironmentProvider` seam. Mode A (spin up from
 * repo, inside the gVisor-isolated sandbox) is documented future work —
 * PRD M2 — not built in this milestone. See docs/CONVENTIONS.md: "Mode A
 * and the GitHub App are future implementations, not rewrites." This error
 * exists so the registry can name `mode-a` as a known kind without
 * pretending it works today.
 */
export class NotImplementedInThisMilestone extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedInThisMilestone';
  }
}
