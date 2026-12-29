"""scripts/select-backend-tests.py — the push gate runs backend tests by app (2026-10-27, user decision).

Reads the script and the test tree as files; imports nothing from the apps.
"""
import ast
import importlib.util
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("select_backend_tests", ROOT / "scripts" / "select-backend-tests.py")
sel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sel)


def pick(*changed):
    picked, full = sel.select(list(changed))
    return picked, full


def test_an_app_change_picks_its_own_tests_and_the_ones_that_name_it():
    picked, full = pick("backend/apps/tenants/views.py")
    assert full is None
    # names the app
    assert "tests/test_batch54_officers_and_halls.py" in picked
    # reaches it only by URL: no `apps.tenants` in its source, only `/api/v1/tenants/`
    assert "tests/test_hall_view.py" in picked
    assert "apps.tenants" not in (ROOT / "backend/tests/test_hall_view.py").read_text() and \
        "apps/tenants" not in (ROOT / "backend/tests/test_hall_view.py").read_text()


def test_it_does_not_run_the_whole_suite_for_one_app():
    picked, _ = pick("backend/apps/soul_push/messages.py")
    assert 0 < len(picked) < len(sel.all_test_files()) // 4
    # a prefix of another app's name is not that app; the apps that import soul_push bring their own dirs
    importers = sel.importers()["soul_push"]
    contracts = set(sel.contract_readers()) | guards()
    assert all("soul_push" in p or "soul_push" in (ROOT / "backend" / p).read_text() or
               "/api/v1/" in (ROOT / "backend" / p).read_text() or
               (p.startswith("apps/") and p.split("/")[1] in importers) or p in contracts for p in picked)


def test_a_url_prefix_owned_through_a_router_in_the_urlconf_counts():
    # /api/v1/users/ is `include(user_router.urls)`, a router over authentication's UserViewSet.
    assert "users" in sel.url_prefixes().get("authentication", set())


def test_changes_it_cannot_trace_run_everything():
    # apps/core: the hub app, imported by nearly every other (2026-11-13, user decision)
    for path in ("backend/config/settings.py", "backend/conftest.py", "conftest.py", "pytest.ini",
                 "backend/requirements.lock", "backend/manage.py", "backend/apps/core/tenant.py"):
        picked, full = pick(path)
        assert picked is None and full, path
    # ... but one of apps/core's own test files is not the hub changing
    own = next(t for t in sel.all_test_files() if t.startswith("apps/core/"))
    picked, full = pick(f"backend/{own}")
    assert full is None and own in picked


def guards():
    return sel.tree_guards(sel.all_test_files(), lambda t: (ROOT / "backend" / t).read_text(encoding="utf-8"))


def test_an_app_change_runs_the_guards_that_walk_the_whole_tree():
    # 2026-12-29: neither names an app, so a migration and an import they refuse were pushed green and only the
    # daily CI went red. mutation: drop the `tree_guards` update in select() -> red
    both = {"tests/test_function_level_imports_only_go_down.py", "tests/test_migrations_use_the_migrated_alias.py"}
    for path in ("backend/apps/judgment/deadline.py", "backend/apps/menus/migrations/0040_one_name_per_page.py"):
        picked, full = pick(path)
        assert full is None and both <= guards() <= set(picked), path
    # the gate's own test (thousands of lines of subprocesses) keeps its own trigger
    assert "tests/test_prepush_runs_the_gates_a_change_can_break.py" not in guards()


CONTRACTS = ["tests/test_committed_schema_matches_the_backend.py", "tests/test_e2e_fixtures_match_the_serializers.py",
             "tests/test_frontend_page_size.py"]


def test_a_backend_app_change_runs_the_contracts_with_the_frontend_and_the_schema():
    # 2026-11-13: none of the three names an app or calls a URL, so a new serializer field with a stale
    # schema.yml pushed green. mutation: drop the `contract_readers()` update in select() -> red
    for app in ("souls", "menus", "soul_push"):
        picked, full = pick(f"backend/apps/{app}/serializers.py")
        assert full is None and set(CONTRACTS) <= set(picked), app
    # every one is a real file on the list, so the assertion above is about this tree
    assert set(CONTRACTS) <= set(sel.contract_readers()) <= set(sel.all_test_files())
    # the gate machinery's own test quotes frontend/ paths as data; it is not a contract with the backend.
    # mutation: drop the `"scripts" not in` clause -> red
    assert "tests/test_prepush_runs_the_gates_a_change_can_break.py" not in pick("backend/apps/menus/serializers.py")[0]
    # a test-only change does not change what the backend serves. mutation: drop `not is_test_file(p)` -> red
    assert not set(CONTRACTS) & set(pick("backend/apps/menus/tests.py")[0])
    assert not set(CONTRACTS) & set(pick("backend/tests/test_hall_view.py")[0])


def test_an_app_mounted_at_the_bare_api_root_gets_its_prefixes_from_its_own_urls():
    # config/urls.py: path("api/v1/", include("apps.workflow.urls")) — no prefix there to read.
    assert "workflows" in sel.url_prefixes()["workflow"]
    picked, _ = pick("backend/apps/workflow/views.py")
    for t in ("tests/test_datascope_b3b.py", "tests/test_dispatch_residence.py", "tests/test_rebirth_cooldown_shortening.py",
              "tests/test_soul_auth_boundary.py", "tests/test_soul_push_delivery.py"):
        src = (ROOT / "backend" / t).read_text()
        # reached only by URL. mutation: drop the bare-root loop in url_prefixes() -> red
        assert "/api/v1/workflows/" in src and "apps.workflow" not in src and "apps/workflow" not in src, t
        assert t in picked, t


