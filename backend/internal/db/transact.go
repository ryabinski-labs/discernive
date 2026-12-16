package db

import (
	"errors"

	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// isConditionalCheckFailed reports whether err is (or, for a
// TransactWriteItems call, wraps) a DynamoDB conditional-check failure —
// the signal every conditional Put/Update/TransactWriteItems in this
// package uses to detect "the item was not in the state the caller
// expected". Callers translate this to apperr.ErrConflict or
// apperr.ErrNotFound, whichever is correct for that access pattern.
func isConditionalCheckFailed(err error) bool {
	var condErr *types.ConditionalCheckFailedException
	if errors.As(err, &condErr) {
		return true
	}

	var txErr *types.TransactionCanceledException
	if errors.As(err, &txErr) {
		for _, reason := range txErr.CancellationReasons {
			if reason.Code != nil && *reason.Code == "ConditionalCheckFailed" {
				return true
			}
		}
	}

	return false
}
