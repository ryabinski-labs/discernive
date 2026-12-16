package db

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
)

// newID returns a short random hex identifier. It backs values this package
// must generate itself (e.g. a capability version id) where the caller has
// no natural id of its own to supply — unlike, say, a run id or evidence id,
// which callers already own upstream.
func newID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand.Read on any supported platform does not fail in
		// practice; a panic here would indicate a broken host, not a bad
		// input this package's callers could react to.
		panic(fmt.Sprintf("db: newID: %v", err))
	}
	return hex.EncodeToString(b)
}
