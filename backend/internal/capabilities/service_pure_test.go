package capabilities

import (
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

func TestBuildMap_SortsByCapabilityKeyAndCountsEdits(t *testing.T) {
	caps := []models.Capability{
		{CapabilityKey: "web:/b", Provenance: models.ProvenanceUserAdded},
		{CapabilityKey: "web:/a", Provenance: models.ProvenanceAuto},
		{CapabilityKey: "web:/c", Provenance: models.ProvenanceUserRemoved},
		{CapabilityKey: "web:/d", Provenance: models.ProvenanceUserEdited},
	}

	m := buildMap("project-1", caps)

	if len(m.Capabilities) != 4 {
		t.Fatalf("got %d capabilities, want 4", len(m.Capabilities))
	}
	wantOrder := []string{"web:/a", "web:/b", "web:/c", "web:/d"}
	for i, key := range wantOrder {
		if m.Capabilities[i].CapabilityKey != key {
			t.Fatalf("position %d: got %q, want %q", i, m.Capabilities[i].CapabilityKey, key)
		}
		if m.Capabilities[i].ID != ID("project-1", key) {
			t.Errorf("position %d: ID = %q, want %q", i, m.Capabilities[i].ID, ID("project-1", key))
		}
	}

	if m.EditCounts != (EditCounts{Added: 1, Removed: 1, Edited: 1}) {
		t.Fatalf("got %+v, want {Added:1 Removed:1 Edited:1}", m.EditCounts)
	}
}

func TestBuildMap_EmptyInputReturnsEmptyNotNilCapabilities(t *testing.T) {
	m := buildMap("project-1", nil)
	if m.Capabilities == nil {
		t.Fatal("buildMap(nil) returned nil Capabilities, want an empty non-nil slice")
	}
	if len(m.Capabilities) != 0 {
		t.Fatalf("got %d capabilities, want 0", len(m.Capabilities))
	}
	if m.EditCounts != (EditCounts{}) {
		t.Fatalf("got %+v, want zero value", m.EditCounts)
	}
}
