"""Function-level `apps.*` imports may only go down (2026-12-26, backend review).

The review counted about 1,800 `from apps… import` / `import apps…` statements inside functions against
about 1,200 at module level. Judged one at a time, only a few dozen of the function-level ones would make
an import cycle if hoisted; the rest are habit, and they hide a module's real dependencies from anyone
reading its header. So the ones that exist today are counted per file in
`function_level_imports_baseline.json`, and the counts only shrink (the shape of
`test_core_domains_do_not_reach_into_chat_and_social.py`):

  - one more in a listed file, or any in a new file, fails and says where;
  - a count that is higher than the code also fails until it is lowered — a baseline allowed to sit above
    the code would let the next one in silently.

An import that has to stay inside a function says why on its own line, with a comment whose first word is
one of the reasons below followed by a colon — trailing the import (on its first line when it is
parenthesised), or on the comment line directly above it. Such an import is not counted:

  - `# cycle: …`    hoisting it creates an import cycle (name the module that imports this one back);
  - `# registry: …` it needs the app registry or a model at a time when this module is imported before
                    the apps are ready (a models module, an AppConfig, settings);
  - `# lazy: …`     it is deliberately kept off the import path (a heavy or optional dependency, a
                    module that must be patched or reloaded per call).

Read with `ast`; a lambda counts as a function. Tests and migrations are not read.
"""
import ast
import json
import re
from collections import Counter
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
BASELINE_FILE = Path(__file__).with_name("function_level_imports_baseline.json")
REASON = re.compile(r"#\s*(cycle|registry|lazy):\s*\S")
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)


def _is_apps_import(node) -> bool:
    if isinstance(node, ast.Import):
        return any(a.name == "apps" or a.name.startswith("apps.") for a in node.names)
    return isinstance(node, ast.ImportFrom) and node.level == 0 and bool(node.module) \
        and (node.module == "apps" or node.module.startswith("apps."))


def _has_reason(lines: list[str], lineno: int) -> bool:
    own = lines[lineno - 1]
    above = lines[lineno - 2].strip() if lineno >= 2 else ""
    return bool(REASON.search(own)) or (above.startswith("#") and bool(REASON.match(above)))


def count_unmarked(source: str) -> int:
    lines = source.splitlines()
    found = 0

    def visit(node, inside: bool):
        nonlocal found
        for child in ast.iter_child_nodes(node):
            if inside and _is_apps_import(child) and not _has_reason(lines, child.lineno):
                found += 1
            visit(child, inside or isinstance(child, FUNCTIONS))

    visit(ast.parse(source), False)
    return found


def _counts() -> Counter:
    found = Counter()
    for path in sorted((BACKEND / "apps").rglob("*.py")):
        rel = path.relative_to(BACKEND)
        if {"migrations", "tests"} & set(rel.parts) or path.name.startswith("test_") \
                or path.name in ("tests.py", "conftest.py"):
            continue
        n = count_unmarked(path.read_text(encoding="utf-8"))
        if n:
            found[rel.as_posix()] = n
    return found


def _baseline() -> dict:
    return json.loads(BASELINE_FILE.read_text(encoding="utf-8"))


def test_no_file_gains_a_function_level_import():
    baseline = _baseline()
    grown = {k: f"{baseline.get(k, 0)} -> {n}" for k, n in _counts().items() if n > baseline.get(k, 0)}
    assert not grown, (
        "function-level `apps.*` imports grew. Import at module level; if that makes a cycle or needs the app "
        f"registry, mark the import with `# cycle: …` / `# registry: …` / `# lazy: …` (see the docstring): {grown}")


def test_the_baseline_is_not_stale():
    found = _counts()
    stale = {k: f"{n} -> {found.get(k, 0)}" for k, n in _baseline().items() if found.get(k, 0) < n}
    assert not stale, f"these files have fewer function-level imports now — lower the baseline (good): {stale}"


def test_the_counter_sees_nested_imports_and_honours_the_reason():
    source = (
        "from apps.a import x\n"
        "def f():\n"
        "    from apps.b import y\n"
        "    import apps.c\n"
        "    from apps.d import z  # cycle: apps.d imports this module\n"
        "    # registry: models are not ready when this module loads\n"
        "    from apps.e import w\n"
        "    from django.db import models\n"
        "    def g():\n"
        "        from apps import h  # a plain comment is not a reason\n"
        "class C:\n"
        "    from apps.k import k\n"
        "    def m(self):\n"
        "        return lambda: __import__('x')\n"
    )
    assert count_unmarked(source) == 3
