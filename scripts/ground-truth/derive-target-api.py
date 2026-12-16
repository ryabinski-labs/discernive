#!/usr/bin/env python3
"""Derive samples/ground-truth/target-api.json from the product's own source.

    python3 scripts/ground-truth/derive-target-api.py           # regenerate
    python3 scripts/ground-truth/derive-target-api.py --check   # verify, exit 1 on drift

Companion to derive-target-web.py, and the same promise: ADR 0033 asks that a
recall denominator be authored independently of the runs it scores, and this
script is that independence made checkable. Nothing here reads a capture. The
capability set is one entry per `mux.HandleFunc` in
samples/target-api/internal/api/server.go, in source order; the aliases come
from aliases.py's five rules over ADR 0032's published canonical verb table.

Why this file had to exist
--------------------------
target-api.json was written before ADR 0032 fixed a canonical verb table, so
its committed keys use the verbs ADR 0032 later put in the "not" column --
`get-order`, `get-customer`, `daily-report`, `add-order-item` -- and its alias
lists were near-empty (8 of 13 capabilities had none at all). A run that
follows the surface rule correctly therefore scored as a miss: the first live
post-rule capture of this archetype mapped 8 of 13 against ground truth and
resolved 0 of 5 planted defects, while having actually found four of them.
That is the failure mode docs/m0-verdict.md names -- a denominator measuring
vocabulary rather than comprehension -- reached from the opposite direction.

The canonical key therefore moves to ADR 0032's verb (`view-order`), and
aliases.py's R5 regenerates the handler-name spelling (`get-order`) that the
five already-recorded pre-rule captures use. Both generations of capture score
against the same table, and neither taught it what to accept.

Prose provenance
----------------
Only identity is derived here: capability_key and aliases. Each capability's
hand-authored prose (name, description, intended_behavior,
acceptance_criteria, criticality) is carried forward from the existing file,
joined on its entry point -- the route string, which is the one field that is
stable across this rename and is itself read from server.go. product_summary,
detected_stack, undocumented_operations and planted_defects are carried
forward the same way derive-target-web.py carries them.
"""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from aliases import derive  # noqa: E402  (path set above so this runs from anywhere)

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TARGET = os.path.join(ROOT, "samples", "ground-truth", "target-api.json")
CHECK = "--check" in sys.argv

# One entry per mux.HandleFunc in samples/target-api/internal/api/server.go, in
# source order. Columns: route, group, canonical verb-noun (ADR 0032's verb),
# the handler's own identifier (R5), and any alternative group spelling the
# source itself uses -- the route prefix is plural, every handler name is
# singular, so the singular is a source-attested group synonym, not a guess.
ROUTES = [
    ("GET /healthz",                   "health",    "check-health",      "health",         ("healthz", "system", "infra")),
    ("GET /v1/orders",                 "orders",    "list-orders",       "listOrders",     ("order",)),
    ("POST /v1/orders",                "orders",    "create-order",      "createOrder",    ("order",)),
    ("GET /v1/orders/{id}",            "orders",    "view-order",        "getOrder",       ("order",)),
    ("PATCH /v1/orders/{id}",          "orders",    "update-order",      "updateOrderStatus", ("order",)),
    ("DELETE /v1/orders/{id}",         "orders",    "delete-order",      "cancelOrder",    ("order",)),
    ("GET /v1/orders/{id}/items",      "orders",    "list-order-items",  "listOrderItems", ("order", "items")),
    ("POST /v1/orders/{id}/items",     "orders",    "create-order-item", "addOrderItem",   ("order", "items")),
    ("GET /v1/customers",              "customers", "list-customers",    "listCustomers",  ("customer",)),
    ("POST /v1/customers",             "customers", "create-customer",   "createCustomer", ("customer",)),
    ("GET /v1/customers/{id}",         "customers", "view-customer",     "getCustomer",    ("customer",)),
    ("DELETE /v1/customers/{id}",      "customers", "delete-customer",   "deleteCustomer", ("customer",)),
    ("GET /v1/reports/daily",          "reports",   "view-daily-report", "dailyReport",    ("report",)),
]

# The pre-ADR-0032 key each route was committed under, so prose, planted
# defects and undocumented operations can be re-pointed at the canonical key.
# Derived by reading the old file, not by guessing: any route whose old key is
# already canonical maps to itself, which makes this script idempotent.
old = json.load(open(TARGET))
old_by_route = {}
for c in old["capabilities"]:
    for ep in c["entry_points"]:
        old_by_route[ep] = c

