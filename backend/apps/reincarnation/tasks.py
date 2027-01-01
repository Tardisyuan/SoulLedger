"""Celery tasks for the reincarnation app; one row per active tenant in apps/scheduler/registry.py."""
from celery import shared_task

from apps.reincarnation import seats
from apps.scheduler.registry import time_limits
from apps.tenants.managers import get_current_tenant, set_current_tenant
from apps.tenants.models import Tenant


def _in_hall(tenant_id, work):
    tenant = Tenant.objects.get(id=tenant_id)
    outer = get_current_tenant()
    set_current_tenant(tenant)
    try:
        return work(tenant)
    finally:
        set_current_tenant(outer)


@shared_task(name="reincarnation.rebirth_seats_for_tenant", **time_limits("reincarnation.rebirth_seats_for_tenant"))
def rebirth_seats_for_tenant(tenant_id: str):
    """Give this month's waiting-order places to the front of the line, then remind the hall of places held too long
    (`apps/reincarnation/seats.py`). Idempotent."""
    return _in_hall(tenant_id, lambda hall: {"given": seats.allot_for_tenant(hall), "reminded": seats.remind_overdue(hall)})


@shared_task(name="reincarnation.announce_grab_for_tenant", **time_limits("reincarnation.announce_grab_for_tenant"))
def announce_grab_for_tenant(tenant_id: str):
    """The waiting room for the month's open places is open: push it to the souls in line (`seats.announce_opening`)."""
    return _in_hall(tenant_id, lambda hall: {"told": seats.announce_opening(hall)})
