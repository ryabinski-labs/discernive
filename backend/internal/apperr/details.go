package apperr

// Detailer is implemented by an error that carries structured detail data for
// the HTTP error body's "details" field (see internal/routes/errors.go). It
// is optional — most call sites just return a sentinel or a wrapped sentinel.
type Detailer interface {
	Details() map[string]any
}

type detailedError struct {
	err     error
	details map[string]any
}

// WithDetails wraps err (typically one of the sentinels in this package) with
// structured detail data. The wrapped error still satisfies errors.Is/As
// against the original, so internal/routes/errors.go maps it exactly as it
// would map err, and additionally surfaces Details() in the response body.
func WithDetails(err error, details map[string]any) error {
	return &detailedError{err: err, details: details}
}

func (e *detailedError) Error() string { return e.err.Error() }

func (e *detailedError) Unwrap() error { return e.err }

func (e *detailedError) Details() map[string]any { return e.details }
