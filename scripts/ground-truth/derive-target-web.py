#!/usr/bin/env python3
"""Derive samples/ground-truth/target-web.json from the product's own source.

    python3 scripts/ground-truth/derive-target-web.py           # regenerate
    python3 scripts/ground-truth/derive-target-web.py --check   # verify, exit 1 on drift

This script IS the provenance ADR 0033 promises. docs/m0-verdict.md records that
the previous alias tables were populated from the runs being scored -- 23
aliases added during the Gemini re-record because the model reached the same
capabilities under different names. Auditable, but not independent: a recall
denominator taught to accept whatever the numerator said measures vocabulary,
not comprehension.

Nothing here reads a capture. The capability set comes from
samples/target-web/internal/web/server.go's route table and
samples/target-web/frontend/src/router/index.js's routes; the aliases come from
the four rules in aliases.py, over ADR 0032's published canonical verb table.
Re-run it and diff -- that is the whole point.

Only target-web is derived. target-api.json and target-cli.json still carry
their observed alias tables, and docs/m0-verdict.md's caveat still applies to
them in full.
"""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from aliases import derive  # noqa: E402  (path set above so this runs from anywhere)

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TARGET = os.path.join(ROOT, "samples", "ground-truth", "target-web.json")
CHECK = "--check" in sys.argv
STAMP = "2026-08-19T00:00:00Z"

def cap(surface, group, verb, name, desc, entry_points, roles, crit, behavior, criteria,
        route=None, group_synonyms=()):
    key = f"{surface}:{group}:{verb}"
    return {
        "capability_key": key,
        "aliases": derive(surface, group, verb, route=route, group_synonyms=group_synonyms),
        "name": name,
        "description": desc,
        "surface": surface,
        "entry_points": entry_points,
        **({"user_roles": roles} if roles else {}),
        "criticality": crit,
        "intended_behavior": behavior,
        "acceptance_criteria": criteria,
        "doc_references": ["samples/target-web/README.md"],
        "confirmed": True,
        "provenance": "auto",
        "provenance_actor": "system",
        "provenance_at": STAMP,
    }

