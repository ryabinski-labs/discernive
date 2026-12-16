package projects_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
)

// ADR 0051 item 1. AllowedOrigins is what lets a capability be probed
// somewhere other than base_url or api_base_url, so it widens what one project
// may dial and is the new place that argument lives. Every entry therefore
// clears the identical gate base_url clears: safety.Checker.CheckHostname and
// the operator's production destination policy.
//
// The containment property this buys is specific and worth stating exactly. A
// capability's origin is written by a model, from repository evidence. This
// list is written by the operator. A model may *name* an origin; only an
// operator may authorize one, and capabilities.ResolveOrigin demotes any claim
// that is not on this list rather than dialing it. What this list does not do
// is make the hostname gate stricter than it is for base_url — that gate
// refuses production-looking hosts, not private or link-local addresses, and
// changing that is a separate decision with its own argument. Parity with
// base_url is the contract, and parity is what the table below asserts.

func TestCreateProject_AllowedOriginsIsOptional(t *testing.T) {
	svc, tenantID := newTestService(t)

	p, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)
	require.Empty(t, p.AllowedOrigins,
		"a single-origin product must keep working with nothing configured; an unset allowlist is not an error")
}

func TestCreateProject_AllowedOriginsAreStoredWhenValid(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.AllowedOrigins = []string{"http://target-api:7102", "http://target-bootstrap:7103"}

	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, []string{"http://target-api:7102", "http://target-bootstrap:7103"}, p.AllowedOrigins)
}

// The one that matters. If an entry here ever stops clearing base_url's gate,
// this field becomes a way to aim a run at a host the operator's policy exists
// to refuse — reachable by anyone who can set only allowed_origins.
func TestCreateProject_EveryAllowedOriginClearsTheSameGateAsBaseURL(t *testing.T) {
	for _, target := range []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://localhost:8080",
		"http://127.0.0.1:9200",
		"http://[::1]:8080",
		"https://example.test/api",
		"not a url",
		"ftp://files.example.test",
	} {
		t.Run(target, func(t *testing.T) {
			svcBase, tenantBase := newTestService(t)
			inBase := validInput()
			inBase.BaseURL = target
			_, errBase := svcBase.CreateProject(context.Background(), tenantBase, inBase)

			svcOrigins, tenantOrigins := newTestService(t)
			inOrigins := validInput()
			inOrigins.AllowedOrigins = []string{target}
			_, errOrigins := svcOrigins.CreateProject(context.Background(), tenantOrigins, inOrigins)

			require.Equal(t, errBase != nil, errOrigins != nil,
				"allowed_origins entry %q must be accepted or refused exactly as base_url is (base_url err: %v, allowed_origins err: %v)",
				target, errBase, errOrigins)
		})
	}
}

// A list is not one value, and the characteristic failure of a list is that
// only the first element gets checked. One refused entry among accepted ones
// must refuse the whole write.
//
// The refused entry is a production-looking hostname because that is what the
// gate actually refuses. safety.Checker.CheckHostname is a production-target
// guard, not an IP filter — http://169.254.169.254 is accepted for base_url
// today, and this field is deliberately no stricter and no looser than
// base_url. Widening the checker is a separate change with a separate
// argument; what is asserted here is parity, which is the property ADR 0051
// relies on.
func TestCreateProject_OneRefusedAllowedOriginRefusesTheWholeList(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.AllowedOrigins = []string{"http://target-api:7102", "https://acme.com"}

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.Error(t, err, "an accepted first entry must not carry a refused second one past the gate")
	require.ErrorIs(t, err, apperr.ErrProductionHostname)
}

// A form that submits an empty row must not fail the write, and a list of
// nothing but empty rows must not be stored as a list of one blank origin —
// a blank in an origin allowlist is not a permission, and storing one would
// leave the runner deciding what "" means.
func TestCreateProject_BlankAllowedOriginsAreDroppedNotRefused(t *testing.T) {
	svc, tenantID := newTestService(t)

	in := validInput()
	in.AllowedOrigins = []string{"", "http://target-api:7102", "   "}
	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, []string{"http://target-api:7102"}, p.AllowedOrigins)

	blankOnly, tenantBlank := newTestService(t)
	inBlank := validInput()
	inBlank.AllowedOrigins = []string{"", "  "}
	pBlank, err := blankOnly.CreateProject(context.Background(), tenantBlank, inBlank)
	require.NoError(t, err)
	require.Empty(t, pBlank.AllowedOrigins, "a list of blanks attests nothing, and must be stored as nothing")
}

func TestCreateProject_AllowedOriginsAreSubjectToTheProductionAllowlist(t *testing.T) {
	policy, err := projects.NewProductionTargetPolicy(true, []string{"allowed.example.test"}, false)
	require.NoError(t, err)
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithProductionTargetPolicy(policy))

	in := validInput()
	in.BaseURL = "https://allowed.example.test"
	in.TargetEnvironment = projects.TargetEnvironmentProduction
	in.ProductionAuthorization = true
	in.NonProductionAttestation = false
	in.AllowedOrigins = []string{"https://not-allowed.example.test"}

	_, err = svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrProductionTargetNotAuthorized,
		"an allowlisted web origin must not smuggle in a non-allowlisted extra origin")
}

func TestUpdateProject_AllowedOriginsCanBeSetAndCleared(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	set := []string{"http://target-api:7102"}
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{AllowedOrigins: &set})
	require.NoError(t, err)
	require.Equal(t, set, updated.AllowedOrigins)

	cleared := []string{}
	updated, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{AllowedOrigins: &cleared})
	require.NoError(t, err)
	require.Empty(t, updated.AllowedOrigins)
}

// The gate has to hold on the patch path too, not only at creation — a
// project created safely and then widened is the same hole.
func TestUpdateProject_ARefusedAllowedOriginIsRefused(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	refused := []string{"https://acme.com"}
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{AllowedOrigins: &refused})
	require.ErrorIs(t, err, apperr.ErrProductionHostname)
}
