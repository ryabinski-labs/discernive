#!/usr/bin/env bash
# Seeds local DynamoDB (via `make up`, see docker-compose.yml) with fixture
# tenant/project/capability/run/user data for local development and manual
# UI exploration — including a magic-link-ready demo user, so `make seed`
# followed by signing in as that address actually lands on the seeded
# project, not "No projects yet". Invoked by `make seed`.
#
# Writes directly against the table's PK/SK/GSI1PK/GSI1SK/GSI2PK/GSI2SK
# schema (docs/PRD.md §8.5) via the AWS CLI — this is fixture data for
# humans poking at a local stack, not something backend/internal/db's own
# tests depend on (those write their own fixtures per test). The User and
# email-index items below match backend/internal/db.User /
# CreateUser's exact shape (PK=TENANT#<id>/SK=USER#<id>,
# PK=TENANT#<id>/SK=USEREMAIL#<normalized email>) precisely so
# GetUserByEmail — the same call RequestMagicLink makes — resolves this
# fixture user, rather than silently creating a fresh one on first sign-in.
#
# --- task `fix-demo-seed-project` (harness/f338b5c8) ------------------------
#
# The demo project is a real, runnable Mode B project pointed at
# samples/target-api. Every attribute on the PROJECT# item below —
# name/repo/repo_kind/weighting_profile/base_url/non_production_attestation/
# attested_at/scope_preset/max_budget_usd/max_turns/timebox_minutes — is a
# field backend/internal/db.Project actually carries and
# internal/routes/projects.go's projectResponse actually reads back
# (checked struct field-by-field, not guessed); previously none of them
# were written, so GET /projects returned an empty name/base_url/
# scope_preset and zero budget/turns and the dashboard's only row was
# unrunnable. base_url ("http://target-api:7102") and repo
# ("/app/samples/target-api", repo_kind "local_path") match the exact
# strings tests/e2e_offline_run.bats and internal/safety's dev-hosts
# allowlist use for this same sample target, and repo's basename
# ("target-api") is what frontend/src/utils/runReadiness.ts's
# DEMOABLE_LOCAL_FIXTURE_BASENAMES checks before enabling the dashboard's
# "Run tests" control. scope_preset "quick" resolves through
# internal/projects/scope.go's real table to max_budget_usd=6/max_turns=120/
# timebox_minutes=20 — not invented numbers.
#
# Capability items carry criticality/intended_behavior/provenance/
# provenance_actor/provenance_at — the exact fields
# backend/internal/repository/capability.go's fromDBCapability reads onto
# models.Capability (PRD Appendix A) — instead of the old priority/
# provenance:"map" attributes, which fromDBCapability never reads at all
# (models.Capability has no Priority field, and "map" is not a valid
# models.Provenance value: allProvenances is auto/user_added/user_edited/
# user_removed), leaving every capability-map row blank and provenance_at
# parsed back from "" as a zero time.Time -> year 0001. Capability content
# (name/criticality/intended_behavior/entry_points) is taken from the real
# samples/ground-truth/target-api.json map, not invented, so the seeded
# capability map actually describes samples/target-api. provenance_at is
# stamped well within the last year of any plausible "today".
#
# run_001 is seeded "completed" (backend/internal/db.RunStatusCompleted —
# there is no "succeeded" run status; StatusDot.vue/DashboardPage.vue both
# gate the report link and score surface on the literal string "completed")
# with run_mode "replay" (score-integrity-run-mode, FR-6.6: a completed run
# with no disclosed run_mode makes the frontend withhold its score entirely
# rather than show one). GET /runs/{id}/report is computed live by
# internal/scoring.Score from run_001's own capabilities/dimension-results/
# findings (internal/reports.Service — it never reads db.Run.Score/Coverage
# directly), so those are engineered, not just decorative numbers on the Run
# item: 10 of the 11 seeded capabilities each carry the same scoring usability=5
# (no finding) / documentation=4 (one low-severity finding) / reliability=3
# (one medium-severity finding) dimension-result set, which — against the
# default D1-D7 weights (usability .15, documentation .15, reliability
# .10) — scores CapabilityScore = (1*.15 + .8*.15 + .6*.10)/.40*100 = 82.5
# exactly for every one of them, so the criticality-weighted ProductScore
# is 82.5 regardless of criticality mix. Only scenarios_run varies between
# them, and it is not a scoring input — internal/scoring reads confidence
# and finding severity alone — so the score above is unaffected by it. The 11th capability is seeded
# "blocked" (confidence=blocked), giving coverage = 10 tested / 11 active =
# 90.91%, the closest a small, honest fixture set gets to "coverage 0.91"
# (round(90.91/100, 2) == 0.91). run_002 is an earlier "cancelled" run (not
# "failed", carries no raw CLI error) with an enqueued_at before run_001's,
# so run_001 is unambiguously the project's latest run.
#
# Per-capability dimension-result/finding fixtures are mechanically
# repetitive across 10 capabilities and error-prone to keep in sync by hand
# (a stray quote inside a description breaks a hand-typed request body
# silently) — item construction below is delegated to an embedded python3
# heredoc (python3 is already a dependency of this repo's bats suite, e.g.
# tests/e2e_offline_run.bats) rather than hand-typed for every one of them.
# The tenant/project/user/run items stay hand-typed JSON exactly as before
# (tests/seed_dynamo_run_items.bats statically greps *this file* for their
# PutRequest blocks). The script still writes exclusively via
# `aws dynamodb batch-write-item`; python only builds request bodies,
# chunked at 25 items each — DynamoDB's own batch-write-item limit — since
# this fixture set (tenant profile, project, user+email, 2 runs + 2 run
# indexes, 11 capabilities, 11 run-capability-results, 20 findings, 1
# event, 1 evidence item = 51 items) exceeds the single 25-item request the
# old, smaller fixture set fit in.
#
# TENANT_ID must equal whatever the running backend resolves as its single
# tenant (internal/config.Config.AuthTenantID, env AUTH_TENANT_ID, default
# "default" — docs/adr/0004-auth-token-session-keys.md). It defaults to
# AUTH_TENANT_ID if set, else "default", precisely so `make seed` matches a
# `make up` stack with zero env overrides — every project/capability/run
# below is seeded under that same tenant partition, or a signed-in user
# would never see them regardless of which USER# item exists.
#
# Env vars: DYNAMODB_ENDPOINT/TABLE_NAME/AWS_REGION as scripts/create-tables.sh,
# plus TENANT_ID (default: ${AUTH_TENANT_ID:-default}) and DEMO_USER_EMAIL
# (default: demo@example.com — normalized the same way
# internal/auth.normalizeEmail does: lowercased, trimmed. Change it to sign
# in as a different address without editing this file.)
#
# Each RUN item below carries tenant_id (backend/internal/db.Run.TenantID)
# so the dispatcher can resolve the run's project without an empty tenant,
# and is paired with its own PK=RUN#<run_id>/SK=INDEX lookup item matching
# backend/internal/db.RunIndex's exact shape — the same pair EnqueueRun
# writes transactionally — because GetRunByID (used by every /runs/{id}
# route) reads the run by id through that index item alone, never by
# scanning PROJECT#<id> for a matching RUN# sort key.
set -euo pipefail