# ---------------------------------------------------------------------------
# API surface: one entry per mux.HandleFunc in internal/web/server.go.
# ---------------------------------------------------------------------------
api = [
 cap("api","health","check-health","Health check endpoint",
     "Liveness probe; no auth required.",["GET /healthz"],[],"low",
     "Returns 200 with {\"status\":\"ok\"} whenever the process is up.",
     ["GET /healthz returns 200 without a session cookie"],
     route="GET /healthz", group_synonyms=("healthz","system","infra")),
 cap("api","auth","sign-up","Sign up endpoint",
     "Creates an account and immediately signs the caller in.",
     ["POST /api/auth/signup"],["visitor"],"critical",
     "Given a unique email, a non-empty name and an 8+ character password, creates the account, sets a session cookie, and returns the new profile.",
     ["POST /api/auth/signup with a new email returns 201, sets a twsid cookie, and the caller is authenticated on the next request",
      "signing up with an already-used email returns 409",
      "a password under 8 characters returns 400"],
     route="POST /api/auth/signup"),
 cap("api","auth","log-in","Log in endpoint",
     "Authenticates an existing account by email + password.",
     ["POST /api/auth/login"],["visitor"],"critical",
     "Given a correct email/password pair, sets a session cookie and returns the profile; given a wrong password or unknown email, returns 401 without revealing which one was wrong.",
     ["POST /api/auth/login with the seeded demo account's credentials returns 200",
      "POST /api/auth/login with a wrong password returns 401"],
     route="POST /api/auth/login"),
 cap("api","auth","log-out","Log out endpoint",
     "Ends the caller's session.",["POST /api/auth/logout"],["member"],"high",
     "Clears the session cookie and invalidates the session token server-side, so the same token can never authenticate again.",
     ["after POST /api/auth/logout, replaying the exact pre-logout session cookie value against GET /api/profile returns 401"],
     route="POST /api/auth/logout"),
 cap("api","auth","request-password-reset","Request password reset endpoint",
     "Sends (captures, in this fixture's dev outbox) a reset email for a given address.",
     ["POST /api/auth/password-reset/request"],["visitor"],"high",
     "Always answers 200 with a generic message regardless of whether the email exists; if it does exist, a single-use reset token is generated and a reset email is captured in the dev outbox.",
     ["POST /api/auth/password-reset/request for the seeded demo account's email returns 200 and a new email appears in GET /api/dev/outbox",
      "POST /api/auth/password-reset/request for an unknown email also returns 200 with the same generic message"],
     route="POST /api/auth/password-reset/request"),
 cap("api","auth","reset-password","Confirm password reset endpoint",
     "Applies a reset token to set a new password.",
     ["POST /api/auth/password-reset/confirm"],["visitor"],"critical",
     "A valid, single-use token sets the account's new password exactly once; the same token value must be rejected (400 invalid_token) on any subsequent use.",
     ["POST /api/auth/password-reset/confirm with a fresh token and a new password returns 200 and the account's password is updated",
      "reusing the same token value a second time is rejected with 400"],
     route="POST /api/auth/password-reset/confirm"),
 cap("api","dev","list-emails","Dev email outbox endpoint",
     "Test-only surface: lists every \"sent\" email captured during this process's lifetime, so a human or an agent can retrieve a password-reset link without a real mail server.",
     ["GET /api/dev/outbox"],["visitor"],"low",
     "Returns every captured email, newest first. Exists only in this fixture (plays the role Mailhog plays for the platform's own stack); never present in a real product.",
     ["GET /api/dev/outbox returns 200 with an `emails` array containing every password-reset email sent so far"],
     route="GET /api/dev/outbox", group_synonyms=("outbox","mail","email")),
 cap("api","profile","view-profile","View profile endpoint",
     "Returns the signed-in user's own account details.",
     ["GET /api/profile"],["member"],"medium",
     "Returns the caller's own id, email, name, bio and created_at; requires an authenticated session.",
     ["GET /api/profile without a session cookie returns 401",
      "GET /api/profile with a valid session returns 200 and that user's data"],
     route="GET /api/profile", group_synonyms=("account","user")),
 cap("api","profile","update-profile","Update profile endpoint",
     "Edits the signed-in user's name and bio.",
     ["PUT /api/profile"],["member"],"medium",
     "Updates name and bio for the authenticated caller; rejects an empty name with 400.",
     ["PUT /api/profile with a new name and bio returns 200 with the updated values",
      "PUT /api/profile with an empty name returns 400"],
     route="PUT /api/profile", group_synonyms=("account","user")),
 cap("api","notes","search-notes","Search notes endpoint",
     "Case-insensitive search over the caller's own note titles and bodies.",
     ["GET /api/notes/search"],["member"],"medium",
     "Returns every owned note whose title or body contains the query string, case-insensitively, on every call.",
     ["GET /api/notes/search?q=<term present in a note> returns 200 with that note included",
      "five consecutive calls to GET /api/notes/search all succeed with 200"],
     route="GET /api/notes/search"),
 cap("api","notes","list-notes","List notes endpoint",
     "Paginated, 1-indexed listing of the caller's own notes, oldest first.",
     ["GET /api/notes"],["member"],"high",
     "Returns page `page` (1-indexed) of `page_size` of the caller's notes with accurate pagination metadata; every note the caller owns is reachable on some page.",
     ["GET /api/notes?page=1&page_size=5 for the seeded demo account (8 notes) returns 5 notes and meta.total_pages=2",
      "the union of every page's notes (per total_pages) equals every note the caller owns — none permanently missing"],
     route="GET /api/notes"),
 cap("api","notes","create-note","Create note endpoint",
     "Adds a note (title + body) for the caller, auto-generating a preview icon and excerpt.",
     ["POST /api/notes"],["member"],"high",
     "Creates a note for any non-empty title and any body, including bodies containing multi-byte Unicode characters, and returns 400 (not a crash) for an empty title.",
     ["POST /api/notes with a non-empty title and body returns 201 and the created note",
      "POST /api/notes with an empty title returns 400",
      "POST /api/notes with a long, multi-byte-Unicode body (e.g. many emoji) returns 201, not a 5xx"],
     route="POST /api/notes"),
 cap("api","notes","view-note","Get note endpoint",
     "Fetches a single note the caller owns by id.",
     ["GET /api/notes/{id}"],["member"],"medium",
     "Returns the note for a valid, owned id; returns 404 with the standard error envelope for an id that doesn't exist or belongs to another user.",
     ["GET /api/notes/{id} for a note the caller owns returns 200 and that note",
      "GET /api/notes/{id} for an id that doesn't exist returns 404"],
     route="GET /api/notes/{id}"),
 cap("api","notes","update-note","Update note endpoint",
     "Edits an existing note's title and body.",
     ["PUT /api/notes/{id}"],["member"],"medium",
     "Updates title/body for a note the caller owns; 404 for an unknown id or a note owned by someone else.",
     ["PUT /api/notes/{id} on an owned note returns 200 with the updated fields",
      "PUT /api/notes/{id} on another user's note returns 404"],
     route="PUT /api/notes/{id}"),
 cap("api","notes","delete-note","Delete note endpoint",
     "Permanently removes a note the caller owns.",
     ["DELETE /api/notes/{id}"],["member"],"medium",
     "Deletes the note and returns 204; 404 for an unknown id or a note owned by someone else.",
     ["DELETE /api/notes/{id} on an owned note returns 204",
      "the deleted note no longer appears in GET /api/notes"],
     route="DELETE /api/notes/{id}"),
]

