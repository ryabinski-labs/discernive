// Command web is the entrypoint for target-web: a small, deliberately
// imperfect Vue + Go notes app (signup, login, password reset, profile,
// notes CRUD) used by the reproducibility harness and by manual runner
// testing (samples/README.md). It is not part of the platform's control
// plane — see ../../README.md for what it is and the defect catalogue it
// exists to carry.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/ryabinski-labs/discernive/samples/target-web/internal/web"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "target-web: fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(logger)

	port := os.Getenv("PORT")
	if port == "" {
		port = "7101"
	}

	// STATIC_DIR points at the built Vue app (frontend/dist after `npm
	// run build`). The Dockerfile always sets it. Left unset, target-web
	// still serves the full JSON API — just no browser UI — which is
	// enough for `go test ./...` and for hitting the API directly.
	staticDir := os.Getenv("STATIC_DIR")
	if staticDir == "" {
		if info, err := os.Stat("frontend/dist"); err == nil && info.IsDir() {
			staticDir = "frontend/dist"
		}
	}

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           web.NewServer(logger, staticDir),
		ReadHeaderTimeout: 5 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("target-web listening", "port", port, "static_dir", staticDir)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	select {
	case err := <-errCh:
		return fmt.Errorf("listen: %w", err)
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
