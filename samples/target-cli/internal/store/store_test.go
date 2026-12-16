package store_test

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/store"
)

func TestSaveLoadRoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "tasks.json")
	require.False(t, store.Exists(p))

	seed := store.Seed()
	require.NoError(t, store.Save(p, seed))
	require.True(t, store.Exists(p))

	loaded, err := store.Load(p)
	require.NoError(t, err)
	require.Equal(t, seed, loaded)
}

func TestFind(t *testing.T) {
	s := store.Seed()
	require.Equal(t, 0, s.Find("t1"))
	require.Equal(t, 2, s.Find("t3"))
	require.Equal(t, -1, s.Find("nope"))
}

func TestLoadMissingFileErrors(t *testing.T) {
	_, err := store.Load(filepath.Join(t.TempDir(), "missing.json"))
	require.Error(t, err)
}
