package routes_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

type findingWire struct {
	ID            string `json:"id"`
	CapabilityKey string `json:"capability_key"`
	Dimension     string `json:"dimension"`
	Severity      string `json:"severity"`
	Evidence      []struct {
		Kind string `json:"kind"`
		Ref  string `json:"ref"`
	} `json:"evidence"`
	Recommendation struct {
		Summary  string `json:"summary"`
		Location string `json:"location"`
	} `json:"recommendation"`
	Source string `json:"source"`
}

type findingsListWire struct {
	Findings            []findingWire `json:"findings"`
	UnconfirmedFindings struct {
		Count    int           `json:"count"`
		Findings []findingWire `json:"findings"`
	} `json:"unconfirmed_findings"`
}

// --- AC3 ---

func TestFindings_FiltersAndEvidenceInvariant(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	baseURL := srv.URL + "/runs/" + fx.runID + "/findings"

	// No filter: the one scored (reproduced, high, functional) finding is
	// present; the unconfirmed one is not (AC4, asserted more fully below).
	status, body := getJSON(t, client, http.MethodGet, baseURL, fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var list findingsListWire
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)
	require.Equal(t, fx.capKey, list.Findings[0].CapabilityKey)

	// Every returned finding has >=1 evidence item and a non-empty
	// recommendation.location (AC3).
	for _, f := range list.Findings {
		require.NotEmptyf(t, f.Evidence, "finding %s has no evidence", f.ID)
		require.NotEmptyf(t, f.Recommendation.Location, "finding %s has empty recommendation.location", f.ID)
	}

	// dimension filter: functional matches, security does not.
	status, body = getJSON(t, client, http.MethodGet, baseURL+"?dimension=functional", fx.sessionTok)
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)

	status, body = getJSON(t, client, http.MethodGet, baseURL+"?dimension=security", fx.sessionTok)
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(body, &list))
	require.Empty(t, list.Findings)

	// severity filter: high matches, critical does not.
	status, body = getJSON(t, client, http.MethodGet, baseURL+"?severity=high", fx.sessionTok)
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)

	status, body = getJSON(t, client, http.MethodGet, baseURL+"?severity=critical", fx.sessionTok)
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(body, &list))
	require.Empty(t, list.Findings)

	// capability_id filter: the fixture's key matches, a random one doesn't.
	status, body = getJSON(t, client, http.MethodGet, baseURL+"?capability_id="+fx.capKey, fx.sessionTok)
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)

	status, body = getJSON(t, client, http.MethodGet, baseURL+"?capability_id=nonexistent-cap", fx.sessionTok)
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(body, &list))
	require.Empty(t, list.Findings)
}

// --- AC4 ---

func TestFindings_UnconfirmedPartitionedSeparately(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/findings", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var list findingsListWire
	require.NoError(t, json.Unmarshal(body, &list))

	require.Equal(t, 1, list.UnconfirmedFindings.Count)
	require.Len(t, list.UnconfirmedFindings.Findings, 1)
	require.Equal(t, string(models.FindingSourceUnconfirmed), list.UnconfirmedFindings.Findings[0].Source)

	// The unconfirmed finding never appears in the scored "findings" list.
	for _, f := range list.Findings {
		require.NotEqual(t, string(models.FindingSourceUnconfirmed), f.Source)
	}

	// ... and never inflates a dimension's finding_count on the report.
	reportStatus, reportBody := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/report", fx.sessionTok)
	require.Equal(t, http.StatusOK, reportStatus, "%s", reportBody)

	var report struct {
		Capabilities []struct {
			CapabilityKey string `json:"capability_key"`
			Dimensions    []struct {
				Dimension    string `json:"dimension"`
				FindingCount int    `json:"finding_count"`
			} `json:"dimensions"`
		} `json:"capabilities"`
		UnconfirmedFindings struct {
			Count int `json:"count"`
		} `json:"unconfirmed_findings"`
	}
	require.NoError(t, json.Unmarshal(reportBody, &report))
	require.Equal(t, 1, report.UnconfirmedFindings.Count)

	for _, c := range report.Capabilities {
		if c.CapabilityKey != fx.capKey {
			continue
		}
		for _, d := range c.Dimensions {
			if d.Dimension == "functional" {
				// One scored (reproduced) finding on this dimension; the
				// unconfirmed one must not be counted alongside it.
				require.Equal(t, 1, d.FindingCount)
			}
		}
	}
}

