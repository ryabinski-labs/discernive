// Command api is the entrypoint for target-api: a small, deliberately
// imperfect API-only fixture used by the reproducibility harness and by
// manual runner testing (samples/README.md). It is not part of the
// platform's control plane — see ../../README.md for what it is and the
// defect catalogue it exists to carry.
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

	"github.com/ryabinski-labs/discernive/samples/target-api/internal/api"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "target-api: fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(logger)

	port := os.Getenv("PORT")
	if port == "" {
		port = "7102"
	}

	// API_KEY lets the harness override the key per run; unset falls back
	// to the committed, obviously-non-production sample key documented in
	// README.md.
	apiKey := os.Getenv("API_KEY")
	if apiKey == "" {
		apiKey = api.SampleAPIKey
	}

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           api.NewServer(apiKey, logger),
		ReadHeaderTimeout: 5 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("target-api listening", "port", port)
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
