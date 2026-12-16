package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// EventRepository is the repository for Run event entities.
type EventRepository struct {
	db *db.Client
}

// NewEventRepository builds an EventRepository over client.
func NewEventRepository(client *db.Client) *EventRepository {
	return &EventRepository{db: client}
}

// Append adds one event to a run's timeline. Returns apperr.ErrConflict if
// an event with the same sequence number was already recorded for this
// run.
func (r *EventRepository) Append(ctx context.Context, e db.RunEvent) error {
	if err := r.db.PutRunEvent(ctx, e); err != nil {
		return fmt.Errorf("repository: EventRepository.Append: %w", err)
	}
	return nil
}

// List returns a run's timeline in event order (oldest first).
func (r *EventRepository) List(ctx context.Context, runID string) ([]db.RunEvent, error) {
	list, err := r.db.ListRunEvents(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("repository: EventRepository.List: %w", err)
	}
	return list, nil
}
