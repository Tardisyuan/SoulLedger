"""
Celery tasks for Ledger app.

The `name=` strings are explicit and decoupled from this module's path, so
renaming the app would not have renamed them — but a stored schedule points at
a task *name*, and django_celery_beat happily keeps dispatching to a name
nothing answers to, silently. Renaming these is therefore a data change, not
just a code change; ledger/migrations/0001 rewrites the PeriodicTask rows that
setup_ledger_tasks wrote.
"""
import itertools
import logging

from celery import shared_task
from celery.exceptions import SoftTimeLimitExceeded
from django.core.cache import cache
from django.utils import timezone

from apps.scheduler.registry import time_limits

logger = logging.getLogger(__name__)


#: Souls read, and compared with their records, at a time.
PAGE = 500


def _souls_in_pk_pages(qs, size: int = PAGE):
    """Yield `qs` page by page in primary-key order, one bounded query per page.

    Not `.iterator()`: production runs with DISABLE_SERVER_SIDE_CURSORS (pgbouncer transaction pooling), and
    without a server-side cursor `iterator()` only batches model construction -- the whole hall's result set
    still lands in the worker's memory (be-scale 1.2, 2026-11-14).
    """
    last = None
    while True:
        page = qs.order_by("pk") if last is None else qs.filter(pk__gt=last).order_by("pk")
        batch = list(page[:size])
        if not batch:
            return
        yield from batch
        last = batch[-1].pk


def _cursor_key(tenant_id) -> str:
    """Cache key holding the pk of the last soul a cut-off `recalculate_tenant_ledgers` run finished."""
    return f"ledger:recalculate_tenant:cursor:{tenant_id}"


@shared_task(name="ledger.recalculate_tenant", **time_limits("ledger.recalculate_tenant"))
def recalculate_tenant_ledgers(tenant_id: str):
    """
    Recalculate the ledger for every soul belonging to exactly one tenant.

    Sets the tenant contextvar for the duration of the run so that
    apps.audit.signals attributes the resulting audit-log rows to this
    tenant instead of leaving them tenant-less — the same contextvar
    apps.tenants.middleware sets per-request for HTTP, since Celery has no
    equivalent of its own.
    """
    from apps.ledger.services import LedgerService
    from apps.souls.models import Soul
    from apps.tenants.managers import clear_current_tenant, set_current_tenant
    from apps.tenants.models import Tenant

    tenant = Tenant.objects.get(id=tenant_id)
    set_current_tenant(tenant)
    # Resume where the last run was cut off (2026-11-14, regression from the 7200 s hard limit): start after the
    # saved cursor, run to the end, then wrap round to the head. Starting from the first pk every night meant
    # a hall too large for one run never reached its tail.
    # ponytail: cursor lives in the cache; a flushed cache restarts from the head (the pre-fix behaviour, once).
    cursor_key = _cursor_key(tenant_id)
    cursor = cache.get(cursor_key)
    souls = Soul.objects.filter(tenant_id=tenant_id).select_related("tenant")
    order = iter(_souls_in_pk_pages(souls) if cursor is None else
             itertools.chain(_souls_in_pk_pages(souls.filter(pk__gt=cursor)),
                             _souls_in_pk_pages(souls.filter(pk__lte=cursor))))
    last_done = None
    try:
        updated = 0
        failed = []
        # A page at a time: one query finds the souls whose scores would change, and only those are locked and
        # recalculated. Most nights that is few of them; a lock and a sum per soul was most of the run's hours.
        while page := list(itertools.islice(order, PAGE)):
            changing = LedgerService.needing_recalculation(page)
            for soul in page:
                # A soul whose recalculation fails (today: its KARMA_RECALCULATED event could not be written, which
                # rolls that soul's new scores back) is logged with the original exception, counted and reported;
                # the other souls still run, and the next run retries it.
                # The soft limit must not be swallowed as "this soul failed" -- it would leave the loop running into
                # the hard kill 60 s later, with no cursor saved.
                try:
                    if soul.pk in changing:
                        LedgerService.recalculate_soul_ledger(soul)
                except SoftTimeLimitExceeded:
                    raise
                except Exception:
                    logger.exception("ledger recalculation: soul %s of tenant %s failed", soul.pk, tenant.code)
                    failed.append(str(soul.pk))
                else:
                    updated += 1
                last_done = soul.pk
            # Every page, not only at the soft limit: a worker stopped by a deployment is killed without a word.
            cache.set(cursor_key, last_done, timeout=None)
        cache.delete(cursor_key)
        return {"tenant": tenant.code, "updated": updated, "failed": failed,
                "timestamp": timezone.now().isoformat()}
    except SoftTimeLimitExceeded:
        if last_done is not None:
            cache.set(cursor_key, last_done, timeout=None)
        logger.warning("ledger recalculation of tenant %s hit its soft time limit; next run resumes after %s",
                       tenant.code, last_done if last_done is not None else cursor)
        raise
    finally:
        clear_current_tenant()

# `recalculate_soul_ledger_task` (celery name `ledger.recalculate_single`)
# lived here — deleted 2026-09-13 (DB-03). Its own docstring said "this task
# has no current caller"; grepping the tree confirmed it, and no
# `setup_ledger_tasks`/PeriodicTask schedule ever pointed at
# `ledger.recalculate_single` either (only `ledger.recalculate_all` is
# scheduled). `LedgerService.recalculate_soul_ledger` — the logic this task
# only wrapped — is unaffected and is still what `recalculate_tenant_ledgers`
# above calls per soul.


@shared_task(name="ledger.snapshot_balance_for_tenant", **time_limits("ledger.snapshot_balance_for_tenant"))
def snapshot_balance_for_tenant(tenant_id: str):
    """Write (overwrite) this month's balance snapshot for exactly one tenant.

    Idempotent within a month — the row is keyed (tenant, month) — so the daily
    schedule leaves each past month holding its last run's value. Writes no
    audited model, so no tenant contextvar is needed. See apps.ledger.snapshots.
    """
    from apps.ledger.snapshots import snapshot_tenant
    from apps.tenants.models import Tenant

    tenant = Tenant.objects.get(id=tenant_id)
    row = snapshot_tenant(tenant)
    return {
        "tenant": tenant.code,
        "month": row.month.isoformat(),
        "soul_count": row.soul_count,
        "timestamp": timezone.now().isoformat(),
    }


@shared_task(name="ledger.snapshot_census_for_tenant", **time_limits("ledger.snapshot_census_for_tenant"))
def snapshot_census_for_tenant(tenant_id: str):
    """Write (overwrite) today's soul census for exactly one tenant — idempotent per day.

    Sets the tenant contextvar like the other TENANT jobs, so any tenant-scoped manager
    read stays inside this tenant. See apps.ledger.snapshots.census_tenant.
    """
    from apps.ledger.snapshots import census_tenant
    from apps.tenants.managers import clear_current_tenant, set_current_tenant
    from apps.tenants.models import Tenant

    tenant = Tenant.objects.get(id=tenant_id)
    set_current_tenant(tenant)
    try:
        row = census_tenant(tenant)
    finally:
        clear_current_tenant()
    return {
        "tenant": tenant.code,
        "day": row.day.isoformat(),
        "soul_count": row.soul_count,
        "timestamp": timezone.now().isoformat(),
    }
