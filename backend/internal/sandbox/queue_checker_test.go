package sandbox

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

type mockRunLister struct {
	queued  []db.Run
	running []db.Run
	qErr    error
	rErr    error
}

func (m *mockRunLister) Queue(ctx context.Context, status string) ([]db.Run, error) {
	switch status {
	case db.RunStatusQueued:
		if m.qErr != nil {
			return nil, m.qErr
		}
		return m.queued, nil
	case db.RunStatusRunning:
		if m.rErr != nil {
			return nil, m.rErr
		}
		return m.running, nil
	default:
		return nil, nil
	}
}

func TestRepositoryRunQueueChecker(t *testing.T) {
	ctx := context.Background()

	t.Run("returns true when runs are queued", func(t *testing.T) {
		checker := NewRepositoryRunQueueChecker(&mockRunLister{
			queued: []db.Run{{RunID: "run-1"}},
		})
		hasActive, err := checker.HasActiveRuns(ctx)
		require.NoError(t, err)
		require.True(t, hasActive)
	})

	t.Run("returns true when runs are running", func(t *testing.T) {
		checker := NewRepositoryRunQueueChecker(&mockRunLister{
			running: []db.Run{{RunID: "run-2"}},
		})
		hasActive, err := checker.HasActiveRuns(ctx)
		require.NoError(t, err)
		require.True(t, hasActive)
	})

	t.Run("returns false when queue and running are both empty", func(t *testing.T) {
		checker := NewRepositoryRunQueueChecker(&mockRunLister{})
		hasActive, err := checker.HasActiveRuns(ctx)
		require.NoError(t, err)
		require.False(t, hasActive)
	})

	t.Run("returns error when querying queued fails", func(t *testing.T) {
		checker := NewRepositoryRunQueueChecker(&mockRunLister{
			qErr: errors.New("db failure"),
		})
		hasActive, err := checker.HasActiveRuns(ctx)
		require.ErrorContains(t, err, "querying queued runs")
		require.False(t, hasActive)
	})

	t.Run("returns error when querying running fails", func(t *testing.T) {
		checker := NewRepositoryRunQueueChecker(&mockRunLister{
			rErr: errors.New("db failure"),
		})
		hasActive, err := checker.HasActiveRuns(ctx)
		require.ErrorContains(t, err, "querying running runs")
		require.False(t, hasActive)
	})
}
