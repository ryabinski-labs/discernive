package apperr

import "errors"

// Messenger is implemented by an error that carries prose written for the
// person who made the request, as opposed to the wrapped chain written for
// whoever reads the logs. It is optional, and parallel to Detailer: most call
// sites just return a sentinel or a wrapped sentinel.
//
// It exists because those two audiences had been served by one string.
// internal/routes/errors.go returned err.Error() as the HTTP body's message,
// so every layer that added context on the way up added it to what the user
// reads: a project whose name was missing came back as "projects: name is
// required: invalid input", with the useful three words bracketed by a package
// name and an echo of the sentinel. Attaching the message here lets a service
// keep wrapping for its own diagnostics without any of it reaching a form.
type Messenger interface {
	ClientMessage() string
}

type messagedError struct {
	err error
	msg string
}

// WithMessage wraps err (typically one of the sentinels in this package) with
// a client-facing message. The wrapped error still satisfies errors.Is/As
// against the original, so internal/routes/errors.go maps it to exactly the
// status and code it would map err to, and callers stay free to wrap the
// result with fmt.Errorf("...: %w", ...) — Message below looks through the
// whole chain.
//
// The message should read as a complete statement to someone who has never
// seen this codebase, and must not name a package, type, method, table, or
// any other implementation detail.
func WithMessage(err error, msg string) error {
	return &messagedError{err: err, msg: msg}
}

// Error keeps the message in the chain's text so logs and %w wrapping read
// exactly as they did before the message was attached.
func (e *messagedError) Error() string { return e.msg + ": " + e.err.Error() }

func (e *messagedError) Unwrap() error { return e.err }

func (e *messagedError) ClientMessage() string { return e.msg }

// Message returns the client-facing message attached anywhere in err's chain,
// and whether there was one. A false result means no layer claimed its text
// was fit for a user, which is the safe default: the caller should fall back
// to its own fixed wording rather than to err.Error().
func Message(err error) (string, bool) {
	var m Messenger
	if errors.As(err, &m) {
		return m.ClientMessage(), true
	}
	return "", false
}
