// Package secrets is the only seam in this codebase that turns a customer
// credential (a test password, an API token, an env var value) into
// something safe to persist, and the only seam that turns it back.
//
// It implements docs/PRD.md §10.2 for M0/M1: envelope encryption with
// AES-256-GCM, a pluggable [KeyProvider] wrapping/unwrapping the per-secret
// data key, and a hard rule that plaintext exists only for the instant a
// caller holds it and never again after it is sealed.
//
// # Envelope encryption
//
// Sealing a secret ([Manager.Seal]) does two independent encryptions:
//
//  1. A fresh, random 256-bit data key is generated per call — never
//     reused across secrets, even for two calls with identical plaintext.
//     The data key encrypts the plaintext with AES-256-GCM under a random
//     96-bit nonce.
//  2. The data key itself is "wrapped" (encrypted) by the configured
//     [KeyProvider]'s master/root key, also AES-256-GCM. Only the wrapped
//     data key is stored, in the returned [Sealed] value, alongside the
//     ciphertext and nonce.
//
// This is the standard envelope-encryption shape: the master key never
// touches application data directly, and rotating it means re-wrapping data
// keys, not re-encrypting every secret.
//
// Because the data key and both nonces are freshly random per call,
// encrypting the same plaintext twice ([Manager.Seal] called twice with the
// same input) always produces two different [Sealed] values — this is
// deliberate (it denies an observer a ciphertext-equality oracle) and is
// covered by TestSealTwiceProducesDifferentCiphertext.
//
// # KeyProvider seam
//
// [KeyProvider] abstracts "how the master key is obtained and used to
// wrap/unwrap a data key" behind an interface with exactly two named
// implementations (see provider.go's package doc for why the count is
// fixed and tested):
//
//   - "local" ([NewLocalKeyProvider]) — a static key held in process memory,
//     sourced from config (see backend/internal/config's
//     DefaultSecretsMasterKeyLocal). This is the only implementation this
//     package actually performs cryptography with; it is correct for local
//     dev and CI and is what every test in this package exercises.
//   - "kms" ([NewKMSKeyProvider]) — every method returns
//     [ErrKeyProviderNotImplemented], naming the production path (AWS KMS
//     via envelope-encrypted SSM Parameter Store SecureString, per
//     docs/PRD.md §10.2) in the error text. It exists so callers can select
//     a provider by name today and get a loud, immediate failure instead of
//     a silent fallback to "local" once a real KMS integration is expected.
//
// # Run-dispatch-only decryption
//
// [Manager.DecryptForRunDispatch] is the only exported function in this
// package (in this module) that turns a [Sealed] value back into
// plaintext. Its name says what it is for and nothing else: the run-dispatch
// path is the sandbox/runner invocation that needs a real env var or
// credential value to inject at process start (docs/PRD.md FR-2.1). No
// other caller has a legitimate reason to call it —
//
//   - Read models (list/get project, list/get run) must never receive
//     plaintext or ciphertext; see [Descriptor] and [Describe].
//   - Route handlers (backend/internal/routes) must never call it directly;
//     TestNoRouteHandlerCallsDecryptForRunDispatch in
//     dispatch_boundary_test.go statically asserts this by parsing every
//     .go file in internal/routes and failing if
//     "DecryptForRunDispatch" appears as a selector call on anything
//     imported from this package. A future run-dispatch service (not yet
//     built — runs.Service today only records run state; nothing yet
//     injects env vars into a sandbox) is expected to import this package
//     directly, not through routes.
//
// # What is deliberately out of scope here
//
// This package encrypts and decrypts bytes. It does not decide which
// DynamoDB attribute a [Sealed] value lives in, does not talk to DynamoDB
// (see backend/internal/db's own single-seam invariant), and does not
// redact secrets from logs (see backend/internal/redact, which this
// package's own error paths are written to stay clear of: no error
// returned here ever includes plaintext, a data key, or a master key).
package secrets
