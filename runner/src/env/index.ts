/** Public surface of `runner/src/env/` — see `types.ts` for the `EnvironmentProvider` contract itself. */
export { blockAllCapabilities, formatBlockedReason, SCORED_DIMENSIONS } from './blocked.js';
export type { BlockableCapability } from './blocked.js';
export { NotImplementedInThisMilestone } from './errors.js';
export { ModeAEnvironmentProvider } from './mode-a.js';
export type { ModeAProviderConfig } from './mode-a.js';
export { DEFAULT_TIMEOUT_MS, ModeBEnvironmentProvider } from './mode-b.js';
export type { ModeBProviderConfig, ModeBProviderDeps } from './mode-b.js';
export {
  checkDns,
  checkHttp,
  checkLoginSmoke,
  checkTcp,
  DeadlineExceeded,
  defaultDnsLookup,
  defaultLoginSmokeCheck,
  withDeadline,
} from './readiness.js';
export type { DnsLookupFn, FetchFn, LoginSmokeCheck, ModeBCredentials } from './readiness.js';
export { createEnvironmentProvider, ENVIRONMENT_PROVIDER_KINDS } from './registry.js';
export type { EnvironmentProviderConfig } from './registry.js';
export type {
  EnvironmentProvider,
  EnvironmentProviderKind,
  NonProductionAttestation,
  ProvisionedTargetEnv,
  ProvisioningFailure,
  ProvisioningFailureReason,
  ReadinessCheckKind,
  ReadinessCheckResult,
  ResolvedAuthState,
  TargetEnv,
} from './types.js';