def test_a_changed_test_and_a_changed_test_helper_select_their_readers():
    picked, _ = pick("backend/tests/test_hall_view.py")
    # nothing imports it; the other file walks backend/tests/ (`tree_guards`)
    assert picked == ["tests/test_force_authenticate_only_shrinks.py", "tests/test_hall_view.py"]
    # a test module other tests import helpers from. mutation: drop the importer rule for test files -> red
    picked, _ = pick("backend/tests/test_judgment_claim.py")
    importers = [t for t in sel.all_test_files() if "from tests.test_judgment_claim import" in (ROOT / "backend" / t).read_text()]
    assert len(importers) >= 2
    # a prefix of another module's name is not that module
    assert set(picked) == set(importers) | {"tests/test_judgment_claim.py", "tests/test_force_authenticate_only_shrinks.py"}
    picked, _ = pick("backend/tests/tenancy_unscoped_sites.py")
    assert "tests/test_unscoped_query_sites_are_declared.py" in picked


def test_a_gate_script_change_runs_the_tests_that_read_it():
    picked, _ = pick("scripts/run-gates.sh")
    assert "tests/test_prepush_runs_the_gates_a_change_can_break.py" in picked
    picked, _ = pick("scripts/select-backend-tests.py")
    assert "tests/test_backend_test_selection.py" in picked


def test_nothing_backend_side_selects_nothing():
    assert pick("frontend/app/page.tsx") == ([], None)


# One layer of reverse dependency (2026-11-10). The real chain used below, read from the tree:
# apps/core imports apps.scheduler; apps/menus imports apps.core but not apps.scheduler.
def test_a_change_selects_the_own_tests_of_the_apps_that_import_it(monkeypatch):
    graph = sel.importers()
    assert "core" in graph["scheduler"] and "menus" not in graph["scheduler"]
    core_own = [t for t in sel.all_test_files() if t.startswith("apps/core/")]
    assert core_own
    with_layer, _ = pick("backend/apps/scheduler/tasks.py")
    # mutation: drop the `picked.update(... importing)` line -> red
    assert set(core_own) <= set(with_layer)
    monkeypatch.setattr(sel, "importers", lambda: {})
    without, _ = pick("backend/apps/scheduler/tasks.py")
    # the layer, not the old three rules, is what picked them. mutation: build the graph inline in
    # select() instead of through importers() (so this switch-off misses it) -> red
    assert not set(core_own) & set(without)


def test_the_reverse_layer_stops_after_one_app():
    graph = sel.importers()
    assert "menus" in graph["core"]
    picked, _ = pick("backend/apps/scheduler/tasks.py")
    # mutation: expand `importing` to a fixed point (transitive closure) -> apps/menus/tests.py comes in -> red
    assert "apps/menus/tests.py" not in picked
    # mutation: give importers all three rules instead of their directory -> hundreds of files -> red
    assert len(picked) < len(sel.all_test_files()) // 4


def test_the_import_graph_is_read_with_ast(tmp_path, monkeypatch):
    for app, body in {
        "a": "",
        "b": "def f():\n    from apps.a.models import X\n",   # lazy import inside a function
        "c": "from apps import a\n",                         # the app named in the alias
        "d": "import apps.a.services as s\n",
        "e": "# from apps.a import x\nS = 'import apps.a'\n",  # comment and string: no edge
        "f": "",
    }.items():
        (tmp_path / "apps" / app).mkdir(parents=True)
        (tmp_path / "apps" / app / "m.py").write_text(body)
    (tmp_path / "apps" / "f" / "test_x.py").write_text("from apps.a import models\n")  # test file: no edge
    (tmp_path / "apps" / "f" / "migrations").mkdir()
    (tmp_path / "apps" / "f" / "migrations" / "0001_x.py").write_text("from apps.a import x\n")  # migration: no edge
    monkeypatch.setattr(sel, "BACKEND", str(tmp_path))
    # mutations, each -> red: a regex over the source (e gains an edge); stop skipping test files or
    # migrations (f gains one); drop the `module == "apps"` alias branch (c loses its edge)
    assert sel.importers() == {"a": {"b", "c", "d"}}


def test_the_gates_text_rule_finds_every_file_with_sharded_tests():
    """run-gates.sh greps the selection for the files that hold `sharded` tests (SHARDED_MARK). Every way a file here
    marks one must match, or that file's shard tests silently never run at the gate. Mutation: drop `@…sharded` from
    the pattern -> red."""
    script = (ROOT / "scripts/run-gates.sh").read_text()
    pattern = re.search(r"^SHARDED_MARK='(.*)'$", script, re.MULTILINE).group(1)
    files = [f"backend/{t}" for t in sel.all_test_files()]
    hit = set(subprocess.run(["grep", "-lE", pattern, *files], cwd=ROOT, capture_output=True, text=True).stdout.split())

    def marks(path):
        """`sharded` used as a decorator, in a pytestmark, or called, anywhere in the file."""
        tree = ast.parse((ROOT / path).read_text())
        name = lambda n: getattr(n, "id", getattr(n, "attr", None))  # noqa: E731
        for node in ast.walk(tree):
            if any(name(d) == "sharded" for d in getattr(node, "decorator_list", ())):
                return True
            if isinstance(node, ast.Assign) and any(name(t) == "pytestmark" for t in node.targets) \
                    and any(name(n) == "sharded" for n in ast.walk(node.value)):
                return True
        return False

    want = {f for f in files if marks(f)}
    assert len(want) > 20
    assert want <= hit, sorted(want - hit)
