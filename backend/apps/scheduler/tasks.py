"""This app's own maintenance jobs. Registered in registry.py like any other,
so they get TaskRun rows, the lock, and overdue detection themselves.

`check_overdue` is beat-driven, which means a dead beat also kills the thing
that would report a dead beat. That is why the same computation is exposed on
`/health/detailed/` (apps/core/health.py) for an external probe — this task
covers the other case, a job that beat fires but nothing runs.
"""
from celery import shared_task

from apps.scheduler.registry import time_limits


@shared_task(name="scheduler.reap_stale_runs", **time_limits("scheduler.reap_stale_runs"))
def reap_stale_runs():
    from apps.scheduler.services import reap_stale_runs as _reap

    return _reap()


@shared_task(name="scheduler.check_overdue", **time_limits("scheduler.check_overdue"))
def check_overdue():
    from apps.scheduler import faults, services

    return {
        "alerted": services.alert_overdue(), "unrecovered": services.alert_unrecovered(), "faults": faults.remind(),
    }


@shared_task(name="scheduler.prune_runs", **time_limits("scheduler.prune_runs"))
def prune_runs():
    from apps.scheduler.services import prune_runs as _prune

    return {"deleted": _prune()}


@shared_task(name="scheduler.run_job", ignore_result=True)
def run_job(job_id):
    """One `QueuedJob` (apps/scheduler/jobs.py). A failure is on the row, not on this task."""
    from apps.scheduler import jobs

    jobs.run(job_id)


@shared_task(name="scheduler.sweep_jobs", **time_limits("scheduler.sweep_jobs"))
def sweep_jobs():
    from apps.scheduler import jobs
    from apps.soul_accounts import services as soul_accounts

    expired, released = soul_accounts.expire_due_credentials(), soul_accounts.release_stalled_credentials()
    return {**jobs.sweep(), "credentials_expired": expired, "credentials_released": released}
