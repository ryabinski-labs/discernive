package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/expression"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Run status values. ClaimRun, CompleteRun, FailRun and CancelRun hardcode
// the specific transitions they perform against these constants rather than
// accepting an arbitrary "from" status, so the only atomic transitions this
// package exposes are the ones the run lifecycle actually has:
// queued->running->completed|failed, and queued|running->cancelled.
const (
	RunStatusQueued    = "queued"
	RunStatusRunning   = "running"
	RunStatusCompleted = "completed"
	RunStatusFailed    = "failed"
	RunStatusCancelled = "cancelled"
)

// Run is the Run item (§8.5): PK = PROJECT#<id>, SK = RUN#<ts>#<run_id>.
// GSI2PK/GSI2SK are set on every write so the run is always visible in the
// GSI2 run-queue view (see QueryRunQueue) under its current status.
//
// ScoringStrategy through BudgetSpentUsd are the FR-6.6 Score Integrity
// inputs internal/reports.Service reads to build internal/scoring.Input for
// this run (api-report-findings) — every one of them is optional (zero
// value uses internal/scoring's own default) because no ingest path writes
// them yet; that pipeline (the runner posting real dimension results and a
// completion payload) is later work — see internal/db/run_capability_result.go's
// doc comment. Nothing about report generation gates on them existing.
type Run struct {
	TenantID       string  `dynamodbav:"tenant_id" json:"tenant_id"`
	ProjectID      string  `dynamodbav:"project_id" json:"project_id"`
	RunID          string  `dynamodbav:"run_id" json:"run_id"`
	EnqueuedAt     string  `dynamodbav:"enqueued_at" json:"enqueued_at"`
	Status         string  `dynamodbav:"status" json:"status"`
	Score          float64 `dynamodbav:"score" json:"score"`
	Coverage       float64 `dynamodbav:"coverage" json:"coverage"`
	SkillBundleVer string  `dynamodbav:"skill_bundle_version" json:"skill_bundle_version"`

	// Source fields pin a GitHub App project to the exact commit selected at
	// enqueue time. They never leave the public Run representation: private
	// repository identity and the bearer token are runner-control-plane data.
	SourceKind                 string `dynamodbav:"source_kind,omitempty" json:"-"`
	SourceGitHubInstallationID string `dynamodbav:"source_github_installation_id,omitempty" json:"-"`
	SourceGitHubRepositoryID   int64  `dynamodbav:"source_github_repository_id,omitempty" json:"-"`
	SourceGitHubCommitSHA      string `dynamodbav:"source_github_commit_sha,omitempty" json:"-"`
	SourceAccessToken          string `dynamodbav:"source_access_token,omitempty" json:"-"`
	SourceGitHubFullName       string `dynamodbav:"source_github_full_name,omitempty" json:"-"`
	SourceGitHubPAT            []byte `dynamodbav:"source_github_pat,omitempty" json:"-"`

	// ScoringStrategy is the scoring.StrategyID (e.g. "step@1") this run
	// should be scored under. Empty selects internal/scoring's own default.
	ScoringStrategy string `dynamodbav:"scoring_strategy,omitempty" json:"scoring_strategy,omitempty"`

	// ComprehensionMisses names entry points found independently of the
	// Capability Map (FR-1.8.3) — feeds the report's recall estimate.
	ComprehensionMisses []string `dynamodbav:"comprehension_misses,omitempty" json:"comprehension_misses,omitempty"`

	// RecallMapped is how many of those independently-discovered entry points
	// DID match the map — the recall estimate's numerator. Nil on runs
	// recorded before the field existed, which scoring reads as "fall back to
	// the capability count" (see scoring.ScoreInput.RecallMapped).
	RecallMapped *int `dynamodbav:"recall_mapped,omitempty" json:"recall_mapped,omitempty"`

	// RecallFloorPercent overrides internal/scoring's default recall floor
	// (FR-1.8.4). Zero uses the default.
	RecallFloorPercent float64 `dynamodbav:"recall_floor_percent,omitempty" json:"recall_floor_percent,omitempty"`

	RunnerVersion string `dynamodbav:"runner_version,omitempty" json:"runner_version,omitempty"`
	ModelVersion  string `dynamodbav:"model_version,omitempty" json:"model_version,omitempty"`

	// RunMode is FR-6.6's disclosure of whether this run actually
	// dispatched a live model call or replayed a recorded fixture ("live"
	// or "replay") — set by IngestResults from the runner's hand-off
	// (never from dispatch-time config intent) via SetRunMode, and read
	// back into internal/scoring.Input.RunMode when the report is built.
	// Empty means no hand-off has posted one yet (e.g. a synthetic
	// run_completed event with no results ingested) — internal/scoring
	// refuses to serialise a Report in that state rather than showing a
	// score with no disclosure of whether a model ran.
	RunMode string `dynamodbav:"run_mode,omitempty" json:"run_mode,omitempty"`

	// BudgetMaxUsd/BudgetSpentUsd are FR-8.2's cost ceiling and this run's
	// actual spend. Zero BudgetMaxUsd means no ceiling was configured.
	BudgetMaxUsd   float64 `dynamodbav:"budget_max_usd,omitempty" json:"budget_max_usd,omitempty"`
	BudgetSpentUsd float64 `dynamodbav:"budget_spent_usd,omitempty" json:"budget_spent_usd,omitempty"`

	// BudgetEnforcement is what the runner's BudgetGovernor did when this
	// run reached its ceiling — "stop" (dispatching halted and the
	// remainder was marked blocked (budget)) or "continue" (the run kept
	// measuring and the ceiling was exceeded on purpose). See
	// runner/src/budget.ts, whose default is "continue".
	//
	// It is stored because spend above the ceiling means opposite things
	// under the two modes, and the two numbers above cannot tell them
	// apart. Under "stop" an overrun is a failure of the mechanism that
	// bounds spend; under "continue" it is the mechanism working as
	// designed, and monitor.BudgetBreachCheck alerts on one and not the
	// other.
	//
	// Empty means the runner did not report it: a hand-off predating the
	// field, or a run that failed before assembling one (SetRunBudget
	// carries the two numbers and nothing else). Readers must treat empty
	// as unknown rather than as either mode.
	BudgetEnforcement string `dynamodbav:"budget_enforcement,omitempty" json:"budget_enforcement,omitempty"`

	// MobileBringUp is what it cost this run to put an app on a device:
	// how many bring-ups it performed, their total wall clock, and the
	// per-stage split (build, device.acquire, app.install, app.launch).
	//
	// Stored because NFR-M3 is a budget the mobile surface is planned
	// against and the runner is the only thing that can measure it. The
	// runner has emitted `mobile_bringup` on every mobile hand-off since
	// the bring-up clock landed; nothing on this side read it, so every
	// number it produced was discarded at the boundary and NFR-M3 kept
	// being quoted from ADR 0042's hand-taken spike measurements. A field
	// produced and never read is not a measurement.
	//
	// Nil for every run that never brought a device up, which is most of
	// them — and distinct from a run that brought one up and measured zero.
	MobileBringUp *RunMobileBringUp `dynamodbav:"mobile_bringup,omitempty" json:"mobile_bringup,omitempty"`

	ResultsDigest     string             `dynamodbav:"results_digest,omitempty" json:"-"`
	TerminationReason string             `dynamodbav:"termination_reason,omitempty" json:"termination_reason,omitempty"`
	TargetEnvStatus   string             `dynamodbav:"target_env_status,omitempty" json:"target_env_status,omitempty"`
	DegradedPhases    []RunDegradedPhase `dynamodbav:"degraded_phases,omitempty" json:"degraded_phases,omitempty"`
	TestingNotes      []string           `dynamodbav:"testing_notes,omitempty" json:"testing_notes,omitempty"`

	// EffectiveConfig is the configuration the runner actually enforced for
	// this run, taken from the hand-off rather than from the project record.
	// A project's scope preset, budget and timebox are editable at any time;
	// reading them back at report time would let an edit rewrite what a
	// finished run says it did. Nil for runs completed before the runner
	// began stamping it.
	EffectiveConfig *RunEffectiveConfig `dynamodbav:"effective_config,omitempty" json:"effective_config,omitempty"`

	// FailureReason is a human-readable explanation of why this run is
	// "failed", naming the stage that failed (e.g. "dispatch: resolving
	// project ...", "dispatch: executing run ..."). Set by FailRun and
	// surfaced verbatim on the run resource the runs API returns — never
	// consumed by scoring, never parsed back into structured data.
	FailureReason string `dynamodbav:"failure_reason,omitempty" json:"failure_reason,omitempty"`

	// VoidedAt/VoidedReason mark a run that finished but does not measure the
	// product — the apparatus failed, not the target. A run whose browser
	// could not decrypt the session it was handed reports the target crashing
	// on every capability and publishes six critical findings against a
	// product that has none of them.
	//
	// Deliberately not a status. "completed" is true and stays true: the run
	// did finish, it burned budget, it holds real evidence, and the queue
	// views keyed on status must not shift under it. What voiding changes is
	// whether the result may be *read as a verdict on the product* — so it is
	// a separate fact recorded beside the status, the way FailureReason sits
	// beside "failed", and every reader that presents a score has to consult
	// it. See docs/adr/0047-a-run-can-be-voided-without-being-unmade.md.
	//
	// The run is never deleted and its score is never rewritten. A voided run
	// that vanished would take its evidence with it — and the evidence is how
	// anyone later checks that voiding it was honest rather than convenient.
	VoidedAt     string `dynamodbav:"voided_at,omitempty" json:"voided_at,omitempty"`
	VoidedReason string `dynamodbav:"voided_reason,omitempty" json:"voided_reason,omitempty"`

	// LeaseExpiresAt is the RFC3339Nano deadline a "running" run's claiming
	// dispatcher must refresh (HeartbeatRun) before it passes, or the
	// internal/dispatch.Sweeper treats that dispatcher as dead — see ADR
	// 0010. Set by ClaimRun's caller via HeartbeatRun immediately after
	// claiming (never by ClaimRun itself, so every existing Claim call site
	// — including the manual event-ingest transition in internal/runs —
	// keeps working unchanged; a run with no lease is simply never a sweep
	// candidate). Empty for queued, completed, failed and cancelled runs.
	LeaseExpiresAt string `dynamodbav:"lease_expires_at,omitempty" json:"lease_expires_at,omitempty"`

	// RequeueCount is how many times internal/dispatch.Sweeper has requeued
	// this run after finding its lease expired. ADR 0010: the sweeper
	// requeues once (RequeueCount 0->1) before failing a run terminally on
	// a second expiry, so a single dispatcher crash doesn't strand a run
	// but a repeatedly-fatal run doesn't retry forever either.
	RequeueCount int `dynamodbav:"requeue_count,omitempty" json:"requeue_count,omitempty"`

	// Attempt fences the run against a superseded runner (issue #191). It is
	// a monotonic counter incremented by ClaimRun (a new attempt begins) and
	// by RequeueRun (the current attempt is being taken away), and it is the
	// only thing in the record that distinguishes *which* process holds a
	// run: LeaseExpiresAt is a deadline, not an identity, and RequeueRun
	// removes it entirely, so between a requeue and the next claim there is
	// otherwise nothing at all to compare a writer against.
	//
	// The dispatcher passes the value it claimed with to the runner, which
	// carries it in every signed envelope; internal/runs rejects any event or
	// result whose attempt is not the current one. Zero means "claimed before
	// fencing existed" -- such a run cannot be fenced and is accepted, a
	// state that drains within one run's lifetime and never recurs.
	Attempt int64 `dynamodbav:"attempt,omitempty" json:"attempt,omitempty"`

	PK     string `dynamodbav:"PK" json:"-"`
	SK     string `dynamodbav:"SK" json:"-"`
	GSI2PK string `dynamodbav:"GSI2PK,omitempty" json:"-"`
	GSI2SK string `dynamodbav:"GSI2SK,omitempty" json:"-"`
}

