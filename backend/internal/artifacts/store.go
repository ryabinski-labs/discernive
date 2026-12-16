// Package artifacts stores and serves the evidence bytes a finding points
// at. internal/db.Evidence holds the pointer and metadata; this package
// holds the object itself.
//
// The key is derived here, from the run's tenant, and never accepted from a
// caller. The runner posts an evidence_id and a body — it does not choose
// where they land, so there is no argument a compromised or buggy runner
// could supply that writes into another tenant's prefix. That is the whole
// reason ObjectKey is a function rather than a field on the wire shape.
package artifacts

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	awshttp "github.com/aws/smithy-go/transport/http"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// MaxArtifactBytes caps a single stored artifact. It is the largest of the
// runner's per-kind capture ceilings — 256KB for a response body
// (runner/src/tools/http-capture.ts's CAPTURE_LIMIT), 1MB for a PNG
// (runner/src/tools/browser.ts's SCREENSHOT_LIMIT) — so an artifact truncated
// or refused at capture is not cut a second time here, and anything larger
// than this did not come from our capture path at all.
//
// Deliberately one ceiling rather than a per-kind table: this package stores
// bytes and does not interpret them, and a store that decided how large an
// object may be from a content type it was told would be trusting the caller
// about the very thing it is bounding. The narrower per-kind limits belong
// where the capture happens and knows what it captured.
const MaxArtifactBytes = 1024 * 1024

// Store is the object storage evidence bodies live in. An interface so the
// control plane's own tests exercise the real ingestion path against an
// in-memory implementation rather than reaching for AWS.
type Store interface {
	// Put writes body at key. Overwriting is expected and harmless: keys are
	// content-addressed, so the same key always names the same bytes.
	Put(ctx context.Context, key, contentType string, body []byte) error

	// Get returns the stored bytes and their content type, or a wrapped
	// apperr.ErrNotFound if key names nothing.
	Get(ctx context.Context, key string) ([]byte, string, error)
}

// ObjectKey is where a run's evidence artifact is stored. Tenant first, so
// a bucket policy or lifecycle rule can be scoped by prefix, and so an
// object's own key states which tenant owns it independently of the
// DynamoDB item pointing at it.
func ObjectKey(tenantID, runID, evidenceID string) string {
	return fmt.Sprintf("tenants/%s/runs/%s/evidence/%s", tenantID, runID, evidenceID)
}

// S3Store is the deployed Store, backed by the evidence bucket
// (infra/terraform/modules/data/s3.tf's aws_s3_bucket.evidence). The API
// task role has GetObject/PutObject on it and nothing else.
type S3Store struct {
	client *s3.Client
	bucket string
}

// NewS3Store builds a Store against bucket from an already-built client.
func NewS3Store(client *s3.Client, bucket string) *S3Store {
	return &S3Store{client: client, bucket: bucket}
}

// Config is what NewStore needs to reach the evidence bucket. Mirrors
// internal/db.Config's shape, including its endpoint override, so both
// stores are configured the same way.
type Config struct {
	Bucket          string
	Region          string
	AccessKeyID     string
	SecretAccessKey string
	// Endpoint overrides normal AWS endpoint resolution — a local
	// S3-compatible server. Empty in a deployment.
	Endpoint string
}

// NewStore builds the deployed S3-backed Store.
func NewStore(ctx context.Context, cfg Config) (*S3Store, error) {
	// Trimmed, not merely non-empty: a whitespace-only value is a
	// misconfiguration that would otherwise build a client happily and fail
	// on every PutObject, long after startup, one artifact at a time.
	bucket := strings.TrimSpace(cfg.Bucket)
	if bucket == "" {
		return nil, fmt.Errorf("artifacts: NewStore: %w: bucket is required", apperr.ErrInvalidInput)
	}
	optFns := []func(*awsconfig.LoadOptions) error{}
	if cfg.Region != "" {
		optFns = append(optFns, awsconfig.WithRegion(cfg.Region))
	}
	if cfg.AccessKeyID != "" || cfg.SecretAccessKey != "" {
		optFns = append(optFns, awsconfig.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, ""),
		))
	}

	awsCfg, err := awsconfig.LoadDefaultConfig(ctx, optFns...)
	if err != nil {
		return nil, fmt.Errorf("artifacts: loading AWS config: %w", err)
	}

	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		if cfg.Endpoint != "" {
			o.BaseEndpoint = aws.String(cfg.Endpoint)
			o.UsePathStyle = true
		}
	})
	return NewS3Store(client, bucket), nil
}

func (s *S3Store) Put(ctx context.Context, key, contentType string, body []byte) error {
	if len(body) > MaxArtifactBytes {
		return fmt.Errorf("artifacts: Put %s: %w: %d bytes exceeds the %d byte ceiling", key, apperr.ErrInvalidInput, len(body), MaxArtifactBytes)
	}
	if _, err := s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(key),
		Body:        strings.NewReader(string(body)),
		ContentType: aws.String(contentType),
		// Required, not optional, and not covered by the bucket's default
		// encryption. infra/terraform/modules/data/s3.tf's evidence bucket
		// policy carries a DenyUnencryptedObjectUploads statement conditioned
		// on StringNotEquals s3:x-amz-server-side-encryption = "aws:kms". A
		// request that omits the header does not supply that condition key at
		// all, so StringNotEquals matches and the explicit Deny fires —
		// default bucket encryption never gets a chance to apply, because the
		// policy is evaluated on the request, not on the stored object.
		//
		// Without this every PutObject in production returned 403
		// AccessDenied, every artifact was dropped by persistEvidence's
		// degradation path, and every report said the run stored no evidence
		// while its findings still cited `captured: true` refs that 404.
		//
		// No SSEKMSKeyID: the bucket's default encryption names the data CMK,
		// and S3 applies it when the request asks for aws:kms without naming a
		// key. Sending a key id here would put the CMK's identity in the
		// control plane's configuration for no benefit.
		ServerSideEncryption: types.ServerSideEncryptionAwsKms,
	}); err != nil {
		return fmt.Errorf("artifacts: Put %s: %w", key, err)
	}
	return nil
}

func (s *S3Store) Get(ctx context.Context, key string) ([]byte, string, error) {
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		if isNotFound(err) {
			return nil, "", fmt.Errorf("artifacts: Get %s: %w", key, apperr.ErrNotFound)
		}
		return nil, "", fmt.Errorf("artifacts: Get %s: %w", key, err)
	}
	defer func() { _ = out.Body.Close() }()

	// Bounded read: a stored object larger than the ceiling cannot have come
	// from our capture path, and streaming it into memory on a report view
	// is a denial of service against ourselves.
	body, err := io.ReadAll(io.LimitReader(out.Body, MaxArtifactBytes))
	if err != nil {
		return nil, "", fmt.Errorf("artifacts: Get %s: reading body: %w", key, err)
	}
	contentType := ""
	if out.ContentType != nil {
		contentType = *out.ContentType
	}
	return body, contentType, nil
}

// isNotFound distinguishes "this object does not exist" from "S3 refused
// us", because the first is a 404 to the caller and the second must not be:
// reporting a permissions failure as a missing artifact would make a broken
// deployment look like an empty result.
func isNotFound(err error) bool {
	var respErr *awshttp.ResponseError
	if errors.As(err, &respErr) {
		return respErr.HTTPStatusCode() == 404
	}
	return false
}
