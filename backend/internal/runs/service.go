package runs

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// Named lifecycle event types. The dispatcher owns queued -> running,
// validated result ingest owns running -> completed, and run_failed remains
// the runner's immediate failure signal.
const (
	EventRunEnqueued  = "run_enqueued"
	EventRunStarted   = "run_started"
	EventRunCompleted = "run_completed"
	EventRunFailed    = "run_failed"
	EventRunCancelled = "run_cancelled"
	EventRunVoided    = "run_voided"
	EventRunUnvoided  = "run_unvoided"
)

// runEventTargetStatus contains only failure. run_started is accepted as an
// observation after a dispatcher claim (and may claim a queued run for local
// compatibility); run_completed is accepted only after validated /results
// already completed the run. A bare event can never create a scored report.
var runEventTargetStatus = map[string]string{
	EventRunFailed: db.RunStatusFailed,
}

// eventTypePattern is the shape a named SSE event type must match: a short
// lowercase token, safe to use verbatim as an SSE "event:" field and as a
// DOM addEventListener() type on the frontend. Rejects anything containing
// whitespace or control characters — including an attempt to smuggle
// multi-line content into what is supposed to be a single machine-readable
// token.
var eventTypePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{1,63}$`)

// runEventTTL matches docs/PRD.md §8.5's 90-day TTL for Run event items.
const runEventTTL = 90 * 24 * time.Hour

// Clock abstracts time.Now so tests can exercise timestamps deterministically.
type Clock func() time.Time

// Service is the run lifecycle and event-ingest service backing
// internal/routes/runs.go.
type Service struct {
	runs           *repository.RunRepository
	events         *repository.EventRepository
	projects       *repository.ProjectRepository
	capabilities   *repository.CapabilityRepository
	dimensions     *repository.RunCapabilityResultRepository
	findings       *repository.FindingRepository
	transport      transport.Transport
	hub            *Hub
	clock          Clock
	snapshotter    Snapshotter
	patSnapshotter PATSnapshotter
	tenantPAT      TenantGitHubPATSource
	secrets        *secrets.Manager

	// evidence and artifacts are the pointer store and the byte store a
	// captured artifact is split across. Both nil unless WithEvidence is
	// passed, in which case a hand-off's evidence is dropped rather than
	// half-stored — see persistEvidence.
	evidence           *repository.EvidenceRepository
	artifacts          artifacts.Store
	sandboxProvisioner SandboxProvisioner
}

// SandboxProvisioner is called when a run is enqueued to ensure the ephemeral
// runner sandbox infrastructure is brought online.
type SandboxProvisioner interface {
	EnsureSandboxUp(ctx context.Context) error
}

// Snapshotter is implemented by the API-only GitHub App client. It resolves
// a ref before enqueue, then later streams exactly that immutable commit to a
// runner. No runner or dispatcher package imports GitHub credentials.
type Snapshotter interface {
	ResolveCommit(ctx context.Context, installationID string, repositoryID int64, ref string) (string, error)
	OpenArchive(ctx context.Context, installationID string, repositoryID int64, commitSHA string) (io.ReadCloser, error)
}

// PATSnapshotter performs the same immutable source operations with a
// fine-grained PAT. It stays API-only; dispatch receives only the run-scoped
// source bearer.
type PATSnapshotter interface {
	ResolveCommitWithPAT(ctx context.Context, fullName, ref, token string) (string, error)
	OpenArchiveWithPAT(ctx context.Context, fullName, commitSHA, token string) (io.ReadCloser, error)
}

// TenantGitHubPATSource supplies the tenant's account-wide GitHub token —
// the one a project falls back to when it carries none of its own.
// *integrations.GitHubPATService satisfies it.
//
// It returns the stored item rather than plaintext, so this package decrypts
// the tenant's token through exactly the path it already decrypts a
// project's: secrets.Manager.DecryptForRunDispatch, at enqueue, with the
// plaintext zeroed on the way out. There is no second decryption route to
// audit.
type TenantGitHubPATSource interface {
	Get(ctx context.Context, tenantID string) (db.GitHubPATIntegration, error)
}

// Option configures a Service beyond its required dependencies.
type Option func(*Service)

// WithClock overrides the notion of "now" used for timestamps. Tests use
// this for deterministic assertions instead of racing the real clock.
func WithClock(c Clock) Option {
	return func(s *Service) { s.clock = c }
}

// WithSnapshotter enables GitHub App source snapshots. Leaving it unset keeps
// old local-path/URL projects working but safely rejects github_app projects.
func WithSnapshotter(snapshotter Snapshotter) Option {
	return func(s *Service) { s.snapshotter = snapshotter }
}

// WithPATSnapshotter enables fine-grained PAT source snapshots. manager is
// shared with project storage so both project and run copies use the same
// envelope encryption provider.
func WithPATSnapshotter(snapshotter PATSnapshotter, manager *secrets.Manager) Option {
	return func(s *Service) {
		s.patSnapshotter = snapshotter
		s.secrets = manager
	}
}

// WithTenantGitHubPATSource lets a github_pat project with no token of its
// own borrow the tenant's account-wide one. Left unset, such a project
// cannot be snapshotted at all — which is what every deployment did before
// the tenant-wide token existed.
func WithTenantGitHubPATSource(source TenantGitHubPATSource) Option {
	return func(s *Service) { s.tenantPAT = source }
}

// WithEvidence enables durable evidence capture: store holds the bytes and
// repo the pointer items. Both or neither — an evidence pointer with no
// object behind it is worse than no evidence at all, because it renders as
// an artifact that cannot be opened. Left unset (no bucket configured, as in
// local development), a hand-off's captured evidence is simply not persisted
// and the run reports none.
func WithEvidence(store artifacts.Store, repo *repository.EvidenceRepository) Option {
	return func(s *Service) {
		if store == nil || repo == nil {
			return
		}
		s.artifacts = store
		s.evidence = repo
	}
}

// WithSandboxProvisioner configures the service to ensure the ephemeral
// sandbox infrastructure is active whenever a run is enqueued.
func WithSandboxProvisioner(p SandboxProvisioner) Option {
	return func(s *Service) {
		s.sandboxProvisioner = p
	}
}

// NewService builds a Service. tp verifies every POST
// /internal/runs/{id}/events and POST /internal/runs/{id}/results envelope —
// see internal/transport.NewHMACHTTP for the implementation cmd/api wires in
// production and locally. capabilities/dimensions/findings are the same
// repositories internal/reports.Service reads from — IngestResults persists
// a run's hand-off through them, and applyTransition's "completed" case
// reads them straight back to compute the run's real score (never a
// runner-authored number — docs/CONVENTIONS.md hard invariant 1).
func NewService(
	runs *repository.RunRepository,
	events *repository.EventRepository,
	projects *repository.ProjectRepository,
	capabilities *repository.CapabilityRepository,
	dimensions *repository.RunCapabilityResultRepository,
	findings *repository.FindingRepository,
	tp transport.Transport,
	opts ...Option,
) *Service {
	s := &Service{
		runs:         runs,
		events:       events,
		projects:     projects,
		capabilities: capabilities,
		dimensions:   dimensions,
		findings:     findings,
		transport:    tp,
		hub:          NewHub(),
		clock:        time.Now,
	}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// EnqueueRun creates a new run for a project (POST /projects/{id}/runs).
// Returns apperr.ErrNotFound if the project doesn't exist under tenantID.
func (s *Service) EnqueueRun(ctx context.Context, tenantID, projectID string) (db.Run, error) {
	project, err := s.projects.Get(ctx, tenantID, projectID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: EnqueueRun: %w", err)
	}

	runID, err := generateRunID()
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: EnqueueRun: %w", err)
	}

	run := db.Run{
		TenantID:   tenantID,
		ProjectID:  projectID,
		RunID:      runID,
		EnqueuedAt: s.clock().UTC().Format(time.RFC3339Nano),
	}
	if project.RepoKind == "github_app" {
		if s.snapshotter == nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: %w", invalidInput("This instance is not configured to snapshot GitHub App repositories."))
		}
		commitSHA, err := s.snapshotter.ResolveCommit(ctx, project.GitHubInstallationID, project.GitHubRepositoryID, project.GitHubRef)
		if err != nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: resolving GitHub commit: %w", err)
		}
		accessToken, err := newSourceAccessToken()
		if err != nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: generating source access token: %w", err)
		}
		run.SourceKind = "github_app"
		run.SourceGitHubInstallationID = project.GitHubInstallationID
		run.SourceGitHubRepositoryID = project.GitHubRepositoryID
		run.SourceGitHubCommitSHA = commitSHA
		run.SourceAccessToken = accessToken
	}
	if project.RepoKind == "github_pat" {
		if s.patSnapshotter == nil || s.secrets == nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: %w", invalidInput("This instance is not configured to snapshot repositories with a personal access token."))
		}
		pat, err := s.resolveGitHubPAT(ctx, tenantID, project)
		if err != nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: %w", err)
		}
		defer zeroBytes(pat)
		commitSHA, resolveErr := s.patSnapshotter.ResolveCommitWithPAT(ctx, project.Repo, project.GitHubRef, string(pat))
		if resolveErr != nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: resolving GitHub PAT commit: %w", resolveErr)
		}
		accessToken, err := newSourceAccessToken()
		if err != nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: generating source access token: %w", err)
		}
		sealedPAT, err := s.sealSourceSecret(ctx, pat)
		if err != nil {
			return db.Run{}, fmt.Errorf("runs: EnqueueRun: sealing GitHub PAT for source: %w", err)
		}
		zeroBytes(pat)
		run.SourceKind = "github_pat"
		run.SourceGitHubFullName = project.Repo
		run.SourceGitHubCommitSHA = commitSHA
		run.SourceGitHubPAT = sealedPAT
		run.SourceAccessToken = accessToken
	}
	if err := s.runs.Enqueue(ctx, run); err != nil {
		return db.Run{}, fmt.Errorf("runs: EnqueueRun: %w", err)
	}

	created, err := s.runs.GetByID(ctx, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: EnqueueRun: fetching created run: %w", err)
	}

	if _, err := s.appendEvent(ctx, created, EventRunEnqueued, "", "Run was enqueued."); err != nil {
		return db.Run{}, fmt.Errorf("runs: EnqueueRun: recording enqueue event: %w", err)
	}

	if s.sandboxProvisioner != nil {
		bgCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
		go func() {
			defer cancel()
			if pErr := s.sandboxProvisioner.EnsureSandboxUp(bgCtx); pErr != nil {
				slog.Error("runs: failed to ensure ephemeral sandbox is up for enqueued run", "run_id", created.RunID, "error", pErr)
			}
		}()
	}

	return created, nil
}

func newSourceAccessToken() (string, error) {
	bytes := make([]byte, 32)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes), nil
}

// OpenSource verifies the short-lived, run-specific source token and streams
// its pre-pinned archive. A token stops working once the run leaves running.
//
// The three rejections below deliberately carry no apperr.WithMessage, so all
// three answer with the class default and are indistinguishable to the
// caller: which of "no token", "wrong token" and "run is no longer running"
// happened is exactly what a probe holding a guessed token wants to learn.
// That is also why the comparison is constant-time. Do not "improve" these by
// naming the cause.
func (s *Service) OpenSource(ctx context.Context, runID, accessToken string) (io.ReadCloser, error) {
	if accessToken == "" {
		return nil, fmt.Errorf("runs: OpenSource: %w", apperr.ErrUnauthorized)
	}
	run, err := s.runs.GetByID(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("runs: OpenSource: %w", err)
	}
	if run.Status != db.RunStatusRunning || len(run.SourceAccessToken) != len(accessToken) || subtle.ConstantTimeCompare([]byte(run.SourceAccessToken), []byte(accessToken)) != 1 {
		return nil, fmt.Errorf("runs: OpenSource: %w", apperr.ErrUnauthorized)
	}
	if run.SourceKind == "github_app" && s.snapshotter != nil {
		archive, err := s.snapshotter.OpenArchive(ctx, run.SourceGitHubInstallationID, run.SourceGitHubRepositoryID, run.SourceGitHubCommitSHA)
		if err != nil {
			return nil, fmt.Errorf("runs: OpenSource: opening archive: %w", err)
		}
		return archive, nil
	}
	if run.SourceKind != "github_pat" || s.patSnapshotter == nil || s.secrets == nil {
		return nil, fmt.Errorf("runs: OpenSource: %w", apperr.ErrUnauthorized)
	}
	pat, err := s.decryptSourceSecret(ctx, run.SourceGitHubPAT)
	if err != nil {
		return nil, fmt.Errorf("runs: OpenSource: decrypting GitHub PAT: %w", err)
	}
	defer zeroBytes(pat)
	archive, err := s.patSnapshotter.OpenArchiveWithPAT(ctx, run.SourceGitHubFullName, run.SourceGitHubCommitSHA, string(pat))
	if err != nil {
		return nil, fmt.Errorf("runs: OpenSource: opening archive: %w", err)
	}
	return archive, nil
}

// VocabularyEntry is one capability the project already has, as the runner is
// allowed to see it: a key and the entry points it was last seen at, and
// nothing else. Names, criticality, provenance and exclusion reasons are
// deliberately withheld — key resolution (ADR 0043) reads only these two
// fields, and a payload that carried more would be a second, undeclared route
// by which project state reaches a run.
type VocabularyEntry struct {
	CapabilityKey string   `json:"capability_key"`
	EntryPoints   []string `json:"entry_points"`
}

// CapabilityVocabulary returns the keys this run's project already uses, for
// the runner to resolve freshly proposed capability keys against (ADR 0043).
//
// Authorization is the same per-run source token OpenSource accepts and is
// checked identically: the runner never sends a project id, and the project is
// resolved from the run, so a token cannot be pointed at another project's
// vocabulary. A run that is not RUNNING is refused, which also means the
// vocabulary cannot be read after a run ends.
//
// Capabilities a user soft-excluded are included. They are still the project's
// name for a real capability, and resolving onto one keeps a re-discovered
// capability attached to the exclusion the user recorded rather than
// reintroducing it under a fresh key.
func (s *Service) CapabilityVocabulary(ctx context.Context, runID, accessToken string) ([]VocabularyEntry, error) {
	if accessToken == "" {
		return nil, fmt.Errorf("runs: CapabilityVocabulary: %w", apperr.ErrUnauthorized)
	}
	run, err := s.runs.GetByID(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("runs: CapabilityVocabulary: %w", err)
	}
	if run.Status != db.RunStatusRunning || len(run.SourceAccessToken) != len(accessToken) || subtle.ConstantTimeCompare([]byte(run.SourceAccessToken), []byte(accessToken)) != 1 {
		return nil, fmt.Errorf("runs: CapabilityVocabulary: %w", apperr.ErrUnauthorized)
	}
	if s.capabilities == nil {
		return []VocabularyEntry{}, nil
	}
	caps, err := s.capabilities.List(ctx, run.ProjectID)
	if err != nil {
		return nil, fmt.Errorf("runs: CapabilityVocabulary: listing capabilities: %w", err)
	}
	out := make([]VocabularyEntry, 0, len(caps))
	for _, c := range caps {
		if c.CapabilityKey == "" {
			continue
		}
		entryPoints := c.EntryPoints
		if entryPoints == nil {
			entryPoints = []string{}
		}
		out = append(out, VocabularyEntry{CapabilityKey: c.CapabilityKey, EntryPoints: entryPoints})
	}
	return out, nil
}

// noGitHubTokenAnywhere names both ways out, because either one fixes it and
// the operator is the only one who knows which they want.
const noGitHubTokenAnywhere = "This project has no GitHub token and your account has none to fall back to. Add one in Settings → Integrations, or give this project its own."

// resolveGitHubPAT returns the plaintext token this run should clone with:
// the project's own if it has one, otherwise the tenant's account-wide one.
//
// The order is the override. A project that carries a token was configured
// deliberately — someone typed it into that project's form knowing the
// tenant already had one — so it wins, and rotating the tenant token leaves
// it alone. A project with none inherits, which is why creating a project no
// longer demands a token the tenant already supplied.
//
// The resolved token is sealed onto the *run* by the caller, so the choice is
// made once, at enqueue. Rotating or removing the tenant's token afterwards
// cannot strand a run that is already in flight and has an archive left to
// fetch.
//
// The caller owns zeroing the returned bytes.
func (s *Service) resolveGitHubPAT(ctx context.Context, tenantID string, project db.Project) ([]byte, error) {
	if len(project.GitHubPAT) > 0 {
		pat, err := s.decryptSourceSecret(ctx, project.GitHubPAT)
		if err != nil {
			return nil, fmt.Errorf("decrypting the project's GitHub token: %w", err)
		}
		return pat, nil
	}
	if s.tenantPAT == nil {
		return nil, invalidInput("This project has no GitHub token, and this instance is not configured to fall back to an account-wide one.")
	}
	integration, err := s.tenantPAT.Get(ctx, tenantID)
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			return nil, invalidInput("%s", noGitHubTokenAnywhere)
		}
		return nil, fmt.Errorf("reading the account-wide GitHub token: %w", err)
	}
	// A stored row with no sealed token is the same situation as no row: the
	// two must read identically, or the operator is sent to look for a
	// difference that does not exist.
	if len(integration.Token) == 0 {
		return nil, invalidInput("%s", noGitHubTokenAnywhere)
	}
	pat, err := s.decryptSourceSecret(ctx, integration.Token)
	if err != nil {
		return nil, fmt.Errorf("decrypting the account-wide GitHub token: %w", err)
	}
	return pat, nil
}

func (s *Service) decryptSourceSecret(ctx context.Context, stored []byte) ([]byte, error) {
	sealed, err := secrets.UnmarshalSealed(stored)
	if err != nil {
		return nil, err
	}
	return s.secrets.DecryptForRunDispatch(ctx, sealed)
}

func (s *Service) sealSourceSecret(ctx context.Context, plaintext []byte) ([]byte, error) {
	sealed, err := s.secrets.Seal(ctx, plaintext)
	if err != nil {
		return nil, err
	}
	return sealed.MarshalBinary()
}

func zeroBytes(value []byte) {
	for i := range value {
		value[i] = 0
	}
}

// ListRuns returns every run for a project (GET /projects/{id}/runs),
// oldest-enqueued first — the dashboard's per-project run history.
// tenantID is verified against the project the same way EnqueueRun does:
// a project belonging to a different tenant (or missing) reports
// apperr.ErrNotFound rather than an empty list, so a caller can't
// distinguish "no runs yet" from "not your project" by response shape
// alone, but does get the correct 404.
func (s *Service) ListRuns(ctx context.Context, tenantID, projectID string) ([]db.Run, error) {
	if _, err := s.projects.Get(ctx, tenantID, projectID); err != nil {
		return nil, fmt.Errorf("runs: ListRuns: %w", err)
	}

	list, err := s.runs.List(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("runs: ListRuns: %w", err)
	}
	return list, nil
}

// GetRun resolves a run by id, scoped to tenantID. A run belonging to a
// different tenant is reported as apperr.ErrNotFound, identical to a truly
// missing run — this endpoint never confirms cross-tenant existence.
func (s *Service) GetRun(ctx context.Context, tenantID, runID string) (db.Run, error) {
	run, err := s.runs.GetByID(ctx, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: GetRun: %w", err)
	}
	if run.TenantID != tenantID {
		return db.Run{}, fmt.Errorf("runs: GetRun: %w", apperr.ErrNotFound)
	}
	return run, nil
}

// CancelRun transitions a run to "cancelled" (POST /runs/{id}/cancel).
// Returns apperr.ErrNotFound if the run doesn't exist (or belongs to a
// different tenant), apperr.ErrConflict (HTTP 409, AC5) if it is already
// terminal.
func (s *Service) CancelRun(ctx context.Context, tenantID, runID string) (db.Run, error) {
	run, err := s.GetRun(ctx, tenantID, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: CancelRun: %w", err)
	}

	cancelled, err := s.runs.Cancel(ctx, run.ProjectID, run.EnqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: CancelRun: %w", err)
	}

	if _, err := s.appendEvent(ctx, cancelled, EventRunCancelled, "", "Run was cancelled."); err != nil {
		return db.Run{}, fmt.Errorf("runs: CancelRun: recording cancel event: %w", err)
	}

	return cancelled, nil
}

// maxVoidReasonLen bounds the reason a caller may attach. Long enough for the
// sentence that actually explains a void ("the run's browser could not decrypt
// the identity it was handed, so every capability recorded the target
// crashing"), short enough that this field cannot become a place to store a
// report.
const maxVoidReasonLen = 500

// VoidRun records that a finished run does not measure the product.
//
// The reason is mandatory and is not defaulted. A void with no reason is
// indistinguishable from a run someone found inconvenient, and the whole value
// of the mechanism is that a reader can see why the number was disowned and
// disagree with it. The run, its findings and its evidence all survive
// untouched — see db.Run.VoidedAt.
func (s *Service) VoidRun(ctx context.Context, tenantID, runID, reason string) (db.Run, error) {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return db.Run{}, invalidInput("reason is required to void a run")
	}
	if len(reason) > maxVoidReasonLen {
		return db.Run{}, invalidInput("reason must be %d characters or fewer", maxVoidReasonLen)
	}

	run, err := s.GetRun(ctx, tenantID, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: VoidRun: %w", err)
	}

	voided, err := s.runs.Void(ctx, run.ProjectID, run.EnqueuedAt, runID, reason, s.clock().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: VoidRun: %w", err)
	}

	// On the run's own timeline, not only in a field: the timeline is what a
	// reader scrolls to understand what happened to a run, and a result that
	// silently stopped counting between two visits is the kind of change that
	// erodes trust in every other number on the page.
	if _, err := s.appendEvent(ctx, voided, EventRunVoided, "", "Run was voided: "+reason); err != nil {
		return db.Run{}, fmt.Errorf("runs: VoidRun: recording void event: %w", err)
	}

	return voided, nil
}

// UnvoidRun restores a voided run to being read as a measurement.
func (s *Service) UnvoidRun(ctx context.Context, tenantID, runID string) (db.Run, error) {
	run, err := s.GetRun(ctx, tenantID, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: UnvoidRun: %w", err)
	}

	restored, err := s.runs.Unvoid(ctx, run.ProjectID, run.EnqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: UnvoidRun: %w", err)
	}

	if _, err := s.appendEvent(ctx, restored, EventRunUnvoided, "", "Run is no longer voided."); err != nil {
		return db.Run{}, fmt.Errorf("runs: UnvoidRun: recording unvoid event: %w", err)
	}

	return restored, nil
}

// ListEventsSince returns runID's stored events with seq strictly greater
// than afterSeq, oldest first — the replay internal/routes' SSE handler
// sends a reconnecting client before resuming live delivery (AC4). afterSeq
// of 0 returns the full timeline.
func (s *Service) ListEventsSince(ctx context.Context, tenantID, runID string, afterSeq int64) ([]db.RunEvent, error) {
	if _, err := s.GetRun(ctx, tenantID, runID); err != nil {
		return nil, fmt.Errorf("runs: ListEventsSince: %w", err)
	}

	all, err := s.events.List(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("runs: ListEventsSince: %w", err)
	}

	out := make([]db.RunEvent, 0, len(all))
	for _, e := range all {
		if e.Seq > afterSeq {
			out = append(out, e)
		}
	}
	return out, nil
}

// Subscribe registers a new SSE subscriber for runID's live event stream.
// The caller must invoke unsubscribe (typically deferred) when it stops
// reading.
func (s *Service) Subscribe(runID string) (ch <-chan db.RunEvent, unsubscribe func()) {
	c, unsub := s.hub.Subscribe(runID)
	return c, unsub
}

// ingestPayload is the strict wire shape POST /internal/runs/{id}/events
// accepts as an Envelope's Payload. DisallowUnknownFields in IngestEvent
// means any other shape — critically, a raw SDKMessage tool-call dump,
// which carries fields like tool_name/input/tool_use_id this struct does
// not have — is rejected outright, satisfying "raw tool JSON is rejected at
// ingest" as a structural property of the decode rather than a heuristic
// content check.
type ingestPayload struct {
	EventType string `json:"event_type"`
	Phase     string `json:"phase,omitempty"`
	Message   string `json:"message"`
	// Budget* are accepted on run_failed and nowhere else. A run that fails
	// never posts a hand-off, and the hand-off is the only other thing that
	// publishes what a run spent — so before this, a run that burned its
	// comprehension ceiling and then died reported no spend at all, and the
	// run screen offered its operator a running total that would never
	// arrive.
	//
	// Pointers, so "the runner did not say" is distinguishable from "the
	// runner said zero". Both are real: a failure before the flags are parsed
	// has no ceiling to report, and a failure during intake genuinely spent
	// nothing.
	//
	// This is the same trust level the numbers already had. The hand-off's
	// budget block is runner-supplied too (IngestResults reads
	// payload.Budget.SpentUsd straight onto the run), and both arrive over
	// the same HMAC-signed envelope. Unlike score and coverage — which are
	// recomputed server-side from persisted rows precisely so a runner cannot
	// assert them — spend has no server-side source to recompute from.
	BudgetSpentUsd *float64 `json:"budget_spent_usd,omitempty"`
	BudgetMaxUsd   *float64 `json:"budget_max_usd,omitempty"`
}

// fenceStaleAttempt rejects a write from a run attempt that no longer holds
// the run (issue #191).
//
// A run keeps its id across a requeue, so the signed envelope's RunID cannot
// tell the live attempt's traffic from a superseded attempt's -- both hold a
// valid secret and both address the same channel. db.Run.Attempt is the only
// value that distinguishes them: ClaimRun increments it when an attempt
// begins and RequeueRun increments it when one is taken away, so exactly one
// number is current at any instant.
//
// The failure this closes is not hypothetical and not adversarial. A
// dispatcher whose pod is being replaced keeps executing its run through the
// termination grace period; the sweeper requeues the run; a live dispatcher
// claims it; and the old process then posts run_completed with findings from
// its own partial attempt. The run goes terminal on stale data while the real
// attempt is still executing -- and the run record is the product's evidence.
//
// A run with Attempt == 0 was claimed before this field existed and cannot be
// fenced; it is accepted. That state drains within one run's lifetime and no
// new run can enter it, because ClaimRun now always increments.
//
// The rejection is apperr.ErrConflict (HTTP 409) rather than an
// authorization failure: the sender is who it says it is, it is simply no
// longer the writer for this run. 409 also lands on the runner's existing
// "4xx is permanent" path, so the write is dropped and the buffer advances
// rather than retrying against a fence that will never open.
func (s *Service) fenceStaleAttempt(run db.Run, env transport.Envelope, op string) error {
	if run.Attempt == 0 || env.Attempt == run.Attempt {
		return nil
	}
	slog.Warn("runs: rejected a write from a superseded run attempt",
		"op", op,
		"run_id", run.RunID,
		"envelope_attempt", env.Attempt,
		"current_attempt", run.Attempt,
		"run_status", run.Status,
		"requeue_count", run.RequeueCount,
	)
	return conflict(
		"run %s is on attempt %d; this write is from attempt %d, which no longer holds the run",
		run.RunID, run.Attempt, env.Attempt,
	)
}

// IngestEvent verifies and applies one POST /internal/runs/{id}/events
// request. rawBody is the full HTTP request body (a JSON-encoded
// transport.Envelope); signature/timestamp are the X-Tp-Signature/
// X-Tp-Timestamp header values.
//
// Every failure up to and including transport verification — a missing
// signature, a malformed envelope, a bad signature, a stale timestamp, a
// replayed nonce, or an envelope whose run_id doesn't match runID — returns
// apperr.ErrUnauthorized (HTTP 401, AC1) and persists nothing. A
// well-signed envelope whose payload doesn't decode to the strict
// ingestPayload shape, or is missing message/event_type, returns
// apperr.ErrInvalidInput (HTTP 400). A well-formed event that violates the
// run's status transition graph (AC5) returns apperr.ErrConflict (HTTP
// 409).
func (s *Service) IngestEvent(ctx context.Context, runID string, rawBody []byte, signature, timestamp string) (db.RunEvent, error) {
	if signature == "" || timestamp == "" {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", unauthorized("missing signature headers"))
	}

	var env transport.Envelope
	if err := json.Unmarshal(rawBody, &env); err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", unauthorized("malformed envelope"))
	}

	if env.RunID != envelopeRunID(runID) {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", unauthorized("envelope run_id does not match URL"))
	}

	if err := s.transport.Verify(ctx, env, signature, timestamp); err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w: %w", err, unauthorized("signature verification failed"))
	}

	var payload ingestPayload
	dec := json.NewDecoder(bytes.NewReader(env.Payload))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w: %w", invalidInput("the event payload is not valid JSON"), err)
	}
	if dec.More() {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", invalidInput("trailing data after event payload"))
	}
	if strings.TrimSpace(payload.Message) == "" {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", invalidInput("message is required and must be non-empty"))
	}
	if !eventTypePattern.MatchString(payload.EventType) {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", invalidInput("event_type is required and must match %s", eventTypePattern.String()))
	}
	if err := validateEventBudget(payload); err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", err)
	}

	run, err := s.runs.GetByID(ctx, runID)
	if err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", err)
	}
	if err := s.fenceStaleAttempt(run, env, "IngestEvent"); err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", err)
	}

	if payload.EventType == EventRunStarted {
		if run.Status == db.RunStatusQueued {
			run, err = s.applyTransition(ctx, run, db.RunStatusRunning, payload.Message)
			if err != nil {
				return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", err)
			}
		} else if run.Status != db.RunStatusRunning {
			return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", conflict("run %s is %s, not queued or running", runID, run.Status))
		}
	} else if payload.EventType == EventRunCompleted {
		if run.Status != db.RunStatusCompleted {
			return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", conflict("validated results have not completed run %s", runID))
		}
	} else if targetStatus, isTransition := runEventTargetStatus[payload.EventType]; isTransition {
		// Before the transition, not after: SetRunBudget is conditioned on the
		// run still being "running", exactly as SetRunResultMetadata is, so a
		// cancelled or stale attempt cannot write numbers onto a run that has
		// already terminated.
		s.recordFailureBudget(ctx, run, payload)
		run, err = s.applyTransition(ctx, run, targetStatus, payload.Message)
		if err != nil {
			return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", err)
		}
	} else if run.Status != db.RunStatusRunning {
		return db.RunEvent{}, fmt.Errorf("runs: IngestEvent: %w", conflict("run %s is %s, not running", runID, run.Status))
	}

	return s.appendEvent(ctx, run, payload.EventType, payload.Phase, payload.Message)
}

// validateEventBudget enforces where the budget fields may appear and what
// they may hold. They are meaningful on run_failed alone — every other event
// either precedes any spend or is followed by a hand-off that reports it
// authoritatively — so carrying them elsewhere is a runner bug worth a 400
// rather than something to silently drop.
func validateEventBudget(payload ingestPayload) error {
	if payload.BudgetSpentUsd == nil && payload.BudgetMaxUsd == nil {
		return nil
	}
	if payload.EventType != EventRunFailed {
		return invalidInput("budget_spent_usd and budget_max_usd are only accepted on %s", EventRunFailed)
	}
	// Both or neither. A spend without the ceiling it was measured against is
	// not something a run screen can render, and a ceiling without a spend
	// says nothing the run did not already record at enqueue.
	if payload.BudgetSpentUsd == nil || payload.BudgetMaxUsd == nil {
		return invalidInput("budget_spent_usd and budget_max_usd must be sent together")
	}
	for name, value := range map[string]float64{"budget_spent_usd": *payload.BudgetSpentUsd, "budget_max_usd": *payload.BudgetMaxUsd} {
		if math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
			return invalidInput("%s must be a non-negative finite number", name)
		}
	}
	return nil
}

// recordFailureBudget persists what the failing run spent, when it said.
//
// Deliberately best-effort: the caller's next act is to mark the run failed,
// and losing that transition because a supplementary number could not be
// written would strand the run "running" with nothing explaining why — a
// strictly worse outcome than a failed run with no spend recorded, which is
// exactly the state every failed run was already in. The error is logged, not
// returned.
func (s *Service) recordFailureBudget(ctx context.Context, run db.Run, payload ingestPayload) {
	if payload.BudgetSpentUsd == nil || payload.BudgetMaxUsd == nil {
		return
	}
	if err := s.runs.SetRunBudget(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, *payload.BudgetMaxUsd, *payload.BudgetSpentUsd); err != nil {
		slog.Warn("runs: could not record the budget reported with a run failure",
			"run_id", run.RunID, "error", err)
	}
}

// applyTransition drives run to targetStatus via the matching internal/db
// conditional transition, each of which independently enforces the correct
// "from" status and returns apperr.ErrConflict if run is not in it. reason
// is only used for the failed transition — it is IngestEvent's already-
// required, non-empty payload.Message, recorded as the run's FailureReason.
func (s *Service) applyTransition(ctx context.Context, run db.Run, targetStatus, reason string) (db.Run, error) {
	switch targetStatus {
	case db.RunStatusRunning:
		return s.runs.Claim(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	case db.RunStatusCompleted:
		return s.completeWithComputedScore(ctx, run)
	case db.RunStatusFailed:
		return s.runs.Fail(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, reason)
	default:
		return db.Run{}, fmt.Errorf("runs: applyTransition: unknown target status %q", targetStatus)
	}
}

// completeWithComputedScore transitions run to "completed", recording the
// score and coverage internal/scoring.Score computes from run's persisted
// capabilities, dimension results and findings — read back through the same
// repositories internal/reports.Service reads from, never from any
// in-memory payload a caller happened to have on hand. This is what makes
// the recorded score impossible to spoof with a runner-supplied number
// (docs/CONVENTIONS.md hard invariant 1): whether this is reached via
// IngestResults (a runner's validated hand-off). A bare run_completed event
// never reaches this method.
func (s *Service) completeWithComputedScore(ctx context.Context, run db.Run) (db.Run, error) {
	report, err := s.scoreRun(ctx, run)
	if err != nil {
		return db.Run{}, fmt.Errorf("computing score: %w", err)
	}
	// The run summary item stores a bare float64. A withheld score (nothing was
	// measured — see scoring.Report.ScoreWithheldReason) has no number to store,
	// and persists as 0 here. That is safe today only because no surface renders
	// this field as a grade: the dashboard shows a scored-run *count* and links
	// to the report, which withholds properly. Making the stored summary
	// nullable is the follow-up — see
	// docs/adr/0030-a-score-nothing-measured-is-withheld-not-zero.md.
	summaryScore := 0.0
	if report.ProductScore != nil {
		summaryScore = *report.ProductScore
	}
	return s.runs.Complete(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, summaryScore, report.CoveragePercent)
}

// scoreRun assembles internal/scoring.Input from run's persisted
// capabilities/dimension-results/findings and calls internal/scoring.Score —
// the same read shape internal/reports.Service.BuildReport uses (duplicated
// here at a handful of lines rather than imported: internal/reports already
// imports internal/runs for its tenant-scoped GetRun, so the reverse import
// would cycle).
func (s *Service) scoreRun(ctx context.Context, run db.Run) (scoring.Report, error) {
	caps, err := s.dimensions.ListCapabilitySnapshots(ctx, run.RunID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("listing capability snapshots: %w", err)
	}
	if len(caps) == 0 {
		caps, err = s.capabilities.List(ctx, run.ProjectID)
		if err != nil {
			return scoring.Report{}, fmt.Errorf("listing legacy capabilities: %w", err)
		}
	}

	dimResults, err := s.dimensions.ListDimensionResults(ctx, run.RunID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("listing dimension results: %w", err)
	}

	findings, err := s.dimensions.ListFindingSnapshots(ctx, run.RunID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("listing finding snapshots: %w", err)
	}
	if len(findings) == 0 && len(uniqueFindingFingerprints(dimResults)) > 0 {
		findings, err = s.findingsForDimensionResults(ctx, run.ProjectID, dimResults)
		if err != nil {
			return scoring.Report{}, fmt.Errorf("resolving legacy findings: %w", err)
		}
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:     parseUnixSeconds(run.EnqueuedAt),
		Capabilities:        caps,
		DimensionResults:    dimResults,
		Findings:            findings,
		RecallFloorPercent:  run.RecallFloorPercent,
		ComprehensionMisses: run.ComprehensionMisses,
		Strategy:            scoring.StrategyID(run.ScoringStrategy),
		SkillsBundleVersion: run.SkillBundleVer,
		RunnerVersion:       run.RunnerVersion,
		ModelVersion:        run.ModelVersion,
		RunMode:             models.RunMode(run.RunMode),
		BudgetMaxUsd:        run.BudgetMaxUsd,
		BudgetSpentUsd:      run.BudgetSpentUsd,
	})
	if err != nil {
		return scoring.Report{}, err
	}
	return report, nil
}

// findingsForDimensionResults resolves every finding fingerprint referenced
// by dimResults against projectID's finding store — mirrors
// internal/reports.Service.findingsForDimensionResults exactly.
func (s *Service) findingsForDimensionResults(ctx context.Context, projectID string, dimResults []models.DimensionResult) ([]models.Finding, error) {
	fingerprints := uniqueFindingFingerprints(dimResults)
	stored, err := s.findings.GetByFingerprints(ctx, projectID, fingerprints)
	if err != nil {
		return nil, err
	}
	out := make([]models.Finding, 0, len(stored))
	for _, sf := range stored {
		out = append(out, sf.Finding)
	}
	return out, nil
}

// uniqueFindingFingerprints collects every finding_fingerprints entry across
// dimResults, deduplicated, in first-seen order.
func uniqueFindingFingerprints(dimResults []models.DimensionResult) []string {
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, dr := range dimResults {
		for _, fp := range dr.FindingFingerprints {
			if fp == "" {
				continue
			}
			if _, ok := seen[fp]; ok {
				continue
			}
			seen[fp] = struct{}{}
			out = append(out, fp)
		}
	}
	return out
}

// parseUnixSeconds parses an RFC3339Nano timestamp (as internal/db.Run.EnqueuedAt
// is stored) to Unix seconds, defaulting to 0 for an unparseable/empty value.
func parseUnixSeconds(rfc3339 string) int64 {
	t, err := time.Parse(time.RFC3339Nano, rfc3339)
	if err != nil {
		return 0
	}
	return t.Unix()
}

// resultsPayload is the strict wire shape POST /internal/runs/{id}/results
// accepts as an Envelope's Payload — the subset of runner/src/pipeline.ts's
// HandoffPayload this control plane persists and scores from. Unlike
// ingestPayload (POST /internal/runs/{id}/events) this does not
// DisallowUnknownFields: a HandoffPayload carries several fields (recall,
// testing_notes, degraded_phases, ...) this endpoint has no use for yet.
type resultsPayload struct {
	RunID         string `json:"run_id"`
	Status        string `json:"status"`
	CapabilityMap struct {
		Capabilities []models.Capability `json:"capabilities"`
	} `json:"capability_map"`
	DimensionResults        []models.DimensionResult `json:"dimension_results"`
	Findings                []models.Finding         `json:"findings"`
	UnconfirmedObservations []models.Finding         `json:"unconfirmed_observations"`

	// RunMode is this task's addition to the hand-off contract
	// (runner/src/schemas/handoff.schema.json): whether the runner actually
	// dispatched a live model call or replayed a recorded fixture,
	// computed by the runner from which concrete SdkClient executed the
	// run — never from config intent. Required (see the empty check in
	// IngestResults below) because internal/scoring refuses to serialise a
	// Report whose ScoreIntegrity.RunMode is empty or invalid — a Product
	// Score must never be persisted from a hand-off that doesn't disclose
	// whether a model ran.
	RunMode           models.RunMode `json:"run_mode"`
	TerminationReason string         `json:"termination_reason"`
	TargetEnvStatus   string         `json:"target_env_status"`
	Recall            *struct {
		Misses []struct {
			Identifier string `json:"identifier"`
		} `json:"misses"`
		// Mapped is how many discovered entry points matched the Capability
		// Map. A pointer so a runner predating the field is distinguishable
		// from one reporting a genuine zero — scoring falls back to the
		// capability count only in the former case.
		Mapped *int `json:"mapped"`
	} `json:"recall"`
	Budget struct {
		MaxBudgetUsd float64 `json:"max_budget_usd"`
		SpentUsd     float64 `json:"spent_usd"`
		// Enforcement is what the governor did at the ceiling, "stop" or
		// "continue" (runner/src/budget.ts). Read because spend above the
		// ceiling means opposite things under the two modes and the two
		// numbers above cannot say which — see db.Run.BudgetEnforcement.
		// Not validated against a fixed set here: a runner that grows a
		// third mode should record it rather than have the hand-off
		// rejected, and the one reader treats anything it does not
		// recognise as unknown.
		Enforcement string `json:"enforcement"`
	} `json:"budget"`
	DegradedPhases []db.RunDegradedPhase `json:"degraded_phases"`
	TestingNotes   []string              `json:"testing_notes"`

	// MobileBringUp is what reaching an app on a device cost this run. The
	// runner has emitted it on every mobile hand-off since the bring-up
	// clock landed and nothing here read it, so the numbers NFR-M3 is
	// planned against were being thrown away at this boundary. A pointer
	// because a run with no mobile surface reports no bring-up at all,
	// which is not the same as one that brought a device up and measured
	// zero.
	MobileBringUp *db.RunMobileBringUp `json:"mobile_bringup"`

	// EffectiveConfig is what the runner actually enforced (scope preset,
	// ceilings, and how many capabilities the preset selected). Persisted on
	// the run rather than re-derived from the project at report time: a
	// project edited after the run must not rewrite what that run says it
	// did. Absent from hand-offs posted by a runner older than this field,
	// which is why it is a pointer rather than a value.
	EffectiveConfig *db.RunEffectiveConfig `json:"effective_config"`

	// Evidence is the artifacts the runner captured at the tool boundary.
	// Absent from older hand-offs and from any run with no provisioned
	// target, so an empty list is a normal outcome, not a defect.
	Evidence []handoffEvidence `json:"evidence"`
}

// IngestResults implements POST /internal/runs/{id}/results: the
// HMAC-verified channel the runner posts its final hand-off payload to.
// Verification is identical to IngestEvent's (same Envelope shape, same
// Transport, same header names) — every failure up to and including
// transport verification returns apperr.ErrUnauthorized (HTTP 401) and
// persists nothing. A verified envelope's capabilities, findings and
// dimension results are persisted through the existing repositories, and
// the run is driven to "completed" carrying the score internal/scoring.Score
// computes from what was just persisted (never from rawBody itself).
func (s *Service) IngestResults(ctx context.Context, runID string, rawBody []byte, signature, timestamp string) (db.Run, error) {
	if signature == "" || timestamp == "" {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", unauthorized("missing signature headers"))
	}

	var env transport.Envelope
	if err := json.Unmarshal(rawBody, &env); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", unauthorized("malformed envelope"))
	}

	if env.RunID != envelopeRunID(runID) {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", unauthorized("envelope run_id does not match URL"))
	}

	if err := s.transport.Verify(ctx, env, signature, timestamp); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w: %w", err, unauthorized("signature verification failed"))
	}
	digestBytes := sha256.Sum256(env.Payload)
	resultsDigest := hex.EncodeToString(digestBytes[:])

	var payload resultsPayload
	if err := json.Unmarshal(env.Payload, &payload); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w: %w", invalidInput("the results payload is not valid JSON"), err)
	}
	if payload.RunMode == "" {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", invalidInput("run_mode is required"))
	}
	if payload.RunID != runID {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", invalidInput("payload run_id does not match URL"))
	}
	if payload.Status != db.RunStatusCompleted {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", invalidInput("status must be completed"))
	}
	if len(payload.CapabilityMap.Capabilities) == 0 {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", invalidInput("a completed assessment requires at least one capability"))
	}
	if len(payload.DimensionResults) == 0 {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", invalidInput("a completed assessment requires dimension results"))
	}
	if err := validateResultsReferences(payload); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", err)
	}

	// A model-authored cause that cannot back its citation is demoted to a
	// conjecture, never allowed to reject the payload. See
	// demoteUnsupportedCauses — one bad field on one finding used to discard
	// the whole run's results.
	//
	// Logged rather than silent: a run whose producers systematically claim
	// reads they did not make is worth knowing about, and the demotion alone
	// would leave a clean report with nothing anywhere to say so.
	scoredDemoted, unconfirmedDemoted := 0, 0
	payload.Findings, scoredDemoted = demoteUnsupportedCauses(payload.Findings)
	payload.UnconfirmedObservations, unconfirmedDemoted = demoteUnsupportedCauses(payload.UnconfirmedObservations)
	if demotedCauses := scoredDemoted + unconfirmedDemoted; demotedCauses > 0 {
		slog.Warn("runs: IngestResults: demoted unsupported code_read causes to conjecture",
			"run_id", runID, "count", demotedCauses)
	}

	// A finding whose whole case is the target refusing this run — a 429, or
	// a 401/403 on a call that carried no session — is not a defect, and the
	// dimension it was filed against did not measure a clean product either.
	// See turned_away.go: the demotion and the block are one rule, because
	// removing the finding alone re-anchors that dimension at 5.
	//
	// Both halves are recorded in the run's own testing notes as well as the
	// log. A reader looking at a capability that came back blocked is owed the
	// reason it changed, and the number is how anyone would notice a target
	// whose rate limit is making the whole run unmeasurable.
	// Both slices, for the reason demoteUnsupportedCauses walks both: nothing
	// makes unconfirmed_observations the unconfirmed ones. persistResults
	// splits the scoring set on Source, so a reproduced finding that arrived in
	// the second slice still anchors its dimension — and a survivor check that
	// read only the first would unscore it.
	turnedAwayScored, scoredSlots := demoteTurnedAwayFindings(payload.Findings, payload.Evidence)
	turnedAwayUnconfirmed, unconfirmedSlots := demoteTurnedAwayFindings(payload.UnconfirmedObservations, payload.Evidence)
	payload.Findings = turnedAwayScored
	payload.UnconfirmedObservations = turnedAwayUnconfirmed
	turnedAwaySlots := scoredSlots
	for slot, reason := range unconfirmedSlots {
		if existing, seen := turnedAwaySlots[slot]; !seen || reason < existing {
			turnedAwaySlots[slot] = reason
		}
	}
	if len(turnedAwaySlots) > 0 {
		var blockedByTurnAway int
		everyFinding := append(append([]models.Finding(nil), payload.Findings...), payload.UnconfirmedObservations...)
		payload.DimensionResults, blockedByTurnAway = blockTurnedAwayDimensions(payload.DimensionResults, everyFinding, turnedAwaySlots)
		slog.Warn("runs: IngestResults: demoted findings that rest only on the target refusing this run",
			"run_id", runID, "slots", len(turnedAwaySlots), "dimensions_blocked", blockedByTurnAway)
		payload.TestingNotes = append(payload.TestingNotes, fmt.Sprintf(
			"%d capability/dimension pair(s) had every finding demoted because the target refused this run rather than answering it (HTTP 429, or 401/403 on a call sent with no session); %d of them measured nothing else and are reported as coverage gaps.",
			len(turnedAwaySlots), blockedByTurnAway))
	}

	run, err := s.runs.GetByID(ctx, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", err)
	}
	// Fenced before the idempotency shortcut below, not after: a superseded
	// attempt whose digest happens to match must not be answered "already
	// applied, all good" -- that reads to the sender as success for results
	// it does not own.
	if err := s.fenceStaleAttempt(run, env, "IngestResults"); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", err)
	}
	if run.Status == db.RunStatusCompleted && run.ResultsDigest == resultsDigest {
		return run, nil
	}
	if run.Status != db.RunStatusRunning {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", conflict("run %s is %s, not running", runID, run.Status))
	}

	if err := s.persistResults(ctx, run, payload); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: persisting: %w", err)
	}
	// Deliberately after the results and deliberately not fatal: see
	// persistEvidence. A stored assessment must not be lost to a storage
	// failure on an artifact that supports it.
	//
	// The tally rides along into the run's testing notes below. Dropping an
	// artifact is the right call and a fact the reader is owed: the finding
	// that cites it will render "captured, not stored" when someone opens it,
	// but the run itself should say how many there were rather than leave the
	// total to be assembled by clicking through exhibits.
	evidence := s.persistEvidence(ctx, run, payload.Evidence)

	misses := make([]string, 0)
	var recallMapped *int
	if payload.Recall != nil {
		for _, miss := range payload.Recall.Misses {
			if miss.Identifier != "" {
				misses = append(misses, miss.Identifier)
			}
		}
		recallMapped = payload.Recall.Mapped
	}
	testingNotes := payload.TestingNotes
	if note := evidence.note(); note != "" {
		testingNotes = append(append([]string{}, testingNotes...), note)
	}
	metadata := db.RunResultMetadata{
		RunMode: string(payload.RunMode), ResultsDigest: resultsDigest,
		ComprehensionMisses: misses, RecallMapped: recallMapped,
		BudgetMaxUsd:      payload.Budget.MaxBudgetUsd,
		BudgetSpentUsd:    payload.Budget.SpentUsd,
		BudgetEnforcement: payload.Budget.Enforcement,
		MobileBringUp:     payload.MobileBringUp,
		TerminationReason: payload.TerminationReason,
		TargetEnvStatus:   payload.TargetEnvStatus, DegradedPhases: payload.DegradedPhases,
		TestingNotes: testingNotes, EffectiveConfig: payload.EffectiveConfig,
	}
	if err := s.runs.SetRunResultMetadata(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, metadata); err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: persisting result metadata: %w", err)
	}
	run.RunMode = string(payload.RunMode)
	run.ResultsDigest = resultsDigest
	run.ComprehensionMisses = misses
	run.BudgetMaxUsd = payload.Budget.MaxBudgetUsd
	run.BudgetSpentUsd = payload.Budget.SpentUsd
	run.BudgetEnforcement = payload.Budget.Enforcement
	run.TerminationReason = payload.TerminationReason
	run.TargetEnvStatus = payload.TargetEnvStatus
	run.DegradedPhases = payload.DegradedPhases
	run.TestingNotes = testingNotes

	completed, err := s.applyTransition(ctx, run, db.RunStatusCompleted, "")
	if err != nil {
		return db.Run{}, fmt.Errorf("runs: IngestResults: %w", err)
	}
	return completed, nil
}

// persistResults writes payload's capabilities, findings (scored and
// unconfirmed alike) and dimension results through the existing
// repositories. Every finding's identity is this package's own
// repository.Fingerprint — a runner-supplied identifier is never trusted as
// storage identity — and each DimensionResult's FindingFingerprints is
// recomputed from the findings actually persisted for its
// (capability_key, dimension) pair rather than carried through from the
// runner's own payload, so a report built from storage afterward can never
// disagree with what was actually written.
func (s *Service) persistResults(ctx context.Context, run db.Run, payload resultsPayload) error {
	for _, cap := range payload.CapabilityMap.Capabilities {
		if err := s.capabilities.Put(ctx, run.ProjectID, cap); err != nil {
			return fmt.Errorf("persisting capability %q: %w", cap.CapabilityKey, err)
		}
	}

	allFindings := make([]models.Finding, 0, len(payload.Findings)+len(payload.UnconfirmedObservations))
	allFindings = append(allFindings, payload.Findings...)
	allFindings = append(allFindings, payload.UnconfirmedObservations...)

	now := s.clock().UTC().Format(time.RFC3339Nano)
	fingerprintsByCapDim := make(map[string][]string, len(allFindings))
	findingsByCapability := make(map[string][]models.Finding, len(payload.CapabilityMap.Capabilities))

	for _, f := range allFindings {
		fp := repository.Fingerprint(f)
		stored := repository.StoredFinding{
			Finding:     f,
			ProjectID:   run.ProjectID,
			Fingerprint: fp,
			State:       "open",
			FirstSeenAt: now,
			LastSeenAt:  now,
		}
		if err := s.findings.Put(ctx, stored); err != nil {
			return fmt.Errorf("persisting finding %q: %w", fp, err)
		}
		if f.Source != models.FindingSourceUnconfirmed {
			key := f.CapabilityKey + "\x00" + string(f.Dimension)
			fingerprintsByCapDim[key] = append(fingerprintsByCapDim[key], fp)
		}
		findingsByCapability[f.CapabilityKey] = append(findingsByCapability[f.CapabilityKey], f)
	}

	byCapability := make(map[string][]models.DimensionResult)
	for _, dr := range payload.DimensionResults {
		key := dr.CapabilityKey + "\x00" + string(dr.Dimension)
		dr.FindingFingerprints = fingerprintsByCapDim[key]
		byCapability[dr.CapabilityKey] = append(byCapability[dr.CapabilityKey], dr)
	}
	for _, capability := range payload.CapabilityMap.Capabilities {
		if err := s.dimensions.PutCapabilityAssessment(
			ctx,
			run.RunID,
			run.ProjectID,
			capability,
			run.EnqueuedAt,
			byCapability[capability.CapabilityKey],
			findingsByCapability[capability.CapabilityKey],
		); err != nil {
			return fmt.Errorf("persisting assessment for %q: %w", capability.CapabilityKey, err)
		}
	}
	return nil
}

func validateResultsReferences(payload resultsPayload) error {
	capabilityKeys := make(map[string]struct{}, len(payload.CapabilityMap.Capabilities))
	dimensionsByCapability := make(map[string]int, len(payload.CapabilityMap.Capabilities))
	for _, capability := range payload.CapabilityMap.Capabilities {
		if _, exists := capabilityKeys[capability.CapabilityKey]; exists {
			return invalidInput("duplicate capability %q", capability.CapabilityKey)
		}
		capabilityKeys[capability.CapabilityKey] = struct{}{}
	}
	for _, result := range payload.DimensionResults {
		if _, exists := capabilityKeys[result.CapabilityKey]; !exists {
			return invalidInput("dimension result references unknown capability %q", result.CapabilityKey)
		}
		dimensionsByCapability[result.CapabilityKey]++
	}
	for capabilityKey := range capabilityKeys {
		if dimensionsByCapability[capabilityKey] == 0 {
			return invalidInput("capability %q has no dimension result", capabilityKey)
		}
	}
	for _, finding := range append(append([]models.Finding(nil), payload.Findings...), payload.UnconfirmedObservations...) {
		if _, exists := capabilityKeys[finding.CapabilityKey]; !exists {
			return invalidInput("finding references unknown capability %q", finding.CapabilityKey)
		}
	}
	return nil
}

// causeIsSupported reports whether a code_read cause actually cites what it
// claims to have read: an excerpt among this finding's own evidence, of kind
// `doc` — the kind tools/doc-capture.ts produces, which stores the lines it
// quotes, so a reader without the repository can check the mechanism the same
// way they check the reproduction.
//
// Without the check, "I read the code" costs a producer one string. The run
// that prompted the `cause` field explained an endpoint by saying it panics,
// and would have satisfied a schema check with a ref pointing at the HTTP
// response it had already cited for something else.
func causeIsSupported(finding models.Finding) bool {
	if finding.Cause == nil || finding.Cause.Basis != models.CauseBasisCodeRead {
		return true
	}
	for _, item := range finding.Evidence {
		if item.Ref == finding.Cause.EvidenceRef {
			return item.Kind == models.EvidenceKindDoc
		}
	}
	return false
}

// demoteUnsupportedCauses rewrites every code_read cause that cannot back its
// citation into a conjecture, and reports how many it changed.
//
// It demotes rather than rejects, and that is the whole design. This began as
// validation returning an error, which `validateResultsReferences` turns into
// a 400 — so one model-authored field, on one finding, discarded the entire
// results payload: every capability's dimension results, every other finding,
// every artifact the run had spent an hour collecting. `env/blocked.ts`
// already wrote down why that trade is backwards, in as many words, about the
// same endpoint.
//
// Demotion also loses nothing worth keeping. The statement may well be right —
// an inference from observed behaviour usually is — so it survives, with the
// label it actually earned and without a citation it cannot support.
// `basis: conjecture` is a first-class value that renders to the reader as an
// inference, which is exactly what an uncited mechanism is.
func demoteUnsupportedCauses(findings []models.Finding) ([]models.Finding, int) {
	out := make([]models.Finding, len(findings))
	copy(out, findings)
	demoted := 0
	for i := range out {
		if causeIsSupported(out[i]) {
			continue
		}
		demoted++
		// Copied, not mutated in place: Cause is a pointer, and the caller's
		// finding must not change under it.
		out[i].Cause = &models.Cause{
			Statement: out[i].Cause.Statement,
			Basis:     models.CauseBasisConjecture,
		}
	}
	return out, demoted
}

// appendEvent allocates the next sequence number for run, persists the
// event, and fans it out to every current SSE subscriber of run.RunID —
// the single path every event (ingested, or synthesized for enqueue/
// cancel) goes through, so seq allocation and publish never drift apart.
func (s *Service) appendEvent(ctx context.Context, run db.Run, eventType, phase, message string) (db.RunEvent, error) {
	seq, err := s.runs.NextEventSeq(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	if err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: appendEvent: %w", err)
	}

	now := s.clock().UTC()
	event := db.RunEvent{
		RunID:     run.RunID,
		Seq:       seq,
		Phase:     phase,
		EventType: eventType,
		Message:   message,
		Timestamp: now.Format(time.RFC3339Nano),
		ExpiresAt: now.Add(runEventTTL).Unix(),
	}
	if err := s.events.Append(ctx, event); err != nil {
		return db.RunEvent{}, fmt.Errorf("runs: appendEvent: %w", err)
	}

	s.hub.Publish(run.RunID, event)
	return event, nil
}

// invalidInput, conflict and unauthorized wrap this package's sentinels with
// the sentence the requester should read, leaving every caller free to keep
// wrapping for its own logs (see internal/apperr's Messenger).
//
// Most of the callers below are the runner's /internal/* endpoints rather
// than a browser's, which is why these messages read as diagnostics rather
// than as guidance: the reader is an operator looking at a stuck run. What
// they no longer carry is the call chain — "runs: IngestResults: invalid
// input: run_mode is required" was one useful clause wrapped in three that
// only describe this process's own layering, and internal/routes returned the
// whole string verbatim to anyone who could reach the endpoint.
func invalidInput(format string, args ...any) error {
	return apperr.WithMessage(apperr.ErrInvalidInput, fmt.Sprintf(format, args...))
}

func conflict(format string, args ...any) error {
	return apperr.WithMessage(apperr.ErrConflict, fmt.Sprintf(format, args...))
}

// Plain string, not a format — every rejection this package makes on the
// unauthorized path is a fixed phrase, and deliberately so: the ones that
// could interpolate (which run, which token) are exactly the ones that must
// not (see OpenSource).
func unauthorized(msg string) error {
	return apperr.WithMessage(apperr.ErrUnauthorized, msg)
}