// RunEffectiveConfig mirrors runner/src/scope.ts's EffectiveConfig — the
// ceilings the run enforced and what its scope preset selected. Pointer
// fields are absent-or-present rather than zero-valued because "no turn
// ceiling was configured" and "a ceiling of 0" are different statements, and
// only one of them is ever true.
// RunMobileBringUp is the cost of reaching an app on a device, summed across
// every testing batch in one run.
//
// Mirrors the runner's `BringUpSummary`
// (runner/src/mobile/bringup-clock.ts). CeilingReached is carried rather than
// re-derived from ElapsedMs against CeilingMs: the ceiling applies to each
// bring-up on its own, so two bring-ups that each finished inside it can sum
// past it without either having overrun. Deriving the flag here would report a
// breach that never happened — the same arithmetic error in the other
// direction as summing overruns into one.
//
// Enforcement is what the runner did at the ceiling, "stop" or "continue", and
// is read for the same reason db.Run.BudgetEnforcement is: an overrun means
// opposite things under the two modes.
type RunMobileBringUp struct {
	CeilingMs      int64  `dynamodbav:"ceiling_ms,omitempty" json:"ceiling_ms,omitempty"`
	BringUps       int    `dynamodbav:"bring_ups,omitempty" json:"bring_ups,omitempty"`
	ElapsedMs      int64  `dynamodbav:"elapsed_ms,omitempty" json:"elapsed_ms,omitempty"`
	OverrunMs      int64  `dynamodbav:"overrun_ms,omitempty" json:"overrun_ms,omitempty"`
	CeilingReached bool   `dynamodbav:"ceiling_reached,omitempty" json:"ceiling_reached,omitempty"`
	Enforcement    string `dynamodbav:"enforcement,omitempty" json:"enforcement,omitempty"`
	// Stages is the per-stage total across every bring-up, keyed as the
	// runner names them. A stage no bring-up ran is absent rather than
	// zero, because a stage that never ran and a stage that took no
	// measurable time are different facts.
	Stages map[string]int64 `dynamodbav:"stages,omitempty" json:"stages,omitempty"`
}

