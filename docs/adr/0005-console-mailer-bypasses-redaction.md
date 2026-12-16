# ADR 0005 — ConsoleMailer writes to stdout directly, not through `slog`

**Status:** Accepted
**Date:** 2026-08-06

## Context

`docs/CONVENTIONS.md` invariant 8 requires secrets — magic-link tokens
explicitly among them, per this task's AC4 — to be redacted before anything
is persisted, logs included. `backend/internal/redact.Handler` is wired
into every `slog` call in `cmd/api` for exactly that reason: nothing written
through the process logger reaches stdout unredacted.

`backend/internal/auth.ConsoleMailer` exists so the API can run with zero
mail infrastructure (no MailHog, no real SMTP relay) — a developer's very
first `go run ./cmd/api` before `make up`, or a CI job — and still be able to
complete a login. Its entire purpose is to *display* the raw magic-link URL
so a human can copy it into a browser. That is in direct tension with
invariant 8: the one place in this codebase a raw token is *supposed* to be
human-visible is also the one output invariant 8 says must never carry one.

## Decision

`ConsoleMailer` writes the email it "sends" directly to an `io.Writer`
(`os.Stdout` by default) via `fmt.Fprintf` — it never calls `slog`, and its
output therefore never passes through `redact.Handler`. This is deliberate,
not an oversight: `redact.Handler` is the enforcement point for "logs" in
invariant 8's sense — the process's structured, aggregated log stream — and
`ConsoleMailer`'s output is not that. It is the local, ephemeral stand-in
for an email inbox: a developer reads it once, off a terminal that is not
shipped anywhere, to complete one login, in the same spirit as MailHog
itself (which also displays the raw token, in its web UI, over an
unauthenticated local-only HTTP port). Neither is a durable, aggregated log.

Everywhere else in the request path — `internal/auth.Service`'s own log
lines, and `cmd/api`'s per-request access logging — every raw token stays
out of every `slog` call reachable from `redact.Handler`. AC4's test
(`backend/internal/auth/redaction_test.go`) asserts this directly: it runs a
full issue → verify cycle with the process's real redacting logger capturing
every line, using a fake `Mailer` (not `ConsoleMailer`) to intercept the
link the way a test double would, and asserts the raw token substring never
appears in the captured log output.

The magic-link URL always carries the token as a `token=` query parameter
specifically (`?token=<raw>`, never a path segment) for the same reason:
`internal/redact`'s generic key=value pattern matches on the literal
substring `token=...` wherever it appears in a blob, so *if* a raw link ever
did reach a redacted log line by some future code path this shape still gets
caught — see `backend/internal/redact/patterns.go`'s `keyValueSecret`
pattern. A path-segment token (`/auth/verify/<token>`) would not match that
pattern and would depend entirely on no call site ever logging it, which is
a much weaker guarantee.

## Consequences

- `ConsoleMailer` output is not searchable, retained, or shipped anywhere
  `redact.Handler`'s output is (log aggregation, `docker compose logs`
  retention beyond the container's lifetime, etc.) — deployed environments
  must use `SMTPMailer`, never `ConsoleMailer`; `cmd/api` selects the mailer
  from `MAIL_MODE`, defaulting to `console` only because that is the
  correct default for a from-scratch local `go run`. That "never" is
  enforced rather than merely stated: `config.load` refuses to build a
  `Config` at all when `APP_ENV=production` names anything but
  `MAIL_MODE=smtp`. The guard exists because this consequence has no other
  symptom — `ConsoleMailer` returns nil, so the API answers 200 and the UI
  says "check your email" while the link goes to a container's stdout. A
  dropped env var would otherwise be discovered only by a user who never
  received their mail.
- A future call site that wants to log something about a token (e.g. "token
  issued for user X") must never pass the raw value — only `token_hash`,
  `user_id`, or similar non-reversible identifiers. Passing the raw value
  under an attr key containing "token" would in fact still get redacted by
  the existing generic pattern (folded as `token=<value>` before
  `MustRedactBeforeWrite` runs), so this is a defense-in-depth note, not a
  gap this ADR leaves open.

## Alternatives considered

- **Route `ConsoleMailer` through `slog` at a level/handler that skips
  redaction.** Rejected: it would require either a second, unredacted
  handler wired into the same logger (an easy-to-misuse footgun — the next
  developer adding a log call has no way to tell which handler a given
  `slog.Logger` value uses) or an explicit bypass flag on `redact.Handler`
  itself (widens that package's contract for one caller's convenience).
  Writing directly to an `io.Writer` makes the bypass visible at the call
  site instead of hidden in logger configuration.
- **Don't ship a `ConsoleMailer` at all; require MailHog/SMTP always.**
  Rejected: the task explicitly asks for a console implementation, and it
  measurably lowers the bar to running the API at all locally.