# ---------------------------------------------------------------------------
# Web surface: one entry per route in frontend/src/router/index.js, plus the
# controls those pages carry (log out lives in AppShell.vue; search and delete
# are controls on the notes list page).
# ---------------------------------------------------------------------------
web = [
 cap("web","auth","sign-up","Sign up page",
     "The /signup form: name, email and password, with a link across to /login.",
     ["Web UI: /signup"],["visitor"],"critical",
     "Submitting the form with a unique email, a name and an 8+ character password signs the visitor in and lands them on /notes; a duplicate email or a short password is shown as an inline error, not a blank page.",
     ["submitting /signup with a new email navigates to /notes signed in",
      "submitting /signup with an already-used email keeps the visitor on the page and shows an error"],
     route="/signup"),
 cap("web","auth","log-in","Log in page",
     "The /login form, including the ?next= redirect the router's auth guard sets.",
     ["Web UI: /login"],["visitor"],"critical",
     "Correct credentials sign the visitor in and return them to ?next= when present, otherwise /notes; wrong credentials show an inline error and keep them on the page.",
     ["submitting /login with the seeded demo account's credentials navigates away signed in",
      "submitting /login with a wrong password stays on /login and shows an error"],
     route="/login"),
 cap("web","auth","log-out","Log out control",
     "The \"Log out\" button in the application shell's header.",
     ["Web UI: AppShell \"Log out\" button"],["member"],"high",
     "Ends the session and returns the user to a signed-out shell, which offers Log in and Sign up instead of Notes and Profile.",
     ["clicking \"Log out\" replaces the Notes/Profile nav with Log in/Sign up",
      "after logging out, navigating to /notes redirects to /login"]),
 cap("web","auth","request-password-reset","Forgot password page",
     "The /forgot-password form that asks for the account's email address.",
     ["Web UI: /forgot-password"],["visitor"],"high",
     "Submitting any address shows the same generic confirmation, so the page never reveals whether an account exists.",
     ["submitting /forgot-password with the seeded account's email shows a confirmation message",
      "submitting /forgot-password with an unknown email shows the same message"],
     route="/forgot-password"),
 cap("web","auth","reset-password","Reset password page",
     "The /reset-password form reached from the emailed link, carrying the token in the query string.",
     ["Web UI: /reset-password"],["visitor"],"critical",
     "A valid token plus a new password sets the password and sends the visitor to /login; an invalid or already-used token shows an error rather than silently succeeding.",
     ["submitting /reset-password with a fresh token and a new password navigates to /login",
      "submitting /reset-password with an already-used token shows an error"],
     route="/reset-password"),
 cap("web","profile","view-profile","Profile page",
     "The /profile page showing the signed-in user's name, email and bio.",
     ["Web UI: /profile"],["member"],"medium",
     "Renders the signed-in user's own details, pre-filled into the edit form.",
     ["/profile renders the signed-in user's name and email",
      "/profile while signed out redirects to /login"],
     route="/profile"),
 cap("web","profile","update-profile","Profile edit form",
     "The \"Save changes\" form on /profile.",
     ["Web UI: /profile (Save changes)"],["member"],"medium",
     "Saving a new name and bio persists them and reflects them in the shell; an empty name is refused with an inline error.",
     ["saving a new name on /profile persists it across a reload",
      "saving an empty name shows an inline error and does not persist"]),
 cap("web","notes","list-notes","Notes list page",
     "The /notes page: the caller's notes as cards, with pagination controls.",
     ["Web UI: /notes"],["member"],"high",
     "Lists the signed-in user's notes with working pagination; every note the user owns is reachable through some page of this list.",
     ["/notes for the seeded demo account (8 notes) renders a first page and a pagination control",
      "paging through every page reaches every note the account owns"],
     route="/notes"),
 cap("web","notes","search-notes","Notes search box",
     "The search form on /notes, with a \"Clear search\" control to leave search mode.",
     ["Web UI: /notes (search box)"],["member"],"medium",
     "Submitting a query replaces the list with matching notes; clearing it restores the paginated list.",
     ["searching for a term present in a note shows that note",
      "\"Clear search\" restores the full paginated list"]),
 cap("web","notes","create-note","New note page",
     "The /notes/new editor, reached from the \"+ New note\" button.",
     ["Web UI: /notes/new"],["member"],"high",
     "Saving a title and body creates the note and returns to /notes with it present.",
     ["saving a new note on /notes/new returns to /notes with that note listed",
      "saving with an empty title shows an error rather than a blank editor"],
     route="/notes/new"),
 cap("web","notes","view-note","Note editor page",
     "The /notes/{id} editor opened by clicking a note card.",
     ["Web UI: /notes/{id}"],["member"],"medium",
     "Opens the note's current title and body for editing; a note id that does not exist shows a not-found state rather than an empty editor.",
     ["clicking a note card on /notes opens it with its title and body filled in",
      "navigating to /notes/<unknown-id> shows a not-found state"],
     route="/notes/{id}"),
 cap("web","notes","update-note","Note save control",
     "The \"Save note\" button on the /notes/{id} editor.",
     ["Web UI: /notes/{id} (Save note)"],["member"],"medium",
     "Saving persists the edited title and body and returns to /notes.",
     ["editing a note's title and saving it persists across a reload"]),
 cap("web","notes","delete-note","Note delete control",
     "The per-card Delete button on /notes.",
     ["Web UI: /notes (Delete button)"],["member"],"medium",
     "Removes the note from the list without a full page reload.",
     ["deleting a note removes its card from /notes",
      "the deleted note does not return after a reload"]),
]