type RunEffectiveConfig struct {
	ScopePreset            string  `dynamodbav:"scope_preset,omitempty" json:"scope_preset,omitempty"`
	MaxBudgetUsd           float64 `dynamodbav:"max_budget_usd,omitempty" json:"max_budget_usd,omitempty"`
	MaxTurns               int     `dynamodbav:"max_turns,omitempty" json:"max_turns,omitempty"`
	TimeboxMinutes         int     `dynamodbav:"timebox_minutes,omitempty" json:"timebox_minutes,omitempty"`
	CapabilitiesMapped     int     `dynamodbav:"capabilities_mapped,omitempty" json:"capabilities_mapped,omitempty"`
	CapabilitiesSelected   int     `dynamodbav:"capabilities_selected,omitempty" json:"capabilities_selected,omitempty"`
	CapabilitiesOutOfScope int     `dynamodbav:"capabilities_out_of_scope,omitempty" json:"capabilities_out_of_scope,omitempty"`
	SelectedCriticality    string  `dynamodbav:"selected_criticality,omitempty" json:"selected_criticality,omitempty"`
}

type RunDegradedPhase struct {
	Phase  string `dynamodbav:"phase" json:"phase"`
	Reason string `dynamodbav:"reason" json:"reason"`
}

type RunResultMetadata struct {
	RunMode             string
	ResultsDigest       string
	ComprehensionMisses []string
	RecallMapped        *int
	BudgetMaxUsd        float64
	BudgetSpentUsd      float64
	BudgetEnforcement   string
	TerminationReason   string
	TargetEnvStatus     string
	DegradedPhases      []RunDegradedPhase
	TestingNotes        []string
	EffectiveConfig     *RunEffectiveConfig
	MobileBringUp       *RunMobileBringUp
}

