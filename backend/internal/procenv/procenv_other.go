//go:build !linux

package procenv

// scrub is the non-Linux implementation: there is no exec-time environ block
// to overwrite, and no /proc for a repository command to read one out of
// either. Reporting ErrUnsupported rather than a silent success keeps the
// caller's log honest about which of the two it got — a developer on macOS
// should not read "scrubbed 14" in a log line that scrubbed nothing.
func scrub(_ []string) (Result, error) {
	return Result{}, ErrUnsupported
}
