package sandbox

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type mockChecker struct {
	hasActive bool
	err       error
}

func (m *mockChecker) HasActiveRuns(ctx context.Context) (bool, error) {
	if m.err != nil {
		return false, m.err
	}
	return m.hasActive, nil
}

type mockProvisioner struct {
	status    Status
	upCalls   atomic.Int32
	downCalls atomic.Int32
	downErr   error
	statusErr error
}

func (m *mockProvisioner) EnsureSandboxUp(ctx context.Context) error {
	m.upCalls.Add(1)
	m.status.Active = true
	return nil
}

func (m *mockProvisioner) TearDownSandbox(ctx context.Context) error {
	m.downCalls.Add(1)
	if m.downErr != nil {
		return m.downErr
	}
	m.status.Active = false
	return nil
}

func (m *mockProvisioner) GetStatus(ctx context.Context) (Status, error) {
	if m.statusErr != nil {
		return Status{}, m.statusErr
	}
	return m.status, nil
}

func TestIdleReaper_Tick(t *testing.T) {
	t.Run("does not tear down when active runs exist", func(t *testing.T) {
		prov := &mockProvisioner{status: Status{Active: true, PoolID: "pool-1"}}
		checker := &mockChecker{hasActive: true}
		reaper := NewIdleReaper(prov, checker, WithIdleThreshold(10*time.Millisecond))

		err := reaper.Tick(context.Background())
		require.NoError(t, err)
		require.Equal(t, int32(0), prov.downCalls.Load())
	})

	t.Run("tears down after idle threshold with no active runs", func(t *testing.T) {
		prov := &mockProvisioner{status: Status{Active: true, PoolID: "pool-1"}}
		checker := &mockChecker{hasActive: false}
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		reaper := NewIdleReaper(prov, checker,
			WithIdleThreshold(10*time.Millisecond),
			WithCheckInterval(5*time.Millisecond),
			WithReaperLogger(logger),
		)

		// First tick sets lastActive
		err := reaper.Tick(context.Background())
		require.NoError(t, err)

		// Wait for threshold to pass
		time.Sleep(20 * time.Millisecond)

		err = reaper.Tick(context.Background())
		require.NoError(t, err)
		require.Equal(t, int32(1), prov.downCalls.Load(), "should have called TearDownSandbox")
	})

	t.Run("does not tear down when already inactive", func(t *testing.T) {
		prov := &mockProvisioner{status: Status{Active: false}}
		checker := &mockChecker{hasActive: false}
		reaper := NewIdleReaper(prov, checker, WithIdleThreshold(10*time.Millisecond))

		time.Sleep(20 * time.Millisecond)

		err := reaper.Tick(context.Background())
		require.NoError(t, err)
		require.Equal(t, int32(0), prov.downCalls.Load())
	})

	t.Run("returns error when checker fails", func(t *testing.T) {
		prov := &mockProvisioner{status: Status{Active: true}}
		checker := &mockChecker{err: errors.New("checker error")}
		reaper := NewIdleReaper(prov, checker)

		err := reaper.Tick(context.Background())
		require.ErrorContains(t, err, "checking active runs")
	})

	t.Run("returns error when get status fails after idle threshold", func(t *testing.T) {
		prov := &mockProvisioner{statusErr: errors.New("status lookup failed")}
		checker := &mockChecker{hasActive: false}
		reaper := NewIdleReaper(prov, checker, WithIdleThreshold(1*time.Millisecond))

		time.Sleep(5 * time.Millisecond)
		err := reaper.Tick(context.Background())
		require.ErrorContains(t, err, "checking sandbox status")
	})

	t.Run("returns error when teardown fails", func(t *testing.T) {
		prov := &mockProvisioner{
			status:  Status{Active: true, PoolID: "pool-err"},
			downErr: errors.New("teardown failed"),
		}
		checker := &mockChecker{hasActive: false}
		reaper := NewIdleReaper(prov, checker, WithIdleThreshold(1*time.Millisecond))

		time.Sleep(5 * time.Millisecond)
		err := reaper.Tick(context.Background())
		require.ErrorContains(t, err, "tearing down sandbox")
	})
}

func TestIdleReaper_Run(t *testing.T) {
	prov := &mockProvisioner{status: Status{Active: true, PoolID: "pool-run"}}
	checker := &mockChecker{err: errors.New("transient error")}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	reaper := NewIdleReaper(prov, checker,
		WithCheckInterval(10*time.Millisecond),
		WithReaperLogger(logger),
	)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		reaper.Run(ctx)
		close(done)
	}()

	time.Sleep(30 * time.Millisecond)
	cancel()

	select {
	case <-done:
	case <-time.After(1 * time.Second):
		t.Fatal("Run did not exit on context cancellation")
	}
}

// The loop, not just one Tick: an idle sandbox has to be torn down by Run
// itself, because Run is all production ever calls. Every unit here is
// small so the whole thing settles in milliseconds.
func TestIdleReaper_RunTearsDownAnIdleSandboxOnItsOwn(t *testing.T) {
	prov := &mockProvisioner{status: Status{Active: true, PoolID: "pool-idle"}}
	checker := &mockChecker{hasActive: false}
	reaper := NewIdleReaper(prov, checker,
		WithCheckInterval(5*time.Millisecond),
		WithIdleThreshold(20*time.Millisecond),
		WithReaperLogger(slog.New(slog.NewTextHandler(io.Discard, nil))),
	)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go reaper.Run(ctx)

	require.Eventually(t, func() bool { return prov.downCalls.Load() > 0 }, 2*time.Second, 5*time.Millisecond,
		"Run never tore down a sandbox that had been idle past its threshold")
}

// The failure that made this worth writing: the reaper was started on the
// API's 30-second startup context, so Run returned before it could ever
// tick and the sandbox stayed billed. A context that is already done must
// therefore produce no teardown *and* no crash — and the caller, not this
// loop, is what has to be fixed. TestNoGoroutineTakesTheStartupContext in
// cmd/api is the guard on the caller.
func TestIdleReaper_RunOnAnExpiredContextNeverTicks(t *testing.T) {
	prov := &mockProvisioner{status: Status{Active: true, PoolID: "pool-expired"}}
	checker := &mockChecker{hasActive: false}
	reaper := NewIdleReaper(prov, checker,
		WithCheckInterval(time.Millisecond),
		WithIdleThreshold(time.Nanosecond),
		WithReaperLogger(slog.New(slog.NewTextHandler(io.Discard, nil))),
	)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	done := make(chan struct{})
	go func() { reaper.Run(ctx); close(done) }()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Run did not return on an already-cancelled context")
	}
	require.Zero(t, prov.downCalls.Load(), "a reaper that never ran must not have reaped")
}
