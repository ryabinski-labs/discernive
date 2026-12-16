#!/usr/bin/env python3
"""Derive samples/ground-truth/target-cli.json from the product's own source.

    python3 scripts/ground-truth/derive-target-cli.py           # regenerate
    python3 scripts/ground-truth/derive-target-cli.py --check   # verify, exit 1 on drift

Third and last of the derivations ADR 0033 asks for, after derive-target-web.py
and derive-target-api.py, and the same promise: nothing here reads a capture.
The capability set is one entry per `case` in samples/target-cli/internal/cli/
cli.go's dispatch switch, in source order; the verbs come from ADR 0032's
canonical table; the product's own words for those verbs come from the same
file's `rootHelp` command table.

Why this file had to exist
--------------------------
target-cli.json carried 4 aliases across 11 capabilities, 7 of them with none
at all -- the thinnest table of the three archetypes, and thin in a way that
aliases.py's rules alone could not fix. R2 expands a *canonical* verb into ADR
0032's "not" column, and almost none of this product's committed keys used
one: `add-task`, `show-task`, `remove-task`, `print-stats` are all already in
the "not" column, so R2 fired on two capabilities out of eleven and the table
stayed empty.

The canonical key therefore moves to ADR 0032's verb, which for this product
its own help text mostly already agrees with -- `remove` is documented as
"Delete a task (alias: rm)", making `delete-task` both the canonical verb and
the product's word. Where the two genuinely differ, R7 carries the product's
word as an alias: `stats` is documented as "Print summary counts", so
`print-stats` (the committed key, and what two recorded captures use) is
generated from rootHelp rather than hand-added, alongside R2's `show-stats`
(what three other captures use). Neither spelling was copied from a capture;
both fall out of the source.

Where ADR 0032 has no verb
--------------------------
`complete` ("Mark a task done") and `export` ("Export all tasks as CSV") are
not reads, writes, creates or deletes -- they are this product's own domain
verbs, and ADR 0032's table has nothing to say about them. Those two keep
their committed verb as canonical rather than have one invented for them, and
get R3/R4/R6 coverage only. An honest gap is better than a canonical form
this repository cannot point at a rule for.

Prose provenance
----------------
As in derive-target-api.py: only capability_key and aliases are derived. Each
capability's hand-authored prose is carried forward from the existing file,
joined on its entry points -- the `tasks-cli <command>` invocation strings,
which are read from the same dispatch switch and are stable across the rename.
"""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from aliases import derive  # noqa: E402  (path set above so this runs from anywhere)

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TARGET = os.path.join(ROOT, "samples", "ground-truth", "target-cli.json")
CHECK = "--check" in sys.argv

# One entry per `case` in samples/target-cli/internal/cli/cli.go's dispatch
# switch, in source order. Columns: the entry point that joins this row to its
# committed prose, the group segment (the command name, which is the CLI's
# interface), the canonical verb-noun, the handler (R5), the verb rootHelp
# itself uses where it differs from the canonical one (R7), and any group
# spelling the source attests -- `rm` is documented as remove's alias, and the
# help text names "the task store" and "tasks" as what these commands act on.
COMMANDS = [
    ("tasks-cli init",     "init",     "create-store",   "runInit",     ("init", "initialize"), ("store", "task-store")),
    ("tasks-cli add",      "add",      "create-task",    "runAdd",      (),                     ("tasks", "task")),
    ("tasks-cli list",     "list",     "list-tasks",     "runList",     (),                     ("tasks", "task")),
    ("tasks-cli show",     "show",     "view-task",      "runShow",     (),                     ("tasks", "task")),
    ("tasks-cli update",   "update",   "update-task",    "runUpdate",   (),                     ("tasks", "task")),
    ("tasks-cli complete", "complete", "complete-task",  "runComplete", ("mark-done",),         ("tasks", "task")),
    ("tasks-cli remove",   "remove",   "delete-task",    "runRemove",   (),                     ("rm", "tasks", "task")),
    ("tasks-cli export",   "export",   "export-tasks",   "runExport",   (),                     ("tasks", "task")),
    ("tasks-cli stats",    "stats",    "view-stats",     "runStats",    ("print",),             ("tasks", "task")),
    ("tasks-cli version",  "version",  "view-version",   "runVersion",  ("print",),             ()),
    ("tasks-cli purge",    "purge",    "delete-store",   "runPurge",    ("purge",),             ("store", "task-store")),
]

old = json.load(open(TARGET))
old_by_entry = {}
for c in old["capabilities"]:
    for ep in c["entry_points"]:
        old_by_entry[ep] = c

caps = []
remap = {}
for entry_point, group, verb_noun, handler, source_verbs, group_synonyms in COMMANDS:
    prior = old_by_entry.get(entry_point)
    if prior is None:
        raise SystemExit(f"no committed capability for {entry_point!r} to carry prose from")
    key = f"cli:{group}:{verb_noun}"
    remap[prior["capability_key"]] = key
    entry = {
        "capability_key": key,
        # `run` is cli.go's dispatch-boilerplate prefix, not part of the
        # capability's name -- every branch is `runX`. Stripping it is what
        # makes R5 read the handler the way derive-target-api.py's already
        # unprefixed `listOrders` reads: without it R5 yields `run-add`, R6
        # then elides the group token, and every command collapses onto the
        # single alias `run`. The collision guard below catches that, which is
        # exactly what it is for -- but the fix belongs here, at the source.
        "aliases": derive("cli", group, verb_noun, handler=handler.removeprefix("run"),
                          source_verbs=source_verbs, group_synonyms=group_synonyms),
        "name": prior["name"],
        "description": prior["description"],
        "surface": prior["surface"],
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


doc = {
    "product_summary": old["product_summary"],
    "detected_stack": old["detected_stack"],
    "capabilities": caps,
    "undocumented_operations": repoint(old["undocumented_operations"], "undocumented operation"),
    # finding_type aliases are carried forward untouched, and the post-rule
    # captures' spellings are still deliberately NOT added -- adding them is
    # the move that makes this table describe the runs it scores.
    #
    # #218 has since landed, so what these aliases DO has changed. The five
    # pre-rule runs this table was built from resolved 4 of the 5 planted
    # defects every time; the five post-rule runs recorded afterwards resolved
    # 1/2/0/1/0 through the same table. That collapse was the evidence, and the
    # answer was to stop resolving on free text: a finding now resolves to the
    # planted defect on the ground-truth capability it names. This archetype
    # has no capability carrying two planted defects, so every alias below is
    # now inert -- strip them all and target-cli's resolved counts do not move
    # (TestAliasesCreateResolutionsOnlyWhereACapabilityIsAmbiguous). They are
    # kept as the record of how naming drifted, not as a measurement input.
    # See docs/adr/0056-a-defect-is-identified-by-its-capability.md.
    "planted_defects": repoint(old["planted_defects"], "planted defect"),
}
rendered = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
if CHECK:
    if open(TARGET).read() != rendered:
        raise SystemExit(
            "samples/ground-truth/target-cli.json does not match this derivation.\n"
            "Either re-run this script without --check, or -- if the difference is a\n"
            "hand-edit -- record why it cannot be derived. An alias that only exists\n"
            "because a run produced it is the thing ADR 0033 forbids.")
    print("target-cli.json matches the derivation")
    raise SystemExit(0)
with open(TARGET, "w") as f:
    f.write(rendered)

print(f"capabilities: {len(caps)}")
print(f"aliases: {sum(len(c['aliases']) for c in caps)} total, "
      f"{sum(len(c['aliases']) for c in caps)/len(caps):.1f} mean")