// --- GET /findings/{id} ---

func TestGetFinding_ReturnsEvidenceAndRoundTripsFromListID(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/findings", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var list findingsListWire
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list.Findings, 1)
	id := list.Findings[0].ID
	require.NotEmpty(t, id)

	status, body = getJSON(t, client, http.MethodGet, srv.URL+"/findings/"+id, fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var f findingWire
	require.NoError(t, json.Unmarshal(body, &f))
	require.Equal(t, id, f.ID)
	require.Equal(t, fx.capKey, f.CapabilityKey)
	require.NotEmpty(t, f.Evidence)
}

// --- UX-7 ---

// TestFindings_SeverityOrdered asserts GET /runs/{id}/findings returns the
// scored list severity-first (critical, high, medium, low) regardless of
// storage/insertion order — PRD UX-7's "prioritized fix list is exactly one
// click from every score surface": the ordering lives in the query itself,
// so no separate sort parameter or endpoint is needed for a score surface
// to link straight to a prioritized list.
func TestFindings_SeverityOrdered(t *testing.T) {
	fx := newReportFixture(t)

	// A second capability, so seeding its dimension results doesn't
	// overwrite (PutCapabilityDimensions replaces per capability) the
	// fixture's own functional/high finding on fx.capKey.
	capKey2 := "cap2-" + fx.runID

	// Seed out of severity order on purpose (low, then critical, then
	// medium) so a passing test can't be explained by insertion order.
	lowFP := "fp-low-" + fx.runID
	criticalFP := "fp-critical-" + fx.runID
	mediumFP := "fp-medium-" + fx.runID
	fx.stack.putCapability(t, fx.projectID, capKey2, models.CriticalityMedium)
	fx.stack.putFinding(t, fx.projectID, lowFP, capKey2, models.DimensionReliability, models.SeverityLow, models.FindingSourceReproduced)
	fx.stack.putFinding(t, fx.projectID, criticalFP, capKey2, models.DimensionReliability, models.SeverityCritical, models.FindingSourceReproduced)
	fx.stack.putFinding(t, fx.projectID, mediumFP, capKey2, models.DimensionReliability, models.SeverityMedium, models.FindingSourceReproduced)
	fx.stack.putDimensionResults(t, fx.runID, fx.projectID, capKey2, []models.DimensionResult{
		{
			CapabilityKey:       capKey2,
			Dimension:           models.DimensionReliability,
			Confidence:          models.ConfidenceTested,
			Rationale:           "multiple severities on purpose",
			FindingFingerprints: []string{lowFP, criticalFP, mediumFP},
		},
	})

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/findings", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var list findingsListWire
	require.NoError(t, json.Unmarshal(body, &list))

	// fx's own fixture finding (severity high, functional) plus the three
	// seeded above: expect critical, high, medium, low in that order.
	require.Len(t, list.Findings, 4)
	got := make([]string, len(list.Findings))
	for i, f := range list.Findings {
		got[i] = f.Severity
	}
	require.Equal(t, []string{"critical", "high", "medium", "low"}, got)
}

func TestGetFinding_UnknownIDReturns404(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	status, _ := getJSON(t, client, http.MethodGet, srv.URL+"/findings/"+fx.projectID+"::does-not-exist", fx.sessionTok)
	require.Equal(t, http.StatusNotFound, status)

	// A different tenant's project encoded into an otherwise well-formed id
	// must also 404, never leak via a 403/200.
	otherTenant := "tenant-c-" + fx.runID
	otherSession := fx.stack.sessionToken(t, otherTenant)
	status, _ = getJSON(t, client, http.MethodGet, srv.URL+"/findings/"+fx.projectID+"::"+fx.highFP, otherSession)
	require.Equal(t, http.StatusNotFound, status)
}
