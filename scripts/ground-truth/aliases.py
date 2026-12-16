"""Alias derivation for samples/ground-truth/target-web.json.

Aliases are generated from the product's own route table and ADR 0032's
canonical verb table. No run output is consulted -- that is the whole point:
docs/m0-verdict.md records that the previous alias lists were populated from
the runs being scored, which made NFR-15 a measurement of itself.

Four rules, applied uniformly to every entry:

  R1  route-descriptor form   <surface>:<METHOD PATH>:<verb-noun>
                              (the shape ADR 0032's prompt warns against, so
                              it is the predictable way a run goes wrong)
  R2  non-canonical verbs     every synonym in the "not" column of ADR 0032's
                              canonical verb table, substituted for the
                              canonical verb
  R3  group synonyms          alternative names the SOURCE itself uses for the
                              group segment (route prefix vs handler name)
  R4  token permutation       the same hyphen-separated tokens, verb last
                              instead of verb first
"""
import re

# ADR 0032's canonical verb table: canonical verb -> the "not" column.
NOT_COLUMN = {
    "create":                 ["add", "new", "submit", "post"],
    "view":                   ["get", "read", "show", "fetch", "detail"],
    "list":                   ["index", "browse", "get-all"],
    "search":                 ["filter", "query", "find"],
    "update":                 ["edit", "modify", "change", "patch"],
    "delete":                 ["remove", "destroy", "archive"],
}

# Whole-key verbs (no noun to substitute into).
WHOLE_VERB_NOT = {
    "log-in":                 ["login", "sign-in", "login-user", "authenticate"],
    "log-out":                ["logout", "sign-out", "logout-user"],
    "sign-up":                ["signup", "register", "register-user", "create-account"],
    "request-password-reset": ["request-reset", "forgot-password"],
    "reset-password":         ["confirm-password-reset", "change-password"],
    "check-health":           ["health-check", "check-status", "healthz"],
}


def _kebab(identifier):
    """R5: a Go/JS handler identifier as a hyphen-separated verb-noun."""
    return re.sub(r"(?<!^)(?=[A-Z])", "-", identifier).lower()


def _permute(verb_noun):
    """R4: same tokens, verb last instead of verb first."""
    parts = verb_noun.split("-")
    if len(parts) < 2:
        return []
    return ["-".join(parts[1:] + parts[:1])]


def _elide_group(verb_noun, group):
    """R6: drop a leading noun token that merely repeats the group segment."""
    head, _, tail = verb_noun.partition("-")
    if not tail:
        return []
    singular = group[:-1] if group.endswith("s") else group
    # An ordered, de-duplicated token list rather than a set: set iteration
    # order over strings depends on PYTHONHASHSEED, so a set here would make
    # the generated alias order vary between processes and `--check` fail at
    # random in CI. No shape in this corpus currently has both tokens produce
    # a form, so nothing about today's output depends on the fix -- which is
    # exactly why it would have been a latent flake rather than a visible bug.
    out = []
    tokens = [group] if singular == group else [group, singular]
    for token in tokens:
        if tail == token:
            # Eliding everything but the verb would leave a bare operation
            # kind -- `list`, `view`, `show` -- which names no capability and,
            # once R3 crosses it with a group synonym two commands share,
            # genuinely belongs to both. target-cli's `show` command and its
            # `stats` command both reach `cli:tasks:show` this way. Nothing is
            # lost by declining: every spelling this rule exists to recover
            # (`list-items`, `view-daily`, `update-status`) still keeps a noun.
            continue
        elif tail.startswith(token + "-"):
            out.append(f"{head}-{tail[len(token) + 1:]}")
        elif tail.endswith("-" + token):
            out.append(f"{head}-{tail[:-(len(token) + 1)]}")
    return out


def derive(surface, group, verb_noun, route=None, group_synonyms=(), handler=None,
           source_verbs=()):
    out = []

    # R1 -- route-descriptor form.
    if route:
        out.append(f"{surface}:{route}:{verb_noun}")

    variants = [verb_noun]

    # R2 -- non-canonical verbs.
    if verb_noun in WHOLE_VERB_NOT:
        variants += WHOLE_VERB_NOT[verb_noun]
    else:
        head, _, tail = verb_noun.partition("-")
        for synonym in NOT_COLUMN.get(head, []):
            variants.append(f"{synonym}-{tail}" if tail else synonym)

    # R7 -- the product's own verb for this capability, substituted for the
    # canonical one over the same noun.
    _, _, noun = verb_noun.partition("-")
    for verb in source_verbs:
        form = f"{verb}-{noun}" if noun else verb
        if form not in variants:
            variants.append(form)

    # R5 -- the source's own handler name for this route.
    if handler:
        kebab = _kebab(handler)
        # Same reason as R6 above: a single-token handler (`health`, `show`)
        # is a bare verb, not a capability name. R2's explicit synonym lists
        # may still contribute one -- `healthz` is a real whole-key spelling --
        # because those are enumerated per capability rather than generated.
        if "-" not in kebab:
            kebab = None
        if kebab and kebab not in variants:
            variants.append(kebab)

    # R6 -- group-elided noun, over every variant so far.
    for v in list(variants):
        for elided in _elide_group(v, group):
            if elided not in variants:
                variants.append(elided)

    # R4 -- token permutation, over every R2 variant.
    for v in list(variants):
        variants += _permute(v)

    # R3 -- group synonyms, crossed with every verb variant.
    groups = [group] + list(group_synonyms)
    for g in groups:
        for v in variants:
            out.append(f"{surface}:{g}:{v}")

    # Drop the canonical key itself; de-duplicate, preserving order.
    canonical = f"{surface}:{group}:{verb_noun}"
    seen, result = {canonical}, []
    for a in out:
        if a not in seen:
            seen.add(a)
            result.append(a)
    return result
