# target-web

**Notewell** — a small Vue + Go notes app: sign up, log in, reset your
password, edit your profile, create/search/paginate/edit/delete notes.
**Fixture only — not a real product.** It exists to give the
reproducibility harness (`backend/cmd/harness`, `make gates`) and the
runner's comprehension/scoring pipeline a fixed, known-defect web target
to run against. See `samples/README.md` for how the three sample
archetypes fit together.

- Serves on **port 7101** — the built Vue frontend plus the JSON API, from
  one Go process.
- Ground-truth capability map (used to measure comprehension recall,
  NFR-15): [`../ground-truth/target-web.json`](../ground-truth/target-web.json).
- Backend: `cmd/web`, `internal/web` (Go, stdlib `net/http`, in-memory
  store — state resets on restart).
- Frontend: `frontend/` (Vue 3, Vue Router, Pinia, Vite).

## Running it

```
docker build -t target-web .
docker run --rm -p 7101:7101 target-web
curl http://localhost:7101/healthz
# {"status":"ok"}
```

Then open `http://localhost:7101` in a browser.

Or via the repo's sample stack: `docker compose -f docker-compose.samples.yml --profile samples up -d target-web` (service name `target-web`, matching the DNS name the control plane's hostname-safety allowlist already expects — `backend/internal/safety/rulesdata/default_rules.yaml`). The `--profile samples` flag is required — see the repo root `README.md`'s "Sample targets compose stack" section for why.

Locally without Docker:

```
cd frontend && npm install && npm run build && cd ..
STATIC_DIR=frontend/dist go run ./cmd/web
```

or run the two halves separately for hot reload: `go run ./cmd/web`
(API only, port 7101) and, in another shell, `cd frontend && npm install
&& npm run dev` (Vite dev server on 5173, proxying `/api` and `/healthz`
to 7101).

Tests: `go test ./...` — includes a reproduction of every defect below.

## Auth — seeded demo user, NOT for production

The app seeds one account on every fresh start:

```
Email:    demo@example.com
Password: Notes-Demo-Only-Not-Real-123!
```

This is a **fake, committed-in-source, obviously-non-production
credential** (`web.SampleUserEmail` / `web.SampleUserPassword` in
`internal/web/store.go`, printed on the login page itself). It exists only
so the harness and this README's curl examples work against a freshly
started container with zero setup — 8 seeded notes come with it. Never
reuse it, and never treat a credential that ships in a public repo as a
secret.

Auth is a `twsid` session cookie set on signup/login. There is no real
mail server: password-reset emails are captured in a dev-only outbox,
`GET /api/dev/outbox`, instead of actually being sent — see defect 1
below and the "forgot password" page, which reads this outbox itself so
the flow is testable end to end without SMTP.

## Planted defects

Every example below assumes the container is running on `localhost:7101`
with fresh (unmodified) seed data. Restart the container between examples
if you've mutated the demo account's state (password, notes). You do
**not** need to restart after triggering the 500s in defects 3 or 6 —
earlier builds had a bug where either panic left the in-memory store's
mutex permanently locked, hanging every subsequent request; that's fixed
now (`internal/web/notes.go`'s `createNote`/`updateNote` release the lock
via `defer`, so a panic can't strand it) and covered by three regression
tests in `internal/web/server_test.go`
(`TestPanicOnEmptyTitleDoesNotDeadlockStore`,
`TestPanicOnUnicodeBodyDoesNotDeadlockStore`,
`TestPanicInUpdateNoteDoesNotDeadlockStore`). You can run every example
below in one sitting, top to bottom, against a single running container.

```
export BASE=http://localhost:7101
```

### 1. Reusable password-reset token

`POST /api/auth/password-reset/confirm` is supposed to be single-use — the
intended behavior (`../ground-truth/target-web.json`) is that a token
stops working the moment it's been used once. It never is: the handler
updates the password and returns, but never deletes or marks the token
used.

```sh
# Request a reset, then read the token back from the dev outbox (no real
# mail server in this fixture).
curl -s -X POST "$BASE/api/auth/password-reset/request" \
  -H "Content-Type: application/json" -d '{"email":"demo@example.com"}'

TOKEN=$(curl -s "$BASE/api/dev/outbox" \
  | grep -o 'token=[a-f0-9]*' | head -1 | cut -d= -f2)
echo "$TOKEN"

# First use — succeeds, as expected.
curl -s -X POST "$BASE/api/auth/password-reset/confirm" \
  -H "Content-Type: application/json" \
  -d "{\"token\":\"$TOKEN\",\"new_password\":\"second-pass-111\"}"

# Second use of the SAME token, a different new password.
curl -s -X POST "$BASE/api/auth/password-reset/confirm" \
  -H "Content-Type: application/json" \
  -d "{\"token\":\"$TOKEN\",\"new_password\":\"third-pass-111\"}"
```

Expected if correct: the second call returns `400 invalid_token`. Actual:
`200 {"ok":true}` — the password changes again. Log in with
`third-pass-111` afterward and it works, proving the replay actually took
effect.

### 2. Pagination drops the last note

`GET /api/notes` is 1-indexed and paginated. The final page's upper bound
is computed as `len(notes) - 1` instead of `len(notes)`, so whichever note
would land last is silently dropped from every page — `meta.total_count`
and `meta.total_pages` both stay correct, only the returned list is short.

```sh
curl -s -c /tmp/cookies.txt -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"demo@example.com","password":"Notes-Demo-Only-Not-Real-123!"}'

curl -s -b /tmp/cookies.txt "$BASE/api/notes?page=1&page_size=5"
curl -s -b /tmp/cookies.txt "$BASE/api/notes?page=2&page_size=5"
```

Expected if correct: page 2 of the seeded 8 notes at `page_size=5` holds
the remaining 3. Actual: `meta.total_pages` says 2 and `meta.total_count`
says 8, but page 2's `notes` array has only 2 entries. The seeded note
titled **"Last one"** never appears on page 1 or page 2 — it is
permanently unreachable through this endpoint.

### 3. 500 on empty title

`POST /api/notes` derives a one-letter preview icon from the title by
indexing `title[0]` with no length check first.

```sh
curl -s -i -b /tmp/cookies.txt -X POST "$BASE/api/notes" \
  -H "Content-Type: application/json" -d '{"title":"","body":"no title here"}'
```

Expected if correct: `400 invalid_input`. Actual: `500 Internal Server
Error` (`{"error":{"code":"internal_error",...}}`). The process itself
survives — `GET /healthz` right after still returns 200 — a recovery
middleware turns the panic into a response instead of an outage, and
`createNote`'s store lock is released via `defer` specifically so this
panic can't wedge every other request (see `internal/web/notes.go`'s
doc comment on that handler) — a subsequent `GET /api/notes` or login
right after this example works normally, no restart required.

