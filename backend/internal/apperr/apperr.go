// Package apperr defines the sentinel business errors shared across the
// control plane. Handlers and services return (or wrap, via
// fmt.Errorf("...: %w", apperr.ErrNotFound)) one of these sentinels instead of
// formatting an HTTP status or response body themselves. internal/routes is
// the single place that translates a sentinel into a status code and JSON
// body — see internal/routes/errors.go.
package apperr

import "errors"

var (
	// ErrNotFound means the requested resource does not exist (or is not
	// visible to the caller's tenant) — maps to HTTP 404.
	ErrNotFound = errors.New("not found")

	// ErrInvalidInput means the request failed validation — maps to HTTP 400.
	ErrInvalidInput = errors.New("invalid input")

	// ErrRequestTooLarge means the request body exceeded the route's size
	// limit — maps to HTTP 413. Returned by the router's body-limit
	// middleware before a handler reads an unbounded body into memory.
	ErrRequestTooLarge = errors.New("request body too large")

	// ErrForbidden means the caller is authenticated but not permitted to
	// perform the action — maps to HTTP 403.
	ErrForbidden = errors.New("forbidden")

	// ErrConflict means the request conflicts with the current state of the
	// resource (e.g. a duplicate, or a concurrent modification) — maps to
	// HTTP 409.
	ErrConflict = errors.New("conflict")

	// ErrUnauthorized means the caller presented no credential, or an
	// invalid/expired/already-used one — maps to HTTP 401. Distinct from
	// ErrForbidden (403): that sentinel is for a caller who is
	// authenticated but not permitted; this one is for a caller who is not
	// authenticated at all, or whose credential no longer proves they are.
	ErrUnauthorized = errors.New("unauthorized")

	// ErrProductionHostname means a submitted project target looks like a
	// production host (a www./api. subdomain, a prod/production/live
	// label, a known SaaS production domain, or — where the operator has
	// turned that rule on — a bare apex domain) and
	// is not on the dev allowlist — maps to HTTP 400, code
	// "production_hostname". Returned by internal/safety.Checker.CheckHostname
	// (docs/PRD.md §10.4, UX-6).
	ErrProductionHostname = errors.New("target host looks like a production environment")

	// ErrProductionDatabaseCredentials means a project's configuration
	// contains a postgres/mysql/mongodb connection string — maps to HTTP
	// 400, code "production_database_credentials". Returned by
	// internal/safety.CheckProjectConfig (docs/PRD.md §10.4).
	ErrProductionDatabaseCredentials = errors.New("project config contains a database connection string")

	// ErrAttestationRequired means a project was submitted (created or
	// updated) without a true non_production_attestation — maps to HTTP
	// 400, code "non_production_attestation_required". Mode B (PRD §7.2)
	// requires the caller to affirmatively attest that the deployed URL
	// they are pointing the platform at is not a production environment;
	// this is mandatory on every project, never inferred or defaulted to
	// true. Returned by internal/projects.Service.
	ErrAttestationRequired = errors.New("non-production attestation is required")

	// ErrUpstreamRateLimited means a third-party API this control plane
	// depends on refused the request because a rate limit was exhausted —
	// maps to HTTP 429. Nothing about the request was wrong and nothing in
	// this control plane is broken; the same request is likely to succeed
	// later, which is exactly what a 500 fails to say.
	ErrUpstreamRateLimited = errors.New("upstream rate limited")

	// ErrUpstreamUnavailable means a third-party API this control plane
	// depends on failed or was unreachable — maps to HTTP 502. Distinct from
	// an unmapped error (500) in the one way that matters to whoever is
	// paged: 500 says this control plane broke, 502 says something it calls
	// did.
	ErrUpstreamUnavailable = errors.New("upstream unavailable")

	// ErrProductionTargetNotAuthorized means a production target was requested
	// without both a caller authorization and a matching operator allowlist
	// entry. Production access must fail closed rather than weakening the
	// hostname safety rules globally.
	ErrProductionTargetNotAuthorized = errors.New("production target is not authorized")

	// ErrFeatureNotConfigured means the endpoint exists and works, and this
	// deployment was started without the optional integration it needs —
	// maps to HTTP 501.
	//
	// It is its own class for the reason ErrUpstreamUnavailable is: what the
	// caller should do next. A 500 says this control plane broke and someone
	// should be paged; a 502 says a dependency we called broke and it may
	// clear. Neither is true here. Nothing broke, nothing will clear, and no
	// amount of retrying changes it — an operator has to set the
	// configuration, and until they do the answer is the same every time.
	//
	// This platform's own self-test found the cost of not having this class.
	// GET /github/installations and POST /github/installations/{id}/sync both
	// returned 500 on any deployment with GITHUB_APP_ENABLED unset, which is
	// the default. The run filed two Criticals against them, and — having only
	// a 500 and a body reading "internal server error" to reason from —
	// reported that the endpoint "panics" and needed "explicit ID validation".
	// It does not panic and it never reads the id. The generic 500 was what
	// left a correct observation with nothing true to say about the cause.
	ErrFeatureNotConfigured = errors.New("feature not configured on this deployment")
)
