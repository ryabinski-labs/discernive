package artifacts

import (
	"context"
	"fmt"
	"sync"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// MemoryStore is an in-process Store. It exists so the packages that
// actually matter here — internal/runs' ingestion path and internal/routes'
// retrieval handler — can be tested through their real code paths rather
// than against a mock of the thing under test. Not used in a deployment.
type MemoryStore struct {
	mu      sync.Mutex
	objects map[string]memoryObject
}

type memoryObject struct {
	body        []byte
	contentType string
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{objects: make(map[string]memoryObject)}
}

func (m *MemoryStore) Put(ctx context.Context, key, contentType string, body []byte) error {
	if len(body) > MaxArtifactBytes {
		return fmt.Errorf("artifacts: Put %s: %w: %d bytes exceeds the %d byte ceiling", key, apperr.ErrInvalidInput, len(body), MaxArtifactBytes)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	stored := make([]byte, len(body))
	copy(stored, body)
	m.objects[key] = memoryObject{body: stored, contentType: contentType}
	return nil
}

func (m *MemoryStore) Get(ctx context.Context, key string) ([]byte, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	object, ok := m.objects[key]
	if !ok {
		return nil, "", fmt.Errorf("artifacts: Get %s: %w", key, apperr.ErrNotFound)
	}
	return object.body, object.contentType, nil
}

// Keys returns every key written, so a test can assert *where* an artifact
// landed and not merely that something was stored.
func (m *MemoryStore) Keys() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	keys := make([]string, 0, len(m.objects))
	for key := range m.objects {
		keys = append(keys, key)
	}
	return keys
}
