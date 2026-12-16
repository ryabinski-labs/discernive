package routes_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
)

type errBody struct {
	Error struct {
		Code    string         `json:"code"`
		Message string         `json:"message"`
		Details map[string]any `json:"details,omitempty"`
	} `json:"error"`
}

func TestWriteErrorMapsSentinelsToStatusAndBody(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"not found", apperr.ErrNotFound, http.StatusNotFound, "not_found"},
		{"invalid input", apperr.ErrInvalidInput, http.StatusBadRequest, "invalid_input"},
		{"request too large", apperr.ErrRequestTooLarge, http.StatusRequestEntityTooLarge, "request_too_large"},
		{"forbidden", apperr.ErrForbidden, http.StatusForbidden, "forbidden"},
		{"conflict", apperr.ErrConflict, http.StatusConflict, "conflict"},
		{"unauthorized", apperr.ErrUnauthorized, http.StatusUnauthorized, "unauthorized"},
		{"production hostname", apperr.ErrProductionHostname, http.StatusBadRequest, "production_hostname"},
		{"production database credentials", apperr.ErrProductionDatabaseCredentials, http.StatusBadRequest, "production_database_credentials"},
		{"upstream rate limited", apperr.ErrUpstreamRateLimited, http.StatusTooManyRequests, "upstream_rate_limited"},
		{"upstream unavailable", apperr.ErrUpstreamUnavailable, http.StatusBadGateway, "upstream_unavailable"},
		{"wrapped not found", fmt.Errorf("loading project: %w", apperr.ErrNotFound), http.StatusNotFound, "not_found"},
		{"unmapped error", errors.New("boom"), http.StatusInternalServerError, "internal"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()

			routes.WriteError(rec, tc.err)

			require.Equal(t, tc.wantStatus, rec.Code)
			require.Equal(t, "application/json; charset=utf-8", rec.Header().Get("Content-Type"))

			var body errBody
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
			require.Equal(t, tc.wantCode, body.Error.Code)
			require.NotEmpty(t, body.Error.Message)
		})
	}
}

// A 404 is the one mapped class a user reaches by accident — a stale
// bookmark, a mistyped id, a link from a deleted run — so its message is
// read by people far more often than any other. It used to be the whole
// wrapped error, which meant an operator following a dead link saw
// "reports: BuildReport: runs: GetRun: repository: RunRepository.GetByID:
// db: GetRunByID run_42: not found" in a red banner, and every authenticated
// caller could read the control plane's package, type and method layering
// out of a 404 body.
func TestWriteErrorDoesNotLeakInternalsOnNotFound(t *testing.T) {
	rec := httptest.NewRecorder()

	// The shape services actually produce: each layer wraps with its own
	// package/type/method name on the way up to the handler.
	err := fmt.Errorf("reports: BuildReport: %w",
		fmt.Errorf("runs: GetRun: %w",
			fmt.Errorf("repository: RunRepository.GetByID: %w",
				fmt.Errorf("db: GetRunByID run_42: %w", apperr.ErrNotFound))))

	routes.WriteError(rec, err)

	require.Equal(t, http.StatusNotFound, rec.Code)

	var body errBody
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.Equal(t, "not_found", body.Error.Code)
	require.NotEmpty(t, body.Error.Message)
	for _, internal := range []string{
		"BuildReport", "GetRun", "RunRepository", "GetRunByID", "repository:", "db:", "reports:", "runs:",
	} {
		require.NotContains(t, body.Error.Message, internal,
			"a 404 body must not name internal packages, types or methods")
	}
}

// The New project form printed "projects: name is required: invalid input"
// under its Name field: three useful words bracketed by a package prefix and
// an echo of the sentinel. A message attached with apperr.WithMessage is the
// one a requester reads, no matter how many layers wrapped it afterwards.
func TestWriteErrorPrefersTheAttachedClientMessage(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{
			name: "bare",
			err:  apperr.WithMessage(apperr.ErrInvalidInput, "Name is required."),
			want: "Name is required.",
		},
		{
			name: "wrapped by the layers above it",
			err: fmt.Errorf("routes: handleCreateProject: %w",
				fmt.Errorf("projects: %w", apperr.WithMessage(apperr.ErrInvalidInput, "Name is required."))),
			want: "Name is required.",
		},
		{
			name: "wins over the not-found default",
			err:  apperr.WithMessage(apperr.ErrNotFound, "That run doesn't exist."),
			want: "That run doesn't exist.",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()

			routes.WriteError(rec, tc.err)

			var body errBody
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
			require.Equal(t, tc.want, body.Error.Message)
			require.NotContains(t, body.Error.Message, "projects:")
			require.NotContains(t, body.Error.Message, "routes:")
			require.NotContains(t, body.Error.Message, "invalid input")
		})
	}
}

