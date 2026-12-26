"""apps.core does not grow new imports of the business apps (2026-12-27).

apps.core is the layer every app imports: mixins, permissions, problems, the sharding vocabulary. Each
import it makes of a business app (apps.perm, apps.tenants, apps.souls, ...) is a dependency pointing
the wrong way, and a cycle waiting for an import at module level. The ones that exist today are listed
here, and the list only shrinks, the same way as
tests/test_core_domains_do_not_reach_into_chat_and_social.py (whose `ast` reader this reuses, so an
import inside a function counts: 48 of the 52 measured are function-local).

  - a new one (a new file, a new module, or one more import in a listed file) fails, and says where;
  - one that disappeared also fails, until it is taken off the list.

Test files under apps/core are not runtime code and are not read.
"""
import ast
from collections import Counter

from tests.test_core_domains_do_not_reach_into_chat_and_social import _imported_modules, _runtime_files

# "<file under backend/> -> <module>": how many import statements. Measured 2026-12-27: 52 in 41 keys;
# module-level only field_permissions.py:19, health.py:13, retention.py:23 and ws_routing.py:9.
BASELINE = {
    "apps/core/exports.py -> apps.audit.models": 1,
    "apps/core/exports.py -> apps.audit.signals": 1,
    "apps/core/exports.py -> apps.authentication.impersonation": 1,
    "apps/core/field_permissions.py -> apps.perm.checker": 1,
    "apps/core/field_permissions.py -> apps.perm.models": 1,
    "apps/core/health.py -> apps.scheduler.services": 1,
    "apps/core/health.py -> apps.soul_accounts.authentication": 1,
    "apps/core/metrics.py -> apps.events.models": 1,
    "apps/core/metrics.py -> apps.scheduler.models": 1,
    "apps/core/metrics.py -> apps.scheduler.services": 1,
    "apps/core/metrics.py -> apps.soul_push.models": 1,
    "apps/core/permissions.py -> apps.perm.checker": 2,
    "apps/core/problems.py -> apps.tenants.shard_saga": 1,
    "apps/core/retention.py -> apps.audit.retention": 1,
    "apps/core/retention.py -> apps.authentication.models": 1,
    "apps/core/retention.py -> apps.events.models": 1,
    "apps/core/retention.py -> apps.notifications.models": 1,
    "apps/core/retention.py -> apps.officer_app.models": 1,
    "apps/core/retention.py -> apps.social.models": 1,
    "apps/core/retention.py -> apps.soul_accounts.models": 1,
    "apps/core/retention.py -> apps.soul_assist.models": 1,
    "apps/core/retention.py -> apps.soul_push.models": 1,
    "apps/core/shard_reads.py -> apps.soul_accounts.authentication": 2,
    "apps/core/shard_reads.py -> apps.soul_accounts.models": 1,
    "apps/core/shard_reads.py -> apps.souls.models": 4,
    "apps/core/shard_reads.py -> apps.tenants": 2,
    "apps/core/shard_reads.py -> apps.tenants.managers": 3,
    "apps/core/shard_reads.py -> apps.tenants.models": 2,
    "apps/core/shard_reads.py -> apps.tenants.shard_saga": 1,
    "apps/core/shard_sync.py -> apps.tenants.tasks": 1,
    "apps/core/tenant.py -> apps.souls.models": 2,
    "apps/core/tenant.py -> apps.tenants.models": 2,
    "apps/core/tenant_fields.py -> apps.perm": 1,
    "apps/core/viewsets.py -> apps.perm.filters": 1,
    "apps/core/ws_auth.py -> apps.authentication.models": 1,
    "apps/core/ws_auth.py -> apps.soul_accounts.authentication": 1,
    "apps/core/ws_permissions.py -> apps.authentication.models": 1,
    "apps/core/ws_permissions.py -> apps.perm.services": 1,
    "apps/core/ws_routing.py -> apps.notifications.consumers": 1,
    "apps/core/ws_tenant.py -> apps.tenants.managers": 1,
    "apps/core/ws_tenant.py -> apps.tenants.models": 1,
}


def _business_imports() -> Counter:
    found = Counter()
    for rel, path in _runtime_files("core"):
        for module in _imported_modules(ast.parse(path.read_text(encoding="utf-8"))):
            if module.startswith("apps.") and module != "apps.core" and not module.startswith("apps.core."):
                found[f"{rel.as_posix()} -> {module}"] += 1
    return found


def test_core_imports_business_apps_only_where_it_already_did():
    found = _business_imports()
    new = {k: n - BASELINE.get(k, 0) for k, n in found.items() if n > BASELINE.get(k, 0)}
    assert not new, (
        "apps.core gained imports of business apps — core is imported by every app, so it should not import "
        f"them back. Move the code into the app, or have the app register with core instead: {new}")


def test_the_baseline_is_not_stale():
    found = _business_imports()
    gone = {k: n - found.get(k, 0) for k, n in BASELINE.items() if found.get(k, 0) < n}
    assert not gone, f"these imports are gone — take them off BASELINE (good): {gone}"


def test_the_scan_reads_apps_core():
    """Not vacuous: the walk finds core's runtime files and skips its test files."""
    files = {rel.as_posix() for rel, _ in _runtime_files("core")}
    assert {"apps/core/field_permissions.py", "apps/core/ws_routing.py"} <= files
    assert not any(f.split("/")[-1].startswith("test_") for f in files)
