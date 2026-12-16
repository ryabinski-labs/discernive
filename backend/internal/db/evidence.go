package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

// Evidence is the Evidence item (§8.5): PK = RUN#<run_id>, SK =
// EVID#<id>. Points at the artifact (screenshot, HAR, trace, log) stored in
// S3 under a per-tenant prefix — this package stores only the pointer and
// metadata, never the artifact bytes.
//
// Caption is the one free-text field on this item (per docs/PRD.md Appendix
// B's finding evidence shape) — a specialist's short description of what
// the artifact shows, occasionally quoting a captured value (a response
// header, a log line). PutEvidence is this package's evidence writer per
// docs/CONVENTIONS.md invariant 8, and it runs Caption through
// redact.MustRedactBeforeWrite before the item is marshaled, so a secret
// that made it into a caption never reaches DynamoDB.
type Evidence struct {
	RunID       string `dynamodbav:"run_id" json:"run_id"`
	EvidenceID  string `dynamodbav:"evidence_id" json:"evidence_id"`
	Kind        string `dynamodbav:"kind" json:"kind"` // screenshot, har, trace, log
	S3Key       string `dynamodbav:"s3_key" json:"s3_key"`
	ContentType string `dynamodbav:"content_type" json:"content_type"`
	CapturedAt  string `dynamodbav:"captured_at" json:"captured_at"`
	Caption     string `dynamodbav:"caption,omitempty" json:"caption,omitempty"`

	// SHA256 is the hex digest over the stored bytes, and SizeBytes their
	// length. Both are recomputed by the control plane over the body it
	// actually received (internal/runs' persistEvidence) rather than
	// copied from the hand-off: a digest a caller supplied for its own
	// content proves nothing, so it is verified and re-derived, never
	// trusted. Empty on items written before this field existed.
	SHA256    string `dynamodbav:"sha256,omitempty" json:"sha256,omitempty"`
	SizeBytes int    `dynamodbav:"size_bytes,omitempty" json:"size_bytes,omitempty"`

	// Call is what the runner performed to obtain this artifact. See
	// EvidenceCall — it is the record a finding's reproduction steps can be
	// checked against, and nil when there is no answer rather than when the
	// answer is "nothing".
	Call *EvidenceCall `dynamodbav:"call,omitempty" json:"call,omitempty"`

	// CallWithdrawn is true when the runner once recorded a call for this
	// artifact and then took it back: a later capture produced byte-identical
	// bytes from a different action, so it withdrew the attribution rather
	// than pick a winner (runner/src/evidence/recorder.ts).
	//
	// It exists because a nil Call otherwise carries two facts a reader cannot
	// separate — "no call was ever recorded", which is true of a browser page
	// and of any run older than the field, and "two were, and neither can be
	// claimed". #340 is the second read as the first: a live screenshot showed
	// no call between two siblings that had theirs, and nothing said why.
	CallWithdrawn bool `dynamodbav:"call_withdrawn,omitempty" json:"call_withdrawn,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// EvidenceCall is the target interaction that produced one artifact, as the
// runner recorded it at the point of the call
// (runner/src/evidence/recorder.ts).
//
// Why this is stored rather than derived from Caption: the caption has always
// carried the same facts as prose ("GET /api/notes → 200"), but a formatted
// string cannot be rendered as a step, grouped, or compared. More to the
// point, a finding's reproduction_steps is written by the model — it is the
// model's account of what it did, trusted for exactly the reason confidence
// was trusted before docs/adr/0025. This is the independent record.
//
// It carries no headers, deliberately. The request headers hold the run's
// session and its injected credentials, and unlike a captured body these
// fields are structure that gets rendered verbatim rather than passed through
// redact.MustRedactBeforeWrite. Authenticated says whether a session was
// attached, which is what a reader needs to reproduce the call, without
// carrying the credential that satisfied it.
type EvidenceCall struct {
	// Method is empty for a screenshot: a rendered page has a path but no
	// method or status of its own.
	Method string `dynamodbav:"method,omitempty" json:"method,omitempty"`
	Path   string `dynamodbav:"path" json:"path"`
	Status int    `dynamodbav:"status,omitempty" json:"status,omitempty"`
	// Authenticated is a pointer so "the call carried no session" stays
	// distinguishable from "this run never recorded the auth mode" — the same
	// absent-is-not-false rule the rest of this read path follows.
	Authenticated *bool `dynamodbav:"authenticated,omitempty" json:"authenticated,omitempty"`
}

// PutEvidence records one evidence artifact's pointer and metadata under
// its owning run. This is the evidence writer named in
// docs/CONVENTIONS.md invariant 8: knownSecrets is the run's set of
// literal secret values (its injected project credentials), and every item
// written here has its free-text Caption passed through
// redact.MustRedactBeforeWrite first — callers never need to redact a
// caption themselves before calling this.
func (c *Client) PutEvidence(ctx context.Context, e Evidence, knownSecrets ...string) error {
	if e.RunID == "" || e.EvidenceID == "" {
		return fmt.Errorf("db: PutEvidence: %w: run_id and evidence_id are required", apperr.ErrInvalidInput)
	}
	e.PK = runPK(e.RunID)
	e.SK = evidenceSK(e.EvidenceID)
	e.Caption = redact.MustRedactBeforeWrite(ctx, e.Caption, knownSecrets)

	item, err := attributevalue.MarshalMap(e)
	if err != nil {
		return fmt.Errorf("db: PutEvidence: marshaling run=%s id=%s: %w", e.RunID, e.EvidenceID, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutEvidence run=%s id=%s: %w", e.RunID, e.EvidenceID, err)
	}
	return nil
}

// GetEvidence fetches one evidence artifact's pointer and metadata. Returns
// apperr.ErrNotFound if no such evidence exists.
func (c *Client) GetEvidence(ctx context.Context, runID, evidenceID string) (Evidence, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(runPK(runID), evidenceSK(evidenceID)),
	})
	if err != nil {
		return Evidence{}, fmt.Errorf("db: GetEvidence run=%s id=%s: %w", runID, evidenceID, err)
	}
	if out.Item == nil {
		return Evidence{}, fmt.Errorf("db: GetEvidence run=%s id=%s: %w", runID, evidenceID, apperr.ErrNotFound)
	}

	var e Evidence
	if err := attributevalue.UnmarshalMap(out.Item, &e); err != nil {
		return Evidence{}, fmt.Errorf("db: GetEvidence run=%s id=%s: unmarshaling: %w", runID, evidenceID, err)
	}
	return e, nil
}

// ListEvidenceByRun returns every evidence artifact captured during a run.
func (c *Client) ListEvidenceByRun(ctx context.Context, runID string) ([]Evidence, error) {
	items, err := c.queryByPrefix(ctx, runPK(runID), prefixEvidence)
	if err != nil {
		return nil, fmt.Errorf("db: ListEvidenceByRun run=%s: %w", runID, err)
	}

	evidence := make([]Evidence, 0, len(items))
	for _, item := range items {
		var e Evidence
		if err := attributevalue.UnmarshalMap(item, &e); err != nil {
			return nil, fmt.Errorf("db: ListEvidenceByRun run=%s: unmarshaling: %w", runID, err)
		}
		evidence = append(evidence, e)
	}
	return evidence, nil
}
