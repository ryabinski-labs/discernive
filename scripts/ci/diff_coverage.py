#!/usr/bin/env python3
"""Fails CI if the lines changed in a pull request are under-covered.

Usage:
    diff_coverage.py --base origin/main --floor 80 \
        backend/coverage.out:go \
        runner/coverage/lcov.info:lcov:runner \
        frontend/coverage/lcov.info:lcov:frontend

Each positional arg is COVERAGE_FILE:FORMAT[:PREFIX] where FORMAT is `go`
(a `go test -coverprofile` profile, module-path-relative) or `lcov`
(vitest's `lcov` reporter, project-relative) and PREFIX is the repo-root
prefix to prepend to that report's file paths (e.g. `runner`, `frontend`)
so they match `git diff` paths.

Only lines vitest/go actually instrumented (i.e. that appear in a coverage
report) are counted as "coverable" — this matches how diff-coverage tools
generally work: a changed comment or blank line was never going to have a
hit count either way.
"""
import argparse
import re
import subprocess
import sys
from collections import defaultdict

GO_MODULE_PREFIX = "github.com/ryabinski-labs/discernive/backend"


def parse_go_profile(path):
    """Returns {relative_file_path: {line_number: hit_count}}."""
    coverage = defaultdict(dict)
    with open(path) as f:
        next(f, None)  # mode: ...
        for line in f:
            line = line.strip()
            if not line:
                continue
            # file:startline.startcol,endline.endcol numstmt count
            m = re.match(r"^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$", line)
            if not m:
                continue
            file_ref, start, end, count = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4))
            rel = file_ref
            if rel.startswith(GO_MODULE_PREFIX + "/"):
                rel = "backend/" + rel[len(GO_MODULE_PREFIX) + 1 :]
            for ln in range(start, end + 1):
                # A later, more specific block can override; keep max hit count seen.
                coverage[rel][ln] = max(coverage[rel].get(ln, 0), count)
    return coverage


def parse_lcov(path, prefix):
    """Returns {relative_file_path: {line_number: hit_count}}."""
    coverage = defaultdict(dict)
    current = None
    with open(path) as f:
        for line in f:
            line = line.rstrip("\n")
            if line.startswith("SF:"):
                sf = line[3:]
                current = f"{prefix}/{sf}" if prefix else sf
            elif line.startswith("DA:") and current is not None:
                parts = line[3:].split(",")
                ln, count = int(parts[0]), int(parts[1])
                coverage[current][ln] = max(coverage[current].get(ln, 0), count)
            elif line == "end_of_record":
                current = None
    return coverage


def load_reports(specs):
    merged = defaultdict(dict)
    for spec in specs:
        parts = spec.split(":")
        path, fmt = parts[0], parts[1]
        prefix = parts[2] if len(parts) > 2 else ""
        if fmt == "go":
            report = parse_go_profile(path)
        elif fmt == "lcov":
            report = parse_lcov(path, prefix)
        else:
            raise SystemExit(f"unknown coverage format: {fmt}")
        for f, lines in report.items():
            merged[f].update(lines)
    return merged


def changed_lines(base):
    """Returns {relative_file_path: set(line_numbers added/modified in HEAD)}."""
    out = subprocess.run(
        ["git", "diff", "--unified=0", f"{base}...HEAD"],
        capture_output=True, text=True, check=True,
    ).stdout

    changed = defaultdict(set)
    current_file = None
    for line in out.splitlines():
        if line.startswith("+++ "):
            path = line[4:]
            current_file = None if path == "/dev/null" else path[2:]  # strip "b/"
        elif line.startswith("@@") and current_file is not None:
            m = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", line)
            if not m:
                continue
            start = int(m.group(1))
            count = int(m.group(2)) if m.group(2) is not None else 1
            for ln in range(start, start + count):
                changed[current_file].add(ln)
    return changed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--floor", type=float, required=True)
    parser.add_argument("reports", nargs="+")
    args = parser.parse_args()

    coverage = load_reports(args.reports)
    changed = changed_lines(args.base)

    covered = 0
    total = 0
    uncovered_examples = []
    for f, lines in changed.items():
        if f not in coverage:
            continue  # not an instrumented source file (docs, config, etc.)
        for ln in lines:
            if ln not in coverage[f]:
                continue  # not a coverable statement line (comment/blank/brace)
            total += 1
            if coverage[f][ln] > 0:
                covered += 1
            else:
                uncovered_examples.append(f"{f}:{ln}")

    if total == 0:
        print("PR diff coverage: no instrumented lines changed — nothing to gate.")
        return 0

    pct = 100.0 * covered / total
    print(f"PR diff coverage: {covered}/{total} changed, coverable lines hit ({pct:.2f}%, floor {args.floor}%)")
    if uncovered_examples:
        print("Uncovered changed lines (first 20):")
        for ex in uncovered_examples[:20]:
            print(f"  {ex}")

    if pct < args.floor:
        print(f"FAIL: PR diff coverage {pct:.2f}% is under the {args.floor}% floor.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
