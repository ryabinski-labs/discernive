package runs

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"log/slog"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// handoffEvidence is one captured artifact as it arrives on the hand-off
// (runner/src/schemas/handoff.schema.json's `evidence` items). The runner
// captured these bytes itself at the tool boundary — the model under test
// never supplied them, only cited the id — see
// runner/src/evidence/recorder.ts for why that distinction is the whole
// point of the feature.
type handoffEvidence struct {
	EvidenceID  string `json:"evidence_id"`
	Kind        string `json:"kind"`
	SHA256      string `json:"sha256"`
	ContentType string `json:"content_type"`
	SizeBytes   int    `json:"size_bytes"`
	CapturedAt  string `json:"captured_at"`
	Summary     string `json:"summary"`
	Body        string `json:"body"`

	// Encoding is how Body carries the artifact's bytes: "utf8" (the body is
	// the artifact) or "base64" (the artifact is binary — today a PNG from the
	// browser tool). Empty means utf8, so a hand-off posted by a runner older
	// than binary evidence stays valid.
	//
	// The digest is always over the *decoded* bytes, never over this encoding.
	// Hashing the base64 text would still be self-consistent and would still
	// reject tampering, but it would not be the digest shown beside the
	// artifact — a reader who hashed the PNG they were served would get a
	// different answer than the page displayed, which is the one thing the
	// digest exists to prevent.
	Encoding string `json:"encoding"`

	// Call is the target interaction the runner performed to obtain this
	// artifact, recorded at the point of the call rather than narrated
	// afterwards (runner/src/evidence/recorder.ts). A finding's
	// ReproductionSteps is the model's own account of what it did; this is the
	// record that account can be read against. Nil when the runner predates the
	// field, or when it withdrew the attribution because two different calls
	// produced byte-identical artifacts.
	Call *db.EvidenceCall `json:"call"`

	// CallWithdrawn is the runner saying it recorded a call for this artifact
	// and then took it back, because a later capture produced the same bytes
	// from a different action. Carried through rather than derived: a nil Call
	// with no such flag means no call was ever recorded, and the two are not
	// the same fact about an artifact (#340).
	CallWithdrawn bool `json:"call_withdrawn"`
}

// decodeBody returns the artifact's actual bytes. A base64 body that does not
// decode is rejected rather than stored as its own literal text: the runner
// said these were image bytes, and storing the base64 string under an
// image/png content type would produce an artifact that renders as nothing.
func (e handoffEvidence) decodeBody() ([]byte, error) {
	if e.Encoding == "base64" {
		return base64.StdEncoding.DecodeString(e.Body)
	}
	return []byte(e.Body), nil
}

// persistEvidence stores each captured artifact's bytes and writes the
// pointer item that makes it retrievable.
//
// Three properties this deliberately has:
//
//   - **The digest is recomputed, never trusted.** A caller-supplied hash
//     over caller-supplied content proves nothing. The digest stored — and
//     later shown next to the artifact — is computed here, over exactly the
//     bytes that were stored. A hand-off whose claimed sha256 disagrees is
//     rejected artifact-by-artifact, because a body that does not match its
//     own id is either corrupt in transit or not what it says it is, and
//     either way must not be served as evidence.
//   - **The key is derived, never accepted.** artifacts.ObjectKey is built
//     from the run's own tenant and id, so nothing the runner sends can
//     place an object outside the tenant's prefix.
//   - **A storage failure degrades, it does not discard.** The assessment is
//     already valid and paid for; losing an artifact must not lose the run.
//     A dropped artifact simply is not written, so it is absent from the
//     evidence list and 404s on retrieval — the honest rendering, rather
//     than a pointer to bytes nobody has.
//
// The returned tally is what makes that last property observable. Dropping an
// artifact is the right call for the run and the wrong thing to keep to
// ourselves: internal/reports stamps the affected finding `retrievable: false`
// so no badge promises bytes nobody has, but that is one dead exhibit at a
// time, discovered by whoever happens to open it. The count belongs on the
// run, next to the reconciliation total that already reports the mirror-image
// failure (a finding citing an artifact the runner never captured).
func (s *Service) persistEvidence(ctx context.Context, run db.Run, items []handoffEvidence) evidenceTally {
	tally := evidenceTally{offered: len(items)}
	if s.artifacts == nil || s.evidence == nil || len(items) == 0 {
		// Not counted as dropped: nothing was attempted. A deployment with no
		// bucket configured has no artifacts to lose, and reporting every run
		// as having dropped all of its evidence would make the number
		// meaningless exactly where it is supposed to be zero.
		return tally
	}
	for _, item := range items {
		if item.EvidenceID == "" || item.Body == "" {
			continue
		}
		body, err := item.decodeBody()
		if err != nil {
			tally.dropped++
			slog.Warn("runs: refusing evidence artifact whose body is not valid for its declared encoding",
				"run_id", run.RunID, "evidence_id", item.EvidenceID, "encoding", item.Encoding)
			continue
		}
		// No size check here: artifacts.Store enforces MaxArtifactBytes on Put
		// and the failure lands in the degradation path below, which already
		// omits the artifact and keeps the run. A second ceiling in this
		// function would be a copy of that limit in a place nothing can
		// observe separately — two numbers to keep in step, and no test able
		// to tell which one refused.
		digest := sha256.Sum256(body)
		computed := hex.EncodeToString(digest[:])

		// The id is the first 32 hex chars of the digest over the stored
		// body (runner/src/evidence/recorder.ts). Checking both the digest
		// and the id it should imply means a mismatched artifact cannot be
		// stored under a name a finding will resolve.
		if item.SHA256 != computed || item.EvidenceID != computed[:32] {
			// Logged at Error, not Warn, and counted separately. The other two
			// drop paths are a storage system failing to accept bytes we
			// trust. This one is bytes that do not hash to the name they were
			// sent under — the runner is the only party that can produce that,
			// and it means either corruption in transit or a payload that is
			// not what it says it is. Neither should be discovered by reading
			// a warning count.
			tally.dropped++
			tally.digestMismatches++
			slog.Error("runs: refusing evidence artifact whose content does not match its digest",
				"run_id", run.RunID, "evidence_id", item.EvidenceID)
			continue
		}

		key := artifacts.ObjectKey(run.TenantID, run.RunID, item.EvidenceID)
		if err := s.artifacts.Put(ctx, key, item.ContentType, body); err != nil {
			tally.dropped++
			slog.Warn("runs: storing evidence artifact failed; the run keeps its results and this artifact is omitted",
				"run_id", run.RunID, "evidence_id", item.EvidenceID, "error", err)
			continue
		}

		// Written only after the bytes are stored, so a pointer never
		// outlives the object it points at.
		if err := s.evidence.Record(ctx, db.Evidence{
			RunID:         run.RunID,
			EvidenceID:    item.EvidenceID,
			Kind:          item.Kind,
			S3Key:         key,
			ContentType:   item.ContentType,
			CapturedAt:    item.CapturedAt,
			Caption:       item.Summary,
			SHA256:        computed,
			SizeBytes:     len(body),
			Call:          item.Call,
			CallWithdrawn: item.CallWithdrawn,
		}); err != nil {
			// Counted as dropped even though the bytes are in the bucket. The
			// pointer is what makes an artifact listable and therefore
			// retrievable; an object nothing points at is indistinguishable
			// from one that was never stored, from every reader's side.
			tally.dropped++
			slog.Warn("runs: recording evidence pointer failed; the artifact is stored but will not be listed",
				"run_id", run.RunID, "evidence_id", item.EvidenceID, "error", err)
			continue
		}
		tally.stored++
	}
	return tally
}

