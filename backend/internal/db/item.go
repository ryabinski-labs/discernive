package db

import "github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

// keyMap builds the primary-key attribute map for a GetItem/DeleteItem
// call. Every entity in this package addresses items by exactly PK+SK, so
// every Get method funnels through here rather than building the map
// inline.
func keyMap(pk, sk string) map[string]types.AttributeValue {
	return map[string]types.AttributeValue{
		AttrPK: &types.AttributeValueMemberS{Value: pk},
		AttrSK: &types.AttributeValueMemberS{Value: sk},
	}
}
