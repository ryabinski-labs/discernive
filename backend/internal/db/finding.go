package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// FindingEvidenceRef is one piece of proof attached to a Finding — the
// storage-layer mirror of models.EvidenceItem (kept as its own type, with
// dynamodbav tags, rather than reusing models.EvidenceItem directly: that
// package mirrors the runner's wire JSON schema, this one mirrors what gets
// stored). A Finding must carry at least one (docs/CONVENTIONS.md hard
// invariant 2; enforced here by PutFinding, not just at the runner
// boundary).
type FindingEvidenceRef struct {
	Kind    string `dynamodbav:"kind" json:"kind"`
	Ref     string `dynamodbav:"ref" json:"ref"`
	Caption string `dynamodbav:"caption,omitempty" json:"caption,omitempty"`

	// Captured mirrors models.EvidenceItem.Captured, including its nil case:
	// findings written before the runner reconciled cited refs have no
	// value, and that absence has to survive storage. Storing nil as false
	// would convert "we never checked" into "we checked and it is missing".
	Captured *bool `dynamodbav:"captured,omitempty" json:"captured,omitempty"`
}

// FindingLocation mirrors models.Location.
type FindingLocation struct {
	Kind  string `dynamodbav:"kind" json:"kind"`
	Value string `dynamodbav:"value" json:"value"`
	Line  int    `dynamodbav:"line,omitempty" json:"line,omitempty"`
}

// FindingRecommendation mirrors models.Recommendation.
type FindingRecommendation struct {
	Summary        string `dynamodbav:"summary" json:"summary"`
	Location       string `dynamodbav:"location" json:"location"`
	TargetBehavior string `dynamodbav:"target_behavior,omitempty" json:"target_behavior,omitempty"`
}

// FindingCause mirrors models.Cause. A pointer on Finding below, because
// "no cause was established" and "a cause with an empty statement" are
// different facts and only one of them is a complete finding.
type FindingCause struct {
	Statement   string `dynamodbav:"statement" json:"statement"`
	Basis       string `dynamodbav:"basis" json:"basis"`
	EvidenceRef string `dynamodbav:"evidence_ref,omitempty" json:"evidence_ref,omitempty"`
}

