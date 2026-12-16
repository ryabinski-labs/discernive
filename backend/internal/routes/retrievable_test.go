// Wire-level tests for `retrievable` on a finding's evidence items.
//
// These exist separately from internal/reports' own tests because the field
// reaches a client through a JSON shape that is not obvious: findingResponse
// embeds models.Finding, which has its own `evidence`, and declares an outer
// `Evidence` of a different type with the same JSON name. encoding/json
// resolves that collision in favour of the shallower field — so the outer one
// wins and models.Finding stays an exact mirror of the runner's wire schema.
// That is a real rule of the language and not a trick, but it is invisible at
// the call site, and getting it wrong yields either a duplicated key or a
// silently dropped field. Asserting on the decoded bytes is the only way to
// know which happened.
package routes_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

// retrievableWire decodes only what these tests are about. `retrievable` is
// a *bool because its absence is a third state, distinct from false.
type retrievableWire struct {
	Findings []struct {
		ID       string `json:"id"`
		Evidence []struct {
			Kind        string `json:"kind"`
			Ref         string `json:"ref"`
			Captured    *bool  `json:"captured"`
			Retrievable *bool  `json:"retrievable"`
		} `json:"evidence"`
	} `json:"findings"`
}

// GET /runs/{id}/findings always knows its run, so every evidence item comes
// back with an answer. The fixture stores the artifact one finding cites and
// not the other's, so a single response carries both answers — which is the
// point: these are per-artifact facts, not a per-response mode.
func TestListFindings_WireCarriesRetrievablePerArtifact(t *testing.T) {
	fx := newReportFixture(t)
	fx.stack.putEvidence(t, fx.runID, "evidence-"+fx.highFP)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	status, body := getJSON(t, srv.Client(), http.MethodGet, srv.URL+"/runs/"+fx.runID+"/findings", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var list retrievableWire
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)
	require.Len(t, list.Findings[0].Evidence, 1)

	// The embedded and outer `evidence` must not both serialise. A duplicate
	// key is legal JSON and every parser here resolves it last-wins, which
	// means decoding cannot detect it — Go emits the embedded struct's fields
	// before the outer ones, so the retrievable list would win and the
	// assertions below would pass with a payload carrying each evidence array
	// twice. Only the raw bytes show it. The fixture gives every finding
	// exactly one evidence list, so the count is one per finding: the scored
	// one plus the unconfirmed one this route also returns.
	require.Equal(t, 2, strings.Count(string(body), `"evidence":`),
		"models.Finding's own evidence list must be shadowed, not emitted alongside")

	item := list.Findings[0].Evidence[0]
	require.NotNil(t, item.Retrievable, "the run is known, so the field must be present")
	require.True(t, *item.Retrievable)
	require.Equal(t, "evidence-"+fx.highFP, item.Ref)
}

// The same route, same finding, when the artifact never made it to storage.
// This is the state that used to render as an unqualified "Captured".
func TestListFindings_WireSaysNotRetrievableWhenNothingWasStored(t *testing.T) {
	fx := newReportFixture(t)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	status, body := getJSON(t, srv.Client(), http.MethodGet, srv.URL+"/runs/"+fx.runID+"/findings", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var list retrievableWire
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)
	require.NotNil(t, list.Findings[0].Evidence[0].Retrievable)
	require.False(t, *list.Findings[0].Evidence[0].Retrievable)
}

// GET /findings/{id} carries no run of its own. With ?run_id it can answer;
// without, the key must be absent entirely — `omitempty` on a nil pointer —
// so a client can tell "not retrievable" from "not asked".
func TestGetFinding_WireOmitsRetrievableWithoutRunID(t *testing.T) {
	fx := newReportFixture(t)
	fx.stack.putEvidence(t, fx.runID, "evidence-"+fx.highFP)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/findings", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var list retrievableWire
	require.NoError(t, json.Unmarshal(body, &list))
	id := list.Findings[0].ID

	// Without the run: no answer, and the key is not in the payload at all.
	status, body = getJSON(t, client, http.MethodGet, srv.URL+"/findings/"+id, fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)
	require.NotContains(t, string(body), `"retrievable"`,
		"absent means unasked; emitting false here would state a fact about a run nobody named")

	// With the run: the same finding, answered.
	status, body = getJSON(t, client, http.MethodGet, srv.URL+"/findings/"+id+"?run_id="+fx.runID, fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var single struct {
		Evidence []struct {
			Retrievable *bool `json:"retrievable"`
		} `json:"evidence"`
	}
	require.NoError(t, json.Unmarshal(body, &single))
	require.Len(t, single.Evidence, 1)
	require.NotNil(t, single.Evidence[0].Retrievable)
	require.True(t, *single.Evidence[0].Retrievable)
}
