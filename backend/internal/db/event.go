package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// RunEvent is the Run event item (§8.5): PK = RUN#<run_id>, SK =
// EVENT#<seq>. Backs the live run timeline (FR — UX-1); TTL 90d per §8.5,
// enforced via the table's TTL attribute (expires_at) once configured in
// infra, not by this package.
type RunEvent struct {
	RunID string `dynamodbav:"run_id" json:"run_id"`
	Seq   int64  `dynamodbav:"seq" json:"seq"`
	Phase string `dynamodbav:"phase" json:"phase"`
	// EventType is the named event this item carries on the live SSE
	// timeline — the SSE "event:" field (see internal/runs) — e.g.
	// "run_started", "phase_update", "run_completed". Distinct from Phase,
	// which names the run pipeline phase (intake, comprehension, ...) an
	// event occurred during; EventType names the *kind* of event.
	EventType string `dynamodbav:"event_type" json:"event_type"`
	Message   string `dynamodbav:"message" json:"message"`
	Timestamp string `dynamodbav:"timestamp" json:"timestamp"`
	ExpiresAt int64  `dynamodbav:"expires_at" json:"expires_at"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutRunEvent appends one event to a run's timeline. Events are
// append-only: seq must be unique per run (callers own sequencing — e.g. a
// monotonic counter on the run's SDKMessage stream), so PutRunEvent uses a
// conditional put that fails rather than silently overwriting an existing
// seq.
func (c *Client) PutRunEvent(ctx context.Context, e RunEvent) error {
	if e.RunID == "" {
		return fmt.Errorf("db: PutRunEvent: %w: run_id is required", apperr.ErrInvalidInput)
	}
	e.PK = runPK(e.RunID)
	e.SK = eventSK(e.Seq)

	item, err := attributevalue.MarshalMap(e)
	if err != nil {
		return fmt.Errorf("db: PutRunEvent: marshaling run=%s seq=%d: %w", e.RunID, e.Seq, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName:           aws.String(c.tableName),
		Item:                item,
		ConditionExpression: aws.String("attribute_not_exists(#pk)"),
		ExpressionAttributeNames: map[string]string{
			"#pk": AttrPK,
		},
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: PutRunEvent run=%s seq=%d: %w", e.RunID, e.Seq, apperr.ErrConflict)
		}
		return fmt.Errorf("db: PutRunEvent run=%s seq=%d: %w", e.RunID, e.Seq, err)
	}
	return nil
}

// ListRunEvents returns a run's timeline in event order (oldest first).
func (c *Client) ListRunEvents(ctx context.Context, runID string) ([]RunEvent, error) {
	items, err := c.queryByPrefix(ctx, runPK(runID), prefixEvent)
	if err != nil {
		return nil, fmt.Errorf("db: ListRunEvents run=%s: %w", runID, err)
	}

	events := make([]RunEvent, 0, len(items))
	for _, item := range items {
		var e RunEvent
		if err := attributevalue.UnmarshalMap(item, &e); err != nil {
			return nil, fmt.Errorf("db: ListRunEvents run=%s: unmarshaling: %w", runID, err)
		}
		events = append(events, e)
	}
	return events, nil
}
