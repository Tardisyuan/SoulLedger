"""
Pytest configuration + fixtures for SoulLedger API tests.
"""
import os

import pytest
from rest_framework.test import APIClient

# Ensure DJANGO_SETTINGS_MODULE is set
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")


@pytest.fixture(autouse=True)
def _clear_tenant_context():
    """Reset TenantManager context variable before and after every test.

    Prevents contextvar leakage between tests that causes stale tenant
    filters on class-level querysets.  See docs/tenant-contextvar-investigation.md
    (on the archive/docs branch since 2026-11-21).
    """
    from apps.tenants.managers import clear_current_tenant
    clear_current_tenant()
    yield
    clear_current_tenant()


#: The mail tasks a request enqueues (perf-audit A4, 2026-10-30). There is no worker in the test run, so their
#: `.delay` runs the task body in place — the mail still goes through the task, reading the code from the cache as
#: in production. `tests/test_mail_is_sent_by_a_worker.py` re-patches `.delay` to pin what the request enqueues.
_MAIL_TASKS = (
    ("apps.authentication.tasks", "send_reset_code_mail"),
    ("apps.soul_accounts.tasks", "send_contact_email_code"),
)


@pytest.fixture(autouse=True)
def _mail_tasks_run_in_place():
    import importlib
    from unittest import mock

    tasks = [getattr(importlib.import_module(module), name) for module, name in _MAIL_TASKS]
    patches = [mock.patch.object(task, "delay", side_effect=task.run) for task in tasks]
    # And every `QueuedJob` (apps/scheduler/jobs.py), when the transaction that wrote it commits. A retry waits for its
    # time, as in production: `jobs.run` does not claim it.
    from apps.scheduler.tasks import run_job

    patches.append(mock.patch.object(run_job, "apply_async", side_effect=lambda args, **_: run_job.run(*args)))
    for p in patches:
        p.start()
    yield
    for p in patches:
        p.stop()


@pytest.fixture
def api_client():
    """DRF APIClient for making test requests."""
    return APIClient()


def sign_in(client, user):
    """Authenticate `client` as `user` the way production does: a JWT whose `tenant_code` is the user's hall,
    so `TenantMiddleware` puts that hall on the request. `force_authenticate` leaves `request.tenant` empty,
    which since 2026-10-29 refuses an ADMIN bound to a hall (only the hall-less ADMIN works without one)."""
    from rest_framework_simplejwt.tokens import RefreshToken

    token = RefreshToken.for_user(user)
    if user.tenant_id:
        token["tenant_code"] = user.tenant.code
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token.access_token}")
    return client


@pytest.fixture
def seeded(db):
    """`seed_mythology` for every civilization, once per test; returns the command's output.

    Function-scoped on purpose: the seeded rows live in the test's transaction. A module that needs one
    civilization asks `seed_civilization` instead."""
    import io

    from django.core.management import call_command

    out = io.StringIO()
    call_command("seed_mythology", stdout=out, stderr=out)
    return out.getvalue()


@pytest.fixture
def seed_civilization(db):
    """Factory for `seed_mythology --civilization=<one>` (chinese / european / egyptian / greek); returns the
    command's output. Call it from the test or from a module-local fixture."""
    import io

    from django.core.management import call_command

    def seed(civilization):
        out = io.StringIO()
        call_command("seed_mythology", civilization=civilization, stdout=out, stderr=out)
        return out.getvalue()

    return seed


@pytest.fixture
def cn_admin_user(db, django_user_model, cn_tenant):
    """The ADMIN of the CN_DIYU hall: hall-scoped (2026-10-29). Sign it in with `sign_in`, not `force_authenticate`."""
    user, _ = django_user_model.objects.get_or_create(
        username="cn_admin", defaults={"role": "ADMIN", "tenant": cn_tenant})
    return user


@pytest.fixture
def cn_tenant(db):
    """Chinese Diyu tenant."""
    from apps.tenants.models import Tenant
    tenant, _ = Tenant.objects.get_or_create(
        code="CN_DIYU",
        defaults={"display_name": "Chinese Diyu"}
    )
    return tenant


@pytest.fixture
def diyu_has_a_city_god(cn_tenant):
    """地府开案要有城隍收案(用户 2026-10-29):本殿先有一位兜底城隍。不是 autouse(欧洲 / 埃及 / 希腊的测试不该有
    中国城隍):要的模块写 `pytestmark = pytest.mark.usefixtures("diyu_has_a_city_god")`。"""
    from tests.city_god_support import default_city_god

    return default_city_god(cn_tenant)


@pytest.fixture
def eu_tenant(db):
    """European Heaven/Hell tenant."""
    from apps.tenants.models import Tenant
    tenant, _ = Tenant.objects.get_or_create(
        code="EU_HEAVEN_HELL",
        defaults={"display_name": "European Heaven/Hell"}
    )
    return tenant


