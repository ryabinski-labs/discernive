package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// RunCapabilityResult is the run-capability-result item (§8.5): PK =
// RUN#<run_id>, SK = CAP#<capability_key>. GSI1PK/GSI1SK are set on every
// write so the result is visible in the GSI1 capability-history view (see
// QueryCapabilityHistory) — one capability's score trend across every run
// of its project.
//
// DimensionScores/Confidence are the original rollup fields (a capability's
// overall confidence and a per-dimension score-only snapshot, used by the
// GSI1 trend view). Dimensions carries the full per-(capability, dimension)
// detail — confidence, blocked_reason, rationale, scenarios_run and the
// finding fingerprints that dimension surfaced — everything
// internal/reports needs to rebuild a models.DimensionResult per dimension
// for internal/scoring.Score (report.go/findings.go, api-report-findings).
// The two representations are kept side by side rather than merged: nothing
// that reads DimensionScores/Confidence today needs the richer shape, and a
// single item still holds both without conflict (one item per
// (run, capability), per §8.5's SK schema).
type RunCapabilityResult struct {
	RunID           string             `dynamodbav:"run_id" json:"run_id"`
	ProjectID       string             `dynamodbav:"project_id" json:"project_id"`
	CapabilityKey   string             `dynamodbav:"capability_key" json:"capability_key"`
	RunTimestamp    string             `dynamodbav:"run_timestamp" json:"run_timestamp"`
	DimensionScores map[string]float64 `dynamodbav:"dimension_scores" json:"dimension_scores"`
	Confidence      float64            `dynamodbav:"confidence" json:"confidence"`

	// Dimensions is one entry per dimension this capability was evaluated
	// on during this run — see RunCapabilityResultDimension.
	Dimensions []RunCapabilityResultDimension `dynamodbav:"dimensions,omitempty" json:"dimensions,omitempty"`
	// Capability and Findings are immutable run-owned snapshots. Project-level
	// capability/finding rows remain mutable projections for the current view,
	// but historical reports read these copies.
	Capability *models.Capability `dynamodbav:"capability,omitempty" json:"capability,omitempty"`
	Findings   []models.Finding   `dynamodbav:"findings,omitempty" json:"findings,omitempty"`

	PK     string `dynamodbav:"PK" json:"-"`
	SK     string `dynamodbav:"SK" json:"-"`
	GSI1PK string `dynamodbav:"GSI1PK" json:"-"`
	GSI1SK string `dynamodbav:"GSI1SK" json:"-"`
}

// RunCapabilityResultDimension mirrors models.DimensionResult (PRD Appendix
// C) for one (capability, dimension) pair scored during a run.
type RunCapabilityResultDimension struct {
	Dimension           string   `dynamodbav:"dimension" json:"dimension"`
	Score               int      `dynamodbav:"score,omitempty" json:"score,omitempty"`
	Confidence          string   `dynamodbav:"confidence" json:"confidence"`
	BlockedReason       string   `dynamodbav:"blocked_reason,omitempty" json:"blocked_reason,omitempty"`
	Rationale           string   `dynamodbav:"rationale,omitempty" json:"rationale,omitempty"`
	ScenariosRun        *int     `dynamodbav:"scenarios_run,omitempty" json:"scenarios_run,omitempty"`
	FindingFingerprints []string `dynamodbav:"finding_fingerprints,omitempty" json:"finding_fingerprints,omitempty"`
}

// PutRunCapabilityResult creates or replaces one capability's scored result
// for one run.
func (c *Client) PutRunCapabilityResult(ctx context.Context, r RunCapabilityResult) error {
	if r.RunID == "" || r.ProjectID == "" || r.CapabilityKey == "" || r.RunTimestamp == "" {
		return fmt.Errorf("db: PutRunCapabilityResult: %w: run_id, project_id, capability_key and run_timestamp are required", apperr.ErrInvalidInput)
	}
	r.PK = runPK(r.RunID)
	r.SK = capabilitySK(r.CapabilityKey)
	r.GSI1PK = gsi1PK(r.ProjectID, r.CapabilityKey)
	r.GSI1SK = r.RunTimestamp

	item, err := attributevalue.MarshalMap(r)
	if err != nil {
		return fmt.Errorf("db: PutRunCapabilityResult: marshaling run=%s cap=%s: %w", r.RunID, r.CapabilityKey, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutRunCapabilityResult run=%s cap=%s: %w", r.RunID, r.CapabilityKey, err)
	}
	return nil
}

// GetRunCapabilityResult fetches one capability's scored result for one
// run. Returns apperr.ErrNotFound if no such result exists.
func (c *Client) GetRunCapabilityResult(ctx context.Context, runID, capabilityKey string) (RunCapabilityResult, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(runPK(runID), capabilitySK(capabilityKey)),
	})
	if err != nil {
		return RunCapabilityResult{}, fmt.Errorf("db: GetRunCapabilityResult run=%s cap=%s: %w", runID, capabilityKey, err)
	}
	if out.Item == nil {
		return RunCapabilityResult{}, fmt.Errorf("db: GetRunCapabilityResult run=%s cap=%s: %w", runID, capabilityKey, apperr.ErrNotFound)
	}

	var r RunCapabilityResult
	if err := attributevalue.UnmarshalMap(out.Item, &r); err != nil {
		return RunCapabilityResult{}, fmt.Errorf("db: GetRunCapabilityResult run=%s cap=%s: unmarshaling: %w", runID, capabilityKey, err)
	}
	return r, nil
}

// ListRunCapabilityResults returns every capability's scored result for one
// run.
func (c *Client) ListRunCapabilityResults(ctx context.Context, runID string) ([]RunCapabilityResult, error) {
	items, err := c.queryByPrefix(ctx, runPK(runID), prefixCap)
	if err != nil {
		return nil, fmt.Errorf("db: ListRunCapabilityResults run=%s: %w", runID, err)
	}

	results := make([]RunCapabilityResult, 0, len(items))
	for _, item := range items {
		var r RunCapabilityResult
		if err := attributevalue.UnmarshalMap(item, &r); err != nil {
			return nil, fmt.Errorf("db: ListRunCapabilityResults run=%s: unmarshaling: %w", runID, err)
		}
		results = append(results, r)
	}
	return results, nil
}

// QueryCapabilityHistory returns one capability's scored result from every
// run of its project, via GSI1, newest run first — the per-capability score
// trend §8.5 describes.
func (c *Client) QueryCapabilityHistory(ctx context.Context, projectID, capabilityKey string) ([]RunCapabilityResult, error) {
	items, err := c.queryIndex(ctx, GSI1Name, AttrGSI1PK, gsi1PK(projectID, capabilityKey), true)
	if err != nil {
		return nil, fmt.Errorf("db: QueryCapabilityHistory project=%s cap=%s: %w", projectID, capabilityKey, err)
	}

	results := make([]RunCapabilityResult, 0, len(items))
	for _, item := range items {
		var r RunCapabilityResult
		if err := attributevalue.UnmarshalMap(item, &r); err != nil {
			return nil, fmt.Errorf("db: QueryCapabilityHistory project=%s cap=%s: unmarshaling: %w", projectID, capabilityKey, err)
		}
		results = append(results, r)
	}
	return results, nil
}
