package db

import (
	"context"
	"fmt"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Capability is the current-capability-map item (§8.5): PK = PROJECT#<id>,
// SK = CAP#<capability_key>. It holds the latest map entry plus any user
// override — not run history, which lives in RunCapabilityResult and is
// queried via GSI1.
//
// Provenance/ProvenanceActor/ProvenanceAt track who last touched this entry
// and when (FR-1.6.1, docs/CONVENTIONS.md). Removal is soft: Removed and
// ExcludedFromScoring are set, ExclusionReason is stored, the item is never
// deleted, and it keeps appearing in ListCapabilitiesByProject.
type Capability struct {
	ProjectID     string `dynamodbav:"project_id" json:"project_id"`
	CapabilityKey string `dynamodbav:"capability_key" json:"capability_key"`
	Name          string `dynamodbav:"name" json:"name"`
	Description   string `dynamodbav:"description,omitempty" json:"description,omitempty"`
	Surface       string `dynamodbav:"surface" json:"surface"`
	Priority      string `dynamodbav:"priority" json:"priority"`
	UserOverride  bool   `dynamodbav:"user_override" json:"user_override"`

	// The remaining descriptive fields mirror models.Capability (PRD
	// Appendix A) so a repository built on top of this package can persist
	// a full Capability Map entry without losing data to a narrower storage
	// shape.
	EntryPoints        []string `dynamodbav:"entry_points,omitempty" json:"entry_points,omitempty"`
	UserRoles          []string `dynamodbav:"user_roles,omitempty" json:"user_roles,omitempty"`
	Criticality        string   `dynamodbav:"criticality,omitempty" json:"criticality,omitempty"`
	IntendedBehavior   string   `dynamodbav:"intended_behavior,omitempty" json:"intended_behavior,omitempty"`
	AcceptanceCriteria []string `dynamodbav:"acceptance_criteria,omitempty" json:"acceptance_criteria,omitempty"`
	DocReferences      []string `dynamodbav:"doc_references,omitempty" json:"doc_references,omitempty"`
	Dependencies       []string `dynamodbav:"dependencies,omitempty" json:"dependencies,omitempty"`
	Confirmed          *bool    `dynamodbav:"confirmed,omitempty" json:"confirmed,omitempty"`

	// Origin is where this capability is actually served, when that is not
	// the project's default origin. Empty for every capability on a
	// single-origin product, which is most of them.
	//
	// EntryPoints carries the path ("GET /v1/params") and nothing about the
	// host, so before this field a capability had no way to say it lived
	// somewhere else — and run e315b7bb probed Example's discovery, relay,
	// blog and invite services at their one api_base_url, filing
	// High-severity findings against four services it never reached. Written
	// by the comprehension phase from repository evidence, and therefore
	// model-authored: capabilities.ResolveOrigin demotes an Origin the
	// project has not attested rather than dialing it. See
	// docs/adr/0051-a-capability-is-served-somewhere-in-particular.md.
	Origin string `dynamodbav:"origin,omitempty" json:"origin,omitempty"`

	// Protocol is "http" (the default, and empty means this) or "non_http"
	// for a service no HTTP request can reach — a raw TCP listener, an
	// event-driven function with no endpoint. A non_http capability is
	// blocked before a testing batch is built for it, which is what stops a
	// producer spending a turn per dimension inventing a failure for an API
	// that does not exist. See capabilities.ClassifyProtocol.
	Protocol string `dynamodbav:"protocol,omitempty" json:"protocol,omitempty"`

	// RequiresSession is "yes", "no", or "unknown" (the default, and empty
	// means this) — whether reaching this capability needs a logged-in
	// session. A run that was asked to authenticate and could not exercises
	// the ones marked "no" and blocks the rest with the login's own failure
	// quoted, rather than blocking the whole map. See
	// models.Capability.RequiresSession for why empty is the cautious value.
	RequiresSession string `dynamodbav:"requires_session,omitempty" json:"requires_session,omitempty"`

	// Provenance is auto | user_added | user_edited | user_removed
	// (models.Provenance). ProvenanceActor is the user id for any non-auto
	// provenance, or "system" for auto. Both default when left unset by the
	// caller so every write — including one that predates this task's
	// provenance tracking — still ends up with a valid, attributable value
	// (FR-1.6.1).
	Provenance      string `dynamodbav:"provenance" json:"provenance"`
	ProvenanceActor string `dynamodbav:"provenance_actor" json:"provenance_actor"`
	ProvenanceAt    string `dynamodbav:"provenance_at" json:"provenance_at"`

	// Removed, ExcludedFromScoring and ExclusionReason implement the soft
	// removal FR-1.6.1 requires: the item is retained and stays visible
	// (ListCapabilitiesByProject applies no filter), just flagged.
	Removed             bool   `dynamodbav:"removed" json:"removed"`
	ExcludedFromScoring bool   `dynamodbav:"excluded_from_scoring" json:"excluded_from_scoring"`
	ExclusionReason     string `dynamodbav:"exclusion_reason,omitempty" json:"exclusion_reason,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// CapabilityVersion is an immutable audit record of one mutation to a
// project's capability map entry — written alongside every PutCapability
// and RemoveCapability call. GSI1PK/GSI1SK make it queryable per-capability,
// newest-first, via QueryCapabilityVersions; its own PK/SK also list it
// directly under the project (CAPVER# prefix, never returned by
// ListCapabilitiesByProject's CAP# prefix query).
type CapabilityVersion struct {
	ProjectID           string `dynamodbav:"project_id" json:"project_id"`
	CapabilityKey       string `dynamodbav:"capability_key" json:"capability_key"`
	VersionID           string `dynamodbav:"version_id" json:"version_id"`
	Provenance          string `dynamodbav:"provenance" json:"provenance"`
	Actor               string `dynamodbav:"actor" json:"actor"`
	Timestamp           string `dynamodbav:"timestamp" json:"timestamp"`
	Name                string `dynamodbav:"name,omitempty" json:"name,omitempty"`
	Surface             string `dynamodbav:"surface,omitempty" json:"surface,omitempty"`
	Removed             bool   `dynamodbav:"removed" json:"removed"`
	ExcludedFromScoring bool   `dynamodbav:"excluded_from_scoring" json:"excluded_from_scoring"`
	Reason              string `dynamodbav:"reason,omitempty" json:"reason,omitempty"`

	PK     string `dynamodbav:"PK" json:"-"`
	SK     string `dynamodbav:"SK" json:"-"`
	GSI1PK string `dynamodbav:"GSI1PK" json:"-"`
	GSI1SK string `dynamodbav:"GSI1SK" json:"-"`
}

// PutCapability creates or replaces a project's current entry for one
// capability, and — every time, this being "a capability mutation" — writes
// a new immutable CapabilityVersion carrying provenance, actor and
// timestamp to GSI1 (docs/CONVENTIONS.md: "Capability writes append a
// version to GSI1 carrying provenance, actor and timestamp"). Both writes
// happen in one DynamoDB transaction so a version is never recorded without
// the state change it describes, or vice versa.
func (c *Client) PutCapability(ctx context.Context, cap Capability) error {
	if cap.ProjectID == "" || cap.CapabilityKey == "" {
		return fmt.Errorf("db: PutCapability: %w: project_id and capability_key are required", apperr.ErrInvalidInput)
	}
	cap.PK = projectPK(cap.ProjectID)
	cap.SK = capabilitySK(cap.CapabilityKey)
	applyCapabilityProvenanceDefaults(&cap)

	if err := c.writeCapabilityAndVersion(ctx, cap); err != nil {
		return fmt.Errorf("db: PutCapability %s: %w", cap.CapabilityKey, err)
	}
	return nil
}

// applyCapabilityProvenanceDefaults fills Provenance/ProvenanceActor/
// ProvenanceAt with the models.Capability-documented defaults ("auto" /
// "system" / now) when the caller left them unset, so every write ends up
// attributable without forcing every call site to pass them explicitly.
func applyCapabilityProvenanceDefaults(cap *Capability) {
	if cap.Provenance == "" {
		cap.Provenance = "auto"
	}
	if cap.ProvenanceActor == "" {
		cap.ProvenanceActor = "system"
	}
	if cap.ProvenanceAt == "" {
		cap.ProvenanceAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
}

// RemoveCapability soft-removes a project's entry for one capability:
// Removed and ExcludedFromScoring are set, reason and actor are stored, and
// the item is retained — it keeps being returned by
// ListCapabilitiesByProject (FR-1.6.1). actor and reason are both required.
// Returns apperr.ErrNotFound if no such capability exists.
func (c *Client) RemoveCapability(ctx context.Context, projectID, capabilityKey, actor, reason string) (Capability, error) {
	if actor == "" {
		return Capability{}, fmt.Errorf("db: RemoveCapability: %w: actor is required", apperr.ErrInvalidInput)
	}
	if reason == "" {
		return Capability{}, fmt.Errorf("db: RemoveCapability: %w: reason is required", apperr.ErrInvalidInput)
	}

	cap, err := c.GetCapability(ctx, projectID, capabilityKey)
	if err != nil {
		return Capability{}, fmt.Errorf("db: RemoveCapability %s: %w", capabilityKey, err)
	}

	cap.Removed = true
	cap.ExcludedFromScoring = true
	cap.ExclusionReason = reason
	cap.Provenance = "user_removed"
	cap.ProvenanceActor = actor
	cap.ProvenanceAt = time.Now().UTC().Format(time.RFC3339Nano)

	if err := c.writeCapabilityAndVersion(ctx, cap); err != nil {
		return Capability{}, fmt.Errorf("db: RemoveCapability %s: %w", capabilityKey, err)
	}
	return cap, nil
}

// RestoreCapability reverses a soft removal: Removed, ExcludedFromScoring
// and ExclusionReason are cleared, Provenance moves to "user_edited" (it is
// now a user action again, not the removal it was undoing), and actor/
// timestamp are updated — recorded as a new CapabilityVersion exactly like
// every other mutation (AC3). Returns apperr.ErrNotFound if no such
// capability exists, apperr.ErrInvalidInput if actor is empty, and
// apperr.ErrConflict if the capability is not currently removed.
func (c *Client) RestoreCapability(ctx context.Context, projectID, capabilityKey, actor string) (Capability, error) {
	if actor == "" {
		return Capability{}, fmt.Errorf("db: RestoreCapability: %w: actor is required", apperr.ErrInvalidInput)
	}

	cap, err := c.GetCapability(ctx, projectID, capabilityKey)
	if err != nil {
		return Capability{}, fmt.Errorf("db: RestoreCapability %s: %w", capabilityKey, err)
	}
	if !cap.Removed {
		return Capability{}, fmt.Errorf("db: RestoreCapability %s: %w: capability is not removed", capabilityKey, apperr.ErrConflict)
	}

	cap.Removed = false
	cap.ExcludedFromScoring = false
	cap.ExclusionReason = ""
	cap.Provenance = "user_edited"
	cap.ProvenanceActor = actor
	cap.ProvenanceAt = time.Now().UTC().Format(time.RFC3339Nano)

	if err := c.writeCapabilityAndVersion(ctx, cap); err != nil {
		return Capability{}, fmt.Errorf("db: RestoreCapability %s: %w", capabilityKey, err)
	}
	return cap, nil
}

// writeCapabilityAndVersion writes cap's current item and a corresponding
// CapabilityVersion in a single transaction.
func (c *Client) writeCapabilityAndVersion(ctx context.Context, cap Capability) error {
	capItem, err := attributevalue.MarshalMap(cap)
	if err != nil {
		return fmt.Errorf("marshaling capability %s: %w", cap.CapabilityKey, err)
	}

	version := CapabilityVersion{
		ProjectID:           cap.ProjectID,
		CapabilityKey:       cap.CapabilityKey,
		VersionID:           newID(),
		Provenance:          cap.Provenance,
		Actor:               cap.ProvenanceActor,
		Timestamp:           cap.ProvenanceAt,
		Name:                cap.Name,
		Surface:             cap.Surface,
		Removed:             cap.Removed,
		ExcludedFromScoring: cap.ExcludedFromScoring,
		Reason:              cap.ExclusionReason,
	}
	version.PK = projectPK(cap.ProjectID)
	version.SK = capabilityVersionSK(cap.CapabilityKey, version.Timestamp, version.VersionID)
	version.GSI1PK = gsi1CapabilityVersionPK(cap.ProjectID, cap.CapabilityKey)
	version.GSI1SK = version.Timestamp

	versionItem, err := attributevalue.MarshalMap(version)
	if err != nil {
		return fmt.Errorf("marshaling capability version %s: %w", cap.CapabilityKey, err)
	}

	if _, err := c.ddb.TransactWriteItems(ctx, &dynamodb.TransactWriteItemsInput{
		TransactItems: []types.TransactWriteItem{
			{Put: &types.Put{TableName: aws.String(c.tableName), Item: capItem}},
			{Put: &types.Put{TableName: aws.String(c.tableName), Item: versionItem}},
		},
	}); err != nil {
		return fmt.Errorf("writing capability and version: %w", err)
	}
	return nil
}

// GetCapability fetches a project's current entry for one capability.
// Returns apperr.ErrNotFound if no such capability exists.
func (c *Client) GetCapability(ctx context.Context, projectID, capabilityKey string) (Capability, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(projectPK(projectID), capabilitySK(capabilityKey)),
	})
	if err != nil {
		return Capability{}, fmt.Errorf("db: GetCapability %s: %w", capabilityKey, err)
	}
	if out.Item == nil {
		return Capability{}, fmt.Errorf("db: GetCapability %s: %w", capabilityKey, apperr.ErrNotFound)
	}

	var cap Capability
	if err := attributevalue.UnmarshalMap(out.Item, &cap); err != nil {
		return Capability{}, fmt.Errorf("db: GetCapability %s: unmarshaling: %w", capabilityKey, err)
	}
	return cap, nil
}

// ListCapabilitiesByProject returns a project's current capability map,
// including soft-removed entries (Removed=true) — this method applies no
// filter, which is what keeps a removed capability visible per FR-1.6.1.
func (c *Client) ListCapabilitiesByProject(ctx context.Context, projectID string) ([]Capability, error) {
	items, err := c.queryByPrefix(ctx, projectPK(projectID), prefixCap)
	if err != nil {
		return nil, fmt.Errorf("db: ListCapabilitiesByProject %s: %w", projectID, err)
	}

	caps := make([]Capability, 0, len(items))
	for _, item := range items {
		var cap Capability
		if err := attributevalue.UnmarshalMap(item, &cap); err != nil {
			return nil, fmt.Errorf("db: ListCapabilitiesByProject %s: unmarshaling: %w", projectID, err)
		}
		caps = append(caps, cap)
	}
	return caps, nil
}

// QueryCapabilityVersions returns one capability's mutation history — every
// PutCapability/RemoveCapability call recorded against it — via GSI1,
// newest first, each entry carrying its actor and timestamp (AC3).
func (c *Client) QueryCapabilityVersions(ctx context.Context, projectID, capabilityKey string) ([]CapabilityVersion, error) {
	items, err := c.queryIndex(ctx, GSI1Name, AttrGSI1PK, gsi1CapabilityVersionPK(projectID, capabilityKey), true)
	if err != nil {
		return nil, fmt.Errorf("db: QueryCapabilityVersions project=%s cap=%s: %w", projectID, capabilityKey, err)
	}

	versions := make([]CapabilityVersion, 0, len(items))
	for _, item := range items {
		var v CapabilityVersion
		if err := attributevalue.UnmarshalMap(item, &v); err != nil {
			return nil, fmt.Errorf("db: QueryCapabilityVersions project=%s cap=%s: unmarshaling: %w", projectID, capabilityKey, err)
		}
		versions = append(versions, v)
	}
	return versions, nil
}