@pytest.fixture
def admin_user(db, django_user_model, cn_tenant):
    """The global administrator: SYSTEM_ADMIN (2026-11-15, §7.5: only SYSTEM_ADMIN reads and writes across every
    hall; a hall-less ADMIN is a civilization administrator, an ADMIN bound to a hall is scoped to it — that one is
    `eu_admin_user`). `cn_tenant` is still requested so the CN hall exists for the tests that use this fixture."""
    user, _ = django_user_model.objects.get_or_create(
        username="admin",
        defaults={"role": "SYSTEM_ADMIN", "tenant": None},
    )
    if not user.check_password("admin123"):
        user.set_password("admin123")
        user.save()
    return user


@pytest.fixture
def judge_user(db, django_user_model, cn_tenant):
    """Judge user with CN_DIYU tenant."""
    user, _ = django_user_model.objects.get_or_create(
        username="judge",
        defaults={"role": "JUDGE", "tenant": cn_tenant},
    )
    if not user.check_password("judge123"):
        user.set_password("judge123")
        user.save()
    return user


@pytest.fixture
def eu_admin_user(db, django_user_model, eu_tenant):
    """Admin user with EU_HEAVEN_HELL tenant."""
    user, _ = django_user_model.objects.get_or_create(
        username="eu_admin",
        defaults={
            "role": "ADMIN",
            "tenant": eu_tenant,
        },
    )
    if not user.check_password("admin123"):
        user.set_password("admin123")
        user.save()
    return user


@pytest.fixture
def guardian_user(db, django_user_model, cn_tenant):
    """Guardian user with CN_DIYU tenant."""
    user, _ = django_user_model.objects.get_or_create(
        username="guardian",
        defaults={"role": "GUARDIAN", "tenant": cn_tenant},
    )
    if not user.check_password("guardian123"):
        user.set_password("guardian123")
        user.save()
    return user


@pytest.fixture
def viewer_user(db, django_user_model, cn_tenant):
    """Viewer user with CN_DIYU tenant."""
    user, _ = django_user_model.objects.get_or_create(
        username="viewer",
        defaults={"role": "VIEWER", "tenant": cn_tenant},
    )
    if not user.check_password("viewer123"):
        user.set_password("viewer123")
        user.save()
    return user


@pytest.fixture
def soul_data():
    """Sample soul creation data."""
    return {
        "name": "测试灵魂",
        "birth_date": "1990-01-15",
        "origin_location": "北京",
        "birth_name": "出生名",
        "description": "测试描述",
    }


@pytest.fixture
def auth_headers(api_client, cn_admin_user):
    """Authenticated headers dict for the CN hall's ADMIN (the counterpart of `eu_auth_headers`)."""
    from rest_framework_simplejwt.tokens import RefreshToken
    admin_user = cn_admin_user
    token = RefreshToken.for_user(admin_user)
    # Add tenant_code claim
    if admin_user.tenant:
        token["tenant_code"] = admin_user.tenant.code
    return {"HTTP_AUTHORIZATION": f"Bearer {token.access_token}"}


@pytest.fixture
def eu_auth_headers(api_client, eu_admin_user):
    """Authenticated headers dict with EU admin user."""
    from rest_framework_simplejwt.tokens import RefreshToken
    token = RefreshToken.for_user(eu_admin_user)
    if eu_admin_user.tenant:
        token["tenant_code"] = eu_admin_user.tenant.code
    return {"HTTP_AUTHORIZATION": f"Bearer {token.access_token}"}


@pytest.fixture(scope="session")
def _roundtrip_pg_latest(django_db_blocker):
    """PostgreSQL: let `tests/migration_roundtrip.py` restore the latest schema from a clone of the worker
    database instead of re-migrating, and drop that clone at session end. No-op on SQLite."""
    from tests import migration_roundtrip

    migration_roundtrip.PG_RESTORE = True
    yield
    migration_roundtrip.PG_RESTORE = False
    with django_db_blocker.unblock():
        migration_roundtrip.drop_pg_latest()


@pytest.fixture
def migration_round_trip(transactional_db, _roundtrip_pg_latest):
    """Run a data migration forward, back, and forward again — see
    ``tests/migration_roundtrip.py`` for what it asserts and why.

    ``transactional_db`` because migrations issue DDL and commit: the default
    wrap-each-test-in-a-transaction fixture cannot roll that back. Restoring
    the schema happens in this fixture's teardown, which runs *inside*
    ``transactional_db``'s, so every table is back at its latest version before
    the flush touches it — including when the test failed.
    """
    from tests.migration_roundtrip import reset_to_latest, run_round_trip

    try:
        yield run_round_trip
    finally:
        reset_to_latest()


def pytest_collection_modifyitems(items):
    """Every test that uses ``migration_round_trip`` gets the ``migration``
    marker, so a new round-trip test is marked without anyone remembering to.

    The pre-push hook runs ``-m "not migration"`` unless the push touches a
    migration, the harness, or a file containing one of these tests (it greps
    for ``migration_round_trip`` / ``mark.migration``) — see
    ``scripts/install-hooks.sh``. Tests that run migrate without the fixture
    carry ``@pytest.mark.migration`` by hand (``test_migration_reverse_scope.py``).
    """
    for item in items:
        if "migration_round_trip" in getattr(item, "fixturenames", ()):
            item.add_marker(pytest.mark.migration)
