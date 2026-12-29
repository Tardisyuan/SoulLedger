#!/usr/bin/env python3
"""Tests that still spell a text this commit changes (2026-12-30).

A changed sentence turned the browser and demo suites red twenty minutes later, and each time a commit only for the
tests followed. This takes the zh-Hans / en texts the commit changes and lists the test lines that spell a piece of an
old one which the packs no longer have. It never fails a commit: a hit may be meant.

    scripts/stale-copy.py              # staged against HEAD (the pre-commit hook)
    scripts/stale-copy.py <old> <new>  # between two commits
"""
import json
import re
import subprocess
import sys

PACKS = ("packages/core/messages/zh-Hans.json", "packages/core/messages/en.json")
TESTS = ("frontend/e2e", "frontend/src/__tests__", "packages/core/src", "mobile/src/__tests__", "mobile-officer/src/__tests__")
SHOW = 30
# What a test line spells: a run of Chinese, or the inside of an English string that starts with a capital.
SPELLED = re.compile(r"[一-龥][一-龥，。、；：…]+|(?<=[\"'`/])[A-Z][A-Za-z][^\"'`/|{}$]{3,}")
COMMENT = re.compile(r"\s*(//|/?\*|\{/\*)")


def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, check=False).stdout


def texts(raw):
    """{path of keys: text} of a pack."""
    out, todo = {}, [("", json.loads(raw or "{}"))]
    while todo:
        path, node = todo.pop()
        if isinstance(node, dict):
            todo += [(f"{path}.{k}", v) for k, v in node.items()]
        elif isinstance(node, list):
            todo += [(f"{path}.{i}", v) for i, v in enumerate(node)]
        elif isinstance(node, str):
            out[path] = node
    return out


def stale_in(lines, old, new):
    """For each line, the pieces it spells that only the changed texts had: nowhere in <new>, or a whole label that went.
    A label another key still has is not reported (「创建」 on one button of many), so this misses some."""
    changed = [t for k, t in old.items() if new.get(k) != t]
    whole, gone, kept = set(changed) - set(new.values()), "\n".join(changed), "\n".join(new.values())
    return [[] if COMMENT.match(line) else [p for p in SPELLED.findall(line) if p in whole or (p in gone and p not in kept)]
            for line in lines]


def main(argv):
    before, after = argv if argv else ("HEAD", "")
    old, new = {}, {}
    for pack in PACKS:
        old |= {pack + k: t for k, t in texts(git("show", f"{before}:{pack}")).items()}
        new |= {pack + k: t for k, t in texts(git("show", f"{after}:{pack}")).items()}
    if old == new:
        return
    where = [after] if after else ["--cached"]
    lines = git("grep", "-nE", "[^ -~]|[\"'`/][A-Z][a-z]", *where, "--", *TESTS).splitlines()
    found = [re.match(r"(.*?):(\d+):(.*)", line.removeprefix(f"{after}:")).groups() for line in lines]
    hits = [f"  {path}:{number}  {' / '.join(dict.fromkeys(pieces))}"
            for (path, number, _), pieces in zip(found, stale_in([body for *_, body in found], old, new)) if pieces]
    if hits:
        print(f"stale-copy: {len(hits)} test lines still spell a text this commit changes (not blocking):")
        print("\n".join(hits[:SHOW]))
        if len(hits) > SHOW:
            print(f"  … {len(hits) - SHOW} more")


if __name__ == "__main__":
    main(sys.argv[1:])