// The wrapping still has to be there — it is what makes a log line say where
// the error came from. Only the client's copy is trimmed.
func TestWithMessageKeepsTheChainIntactForLogs(t *testing.T) {
	err := fmt.Errorf("projects: %w", apperr.WithMessage(apperr.ErrInvalidInput, "Name is required."))

	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.Equal(t, "projects: Name is required.: invalid input", err.Error())
}

// A 500's text is fixed even if some layer deep in the chain attached a
// message, because an unmapped error is by definition one nobody classified
// as safe to show.
func TestWriteErrorIgnoresAnAttachedMessageOnAnUnmappedError(t *testing.T) {
	rec := httptest.NewRecorder()

	routes.WriteError(rec, fmt.Errorf("boom: %w",
		apperr.WithMessage(errors.New("dynamodb: AccessDenied"), "arn:aws:iam::123:role/prod")))

	require.Equal(t, http.StatusInternalServerError, rec.Code)
	var body errBody
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.Equal(t, "internal server error", body.Error.Message)
	require.NotContains(t, body.Error.Message, "arn:aws:iam")
}

// The invariant the whole design rests on, asserted over every mapped class
// at once rather than one test per class: a message a client receives is
// either one some layer wrote for a client, or the fixed text for its class.
// err.Error() is never a third option.
//
// This is the test that fails if someone reintroduces the original bug in a
// new branch of classifySentinel — which is what happened before: only
// ErrNotFound was sanitised, seven classes still returned the wrapped chain,
// and nothing anywhere failed because of it.
func TestNoMappedClassEverReturnsTheWrappedChain(t *testing.T) {
	// Every sentinel routes/errors.go maps. A new one added there without a
	// line here will still be covered by the unmapped-error case (500, fixed
	// text), so the worst outcome of forgetting is a conservative one.
	sentinels := map[string]error{
		"not found":                        apperr.ErrNotFound,
		"invalid input":                    apperr.ErrInvalidInput,
		"forbidden":                        apperr.ErrForbidden,
		"conflict":                         apperr.ErrConflict,
		"unauthorized":                     apperr.ErrUnauthorized,
		"production hostname":              apperr.ErrProductionHostname,
		"production target not authorized": apperr.ErrProductionTargetNotAuthorized,
		"production database credentials":  apperr.ErrProductionDatabaseCredentials,
		"attestation required":             apperr.ErrAttestationRequired,
		"upstream rate limited":            apperr.ErrUpstreamRateLimited,
		"upstream unavailable":             apperr.ErrUpstreamUnavailable,
	}

	// Stand-ins for the kinds of thing the real chains carry: package names,
	// receiver types, method names, table names, record ids, infrastructure
	// identifiers. Each is distinctive enough that finding it in a response
	// body can only mean err.Error() reached the wire.
	internals := []string{
		"repository", "RunRepository.GetByID", "dynamodb", "testing-platform-table",
		"run_42", "arn:aws:iam::123:role/prod", "10.0.0.4",
	}

	for name, sentinel := range sentinels {
		t.Run(name, func(t *testing.T) {
			err := fmt.Errorf("reports: BuildReport: %w",
				fmt.Errorf("repository: RunRepository.GetByID run_42 on testing-platform-table: %w",
					fmt.Errorf("dynamodb: 10.0.0.4 denied for arn:aws:iam::123:role/prod: %w", sentinel)))

			rec := httptest.NewRecorder()
			routes.WriteError(rec, err)

			var body errBody
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
			require.NotEmpty(t, body.Error.Message)
			for _, internal := range internals {
				require.NotContains(t, body.Error.Message, internal,
					"%s leaked %q from the wrapped chain", name, internal)
			}
			// Not merely "sanitised" — identical to what the bare sentinel
			// produces, so no amount of wrapping can change what is shown.
			bare := httptest.NewRecorder()
			routes.WriteError(bare, sentinel)
			var bareBody errBody
			require.NoError(t, json.Unmarshal(bare.Body.Bytes(), &bareBody))
			require.Equal(t, bareBody.Error.Message, body.Error.Message)
			require.Equal(t, bare.Code, rec.Code)
		})
	}
}

