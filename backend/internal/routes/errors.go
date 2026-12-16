package routes

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// errorResponse is the wire shape for every failed request:
//
//	{"error": {"code": "...", "message": "...", "details": {...}}}
//
// "details" is omitted when there is none.
type errorResponse struct {
	Error errorBody `json:"error"`
}

type errorBody struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

// WriteError is the single error→HTTP mapping layer for the whole API.
// Handlers call WriteError(w, err) and nothing else when a request fails —
// they never build their own status code or error JSON. Add a new mapped
// error class here, once, rather than at each call site.
func WriteError(w http.ResponseWriter, err error) {
	status, code, message := classify(err)

	var details map[string]any
	var d apperr.Detailer
	if errors.As(err, &d) {
		details = d.Details()
	}

	writeJSON(w, status, errorResponse{Error: errorBody{
		Code:    code,
		Message: message,
		Details: details,
	}})
}

// classify maps a sentinel from internal/apperr (optionally wrapped, e.g. via
// fmt.Errorf("...: %w", apperr.ErrNotFound) or apperr.WithDetails) to a
// status code, a stable machine-readable code string, and a client-safe
// message. Anything not recognised is treated as an internal error: its
// status is 500 and its real error text is logged server-side but never
// returned to the caller.
//
// There are exactly two sources for that message, and err.Error() is not one
// of them:
//
//  1. The message attached with apperr.WithMessage, if there is one. That is
//     prose a service wrote deliberately for the requester, so the chain
//     wrapped around it — package prefixes, the sentinel echo — never reaches
//     them. Attach one wherever a form or a screen will print the result.
//  2. Otherwise the fixed text for the class, from classDefaults below.
//
// It used to be err.Error() for every class except ErrNotFound, on the
// reasoning that those endpoints were the runner's rather than a browser's.
// That was wrong twice over. It was wrong about the endpoints — of the 34
// routes registered here only three are the runner's /internal/* ones, so
// "not user-facing" described almost nothing; the New project form really did
// print "projects: name is required: invalid input" under its Name field, and
// a 409 on a second run really did answer with the repository's method names.
// And it was wrong as a design: it made *leaking* the default and sanitising
// the exception, so every new sentinel site anywhere in the tree was one more
// chance to expose the call chain, and nothing failed when it did. Inverting
// it costs a WithMessage at the sites with something specific to say, and in
// exchange no error text can reach a client that was not written for one.
func classify(err error) (status int, code, message string) {
	status, code, message = classifySentinel(err)
	// Applied after the switch rather than inside every branch so a newly
	// mapped class cannot forget it — and skipped for 500s, whose text must
	// stay fixed no matter what a deeper layer attached. An unmapped error is
	// by definition one nobody classified as safe to show.
	if status != http.StatusInternalServerError {
		if client, ok := apperr.Message(err); ok && client != "" {
			message = client
		}
	}
	return status, code, message
}

// The fixed per-class text used when no apperr.WithMessage was attached.
//
// Each one is written to be true of every error in its class and useless to
// an attacker: it names no package, type, method, table, id, or host. They
// are deliberately a little bland — a specific message is the job of
// WithMessage at the site that knows the specifics, and a class default that
// tried to guess them would be wrong for most of its members.
const (
	msgNotFound = "The requested resource does not exist."
	// The chain behind a 404 is pure internal plumbing: "reports: BuildReport:
	// runs: GetRun: repository: RunRepository.GetByID: db: GetRunByID run_42:
	// not found" is what the Report screen printed in its error banner, and it
	// handed every authenticated caller the control plane's package/type/method
	// layering for free. The screen that requested the resource already knows
	// which one it was, and says so in the banner's title.
	msgInvalidInput    = "That request was not valid."
	msgRequestTooLarge = "The request body is too large."
	msgForbidden       = "You do not have access to that."
	msgConflict        = "That conflicts with the current state of the resource."
	msgUnauthorized    = "You need to be signed in to do that."
	msgProduction      = "That target looks like production, so the request was refused."
	msgAttestation     = "This target must be attested as non-production first."
	msgInternalServer  = "internal server error"
	// Both of these say "try again" because for both of them that is the
	// correct next action, and it is the one thing a 500 talked the caller
	// out of: "internal server error" reads as "stop, this is broken, tell
	// someone" for a condition that usually clears itself.
	msgUpstreamRateLimited = "A service this depends on is rate limiting us right now. Try again shortly."
	msgUpstreamUnavailable = "A service this depends on is unavailable right now. Try again shortly."
	// Deliberately does NOT say "try again". This is the one class where that
	// advice is actively wrong, and a caller told to retry a permanent
	// condition retries forever.
	msgNotConfigured = "This feature is not configured on this deployment."
)

func classifySentinel(err error) (status int, code, message string) {
	switch {
	case errors.Is(err, apperr.ErrNotFound):
		slog.Info("routes: not found", "error", err)
		return http.StatusNotFound, "not_found", msgNotFound
	case errors.Is(err, apperr.ErrInvalidInput):
		return http.StatusBadRequest, "invalid_input", msgInvalidInput
	case errors.Is(err, apperr.ErrRequestTooLarge):
		return http.StatusRequestEntityTooLarge, "request_too_large", msgRequestTooLarge
	case errors.Is(err, apperr.ErrForbidden):
		return http.StatusForbidden, "forbidden", msgForbidden
	case errors.Is(err, apperr.ErrConflict):
		return http.StatusConflict, "conflict", msgConflict
	case errors.Is(err, apperr.ErrUnauthorized):
		return http.StatusUnauthorized, "unauthorized", msgUnauthorized
	case errors.Is(err, apperr.ErrProductionHostname):
		return http.StatusBadRequest, "production_hostname", msgProduction
	case errors.Is(err, apperr.ErrProductionTargetNotAuthorized):
		return http.StatusBadRequest, "production_target_not_authorized", msgProduction
	case errors.Is(err, apperr.ErrProductionDatabaseCredentials):
		return http.StatusBadRequest, "production_database_credentials", msgProduction
	case errors.Is(err, apperr.ErrAttestationRequired):
		return http.StatusBadRequest, "non_production_attestation_required", msgAttestation
	case errors.Is(err, apperr.ErrUpstreamRateLimited):
		// Warn, not Error: this is a capacity signal about someone else's
		// service, and paging on it is how a rate limit gets mistaken for an
		// outage. It is still worth finding in a log search.
		slog.Warn("routes: upstream rate limited", "error", err)
		return http.StatusTooManyRequests, "upstream_rate_limited", msgUpstreamRateLimited
	case errors.Is(err, apperr.ErrUpstreamUnavailable):
		slog.Error("routes: upstream unavailable", "error", err)
		return http.StatusBadGateway, "upstream_unavailable", msgUpstreamUnavailable
	case errors.Is(err, apperr.ErrFeatureNotConfigured):
		// Info, not Error. This is a deployment answering correctly about its
		// own configuration; logging it at Error puts a permanent, expected
		// condition into whatever pages on 5xx-by-level.
		slog.Info("routes: feature not configured", "error", err)
		return http.StatusNotImplemented, "not_configured", msgNotConfigured
	default:
		slog.Error("routes: unmapped error", "error", err)
		return http.StatusInternalServerError, "internal", msgInternalServer
	}
}