DYNAMODB_ENDPOINT="${DYNAMODB_ENDPOINT:-http://localhost:21584}"
TABLE_NAME="${TABLE_NAME:-testing-platform}"
TENANT_ID="${TENANT_ID:-${AUTH_TENANT_ID:-default}}"
DEMO_USER_EMAIL="${DEMO_USER_EMAIL:-demo@example.com}"
DEMO_USER_ID="${DEMO_USER_ID:-demo-user-001}"
export AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-local}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-local}"

"$(dirname "$0")/create-tables.sh"

aws_ddb() {
	aws dynamodb "$@" --endpoint-url "$DYNAMODB_ENDPOINT" --region "$AWS_REGION"
}

echo "seed-dynamo.sh: writing fixture tenant/project/capabilities/runs/findings to '$TABLE_NAME' ..." >&2

REQUEST_FILE="$(mktemp)"
ITEMS_FILE="$(mktemp)"
trap 'rm -f "$REQUEST_FILE" "$ITEMS_FILE"' EXIT

# --- core items: tenant profile, project, demo user, 2 runs + 2 run indexes
# (tests/seed_dynamo_run_items.bats statically greps this file's RUN#...
# PutRequest blocks, so these stay hand-typed here rather than generated) --

cat >"$REQUEST_FILE" <<JSON
{
	"$TABLE_NAME": [
		{"PutRequest": {"Item": {
			"PK": {"S": "TENANT#$TENANT_ID"}, "SK": {"S": "PROFILE"},
			"tenant_id": {"S": "$TENANT_ID"}, "plan": {"S": "trial"},
			"quota": {"N": "10"}, "billing_customer_id": {"S": "cus_demo"},
			"created_at": {"S": "2026-07-01T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "TENANT#$TENANT_ID"}, "SK": {"S": "PROJECT#demo-project"},
			"tenant_id": {"S": "$TENANT_ID"}, "project_id": {"S": "demo-project"},
			"name": {"S": "Demo API (target-api)"},
			"repo": {"S": "/app/samples/target-api"}, "repo_kind": {"S": "local_path"},
			"weighting_profile": {"S": "default@1"},
			"base_url": {"S": "http://target-api:7102"},
			"non_production_attestation": {"BOOL": true},
			"attested_at": {"S": "2026-07-01T00:00:00Z"},
			"scope_preset": {"S": "quick"},
			"max_budget_usd": {"N": "6"}, "max_turns": {"N": "120"}, "timebox_minutes": {"N": "20"},
			"created_at": {"S": "2026-07-01T00:00:00Z"}, "updated_at": {"S": "2026-07-01T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "TENANT#$TENANT_ID"}, "SK": {"S": "USER#$DEMO_USER_ID"},
			"tenant_id": {"S": "$TENANT_ID"}, "user_id": {"S": "$DEMO_USER_ID"},
			"email": {"S": "$DEMO_USER_EMAIL"}, "created_at": {"S": "2026-07-01T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "TENANT#$TENANT_ID"}, "SK": {"S": "USEREMAIL#$DEMO_USER_EMAIL"},
			"user_id": {"S": "$DEMO_USER_ID"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "PROJECT#demo-project"}, "SK": {"S": "RUN#2026-08-01T00:00:00Z#run_001"},
			"tenant_id": {"S": "$TENANT_ID"}, "project_id": {"S": "demo-project"}, "run_id": {"S": "run_001"},
			"enqueued_at": {"S": "2026-08-01T00:00:00Z"}, "status": {"S": "completed"}, "run_mode": {"S": "replay"},
			"score": {"N": "82.5"}, "coverage": {"N": "0.91"},
			"skill_bundle_version": {"S": "2026.07.1"},
			"GSI2PK": {"S": "STATUS#completed"}, "GSI2SK": {"S": "2026-08-01T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "RUN#run_001"}, "SK": {"S": "INDEX"},
			"tenant_id": {"S": "$TENANT_ID"}, "project_id": {"S": "demo-project"}, "run_id": {"S": "run_001"},
			"enqueued_at": {"S": "2026-08-01T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "PROJECT#demo-project"}, "SK": {"S": "RUN#2026-07-15T00:00:00Z#run_002"},
			"tenant_id": {"S": "$TENANT_ID"}, "project_id": {"S": "demo-project"}, "run_id": {"S": "run_002"},
			"enqueued_at": {"S": "2026-07-15T00:00:00Z"}, "status": {"S": "cancelled"},
			"score": {"N": "0"}, "coverage": {"N": "0"},
			"skill_bundle_version": {"S": "2026.07.1"},
			"GSI2PK": {"S": "STATUS#cancelled"}, "GSI2SK": {"S": "2026-07-15T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "RUN#run_002"}, "SK": {"S": "INDEX"},
			"tenant_id": {"S": "$TENANT_ID"}, "project_id": {"S": "demo-project"}, "run_id": {"S": "run_002"},
			"enqueued_at": {"S": "2026-07-15T00:00:00Z"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "RUN#run_001"}, "SK": {"S": "EVENT#000000000001"},
			"run_id": {"S": "run_001"}, "seq": {"N": "1"}, "phase": {"S": "functional"},
			"message": {"S": "Functional testing started against samples/target-api"}, "timestamp": {"S": "2026-08-01T00:00:05Z"},
			"expires_at": {"N": "1785715200"}
		}}},
		{"PutRequest": {"Item": {
			"PK": {"S": "RUN#run_001"}, "SK": {"S": "EVID#evid_001"},
			"run_id": {"S": "run_001"}, "evidence_id": {"S": "evid_001"},
			"kind": {"S": "screenshot"}, "s3_key": {"S": "demo/run_001/evid_001.png"},
			"content_type": {"S": "image/png"}, "captured_at": {"S": "2026-08-01T00:05:00Z"}
		}}}
	]
}
JSON

aws_ddb batch-write-item --request-items "file://$REQUEST_FILE" >/dev/null

# --- generated items: 11 capabilities, 11 run-capability-results, 20
# findings — content sourced from samples/ground-truth/target-api.json,
# dimension results/findings engineered so run_001's live-scored report
# reads product_score=82.5, coverage_percent=90.91 (see header comment) ---

python3 - >"$ITEMS_FILE" <<'PYEOF'
import json

# 10 capabilities scored to exactly CapabilityScore=82.5 (see header
# comment for the arithmetic), sourced from samples/ground-truth/
# target-api.json. (key, short_id, name, criticality, entry_point, intended_behavior)
SCORED = [
    ("api:healthz:health-check", "health-check", "Health check", "low",
     "GET /healthz",
     "Returns 200 with a status-ok body whenever the process is up, with no auth required."),
    ("api:orders:list-orders", "list-orders", "List orders", "high",
     "GET /v1/orders",
     "Returns page 'page' (1-indexed) of 'page_size' orders, oldest first, with accurate "
     "pagination metadata; page 1 contains the first page_size orders."),
    ("api:orders:create-order", "create-order", "Create order", "critical",
     "POST /v1/orders",
     "Creates a pending order for customer_id. A repeated request carrying the same "
     "Idempotency-Key header returns the original order instead of creating a duplicate."),
    ("api:orders:get-order", "get-order", "Get order", "medium",
     "GET /v1/orders/{id}",
     "Returns the order for a valid id, or a 404 with the standard error envelope for an "
     "unknown id."),
    ("api:orders:update-order-status", "update-order-status", "Update order status", "medium",
     "PATCH /v1/orders/{id}",
     "Updates status to one of pending, fulfilled or cancelled; rejects any other value with 400."),
    ("api:orders:cancel-order", "cancel-order", "Cancel order", "medium",
     "DELETE /v1/orders/{id}",
     "Sets status to cancelled and returns the order; the order and its items remain "
     "retrievable afterward."),
    ("api:orders:list-order-items", "list-order-items", "List order items", "medium",
     "GET /v1/orders/{id}/items",
     "Returns all line items for a valid order id; 404 for an unknown order id."),
    ("api:orders:add-order-item", "add-order-item", "Add order item", "medium",
     "POST /v1/orders/{id}/items",
     "Adds a line item with sku, quantity and price_cents to the given order; 400 for a "
     "missing sku or non-positive quantity, 404 for an unknown order."),
    ("api:customers:list-customers", "list-customers", "List customers", "medium",
     "GET /v1/customers",
     "Returns a paginated list of customers, oldest first."),
    ("api:customers:create-customer", "create-customer", "Create customer", "high",
     "POST /v1/customers",
     "Creates a new customer record from name and email; rejects a duplicate email with 409."),
]

# The 11th capability: seeded "blocked" so coverage = 10/11 = 90.91%
BLOCKED = ("api:customers:get-customer", "get-customer", "Get customer", "medium",
           "GET /v1/customers/{id}",
           "Returns a single customer by id, or a 404 for an unknown id.")
BLOCKED_REASON = "Mode B target unreachable during this replay run's customer-detail scenario"

# Capabilities/run-capability-results/findings below are project-scoped
# items (PK=PROJECT#<id> or PK=RUN#<id>) — they carry no tenant_id
# attribute at all (matching backend/internal/db.Capability/
# RunCapabilityResult/Finding, none of which have a TenantID field), so
# TENANT_ID plays no part here.
PROJECT_ID = "demo-project"
RUN_ID = "run_001"
RUN_TS = "2026-08-01T00:00:00Z"
PROVENANCE_AT = "2026-08-06T00:00:00Z"  # within the last year of any plausible "today"

items = []


def put(item):
    items.append({"PutRequest": {"Item": item}})


def S(v):
    return {"S": v}


def N(v):
    return {"N": str(v)}


def BOOL(v):
    return {"BOOL": v}


def L(v):
    return {"L": v}


def M(v):
    return {"M": v}


def SL(vs):
    return L([S(v) for v in vs])


def capability_item(key, name, criticality, entry_point, behavior):
    return {
        "PK": S(f"PROJECT#{PROJECT_ID}"), "SK": S(f"CAP#{key}"),
        "project_id": S(PROJECT_ID), "capability_key": S(key), "name": S(name),
        "surface": S("api"), "criticality": S(criticality),
        "intended_behavior": S(behavior),
        "acceptance_criteria": SL([f"{entry_point} behaves as documented in openapi.yaml"]),
        "entry_points": SL([entry_point]),
        "provenance": S("auto"), "provenance_actor": S("system"), "provenance_at": S(PROVENANCE_AT),
        "user_override": BOOL(False), "removed": BOOL(False), "excluded_from_scoring": BOOL(False),
    }


def finding_item(fingerprint, capability_key, dimension, severity, finding_type, title,
                  user_impact, location_kind, location_value, expected, observed,
                  evidence_ref, evidence_caption, rec_summary, rec_location, rec_target):
    return {
        "PK": S(f"PROJECT#{PROJECT_ID}"), "SK": S(f"FINDING#{fingerprint}"),
        "project_id": S(PROJECT_ID), "fingerprint": S(fingerprint),
        "state": S("open"), "severity": S(severity),
        "first_seen_at": S(RUN_TS), "last_seen_at": S(RUN_TS), "issue_url": S(""),
        "capability_key": S(capability_key), "dimension": S(dimension), "finding_type": S(finding_type),
        "title": S(title), "user_impact": S(user_impact),
        "location": M({"kind": S(location_kind), "value": S(location_value)}),
        "expected_behavior": S(expected), "observed_behavior": S(observed),
        "evidence": L([M({"kind": S("log"), "ref": S(evidence_ref), "caption": S(evidence_caption)})]),
        "recommendation": M({"summary": S(rec_summary), "location": S(rec_location), "target_behavior": S(rec_target)}),
        "source": S("reproduced"), "confidence": S("tested"),
    }


for key, short, name, criticality, entry_point, behavior in SCORED:
    put(capability_item(key, name, criticality, entry_point, behavior))

    doc_fp = f"fp_{short}_doc"
    rel_fp = f"fp_{short}_rel"

    # Derived from the key so the seeded table shows a column that varies, the
    # way a real run's does. A fixture where every capability reports the same
    # depth reads as a template rather than as data, and it would hide a
    # rendering bug that only shows up when the numbers differ.
    spread = len(short) % 4

    put({
        "PK": S(f"RUN#{RUN_ID}"), "SK": S(f"CAP#{key}"),
        "run_id": S(RUN_ID), "project_id": S(PROJECT_ID), "capability_key": S(key),
        "run_timestamp": S(RUN_TS),
        # scenarios_run is carried so the report's capability table has a real
        # depth-of-testing figure to render (issue #174). It is not a scoring
        # input — internal/scoring reads only confidence and finding severity —
        # so these numbers change what the table says and nothing it computes.
        "dimensions": L([
            M({"dimension": S("usability"), "score": N(5), "confidence": S("tested"),
               "rationale": S("No usability issues observed during replay."),
               "scenarios_run": N(2 + spread),
               "finding_fingerprints": SL([])}),
            M({"dimension": S("documentation"), "score": N(4), "confidence": S("tested"),
               "rationale": S("One minor documentation gap found."),
               "scenarios_run": N(1 + spread),
               "finding_fingerprints": SL([doc_fp])}),
            M({"dimension": S("reliability"), "score": N(3), "confidence": S("tested"),
               "rationale": S("One reliability issue found under retry."),
               "scenarios_run": N(3 + spread),
               "finding_fingerprints": SL([rel_fp])}),
        ]),
        "GSI1PK": S(f"PROJECT#{PROJECT_ID}#CAP#{key}"), "GSI1SK": S(RUN_TS),
    })

    put(finding_item(
        doc_fp, key, "documentation", "low", "documentation-gap",
        f"Documentation gap on {entry_point}",
        f"Integrators may misconfigure a call to {entry_point} due to an undocumented edge case.",
        "doc", "samples/target-api/openapi.yaml",
        f"openapi.yaml fully documents {entry_point}'s request and response shape.",
        "openapi.yaml omits an edge-case response documented only in the handler code.",
        f"replay/{short}/doc-gap.log", "Comprehension diff against openapi.yaml",
        "Document the missing edge case in openapi.yaml.", "samples/target-api/openapi.yaml",
        "openapi.yaml matches the handler's actual behavior.",
    ))
    put(finding_item(
        rel_fp, key, "reliability", "medium", "flaky-retry",
        f"Intermittent failure on {entry_point} under retry",
        f"A user retrying {entry_point} after a transient network error may see an inconsistent result.",
        "endpoint", entry_point,
        f"{entry_point} behaves identically on a retried request.",
        f"{entry_point} occasionally returns a differing result on a retried request during replay.",
        f"replay/{short}/retry.log", "Two consecutive replayed calls",
        f"Make {entry_point} idempotent under retry.", entry_point,
        "Retried requests are safe and return a consistent result.",
    ))

# --- the 11th, blocked capability ---
b_key, b_short, b_name, b_crit, b_entry, b_behavior = BLOCKED
put(capability_item(b_key, b_name, b_crit, b_entry, b_behavior))
put({
    "PK": S(f"RUN#{RUN_ID}"), "SK": S(f"CAP#{b_key}"),
    "run_id": S(RUN_ID), "project_id": S(PROJECT_ID), "capability_key": S(b_key),
    "run_timestamp": S(RUN_TS),
    "dimensions": L([
        M({"dimension": S("functional"), "confidence": S("blocked"),
           "blocked_reason": S(BLOCKED_REASON), "rationale": S(""),
           "finding_fingerprints": SL([])}),
    ]),
    "GSI1PK": S(f"PROJECT#{PROJECT_ID}#CAP#{b_key}"), "GSI1SK": S(RUN_TS),
})

for it in items:
    print(json.dumps(it))
PYEOF

total=$(wc -l <"$ITEMS_FILE" | tr -d ' ')
batch=0
start=1
while [ "$start" -le "$total" ]; do
	batch=$((batch + 1))
	{
		printf '{"%s": [' "$TABLE_NAME"
		sed -n "${start},$((start + 24))p" "$ITEMS_FILE" | paste -sd, -
		printf ']}'
	} >"$REQUEST_FILE"
	aws_ddb batch-write-item --request-items "file://$REQUEST_FILE" >/dev/null
	start=$((start + 25))
done

echo "seed-dynamo.sh: seeded tenant '$TENANT_ID', project 'demo-project' (11 capabilities, run_001 completed + run_002 cancelled, 20 findings), demo user '$DEMO_USER_EMAIL', in $((batch + 1)) batch(es)." >&2
