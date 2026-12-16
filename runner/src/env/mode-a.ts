/**
 * `mode-a` `EnvironmentProvider` — a declared seam, not an implementation.
 *
 * Mode A (spin up from repo: inspect -> detect compose/Dockerfile/Makefile
 * -> start local/test services -> migrate/seed -> wait for health, run
 * inside a per-run gVisor-isolated Podman pod) is PRD M2 work — see PRD
 * §7.2 and §8.3. Per docs/CONVENTIONS.md, "Mode A and the GitHub App are
 * future implementations, not rewrites" of this same `EnvironmentProvider`
 * interface — so this file exists to reserve the `'mode-a'` registry entry
 * and the shape a real implementation will fill in, and to fail loudly
 * rather than silently if something wires it up early.
 */
import { NotImplementedInThisMilestone } from './errors.js';
import type { EnvironmentProvider, EnvironmentProviderKind, TargetEnv } from './types.js';

export interface ModeAProviderConfig {
  readonly repoUrl: string;
  readonly ref?: string;
}

const NOT_IMPLEMENTED_MESSAGE =
  'mode-a EnvironmentProvider is not implemented in this milestone. Spin-up-from-repo bring-up, running inside the per-run gVisor-isolated sandbox, is documented future work for PRD M2 ("M2 — Sandbox: Mode A bring-up, gVisor isolation, egress proxy"); mode-b (deployed URL) is the only EnvironmentProvider this milestone builds (docs/CONVENTIONS.md: "Mode A and the GitHub App are future implementations, not rewrites").';

function notImplemented(): never {
  throw new NotImplementedInThisMilestone(NOT_IMPLEMENTED_MESSAGE);
}

/**
 * Every member throws `NotImplementedInThisMilestone`, starting with the
 * constructor — there is no way to obtain a half-working instance of this
 * seam.
 */
export class ModeAEnvironmentProvider implements EnvironmentProvider {
  readonly kind: EnvironmentProviderKind = 'mode-a';

  constructor(_config: ModeAProviderConfig) {
    notImplemented();
  }

  provision(): Promise<TargetEnv> {
    return notImplemented();
  }

  teardown(): Promise<void> {
    return notImplemented();
  }
}