caps = []
remap = {}
for route, group, verb_noun, handler, group_synonyms in ROUTES:
    prior = old_by_route.get(route)
    if prior is None:
        raise SystemExit(f"no committed capability for route {route!r} to carry prose from")
    key = f"api:{group}:{verb_noun}"
    remap[prior["capability_key"]] = key
    entry = {
        "capability_key": key,
        "aliases": derive("api", group, verb_noun, route=route,
                          group_synonyms=group_synonyms, handler=handler),
        "name": prior["name"],
        "description": prior["description"],
        "surface": "api",
        "entry_points": prior["entry_points"],
        "criticality": prior["criticality"],
        "intended_behavior": prior["intended_behavior"],
        "acceptance_criteria": prior["acceptance_criteria"],
        "confirmed": True,
        "provenance": "auto",
        "provenance_actor": "system",
        "provenance_at": prior["provenance_at"],
    }
    if prior.get("user_roles"):
        entry["user_roles"] = prior["user_roles"]
    if prior.get("doc_references"):
        entry["doc_references"] = prior["doc_references"]
    caps.append(entry)

# No recorded key may satisfy two ground-truth capabilities -- the
# double-credit defect #188 names, guarded here the same way
# derive-target-web.py guards it.
owner = {}
for c in caps:
    for k in [c["capability_key"]] + c["aliases"]:
        if k in owner and owner[k] != c["capability_key"]:
            raise SystemExit(f"COLLISION: {k!r} claimed by {owner[k]} and {c['capability_key']}")
        owner[k] = c["capability_key"]

keys = {c["capability_key"] for c in caps}


def repoint(entries, label):
    out = []
    for e in entries:
        e = dict(e)
        e["capability_key"] = remap.get(e["capability_key"], e["capability_key"])
        if e["capability_key"] not in keys:
            raise SystemExit(f"{label} names unknown capability {e['capability_key']!r}")
        out.append(e)
    return out


# finding_type aliases were the one list on this file legitimately populated
# from live runs: finding_type is free text the runner emits ad hoc, with no
# canonical form in the product to derive from, so "the spellings live runs
# have actually used for this defect" WAS the definition.
#
# #218 measured that definition against a corpus generation it predates and it
# had no predictive power there, so it is no longer what identifies a defect.
# A finding now resolves to the planted defect on the ground-truth capability
# it names, structurally, with nothing any run authored in the key. These
# spellings are kept — they are the record of how naming actually drifted, and
# ADR 0021 was written from it — but they are INERT for every capability
# carrying a single planted defect, and load-bearing only where two defects
# share one. Adding a spelling here can no longer change whether a defect
# resolves, only which of several findings on one capability is credited with
# it. See docs/adr/0056-a-defect-is-identified-by-its-capability.md.
#
# Deliberately absent: create-customer's "missing-email-validation"
# (target-api/run-5). That run found a genuinely different problem, not
# another spelling of the planted error-envelope defect, and aliasing it would
# credit the run with a defect it did not find.
OBSERVED_FINDING_TYPES = {
    "api-orders-pagination-offset":   ["list-orders-pagination-off-by-one"],
    "api-orders-idempotency-ignored": ["create-order-ignored-idempotency"],
    "api-daily-report-date-panic":    ["view-daily-report-500-on-malformed-date"],
    "api-customer-error-envelope":    ["create-customer-inconsistent-error"],
}

defects = []
for d in repoint(old["planted_defects"], "planted defect"):
    extra = OBSERVED_FINDING_TYPES.get(d["defect_key"], [])
    aliases = list(d.get("aliases", []))
    for a in extra:
        if a not in aliases:
            aliases.append(a)
    d["aliases"] = aliases
    defects.append(d)

known_defect_keys = {d["defect_key"] for d in defects}
for k in OBSERVED_FINDING_TYPES:
    if k not in known_defect_keys:
        raise SystemExit(f"observed finding_type table names unknown defect_key {k!r}")

doc = {
    "product_summary": old["product_summary"],
    "detected_stack": old["detected_stack"],
    "capabilities": caps,
    "undocumented_operations": repoint(old["undocumented_operations"], "undocumented operation"),
    "planted_defects": defects,
}
rendered = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
if CHECK:
    if open(TARGET).read() != rendered:
        raise SystemExit(
            "samples/ground-truth/target-api.json does not match this derivation.\n"
            "Either re-run this script without --check, or -- if the difference is a\n"
            "hand-edit -- record why it cannot be derived. An alias that only exists\n"
            "because a run produced it is the thing ADR 0033 forbids.")
    print("target-api.json matches the derivation")
    raise SystemExit(0)
with open(TARGET, "w") as f:
    f.write(rendered)

print(f"capabilities: {len(caps)}")
print(f"aliases: {sum(len(c['aliases']) for c in caps)} total, "
      f"{sum(len(c['aliases']) for c in caps)/len(caps):.1f} mean")
