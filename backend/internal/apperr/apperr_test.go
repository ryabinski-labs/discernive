package apperr_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func TestSentinelsAreDistinct(t *testing.T) {
	sentinels := []error{
		apperr.ErrNotFound,
		apperr.ErrInvalidInput,
		apperr.ErrForbidden,
		apperr.ErrConflict,
		apperr.ErrUnauthorized,
		apperr.ErrProductionHostname,
		apperr.ErrProductionDatabaseCredentials,
		apperr.ErrAttestationRequired,
	}
	for i, a := range sentinels {
		for j, b := range sentinels {
			if i == j {
				continue
			}
			require.NotErrorIs(t, a, b, "sentinel %d must not match sentinel %d", i, j)
		}
	}
}

func TestSentinelsSurviveWrapping(t *testing.T) {
	wrapped := fmt.Errorf("loading project %s: %w", "proj_123", apperr.ErrNotFound)
	require.ErrorIs(t, wrapped, apperr.ErrNotFound)
	require.NotErrorIs(t, wrapped, apperr.ErrConflict)
}

func TestWithMessagePreservesSentinelAndExposesMessage(t *testing.T) {
	err := apperr.WithMessage(apperr.ErrInvalidInput, "Name is required.")

	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.NotErrorIs(t, err, apperr.ErrNotFound)

	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Equal(t, "Name is required.", msg)
}

func TestMessageIsFoundThroughWrapping(t *testing.T) {
	// The point of the type: a service keeps wrapping for its own logs and the
	// requester still gets only the sentence written for them.
	err := fmt.Errorf("routes: handleCreateProject: %w",
		fmt.Errorf("projects: %w", apperr.WithMessage(apperr.ErrInvalidInput, "Name is required.")))

	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Equal(t, "Name is required.", msg)
}

func TestMessageReportsAbsenceRatherThanGuessing(t *testing.T) {
	// No layer claimed its text was fit for a user, so there is nothing to
	// show — callers must fall back to their own fixed wording, never to
	// err.Error().
	_, ok := apperr.Message(fmt.Errorf("projects: name is required: %w", apperr.ErrInvalidInput))
	require.False(t, ok)

	_, ok = apperr.Message(errors.New("boom"))
	require.False(t, ok)
}

func TestWithMessageComposesWithWithDetails(t *testing.T) {
	err := apperr.WithDetails(
		apperr.WithMessage(apperr.ErrInvalidInput, "Name is required."),
		map[string]any{"field": "name"},
	)

	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Equal(t, "Name is required.", msg)

	var d apperr.Detailer
	require.True(t, errors.As(err, &d))
	require.Equal(t, map[string]any{"field": "name"}, d.Details())
}

func TestWithDetailsPreservesSentinelAndExposesDetails(t *testing.T) {
	err := apperr.WithDetails(apperr.ErrInvalidInput, map[string]any{"field": "email"})

	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	var d apperr.Detailer
	require.True(t, errors.As(err, &d))
	require.Equal(t, map[string]any{"field": "email"}, d.Details())
}
