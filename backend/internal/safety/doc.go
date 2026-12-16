// Package safety implements the input-time production-safety heuristics
// required by docs/PRD.md §10.4 and UX-6: dangerous configuration (a
// production-looking target, a production database credential) is refused
// when it is submitted, with a clear explanation, rather than accepted and
// discovered later.
//
// Two independent checks live here:
//
//   - Checker.CheckHostname rejects a project target that looks like a
//     production host: a "www."/"api." subdomain, a label containing
//     prod/production/live, or a known SaaS production domain (and, when
//     Rules.RefuseApexDomains is turned on, the bare apex of a registered
//     domain) — unless the host is on the dev allowlist
//     (localhost, RFC1918/loopback addresses, "*.local", and the platform's
//     own sample targets: target-web, target-api, target-cli). On rejection
//     it returns an error wrapping apperr.ErrProductionHostname, named after
//     the matched rule, telling the caller how to point at a sample target
//     instead.
//
//   - CheckProjectConfig rejects any postgres/mysql/mongodb connection
//     string found anywhere in a project's configuration — nested at any
//     depth, with no dev-allowlist exception, because a project's own
//     config should never carry a database credential at all (the sandbox
//     is given sample-target credentials, not a customer's database). On
//     rejection it returns an error wrapping
//     apperr.ErrProductionDatabaseCredentials.
//
// Both checks are heuristic and data-driven, not an exhaustive registry
// lookup: the dev allowlist and the SaaS-domain blocklist live in
// rulesdata/default_rules.yaml (embedded as the built-in default; override
// wholesale with LoadRulesFile). Extending either list is an edit to that
// YAML file, never to this package's Go code. Per docs/PRD.md §10.5, this
// reduces cheap accidental production access; it is not adversarially
// sound against a user who deliberately wants to point the platform at a
// live target.
package safety
