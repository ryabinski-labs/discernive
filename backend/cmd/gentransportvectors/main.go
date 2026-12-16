// Command gentransportvectors (re)generates the golden signature vectors
// under backend/internal/transport/testdata. It exists so the vectors are
// reproducible from a fixed set of inputs (secret + envelope) via the real
// HMACHTTP implementation, rather than hand-computed and hand-copied.
//
// Run: go run ./cmd/gentransportvectors
//
// The golden_test.go file in internal/transport asserts the committed
// vectors still match what HMACHTTP produces, so this command is only
// needed when deliberately adding or changing a vector — running it
// overwrites the files it lists below and the diff should be reviewed like
// any other change.
package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"

	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// vectorFile is the on-disk shape of each testdata/*.json golden vector,
// documented in full in internal/transport/testdata/README.md. Envelope is
// transport.Envelope (not json.RawMessage) deliberately: encoding/json
// re-indents a nested json.RawMessage payload to match its enclosing
// struct's depth every time the parent is marshaled, so passing an
// already-serialized envelope through as raw bytes would drift from what a
// second marshal pass — or a reader unmarshaling the finished file —
// actually sees on disk. Using the typed struct throughout means there is
// exactly one indentation pass, and its output is what gets signed.
type vectorFile struct {
	Description string             `json:"description"`
	Secret      string             `json:"secret"`
	Envelope    transport.Envelope `json:"envelope"`
	Signature   string             `json:"signature"`
	Timestamp   string             `json:"timestamp"`
}

type spec struct {
	name        string
	description string
	secretHex   string
	env         transport.Envelope
}

var specs = []spec{
	{
		name:        "vector-001-run-started",
		description: "minimal run.started event, empty payload object",
		secretHex:   "b5f187cfdc578349d048aedf3e9554b73f5d5ede1fd3779bc288507058e0763d",
		env: transport.Envelope{
			Version:  transport.Version,
			RunID:    "RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6",
			IssuedAt: 1751000000,
			Nonce:    "n-2f7a1c8e",
			Payload:  json.RawMessage(`{"type":"run.started","data":{}}`),
		},
	},
	{
		name:        "vector-002-capability-result",
		description: "capability result payload with nested findings array",
		secretHex:   "4d25f99e4e08ca7f2c7e8adbb4748d2ac6528e1e1451f4eced8196d37a544896",
		env: transport.Envelope{
			Version:  transport.Version,
			RunID:    "RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6",
			IssuedAt: 1751000042,
			Nonce:    "n-8b3d0a17",
			Payload:  json.RawMessage(`{"type":"capability.result","data":{"capability_id":"CAP#D1-auth","status":"passed","findings":[]}}`),
		},
	},
	{
		name:        "vector-003-job-dispatch",
		description: "job dispatch payload, control plane to runner direction",
		secretHex:   "6440ec3313021d81a41e5e4cfb3aedab3945d442a59149901b4192d4890935ac",
		env: transport.Envelope{
			Version:  transport.Version,
			RunID:    "RUN#01J9ZAF3H7T4M2K9C6X1B8Q5D0",
			IssuedAt: 1751003600,
			Nonce:    "n-c4e91f26",
			Payload:  json.RawMessage(`{"type":"job.dispatch","data":{"scope":"standard","max_budget_usd":25,"target":{"repo":"samples/target-web"}}}`),
		},
	},
	{
		// The fenced shape (issue #191). Vectors 001-003 carry no attempt and
		// are byte-for-byte what they were before the field existed, which is
		// the point: attempt is appended to the canonical bytes only when
		// non-zero, so adding the fence changed no signature that already
		// existed. This vector is the other half of that claim -- it pins the
		// eight trailing bytes a fenced envelope adds, in both languages.
		name:        "vector-004-fenced-attempt",
		description: "run.started on attempt 3 — pins the trailing BE64 attempt in the canonical bytes",
		secretHex:   "9c1e5a70b2d84f36a8e07c19d54b3f82e6a9017c4d3b8e25f10a6c93b7d4e082",
		env: transport.Envelope{
			Version:  transport.Version,
			RunID:    "RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6",
			IssuedAt: 1751000000,
			Nonce:    "n-2f7a1c8e",
			Payload:  json.RawMessage(`{"type":"run.started","data":{}}`),
			Attempt:  3,
		},
	},
}

func main() {
	ctx := context.Background()

	for _, s := range specs {
		if err := writeVector(ctx, s); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}

func writeVector(ctx context.Context, s spec) error {
	secret, err := hex.DecodeString(s.secretHex)
	if err != nil {
		return fmt.Errorf("decoding secret for %s: %w", s.name, err)
	}

	// First pass: marshal with signature/timestamp still blank, then
	// unmarshal straight back. That round trip is what pins down the exact
	// byte span the envelope's "payload" object will occupy inside the
	// finished file (encoding/json compacts and re-indents a nested
	// json.RawMessage to the struct's depth on every marshal) — sign that,
	// not the in-memory spec's compact payload, or Sign would reproduce a
	// signature nothing that reads the file back can reproduce.
	draft, err := json.MarshalIndent(vectorFile{
		Description: s.description,
		Secret:      s.secretHex,
		Envelope:    s.env,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshaling draft vector for %s: %w", s.name, err)
	}
	var onDisk vectorFile
	if err := json.Unmarshal(draft, &onDisk); err != nil {
		return fmt.Errorf("round-tripping draft vector for %s: %w", s.name, err)
	}

	tr := transport.NewHMACHTTP(secret)
	sig, ts, err := tr.Sign(ctx, onDisk.Envelope)
	if err != nil {
		return fmt.Errorf("signing %s: %w", s.name, err)
	}

	// Second pass carries the same Envelope value (same struct, same
	// Payload bytes) so its rendering is identical to the first pass —
	// nothing about the envelope's shape changed, only the sibling
	// signature/timestamp fields did.
	out, err := json.MarshalIndent(vectorFile{
		Description: s.description,
		Secret:      s.secretHex,
		Envelope:    onDisk.Envelope,
		Signature:   sig,
		Timestamp:   ts,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshaling vector file for %s: %w", s.name, err)
	}

	path := fmt.Sprintf("internal/transport/testdata/%s.json", s.name)
	if err := os.WriteFile(path, append(out, '\n'), 0o600); err != nil {
		return fmt.Errorf("writing %s: %w", path, err)
	}
	fmt.Println("wrote", path)
	return nil
}