// Finding is the Finding item (§8.5): PK = PROJECT#<id>, SK =
// FINDING#<fingerprint>. The fingerprint is a stable hash of the finding's
// identity (capability + location + defect shape) so the same underlying
// issue reported across runs updates one item's lifecycle rather than
// creating a duplicate.
type Finding struct {
	ProjectID   string `dynamodbav:"project_id" json:"project_id"`
	Fingerprint string `dynamodbav:"fingerprint" json:"fingerprint"`
	State       string `dynamodbav:"state" json:"state"` // open, dismissed, wontfix, fixed
	Severity    string `dynamodbav:"severity" json:"severity"`
	FirstSeenAt string `dynamodbav:"first_seen_at" json:"first_seen_at"`
	LastSeenAt  string `dynamodbav:"last_seen_at" json:"last_seen_at"`
	IssueURL    string `dynamodbav:"issue_url,omitempty" json:"issue_url,omitempty"`

	// The remaining fields mirror models.Finding (PRD Appendix B) — the
	// content of the finding itself, as opposed to its lifecycle tracking
	// above.
	CapabilityKey     string                `dynamodbav:"capability_key,omitempty" json:"capability_key,omitempty"`
	Dimension         string                `dynamodbav:"dimension,omitempty" json:"dimension,omitempty"`
	FindingType       string                `dynamodbav:"finding_type,omitempty" json:"finding_type,omitempty"`
	Title             string                `dynamodbav:"title,omitempty" json:"title,omitempty"`
	UserImpact        string                `dynamodbav:"user_impact,omitempty" json:"user_impact,omitempty"`
	Location          FindingLocation       `dynamodbav:"location" json:"location"`
	ExpectedBehavior  string                `dynamodbav:"expected_behavior,omitempty" json:"expected_behavior,omitempty"`
	ObservedBehavior  string                `dynamodbav:"observed_behavior,omitempty" json:"observed_behavior,omitempty"`
	ReproductionSteps []string              `dynamodbav:"reproduction_steps,omitempty" json:"reproduction_steps,omitempty"`
	Evidence          []FindingEvidenceRef  `dynamodbav:"evidence" json:"evidence"`
	Recommendation    FindingRecommendation `dynamodbav:"recommendation" json:"recommendation"`
	EffortEstimate    string                `dynamodbav:"effort_estimate,omitempty" json:"effort_estimate,omitempty"`
	Source            string                `dynamodbav:"source,omitempty" json:"source,omitempty"`
	Confidence        string                `dynamodbav:"confidence,omitempty" json:"confidence,omitempty"`

	// Cause is why the defect happens, with the provenance of that claim —
	// see models.Cause. Nil for a finding that reproduces without one, which
	// is a complete finding and the right thing to store when nobody opened
	// the code.
	//
	// A finding written before this field existed unmarshals with Cause nil,
	// which is the correct reading of it: that run established no cause.
	Cause *FindingCause `dynamodbav:"cause,omitempty" json:"cause,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutFinding creates or replaces a finding under its owning project.
// Returns apperr.ErrInvalidInput if project_id, fingerprint, or a non-empty
// evidence list are missing — a finding with no evidence is never
// persisted (docs/CONVENTIONS.md hard invariant 2, AC5).
func (c *Client) PutFinding(ctx context.Context, f Finding) error {
	if f.ProjectID == "" || f.Fingerprint == "" {
		return fmt.Errorf("db: PutFinding: %w: project_id and fingerprint are required", apperr.ErrInvalidInput)
	}
	if len(f.Evidence) == 0 {
		return fmt.Errorf("db: PutFinding: %w: evidence must have at least one item", apperr.ErrInvalidInput)
	}
	if f.Recommendation.Location == "" {
		return fmt.Errorf("db: PutFinding: %w: recommendation.location is required", apperr.ErrInvalidInput)
	}
	f.PK = projectPK(f.ProjectID)
	f.SK = findingSK(f.Fingerprint)

	item, err := attributevalue.MarshalMap(f)
	if err != nil {
		return fmt.Errorf("db: PutFinding: marshaling %s: %w", f.Fingerprint, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutFinding %s: %w", f.Fingerprint, err)
	}
	return nil
}

// GetFinding fetches a finding by project and fingerprint. Returns
// apperr.ErrNotFound if no such finding exists.
func (c *Client) GetFinding(ctx context.Context, projectID, fingerprint string) (Finding, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(projectPK(projectID), findingSK(fingerprint)),
	})
	if err != nil {
		return Finding{}, fmt.Errorf("db: GetFinding %s: %w", fingerprint, err)
	}
	if out.Item == nil {
		return Finding{}, fmt.Errorf("db: GetFinding %s: %w", fingerprint, apperr.ErrNotFound)
	}

	var f Finding
	if err := attributevalue.UnmarshalMap(out.Item, &f); err != nil {
		return Finding{}, fmt.Errorf("db: GetFinding %s: unmarshaling: %w", fingerprint, err)
	}
	return f, nil
}

// ListFindingsByProject returns every finding for a project.
func (c *Client) ListFindingsByProject(ctx context.Context, projectID string) ([]Finding, error) {
	items, err := c.queryByPrefix(ctx, projectPK(projectID), prefixFinding)
	if err != nil {
		return nil, fmt.Errorf("db: ListFindingsByProject %s: %w", projectID, err)
	}

	findings := make([]Finding, 0, len(items))
	for _, item := range items {
		var f Finding
		if err := attributevalue.UnmarshalMap(item, &f); err != nil {
			return nil, fmt.Errorf("db: ListFindingsByProject %s: unmarshaling: %w", projectID, err)
		}
		findings = append(findings, f)
	}
	return findings, nil
}
