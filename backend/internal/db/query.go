package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/expression"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// queryByPrefix runs the table's primary-key access pattern shared by every
// "list the X under this Y" method: partition = pk, sort key begins with
// skPrefix, ascending (DynamoDB's default and, for every list method in this
// package, the natural order — chronological for runs/events, lexical
// otherwise).
func (c *Client) queryByPrefix(ctx context.Context, pk, skPrefix string) ([]map[string]types.AttributeValue, error) {
	keyCond := expression.KeyAnd(
		expression.Key(AttrPK).Equal(expression.Value(pk)),
		expression.Key(AttrSK).BeginsWith(skPrefix),
	)
	expr, err := expression.NewBuilder().WithKeyCondition(keyCond).Build()
	if err != nil {
		return nil, fmt.Errorf("db: building query expression: %w", err)
	}

	var items []map[string]types.AttributeValue
	paginator := dynamodb.NewQueryPaginator(c.ddb, &dynamodb.QueryInput{
		TableName:                 aws.String(c.tableName),
		KeyConditionExpression:    expr.KeyCondition(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
	})
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, fmt.Errorf("db: query pk=%s sk_prefix=%s: %w", pk, skPrefix, err)
		}
		items = append(items, page.Items...)
	}
	return items, nil
}

// queryIndex runs a GSI access pattern: partition = indexPK on index
// indexName, ordered by the index's sort key. newestFirst=true reverses
// DynamoDB's default ascending sort (ScanIndexForward=false) — used by
// GSI1 (capability history: newest run first); newestFirst=false keeps the
// default ascending order — used by GSI2 (run queue: FIFO, oldest enqueued
// first).
func (c *Client) queryIndex(ctx context.Context, indexName, pkAttr, indexPK string, newestFirst bool) ([]map[string]types.AttributeValue, error) {
	keyCond := expression.Key(pkAttr).Equal(expression.Value(indexPK))
	expr, err := expression.NewBuilder().WithKeyCondition(keyCond).Build()
	if err != nil {
		return nil, fmt.Errorf("db: building index query expression: %w", err)
	}

	forward := !newestFirst
	var items []map[string]types.AttributeValue
	paginator := dynamodb.NewQueryPaginator(c.ddb, &dynamodb.QueryInput{
		TableName:                 aws.String(c.tableName),
		IndexName:                 aws.String(indexName),
		KeyConditionExpression:    expr.KeyCondition(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
		ScanIndexForward:          aws.Bool(forward),
	})
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, fmt.Errorf("db: query index=%s pk=%s: %w", indexName, indexPK, err)
		}
		items = append(items, page.Items...)
	}
	return items, nil
}

// queryIndexSince runs the same GSI access pattern as queryIndex, bounded to
// items whose sort key is at or after sortKeyFrom. It exists for the one
// caller that reads a terminal-status partition (internal/monitor's
// dispatch-failure and budget checks): "every run that ever completed" grows
// without bound, and a watcher that re-reads it every minute becomes the
// largest read in the system on a table whose whole point is that runs
// accumulate. Bounding at the key level means DynamoDB never returns the
// items, rather than the caller filtering them after paying for them.
func (c *Client) queryIndexSince(ctx context.Context, indexName, pkAttr, skAttr, indexPK, sortKeyFrom string) ([]map[string]types.AttributeValue, error) {
	keyCond := expression.KeyAnd(
		expression.Key(pkAttr).Equal(expression.Value(indexPK)),
		expression.Key(skAttr).GreaterThanEqual(expression.Value(sortKeyFrom)),
	)
	expr, err := expression.NewBuilder().WithKeyCondition(keyCond).Build()
	if err != nil {
		return nil, fmt.Errorf("db: building bounded index query expression: %w", err)
	}

	var items []map[string]types.AttributeValue
	paginator := dynamodb.NewQueryPaginator(c.ddb, &dynamodb.QueryInput{
		TableName:                 aws.String(c.tableName),
		IndexName:                 aws.String(indexName),
		KeyConditionExpression:    expr.KeyCondition(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
		ScanIndexForward:          aws.Bool(true),
	})
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, fmt.Errorf("db: query index=%s pk=%s from_sk=%s: %w", indexName, indexPK, sortKeyFrom, err)
		}
		items = append(items, page.Items...)
	}
	return items, nil
}