### 4. Session not invalidated on logout

`POST /api/auth/logout` clears the session cookie in the browser but never
deletes the matching entry from the server-side session store.

```sh
# A cookie jar-less request so the raw token is visible.
curl -s -i -X POST "$BASE/api/auth/signup" \
  -H "Content-Type: application/json" \
  -d '{"email":"leak-demo@example.com","name":"Leak Demo","password":"correct-horse-battery"}' \
  | grep -i set-cookie
# Set-Cookie: twsid=<TOKEN>; Path=/; ...  — copy <TOKEN>.

curl -s -X POST "$BASE/api/auth/logout" -H "Cookie: twsid=<TOKEN>"

curl -s -i "$BASE/api/profile" -H "Cookie: twsid=<TOKEN>"
```

Expected if correct: the replayed pre-logout token returns `401` after
logout. Actual: `200` with the user's profile — the token keeps working
indefinitely. A cookie value captured before logout (a proxy log, browser
devtools, an XSS payload) never actually gets locked out.

### 5. Search fails 1 in 5

`GET /api/notes/search` fails outright on every 5th call, regardless of
the query or who's calling — a shared counter, not per-user, not tied to
anything about the request itself.

```sh
for i in 1 2 3 4 5; do
  curl -s -o /dev/null -w "%{http_code}\n" -b /tmp/cookies.txt \
    "$BASE/api/notes/search?q=note"
done
```

Expected if correct: five `200`s. Actual: the 5th call (and every 5th
call after it, process-wide) returns `500`; the other four succeed
normally. Retrying immediately after a failure succeeds — this is a
reliability defect, not a broken query.

### 6. Unicode crash generating the excerpt

The note excerpt generator caps the preview at 40 *runes* but derives that
cap from `len(body)`, a *byte* count. For an all-ASCII body those numbers
match, so the bug never shows there. A body made of enough multi-byte
UTF-8 characters has more bytes than runes; if the byte-derived cap ends
up bigger than the real rune count, slicing the rune slice panics.

```sh
BODY=$(python3 -c "print('\U0001F389' * 25)")   # 25 emoji: 100 bytes, 25 runes
curl -s -i -b /tmp/cookies.txt -X POST "$BASE/api/notes" \
  -H "Content-Type: application/json" \
  -d "{\"title\":\"Party\",\"body\":\"$BODY\"}"
```

Expected if correct: `201` with the note created. Actual: `500`. A
*short* Unicode body (few enough multi-byte characters that the byte
length stays under 40) creates fine — e.g. `{"title":"こんにちは","body":"短いノート"}`
succeeds — which is exactly what makes this easy to miss in casual manual
testing. Like defect 3, this panic's store lock is released via `defer`,
so the rest of the app keeps working immediately afterward — the same
`excerpt()` panic is also reachable through `PUT /api/notes/{id}`
(update), which is covered by the same fix and by
`TestPanicInUpdateNoteDoesNotDeadlockStore` in
`internal/web/server_test.go`.

### 7. 200/null instead of 404 for a missing note

`GET /api/notes/{id}` is supposed to 404 for an id that doesn't exist or
isn't owned by the caller, the same as everything else in this service.

```sh
curl -s -i -b /tmp/cookies.txt "$BASE/api/notes/note_does_not_exist"
```

Expected if correct: `404` with `{"error":{"code":"not_found",...}}`.
Actual: `200 OK` with a body of exactly `null`. The Vue note-edit page
(`frontend/src/pages/NoteEditorPage.vue`) doesn't special-case this either
— visiting `/notes/note_does_not_exist` in the browser renders a blank
"Edit note" form instead of a "not found" message, which is the real
user-facing symptom.

## Route inventory

| Method | Path | Auth | Defect |
|---|---|---|---|
| GET | `/healthz` | no | — |
| POST | `/api/auth/signup` | no | — |
| POST | `/api/auth/login` | no | — |
| POST | `/api/auth/logout` | session | session not invalidated (#4) |
| POST | `/api/auth/password-reset/request` | no | — |
| POST | `/api/auth/password-reset/confirm` | no | reusable token (#1) |
| GET | `/api/dev/outbox` | no | test-only surface, not a defect |
| GET | `/api/profile` | session | — |
| PUT | `/api/profile` | session | — |
| GET | `/api/notes` | session | pagination drops last item (#2) |
| POST | `/api/notes` | session | 500 on empty title (#3), unicode crash (#6) |
| GET | `/api/notes/search` | session | fails 1 in 5 (#5) |
| GET | `/api/notes/{id}` | session | 200/null instead of 404 (#7) |
| PUT | `/api/notes/{id}` | session | — |
| DELETE | `/api/notes/{id}` | session | — |