// RunIndex is the internal secondary-lookup item written once, alongside
// every Run, by EnqueueRun: PK = RUN#<run_id>, SK = INDEX (see skRunIndex).
// It resolves a bare run id — all four /runs/{id} routes receive nothing
// else — to the (project_id, enqueued_at) pair needed to address the
// primary Run item. Not an §8.5 entity; see skRunIndex's doc comment.
type RunIndex struct {
	RunID      string `dynamodbav:"run_id" json:"-"`
	TenantID   string `dynamodbav:"tenant_id" json:"-"`
	ProjectID  string `dynamodbav:"project_id" json:"-"`
	EnqueuedAt string `dynamodbav:"enqueued_at" json:"-"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutRun creates or replaces a run. EnqueuedAt drives both the run's
// position within its project (SK) and its FIFO position in the GSI2 queue
// for its current status (GSI2SK) — see QueryRunQueue.
func (c *Client) PutRun(ctx context.Context, r Run) error {
	if r.ProjectID == "" || r.RunID == "" || r.EnqueuedAt == "" || r.Status == "" {
		return fmt.Errorf("db: PutRun: %w: project_id, run_id, enqueued_at and status are required", apperr.ErrInvalidInput)
	}
	r.PK = projectPK(r.ProjectID)
	r.SK = runSK(r.EnqueuedAt, r.RunID)
	r.GSI2PK = gsi2PK(r.Status)
	r.GSI2SK = r.EnqueuedAt

	item, err := attributevalue.MarshalMap(r)
	if err != nil {
		return fmt.Errorf("db: PutRun: marshaling %s: %w", r.RunID, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutRun %s: %w", r.RunID, err)
	}
	return nil
}

// GetRun fetches a run by its project, enqueue timestamp and id. Returns
// apperr.ErrNotFound if no such run exists.
func (c *Client) GetRun(ctx context.Context, projectID, enqueuedAt, runID string) (Run, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
	})
	if err != nil {
		return Run{}, fmt.Errorf("db: GetRun %s: %w", runID, err)
	}
	if out.Item == nil {
		return Run{}, fmt.Errorf("db: GetRun %s: %w", runID, apperr.ErrNotFound)
	}

	var r Run
	if err := attributevalue.UnmarshalMap(out.Item, &r); err != nil {
		return Run{}, fmt.Errorf("db: GetRun %s: unmarshaling: %w", runID, err)
	}
	return r, nil
}

// ListRunsByProject returns every run for a project, oldest enqueued first.
func (c *Client) ListRunsByProject(ctx context.Context, projectID string) ([]Run, error) {
	items, err := c.queryByPrefix(ctx, projectPK(projectID), prefixRun)
	if err != nil {
		return nil, fmt.Errorf("db: ListRunsByProject %s: %w", projectID, err)
	}
	return unmarshalRuns(items, fmt.Sprintf("ListRunsByProject %s", projectID))
}

// UpdateRunStatus transitions a run to a new status, moving it between
// GSI2's per-status queues (a run enqueued at t and then started keeps its
// GSI2SK, so it never loses its FIFO position when read under its new
// status).
func (c *Client) UpdateRunStatus(ctx context.Context, projectID, enqueuedAt, runID, status string) error {
	if status == "" {
		return fmt.Errorf("db: UpdateRunStatus: %w: status is required", apperr.ErrInvalidInput)
	}

	update := expression.Set(expression.Name("status"), expression.Value(status)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(status)))
	expr, err := expression.NewBuilder().WithUpdate(update).Build()
	if err != nil {
		return fmt.Errorf("db: UpdateRunStatus %s: building expression: %w", runID, err)
	}

	if _, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName:                 aws.String(c.tableName),
		Key:                       keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
		UpdateExpression:          expr.Update(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
		ConditionExpression:       expr.Condition(),
	}); err != nil {
		return fmt.Errorf("db: UpdateRunStatus %s: %w", runID, err)
	}
	return nil
}

// SetRunMode persists run_mode (FR-6.6's ScoreIntegrity.RunMode) onto an
// existing run — an unconditional metadata update, independent of the run's
// status transition, so IngestResults can record which execution mode the
// runner's hand-off reports before the completion transition reads it back
// for scoring. run_mode is required (never overwritten with an empty
// value) — internal/scoring refuses to serialise a Report whose RunMode is
// empty, so silently accepting "" here would just move that failure
// somewhere harder to diagnose.
func (c *Client) SetRunMode(ctx context.Context, projectID, enqueuedAt, runID, runMode string) error {
	if runMode == "" {
		return fmt.Errorf("db: SetRunMode: %w: run_mode is required", apperr.ErrInvalidInput)
	}

	update := expression.Set(expression.Name("run_mode"), expression.Value(runMode))
	expr, err := expression.NewBuilder().WithUpdate(update).Build()
	if err != nil {
		return fmt.Errorf("db: SetRunMode %s: building expression: %w", runID, err)
	}

	if _, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName:                 aws.String(c.tableName),
		Key:                       keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
		UpdateExpression:          expr.Update(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
	}); err != nil {
		return fmt.Errorf("db: SetRunMode %s: %w", runID, err)
	}
	return nil
}

// SetRunResultMetadata persists the provenance and diagnostic fields from a
// validated hand-off while the run is still running. The condition prevents
// a cancelled or stale attempt from publishing metadata after termination.
func (c *Client) SetRunResultMetadata(ctx context.Context, projectID, enqueuedAt, runID string, metadata RunResultMetadata) error {
	if metadata.RunMode == "" || metadata.ResultsDigest == "" {
		return fmt.Errorf("db: SetRunResultMetadata: %w: run_mode and results_digest are required", apperr.ErrInvalidInput)
	}
	update := expression.Set(expression.Name("run_mode"), expression.Value(metadata.RunMode)).
		Set(expression.Name("results_digest"), expression.Value(metadata.ResultsDigest)).
		Set(expression.Name("comprehension_misses"), expression.Value(metadata.ComprehensionMisses)).
		Set(expression.Name("budget_max_usd"), expression.Value(metadata.BudgetMaxUsd)).
		Set(expression.Name("budget_spent_usd"), expression.Value(metadata.BudgetSpentUsd)).
		Set(expression.Name("budget_enforcement"), expression.Value(metadata.BudgetEnforcement)).
		Set(expression.Name("termination_reason"), expression.Value(metadata.TerminationReason)).
		Set(expression.Name("target_env_status"), expression.Value(metadata.TargetEnvStatus)).
		Set(expression.Name("degraded_phases"), expression.Value(metadata.DegradedPhases)).
		Set(expression.Name("testing_notes"), expression.Value(metadata.TestingNotes)).
		Set(expression.Name("effective_config"), expression.Value(metadata.EffectiveConfig))
	// Written only when the runner reported it. Setting it unconditionally
	// would persist an explicit null for a runner that predates the field,
	// which reads back as "0 entry points matched" rather than "not reported"
	// and would score those runs at 0% recall.
	if metadata.RecallMapped != nil {
		update = update.Set(expression.Name("recall_mapped"), expression.Value(*metadata.RecallMapped))
	}
	// Conditional, but not for RecallMapped's reason, and the difference is
	// worth stating because the obvious claim about it is false: writing a nil
	// *RunMobileBringUp unconditionally marshals to a NULL attribute, which
	// unmarshals straight back to nil, so a reader could not tell the two
	// apart and no round-trip test can either. What the guard buys is the
	// stored shape — every run without a mobile surface, which is most of
	// them, otherwise carries a `mobile_bringup: NULL` attribute asserting the
	// field was considered and found empty rather than never reported.
	if metadata.MobileBringUp != nil {
		update = update.Set(expression.Name("mobile_bringup"), expression.Value(*metadata.MobileBringUp))
	}
	condition := expression.Name("status").Equal(expression.Value(RunStatusRunning))
	expr, err := expression.NewBuilder().WithUpdate(update).WithCondition(condition).Build()
	if err != nil {
		return fmt.Errorf("db: SetRunResultMetadata %s: building expression: %w", runID, err)
	}
	if _, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName: aws.String(c.tableName), Key: keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
		UpdateExpression: expr.Update(), ConditionExpression: expr.Condition(),
		ExpressionAttributeNames: expr.Names(), ExpressionAttributeValues: expr.Values(),
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: SetRunResultMetadata %s: %w", runID, apperr.ErrConflict)
		}
		return fmt.Errorf("db: SetRunResultMetadata %s: %w", runID, err)
	}
	return nil
}

// SetRunBudget persists what a run spent, and the ceiling it spent against,
// without any of the rest of a hand-off's metadata.
//
// It exists for the one case SetRunResultMetadata cannot serve: a run that
// fails. That method requires a run_mode and a results_digest because it
// records a *validated hand-off*, and a run that dies before assembling one
// has neither — so budget_spent_usd was written on the success path only, and
// a run that burned its comprehension ceiling and then failed reported no
// spend at all. Same condition as SetRunResultMetadata (status must still be
// "running"), for the same reason: a cancelled or stale attempt must not
// publish numbers onto a terminated run.
func (c *Client) SetRunBudget(ctx context.Context, projectID, enqueuedAt, runID string, maxUsd, spentUsd float64) error {
	if maxUsd < 0 || spentUsd < 0 {
		return fmt.Errorf("db: SetRunBudget: %w: budget values must not be negative", apperr.ErrInvalidInput)
	}
	update := expression.Set(expression.Name("budget_max_usd"), expression.Value(maxUsd)).
		Set(expression.Name("budget_spent_usd"), expression.Value(spentUsd))
	condition := expression.Name("status").Equal(expression.Value(RunStatusRunning))
	expr, err := expression.NewBuilder().WithUpdate(update).WithCondition(condition).Build()
	if err != nil {
		return fmt.Errorf("db: SetRunBudget %s: building expression: %w", runID, err)
	}
	if _, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName: aws.String(c.tableName), Key: keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
		UpdateExpression: expr.Update(), ConditionExpression: expr.Condition(),
		ExpressionAttributeNames: expr.Names(), ExpressionAttributeValues: expr.Values(),
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: SetRunBudget %s: %w", runID, apperr.ErrConflict)
		}
		return fmt.Errorf("db: SetRunBudget %s: %w", runID, err)
	}
	return nil
}

// EnqueueRun creates a run in the "queued" status, ready to be picked up by
// ClaimRun, and its RunIndex lookup item, in a single transaction — a
// caller that later resolves this run by id alone (GetRunByID) must never
// observe one item without the other. Both writes are conditioned on not
// already existing: a run id collision (astronomically unlikely — see
// generateRunID) fails the whole transaction with apperr.ErrConflict rather
// than silently overwriting an existing run.
func (c *Client) EnqueueRun(ctx context.Context, r Run) error {
	if r.ProjectID == "" || r.RunID == "" || r.EnqueuedAt == "" {
		return fmt.Errorf("db: EnqueueRun: %w: project_id, run_id and enqueued_at are required", apperr.ErrInvalidInput)
	}
	r.Status = RunStatusQueued
	r.PK = projectPK(r.ProjectID)
	r.SK = runSK(r.EnqueuedAt, r.RunID)
	r.GSI2PK = gsi2PK(r.Status)
	r.GSI2SK = r.EnqueuedAt

	runItem, err := attributevalue.MarshalMap(r)
	if err != nil {
		return fmt.Errorf("db: EnqueueRun: marshaling %s: %w", r.RunID, err)
	}

	idx := RunIndex{RunID: r.RunID, TenantID: r.TenantID, ProjectID: r.ProjectID, EnqueuedAt: r.EnqueuedAt}
	idx.PK = runPK(r.RunID)
	idx.SK = skRunIndex
	idxItem, err := attributevalue.MarshalMap(idx)
	if err != nil {
		return fmt.Errorf("db: EnqueueRun: marshaling index for %s: %w", r.RunID, err)
	}

	condition := aws.String("attribute_not_exists(#pk)")
	names := map[string]string{"#pk": AttrPK}

	if _, err := c.ddb.TransactWriteItems(ctx, &dynamodb.TransactWriteItemsInput{
		TransactItems: []types.TransactWriteItem{
			{Put: &types.Put{TableName: aws.String(c.tableName), Item: runItem, ConditionExpression: condition, ExpressionAttributeNames: names}},
			{Put: &types.Put{TableName: aws.String(c.tableName), Item: idxItem, ConditionExpression: condition, ExpressionAttributeNames: names}},
		},
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: EnqueueRun %s: %w", r.RunID, apperr.ErrConflict)
		}
		return fmt.Errorf("db: EnqueueRun %s: %w", r.RunID, err)
	}
	return nil
}

// GetRunByID resolves a bare run id (via its RunIndex item) and returns the
// primary Run item. Returns apperr.ErrNotFound if no such run exists.
func (c *Client) GetRunByID(ctx context.Context, runID string) (Run, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(runPK(runID), skRunIndex),
	})
	if err != nil {
		return Run{}, fmt.Errorf("db: GetRunByID %s: %w", runID, err)
	}
	if out.Item == nil {
		return Run{}, fmt.Errorf("db: GetRunByID %s: %w", runID, apperr.ErrNotFound)
	}

	var idx RunIndex
	if err := attributevalue.UnmarshalMap(out.Item, &idx); err != nil {
		return Run{}, fmt.Errorf("db: GetRunByID %s: unmarshaling index: %w", runID, err)
	}

	return c.GetRun(ctx, idx.ProjectID, idx.EnqueuedAt, runID)
}

// NextEventSeq atomically increments and returns a run's next event
// sequence number (starting at 1): DynamoDB's ADD update is atomic even
// under concurrent callers, so two simultaneous event ingests for the same
// run always get two distinct, strictly increasing sequence numbers, never
// the same one twice.
func (c *Client) NextEventSeq(ctx context.Context, projectID, enqueuedAt, runID string) (int64, error) {
	update := expression.Add(expression.Name("next_seq"), expression.Value(1))
	expr, err := expression.NewBuilder().WithUpdate(update).Build()
	if err != nil {
		return 0, fmt.Errorf("db: NextEventSeq %s: building expression: %w", runID, err)
	}

	out, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName:                 aws.String(c.tableName),
		Key:                       keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
		UpdateExpression:          expr.Update(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
		ReturnValues:              types.ReturnValueUpdatedNew,
	})
	if err != nil {
		return 0, fmt.Errorf("db: NextEventSeq %s: %w", runID, err)
	}

	var out2 struct {
		NextSeq int64 `dynamodbav:"next_seq"`
	}
	if err := attributevalue.UnmarshalMap(out.Attributes, &out2); err != nil {
		return 0, fmt.Errorf("db: NextEventSeq %s: unmarshaling: %w", runID, err)
	}
	return out2.NextSeq, nil
}

// ClaimRun atomically transitions a run from "queued" to "running": the
// conditional UpdateItem this method issues succeeds for exactly one caller
// when two callers race to claim the same run, because DynamoDB evaluates
// and applies a conditional write as a single atomic operation server-side.
// Every other concurrent caller's condition (status = "queued") no longer
// holds by the time DynamoDB evaluates it and gets back apperr.ErrConflict.
func (c *Client) ClaimRun(ctx context.Context, projectID, enqueuedAt, runID string) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusRunning)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusRunning)))
	return c.conditionalTransitionRunStatus(ctx, projectID, enqueuedAt, runID, RunStatusQueued, RunStatusRunning, update)
}

// ClaimRunForDispatch is ClaimRun plus a new fencing attempt (issue #191):
// the same atomic queued->running transition, additionally incrementing
// Attempt so the claiming dispatcher gets a number no other attempt holds.
// The returned run carries it (ALL_NEW), and internal/dispatch passes it to
// the runner as --attempt.
//
// It is a separate entry point rather than a change to ClaimRun because the
// two claims mean different things. ClaimRun's other caller is the manual
// event-ingest transition in internal/runs: a runner announcing run_started
// on a run no dispatcher ever claimed. That is not a new executor taking the
// run away from another one, it is the only executor there is — and minting
// an attempt for it would fence out the very sender that just claimed it,
// because that sender was launched without an --attempt to carry. A run with
// no dispatcher has no competing writer to arbitrate between, so it stays
// unfenced (Attempt 0) and every write is accepted, exactly as before.
func (c *Client) ClaimRunForDispatch(ctx context.Context, projectID, enqueuedAt, runID string) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusRunning)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusRunning))).
		Add(expression.Name("attempt"), expression.Value(1))
	return c.conditionalTransitionRunStatus(ctx, projectID, enqueuedAt, runID, RunStatusQueued, RunStatusRunning, update)
}

// HeartbeatRun refreshes a running run's lease deadline (see
// Run.LeaseExpiresAt / ADR 0010) to leaseExpiresAt, an RFC3339Nano
// timestamp the caller computes from its own injected clock — this method
// never reads the wall clock itself. Used both to record a claimed run's
// first lease deadline (internal/dispatch.Dispatcher.Heartbeat, called
// immediately after Claim) and to refresh it periodically while Execute is
// in flight. Conditioned on status still being "running": a run that
// completed, failed, was cancelled, or was already swept back to "queued"
// by internal/dispatch.Sweeper must not have its lease revived out from
// under that transition, so this returns apperr.ErrConflict instead.
func (c *Client) HeartbeatRun(ctx context.Context, projectID, enqueuedAt, runID, leaseExpiresAt string, expectedAttempt int64) (Run, error) {
	if leaseExpiresAt == "" {
		return Run{}, fmt.Errorf("db: HeartbeatRun %s: %w: leaseExpiresAt is required", runID, apperr.ErrInvalidInput)
	}
	update := expression.Set(expression.Name("lease_expires_at"), expression.Value(leaseExpiresAt))
	condition := expression.Name("status").Equal(expression.Value(RunStatusRunning))
	// Also conditioned on the attempt, or "status = running" alone lets a
	// dispatcher that already lost this run keep renewing the lease of the
	// attempt that took it. That is worse than the stale writes issue #191
	// names, in two directions at once: the superseded dispatcher never gets
	// the apperr.ErrConflict its heartbeatLoop treats as "you lost the run",
	// so it never calls stopExecution and keeps executing and spending; and
	// the lease it keeps pushing forward belongs to the *live* attempt, so if
	// that one dies the sweeper sees a fresh deadline and never requeues it.
	// The run strands for as long as the stale process lives.
	//
	// expectedAttempt 0 means an unfenced run (claimed outside the dispatcher
	// or before fencing existed); it has no attempt attribute to compare and
	// keeps the original condition.
	if expectedAttempt != 0 {
		condition = condition.And(expression.Name("attempt").Equal(expression.Value(expectedAttempt)))
	}
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, "heartbeat")
}

// RequeueRun is internal/dispatch.Sweeper's "first expiry" action (ADR
// 0010): it atomically moves a run from "running" back to "queued",
// clearing its lease and incrementing RequeueCount, so a live dispatcher
// can claim it again. Conditioned on the run still being "running" *with
// the exact stale lease value the sweeper observed*
// (expectedLeaseExpiresAt) — if a heartbeat (the dispatcher was alive after
// all) or another sweeper pass won a race in between, that condition no
// longer holds and this returns apperr.ErrConflict rather than clobbering
// a live run.
func (c *Client) RequeueRun(ctx context.Context, projectID, enqueuedAt, runID, expectedLeaseExpiresAt string) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusQueued)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusQueued))).
		Remove(expression.Name("lease_expires_at")).
		Add(expression.Name("requeue_count"), expression.Value(1)).
		// Bump the fence here as well as in ClaimRun, not only there. A
		// requeue moves the run back to "queued" and drops the lease, so
		// until some dispatcher claims it again there is a window in which
		// the superseded attempt's own number is still the current one --
		// and the run is "queued", which is exactly the condition ClaimRun
		// waits for. Without this the stale attempt's `run_started` passes
		// the fence and re-claims the run it just lost. Incrementing on the
		// way out closes the window: the attempt is spent the moment it is
		// taken away, not the moment someone else picks it up.
		Add(expression.Name("attempt"), expression.Value(1))
	condition := expression.Name("status").Equal(expression.Value(RunStatusRunning)).
		And(expression.Name("lease_expires_at").Equal(expression.Value(expectedLeaseExpiresAt)))
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, "running->queued(sweeper-requeue)")
}

// FailExpiredLeaseRun is internal/dispatch.Sweeper's "second expiry"
// action (ADR 0010): it atomically fails a run whose lease has already
// survived one RequeueRun and expired again, recording reason (naming the
// stale lease) as FailureReason. Like RequeueRun, it is conditioned on the
// run still being "running" with the exact stale expectedLeaseExpiresAt the
// sweeper observed, so a concurrent heartbeat or another sweeper pass wins
// any race instead of being overwritten.
func (c *Client) FailExpiredLeaseRun(ctx context.Context, projectID, enqueuedAt, runID, reason, expectedLeaseExpiresAt string) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusFailed)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusFailed))).
		Set(expression.Name("failure_reason"), expression.Value(reason)).
		Remove(expression.Name("lease_expires_at")).
		Remove(expression.Name("source_access_token")).
		Remove(expression.Name("source_github_pat"))
	condition := expression.Name("status").Equal(expression.Value(RunStatusRunning)).
		And(expression.Name("lease_expires_at").Equal(expression.Value(expectedLeaseExpiresAt)))
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, "running->failed(sweeper-lease-expired)")
}

// CompleteRun atomically transitions a run from "running" to "completed",
// recording its final score and coverage. Returns apperr.ErrConflict if the
// run was not in "running" state (e.g. it was never claimed, or was already
// completed).
func (c *Client) CompleteRun(ctx context.Context, projectID, enqueuedAt, runID string, score, coverage float64) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusCompleted)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusCompleted))).
		Set(expression.Name("score"), expression.Value(score)).
		Set(expression.Name("coverage"), expression.Value(coverage)).
		Remove(expression.Name("lease_expires_at")).
		Remove(expression.Name("source_access_token")).
		Remove(expression.Name("source_github_pat"))
	return c.conditionalTransitionRunStatus(ctx, projectID, enqueuedAt, runID, RunStatusRunning, RunStatusCompleted, update)
}

// FailRun atomically transitions a run from "running" to "failed", recording
// reason (a human-readable, stage-naming explanation — see Run.FailureReason)
// alongside the status change. Returns apperr.ErrConflict if the run was not
// running.
func (c *Client) FailRun(ctx context.Context, projectID, enqueuedAt, runID, reason string) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusFailed)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusFailed))).
		Set(expression.Name("failure_reason"), expression.Value(reason)).
		Remove(expression.Name("lease_expires_at")).
		Remove(expression.Name("source_access_token")).
		Remove(expression.Name("source_github_pat"))
	return c.conditionalTransitionRunStatus(ctx, projectID, enqueuedAt, runID, RunStatusRunning, RunStatusFailed, update)
}

// CancelRun atomically transitions a run to "cancelled" from either
// "queued" or "running" — the only two non-terminal states AC5 allows a
// cancel from. Returns apperr.ErrConflict if the run is already in a
// terminal state (completed, failed, or already cancelled).
func (c *Client) CancelRun(ctx context.Context, projectID, enqueuedAt, runID string) (Run, error) {
	update := expression.Set(expression.Name("status"), expression.Value(RunStatusCancelled)).
		Set(expression.Name(AttrGSI2PK), expression.Value(gsi2PK(RunStatusCancelled))).
		Remove(expression.Name("lease_expires_at")).
		Remove(expression.Name("source_access_token")).
		Remove(expression.Name("source_github_pat"))
	condition := expression.Name("status").Equal(expression.Value(RunStatusQueued)).
		Or(expression.Name("status").Equal(expression.Value(RunStatusRunning)))
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, "CancelRun")
}

// VoidRun marks a finished run as not a measurement of the product, with a
// human-readable reason.
//
// Only a run that reached a terminal state can be voided: voiding a queued or
// running one would race the dispatcher writing its result, and there is
// nothing to disown yet. The condition enforces that here rather than in a
// handler, so no caller can reach the invalid transition.
//
// Idempotent by construction — voiding an already-voided run rewrites the
// reason and timestamp, which is what a caller correcting a hasty reason
// wants, and never an error.
func (c *Client) VoidRun(ctx context.Context, projectID, enqueuedAt, runID, reason, at string) (Run, error) {
	if reason == "" {
		return Run{}, fmt.Errorf("db: VoidRun %s: %w: reason is required", runID, apperr.ErrInvalidInput)
	}
	update := expression.Set(expression.Name("voided_at"), expression.Value(at)).
		Set(expression.Name("voided_reason"), expression.Value(reason))
	condition := expression.Name("status").Equal(expression.Value(RunStatusCompleted)).
		Or(expression.Name("status").Equal(expression.Value(RunStatusFailed))).
		Or(expression.Name("status").Equal(expression.Value(RunStatusCancelled)))
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, "VoidRun")
}

// UnvoidRun restores a voided run to being read as a measurement again.
//
// Voiding is a judgement, and a judgement that cannot be withdrawn is one
// nobody will make carefully. Removing both attributes rather than blanking
// them leaves the item in exactly the shape it had before it was voided.
func (c *Client) UnvoidRun(ctx context.Context, projectID, enqueuedAt, runID string) (Run, error) {
	update := expression.Remove(expression.Name("voided_at")).
		Remove(expression.Name("voided_reason"))
	condition := expression.Name("voided_at").AttributeExists()
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, "UnvoidRun")
}

// conditionalTransitionRunStatus is the shared implementation behind
// ClaimRun, CompleteRun and FailRun: a single-fromStatus condition. See
// conditionalUpdateRunStatus for the general case (CancelRun's condition
// admits two possible "from" statuses).
func (c *Client) conditionalTransitionRunStatus(ctx context.Context, projectID, enqueuedAt, runID, fromStatus, toStatus string, update expression.UpdateBuilder) (Run, error) {
	condition := expression.Name("status").Equal(expression.Value(fromStatus))
	return c.conditionalUpdateRunStatus(ctx, projectID, enqueuedAt, runID, condition, update, fmt.Sprintf("%s->%s", fromStatus, toStatus))
}

// conditionalUpdateRunStatus is the shared implementation behind every
// status transition this package exposes: an UpdateItem conditioned on the
// run's current status, so the transition only applies if the run is still
// in a state the caller expects. A failed condition — the status changed
// under the caller, concurrently or otherwise, or was never in an
// acceptable "from" state to begin with — maps to apperr.ErrConflict rather
// than a raw AWS error, per this package's contract (and, at the HTTP
// layer, to the 409 AC5 requires for any transition outside
// queued->running->completed|failed / queued|running->cancelled).
func (c *Client) conditionalUpdateRunStatus(ctx context.Context, projectID, enqueuedAt, runID string, condition expression.ConditionBuilder, update expression.UpdateBuilder, label string) (Run, error) {
	expr, err := expression.NewBuilder().WithUpdate(update).WithCondition(condition).Build()
	if err != nil {
		return Run{}, fmt.Errorf("db: conditionalUpdateRunStatus %s %s: building expression: %w", runID, label, err)
	}

	out, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName:                 aws.String(c.tableName),
		Key:                       keyMap(projectPK(projectID), runSK(enqueuedAt, runID)),
		UpdateExpression:          expr.Update(),
		ConditionExpression:       expr.Condition(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
		ReturnValues:              types.ReturnValueAllNew,
	})
	if err != nil {
		if isConditionalCheckFailed(err) {
			return Run{}, fmt.Errorf("db: conditionalUpdateRunStatus %s %s: %w", runID, label, apperr.ErrConflict)
		}
		return Run{}, fmt.Errorf("db: conditionalUpdateRunStatus %s: %w", runID, err)
	}

	var r Run
	if err := attributevalue.UnmarshalMap(out.Attributes, &r); err != nil {
		return Run{}, fmt.Errorf("db: conditionalUpdateRunStatus %s: unmarshaling: %w", runID, err)
	}
	return r, nil
}

// QueryRunQueue returns every run currently in the given status, via GSI2,
// ordered oldest-enqueued-first (FIFO) — the operator queue view §8.5
// describes.
func (c *Client) QueryRunQueue(ctx context.Context, status string) ([]Run, error) {
	items, err := c.queryIndex(ctx, GSI2Name, AttrGSI2PK, gsi2PK(status), false)
	if err != nil {
		return nil, fmt.Errorf("db: QueryRunQueue %s: %w", status, err)
	}
	return unmarshalRuns(items, fmt.Sprintf("QueryRunQueue %s", status))
}

// unmarshalRuns decodes a page of Query results into Run values, wrapping
// any failure with the calling method's description for a traceable error.
func unmarshalRuns(items []map[string]types.AttributeValue, context string) ([]Run, error) {
	runs := make([]Run, 0, len(items))
	for _, item := range items {
		var r Run
		if err := attributevalue.UnmarshalMap(item, &r); err != nil {
			return nil, fmt.Errorf("db: %s: unmarshaling: %w", context, err)
		}
		runs = append(runs, r)
	}
	return runs, nil
}

// QueryRunQueueSince returns runs in the given status whose GSI2 sort key —
// enqueued_at, which a status transition deliberately preserves so a run
// keeps its FIFO position — is at or after enqueuedFrom. Same ordering as
// QueryRunQueue, bounded to a window.
//
// The window is over *enqueue* time, not over the transition that put the
// run in this status. For internal/monitor's "how many runs failed in the
// last hour" that is the honest reading anyway: a run enqueued outside the
// window and failing inside it belongs to the older window's cohort, and
// counting it in both would double-count it across consecutive ticks.
func (c *Client) QueryRunQueueSince(ctx context.Context, status, enqueuedFrom string) ([]Run, error) {
	items, err := c.queryIndexSince(ctx, GSI2Name, AttrGSI2PK, AttrGSI2SK, gsi2PK(status), enqueuedFrom)
	if err != nil {
		return nil, fmt.Errorf("db: QueryRunQueueSince %s: %w", status, err)
	}
	return unmarshalRuns(items, fmt.Sprintf("QueryRunQueueSince %s", status))
}