// Companion to the above: the class defaults have to be worth showing. A
// message that leaks nothing but says nothing is a different bug with the
// same symptom — a red banner a reader cannot act on.
func TestEveryClassDefaultIsAReadableSentence(t *testing.T) {
	for _, sentinel := range []error{
		apperr.ErrNotFound, apperr.ErrInvalidInput, apperr.ErrForbidden,
		apperr.ErrConflict, apperr.ErrUnauthorized, apperr.ErrProductionHostname,
		apperr.ErrProductionTargetNotAuthorized, apperr.ErrProductionDatabaseCredentials,
		apperr.ErrAttestationRequired, apperr.ErrUpstreamRateLimited,
		apperr.ErrUpstreamUnavailable,
	} {
		rec := httptest.NewRecorder()
		routes.WriteError(rec, sentinel)

		var body errBody
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))

		message := body.Error.Message
		require.NotEmpty(t, message)
		// Sentence case and a full stop: these are rendered as prose in an
		// error banner beside a title, not as a log line.
		require.Equal(t, strings.ToUpper(message[:1]), message[:1],
			"%q should start with a capital", message)
		require.True(t, strings.HasSuffix(message, "."), "%q should end in a full stop", message)
		// Not just the sentinel's own text with different capitalisation —
		// "Invalid input." tells a reader nothing they did not already know
		// from the fact that something went wrong.
		require.NotEqualf(t, strings.ToLower(strings.TrimSuffix(message, ".")), sentinel.Error(),
			"%q is just the sentinel restated", message)
		require.Greater(t, len(strings.Fields(message)), 3, "%q is too terse to act on", message)
	}
}

func TestWriteErrorNeverLeaksInternalErrorText(t *testing.T) {
	rec := httptest.NewRecorder()

	routes.WriteError(rec, errors.New("dynamodb: AccessDenied for arn:aws:iam::123:role/prod"))

	var body errBody
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.Equal(t, "internal", body.Error.Code)
	require.Equal(t, "internal server error", body.Error.Message)
	require.NotContains(t, body.Error.Message, "AccessDenied")
}

// TestWriteErrorMapsSafetyRejectionsEndToEnd proves internal/safety's
// rejection errors flow through the one real mapping layer, WriteError,
// to exactly the codes AC2/AC3 require, with a message that names the
// matched rule and points at a sample target.
func TestWriteErrorMapsSafetyRejectionsEndToEnd(t *testing.T) {
	rules, err := safety.DefaultRules()
	require.NoError(t, err)
	checker, err := safety.NewChecker(rules)
	require.NoError(t, err)

	t.Run("production hostname", func(t *testing.T) {
		rec := httptest.NewRecorder()

		routes.WriteError(rec, checker.CheckHostname("https://app.acme.com"))

		require.Equal(t, http.StatusBadRequest, rec.Code)
		var body errBody
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
		require.Equal(t, "production_hostname", body.Error.Code)
		require.Contains(t, body.Error.Message, "known_saas_production_domain")
		require.Contains(t, body.Error.Message, "target-web")
	})

	t.Run("production database credentials", func(t *testing.T) {
		rec := httptest.NewRecorder()

		cfg := map[string]any{"env": map[string]any{"DATABASE_URL": "postgres://admin:hunter2@db.internal:5432/app"}}
		routes.WriteError(rec, safety.CheckProjectConfig(context.Background(), cfg))

		require.Equal(t, http.StatusBadRequest, rec.Code)
		var body errBody
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
		require.Equal(t, "production_database_credentials", body.Error.Code)
		require.Contains(t, body.Error.Message, "env.DATABASE_URL")
		require.NotContains(t, body.Error.Message, "hunter2")
	})
}

func TestWriteErrorIncludesDetailsWhenPresent(t *testing.T) {
	rec := httptest.NewRecorder()

	routes.WriteError(rec, apperr.WithDetails(apperr.ErrInvalidInput, map[string]any{"field": "email"}))

	var body errBody
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.Equal(t, "invalid_input", body.Error.Code)
	require.Equal(t, map[string]any{"field": "email"}, body.Error.Details)
}
