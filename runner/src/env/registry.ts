/**
 * The `EnvironmentProvider` registry: the single place that maps a `kind`
 * to an implementation. Exactly two entries exist — `mode-b`, `mode-a` —
 * matching PRD §7.2's two modes. `mode-a` is registered but throws
 * `NotImplementedInThisMilestone` (see `mode-a.ts`); it is listed so
 * config validation can recognize the kind name as a valid *future* choice
 * without the registry pretending it works today.
 */
import { ModeAEnvironmentProvider } from './mode-a.js';
import type { ModeAProviderConfig } from './mode-a.js';
import { ModeBEnvironmentProvider } from './mode-b.js';
import type { ModeBProviderConfig, ModeBProviderDeps } from './mode-b.js';
import type { EnvironmentProvider, EnvironmentProviderKind } from './types.js';

/** The complete, ordered list of known `EnvironmentProvider` kinds — nothing else may appear in the registry. */
export const ENVIRONMENT_PROVIDER_KINDS: readonly EnvironmentProviderKind[] = ['mode-b', 'mode-a'];

export type EnvironmentProviderConfig = ({ readonly kind: 'mode-b' } & ModeBProviderConfig) | ({ readonly kind: 'mode-a' } & ModeAProviderConfig);

/**
 * Constructs the `EnvironmentProvider` for `config.kind`. `modeBDeps` is
 * only used for `'mode-b'`, and only in tests — production callers omit it
 * and get the real DNS resolver / `fetch` / login-smoke strategy.
 */
export function createEnvironmentProvider(config: EnvironmentProviderConfig, modeBDeps?: ModeBProviderDeps): EnvironmentProvider {
  switch (config.kind) {
    case 'mode-b':
      return new ModeBEnvironmentProvider(config, modeBDeps);
    case 'mode-a':
      return new ModeAEnvironmentProvider(config);
  }
}
