"""Celery tasks for the reincarnation app; one row per active tenant in apps/scheduler/registry.py."""
from celery import shared_task

from apps.scheduler.registry import time_limits


@shared_task(name="reincarnation.rebirth_seats_for_tenant", **time_limits("reincarnation.rebirth_seats_for_tenant"))
def rebirth_seats_for_tenant(tenant_id: str):
    """Give this month's waiting-order places to the front of the line, then remind the hall of places held too long
    (`apps/reincarnation/seats.py`). Idempotent."""
    from apps.reincarnation import seats
    from apps.tenants.managers import get_current_tenant, set_current_tenant
    from apps.tenants.models import Tenant

    tenant = Tenant.objects.get(id=tenant_id)
    outer = get_current_tenant()
    set_current_tenant(tenant)
    try:
        return {"given": seats.allot_for_tenant(tenant), "reminded": seats.remind_overdue(tenant)}
    finally:
        set_current_tenant(outer)
