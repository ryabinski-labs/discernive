package redact

import (
	"context"
	"log/slog"
	"strings"
)

// Handler wraps an slog.Handler and is the log writer named in
// docs/CONVENTIONS.md invariant 8: it redacts secret-shaped substrings from
// the log message and every string-valued attribute (recursively through
// groups), via MustRedactBeforeWrite, before handing the record to the
// wrapped handler. Wire it in once, in cmd/api's logger setup, and every
// log call downstream is covered — callers never need to remember to
// redact anything themselves.
type Handler struct {
	next         slog.Handler
	knownSecrets []string
}

// NewHandler returns a Handler that redacts via MustRedactBeforeWrite
// before delegating to next. knownSecrets is the (possibly empty) set of
// literal secret values this process knows about in addition to the
// generic shape patterns Redact always applies — e.g. a run's injected
// project secrets, when this Handler is scoped to that run rather than to
// the whole process.
func NewHandler(next slog.Handler, knownSecrets ...string) *Handler {
	return &Handler{next: next, knownSecrets: knownSecrets}
}

func (h *Handler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *Handler) Handle(ctx context.Context, record slog.Record) error {
	redacted := slog.NewRecord(record.Time, record.Level, MustRedactBeforeWrite(ctx, record.Message, h.knownSecrets), record.PC)
	record.Attrs(func(a slog.Attr) bool {
		redacted.AddAttrs(h.redactAttr(ctx, a))
		return true
	})
	return h.next.Handle(ctx, redacted)
}

func (h *Handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	redacted := make([]slog.Attr, len(attrs))
	for i, a := range attrs {
		redacted[i] = h.redactAttr(context.Background(), a)
	}
	return &Handler{next: h.next.WithAttrs(redacted), knownSecrets: h.knownSecrets}
}

func (h *Handler) WithGroup(name string) slog.Handler {
	return &Handler{next: h.next.WithGroup(name), knownSecrets: h.knownSecrets}
}

func (h *Handler) redactAttr(ctx context.Context, a slog.Attr) slog.Attr {
	v := a.Value.Resolve()

	switch v.Kind() {
	case slog.KindString:
		// Fold the key into the string handed to MustRedactBeforeWrite so a
		// value logged under a key like "password" or "api_key" is caught
		// even when the value itself is bare (e.g. "hunter2") rather than
		// "key=value" text — the same key-name patterns Redact already
		// knows about apply, without widening this method's signature.
		prefix := a.Key + "="
		redacted := MustRedactBeforeWrite(ctx, prefix+v.String(), h.knownSecrets)
		return slog.String(a.Key, strings.TrimPrefix(redacted, prefix))
	case slog.KindGroup:
		group := v.Group()
		redacted := make([]slog.Attr, len(group))
		for i, ga := range group {
			redacted[i] = h.redactAttr(ctx, ga)
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(redacted...)}
	default:
		return a
	}
}