// evidenceTally is what one call to persistEvidence did with the artifacts it
// was handed. `offered` is the denominator — without it a "3 dropped" line
// cannot be read as either a rounding error or a total loss.
type evidenceTally struct {
	offered          int
	stored           int
	dropped          int
	digestMismatches int
}

// note renders the tally for the run's testing notes, or "" when there is
// nothing a reader needs to act on. Phrased as a fact about the platform, not
// about the product under test: an artifact the control plane failed to store
// says nothing about the target, and a reader must not be able to mistake it
// for a defect in what was assessed.
func (t evidenceTally) note() string {
	if t.dropped == 0 {
		return ""
	}
	note := fmt.Sprintf(
		"%d of %d captured artifact(s) could not be stored, so the findings citing them report as captured but not retrievable. This is a gap in the platform's storage, not an observation about the product.",
		t.dropped, t.offered,
	)
	if t.digestMismatches > 0 {
		note += fmt.Sprintf(
			" %d of them arrived with content that does not hash to its own evidence id.",
			t.digestMismatches,
		)
	}
	return note
}

// ListEvidence returns every artifact captured during runID, tenant-scoped
// through the same GetRun every other read in this service goes through — a
// run belonging to another tenant is a 404, not an empty list.
func (s *Service) ListEvidence(ctx context.Context, tenantID, runID string) ([]db.Evidence, error) {
	if _, err := s.GetRun(ctx, tenantID, runID); err != nil {
		return nil, err
	}
	if s.evidence == nil {
		return []db.Evidence{}, nil
	}
	return s.evidence.List(ctx, runID)
}

// GetEvidence returns one artifact's metadata and its stored bytes.
// Tenant-scoped identically to ListEvidence: authorization is decided by the
// owning run, never by the artifact id, which is guessable by construction
// (it is a content hash) and must therefore never be the only thing standing
// between a caller and someone else's evidence.
func (s *Service) GetEvidence(ctx context.Context, tenantID, runID, evidenceID string) (db.Evidence, []byte, error) {
	run, err := s.GetRun(ctx, tenantID, runID)
	if err != nil {
		return db.Evidence{}, nil, err
	}
	if s.evidence == nil || s.artifacts == nil {
		return db.Evidence{}, nil, fmt.Errorf("runs: GetEvidence: %w: evidence storage is not configured", apperr.ErrNotFound)
	}

	item, err := s.evidence.Get(ctx, runID, evidenceID)
	if err != nil {
		return db.Evidence{}, nil, err
	}

	// The key is re-derived from the run rather than read from the item, so
	// a pointer that somehow named another tenant's object could not be used
	// to fetch it.
	body, _, err := s.artifacts.Get(ctx, artifacts.ObjectKey(run.TenantID, run.RunID, item.EvidenceID))
	if err != nil {
		return db.Evidence{}, nil, err
	}
	return item, body, nil
}