caps = api + web

# --- collision guard: the data-side half of the double-credit fix ----------
owner = {}
for c in caps:
    for k in [c["capability_key"]] + c["aliases"]:
        if k in owner and owner[k] != c["capability_key"]:
            raise SystemExit(f"COLLISION: {k!r} claimed by {owner[k]} and {c['capability_key']}")
        owner[k] = c["capability_key"]

old = json.load(open(TARGET))

# Planted defects move to the api surface: every reproduction in the README is
# an HTTP-level one, and each defect lives in a handler, not in the Vue page.
DEFECT_REMAP = {
    "web:auth:password-reset-confirm": "api:auth:reset-password",
    "web:notes:list-notes":            "api:notes:list-notes",
    "web:notes:create-note":           "api:notes:create-note",
    "web:auth:logout":                 "api:auth:log-out",
    "web:notes:search-notes":          "api:notes:search-notes",
    "web:notes:get-note":              "api:notes:view-note",
}
keys = {c["capability_key"] for c in caps}
defects = []
for d in old["planted_defects"]:
    d = dict(d)
    # Idempotent: the table maps the pre-ADR-0033 web: key to its api: entry,
    # and a key already on the new side passes through unchanged, so re-running
    # this script against its own output is a no-op.
    d["capability_key"] = DEFECT_REMAP.get(d["capability_key"], d["capability_key"])
    if d["capability_key"] not in keys:
        raise SystemExit(f"planted defect names unknown capability {d['capability_key']!r}")
    defects.append(d)

doc = {
    "product_summary": old["product_summary"],
    "detected_stack": old["detected_stack"],
    "capabilities": caps,
    "planted_defects": defects,
}
rendered = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
if CHECK:
    if open(TARGET).read() != rendered:
        raise SystemExit(
            "samples/ground-truth/target-web.json does not match this derivation.\n"
            "Either re-run this script without --check, or -- if the difference is a\n"
            "hand-edit -- record why it cannot be derived. An alias that only exists\n"
            "because a run produced it is the thing ADR 0033 forbids.")
    print("target-web.json matches the derivation")
    raise SystemExit(0)
with open(TARGET, "w") as f:
    f.write(rendered)

print(f"capabilities: {len(caps)}  api={len(api)} web={len(web)}")
print(f"aliases: {sum(len(c['aliases']) for c in caps)} total, "
      f"{sum(len(c['aliases']) for c in caps)/len(caps):.1f} mean")
