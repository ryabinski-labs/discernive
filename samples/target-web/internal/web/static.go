package web

import (
	"net/http"
	"os"
	"path/filepath"
)

// spaHandler serves the built Vue app out of dir, falling back to
// index.html for any path that isn't an actual file on disk — the
// standard trick for a client-side router (Vue Router) so a hard refresh
// on e.g. /notes/note_3 still finds the app instead of a bare 404.
func spaHandler(dir string) http.Handler {
	fileServer := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cleanPath := filepath.Clean(r.URL.Path)
		fsPath := filepath.Join(dir, cleanPath)
		if info, err := os.Stat(fsPath); err == nil && !info.IsDir() {
			fileServer.ServeHTTP(w, r)
			return
		}
		http.ServeFile(w, r, filepath.Join(dir, "index.html"))
	})
}
