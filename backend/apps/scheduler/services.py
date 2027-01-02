"""Everything the scheduler does that is not a view or a signal receiver.

Sections: schedule sync (registry → PeriodicTask/ScheduledJob rows), the
single-flight lock, manual triggering, health (next run / overdue), alerting,
and the two recovery passes (reap stuck runs, prune old ones).
"""
import json
import logging
import uuid
from collections import Counter
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from django.conf import settings
from django.core.cache import cache
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django_celery_beat.models import CrontabSchedule, PeriodicTask, PeriodicTasks

from apps.core import outbound
from apps.core.problems import Refusal
from apps.notifications import messages
from apps.notifications.models import NotificationType, notify_user
from apps.scheduler import registry
from apps.scheduler.job_names import JOB_NAMES
from apps.scheduler.models import (
    OPEN_STATUSES,
    RunStatus,
    RunTrigger,
    ScheduledJob,
    TaskRun,
)

logger = logging.getLogger(__name__)


def _setting(name: str, default):
    return getattr(settings, name, default)


# ---------------------------------------------------------------------------
# Schedule sync
# ---------------------------------------------------------------------------

def default_schedule(spec: registry.JobSpec, tenant=None) -> CrontabSchedule:
    zone = tenant.hall_timezone if spec.hall_time and tenant is not None else spec.timezone
    schedule, _ = CrontabSchedule.objects.get_or_create(**spec.cron_fields(), timezone=zone)
    return schedule


def _ensure_job(spec: registry.JobSpec, tenant, *, reset: bool, stats: Counter) -> str:
    """Make the (spec, tenant) row exist and point at the right task/kwargs.

    Task name and kwargs always follow the registry. `enabled`, `crontab` and
    the schedule's timezone are the operator's, and are only touched when the
    row is new, when `reset` is asked for, or when the row has no crontab at
    all (a PeriodicTask must carry exactly one schedule type).
    """
    name = spec.periodic_task_name(tenant)
    wanted = {
        "task": spec.task,
        "kwargs": json.dumps(spec.task_kwargs(tenant), sort_keys=True),
        "args": "[]",
        "interval": None,
        "solar": None,
        "clocked": None,
        "one_off": False,
        "description": f"managed by setup_scheduled_tasks ({spec.key})",
    }
    tenant_id = tenant.pk if tenant is not None else None
    # Find the row by identity first, then by the pre-slug name (adopts rows the
    # old commands wrote), and rename it: the name is the Sentry monitor slug.
    existing = ScheduledJob.objects.filter(job_key=spec.key, tenant_id=tenant_id).select_related("periodic_task").first()
    task = existing.periodic_task if existing else PeriodicTask.objects.filter(name=spec.legacy_name(tenant)).first()
    if task is None:
        task = PeriodicTask.objects.filter(name=name).first()
    if task is not None and task.name != name:
        task.name = name
        task.save(update_fields=["name"])
        stats["updated"] += 1
    if task is None:
        task = PeriodicTask.objects.create(name=name, crontab=default_schedule(spec, tenant), enabled=True, **wanted)
        stats["created"] += 1
    else:
        changed = False
        for field_name, value in wanted.items():
            if getattr(task, field_name) != value:
                setattr(task, field_name, value)
                changed = True
        if reset:
            task.crontab = default_schedule(spec, tenant)
            task.enabled = True
            changed = True
        elif task.crontab_id is None:
            task.crontab = default_schedule(spec, tenant)
            changed = True
        if changed:
            task.save()
            stats["updated"] += 1

    job, created = ScheduledJob.objects.get_or_create(
        periodic_task=task, defaults={"job_key": spec.key, "tenant_id": tenant_id}
    )
    if not created and (job.job_key != spec.key or job.tenant_id != tenant_id):
        job.job_key, job.tenant_id = spec.key, tenant_id
        job.save(update_fields=["job_key", "tenant_id"])
    return name


def _scheduled_tenants():
    """Every hall, deactivated ones included (2026-10-27 user decision): deactivation only refuses new
    registrations; the souls already serving there still reach their term's end, approvals still time out."""
    from apps.tenants.models import Tenant

    return list(Tenant.objects.all())


@transaction.atomic
def sync_schedules(*, reset: bool = False) -> dict:
    """Idempotent: registry × tenants → rows; everything else ours → gone.

    Removes (a) ScheduledJob rows whose (key, tenant) is no longer wanted —
    the key left the registry or the tenant was deleted — together with
    their PeriodicTask, and (b) any PeriodicTask whose `task` is one of the
    old fan-out parents (registry.LEGACY_TASKS), whatever it is named.
    PeriodicTask rows this app never owned (no ScheduledJob) are left alone.
    """
    stats: Counter = Counter()
    wanted: set[str] = set()
    tenants = _scheduled_tenants()
    for spec in registry.REGISTRY:
        targets = tenants if spec.scope == registry.TENANT else [None]
        for tenant in targets:
            wanted.add(_ensure_job(spec, tenant, reset=reset, stats=stats))

    stale = ScheduledJob.objects.exclude(periodic_task__name__in=wanted).select_related("periodic_task")
    for job in stale:
        job.periodic_task.delete()  # cascades to the job
        stats["removed"] += 1

    legacy = PeriodicTask.objects.filter(task__in=registry.LEGACY_TASKS)
    stats["legacy_removed"] += legacy.count()
    legacy.delete()

    # The per-row saves/deletes above already bump PeriodicTasks.last_update
    # through django_celery_beat's own signals; this makes the bulk path
    # explicit so beat notices even if that wiring changes.
    PeriodicTasks.update_changed()
    return dict(stats)


def sync_tenant(tenant) -> dict:
    """Rows for exactly one tenant, active or not (see `_scheduled_tenants`)."""
    stats: Counter = Counter()
    for spec in registry.tenant_specs():
        _ensure_job(spec, tenant, reset=False, stats=stats)
    PeriodicTasks.update_changed()
    return dict(stats)


# ---------------------------------------------------------------------------
# Single-flight lock
# ---------------------------------------------------------------------------

LOCK_PREFIX = "scheduler:lock:"


def lock_key(job_key: str, tenant_id) -> str:
    return f"{LOCK_PREFIX}{job_key}:{tenant_id if tenant_id is not None else 'global'}"


def acquire_lock(key: str, owner: str, ttl: int) -> bool:
    """`cache.add` is SET NX EX on the Redis backend — atomic, expiring.

    Fail-open when the cache is unreachable: the lock guards against overlap,
    and refusing every run while Redis is down would trade a rare double-run
    for a certain outage — and Redis is also the broker, so nothing reaches
    here in that state anyway.
    """
    try:
        return bool(cache.add(key, owner, timeout=ttl))
    except Exception:  # noqa: BLE001
        logger.exception("scheduler: lock %s unavailable, running unlocked", key)
        return True


def release_lock(key: str, owner: str) -> None:
    # ponytail: get-then-delete is not atomic; the window is a lock that just
    # expired and was re-taken by the next run in the same millisecond. A Lua
    # compare-and-delete closes it if that ever matters.
    try:
        if cache.get(key) == owner:
            cache.delete(key)
    except Exception:  # noqa: BLE001
        logger.exception("scheduler: could not release lock %s", key)


def lock_holder(key: str):
    try:
        return cache.get(key)
    except Exception:  # noqa: BLE001
        logger.exception("scheduler: could not read lock %s", key)
        return None


# ---------------------------------------------------------------------------
# Resolving a celery call to a job
# ---------------------------------------------------------------------------

def tenant_id_from_call(spec: registry.JobSpec, args, kwargs):
    if spec.scope != registry.TENANT:
        return None
    tenant_id = (kwargs or {}).get("tenant_id")
    if tenant_id is None and args:
        tenant_id = args[0]
    return str(tenant_id) if tenant_id is not None else None


def resolve_job(task_name: str, args, kwargs):
    """(spec, tenant_id, job-or-None) for a registered task, else None."""
    spec = registry.get(task_name)
    if spec is None:
        return None
    tenant_id = tenant_id_from_call(spec, args, kwargs)
    job = ScheduledJob.objects.filter(job_key=spec.key, tenant_id=tenant_id).select_related("tenant").first()
    return spec, tenant_id, job


# ---------------------------------------------------------------------------
# Manual trigger
# ---------------------------------------------------------------------------

class JobLockedError(Refusal):
    """A run of this (job, tenant) holds the single-flight lock right now."""

    status = 409

    def __init__(self):
        super().__init__("a run of this job is already in progress")


class EnqueueFailedError(Exception):
    """The broker refused the message; the PENDING row was marked FAILURE."""


def trigger_manual(job: ScheduledJob, user) -> TaskRun:
    from config.celery import app as celery_app

    spec = job.spec
    if spec is None:
        raise ValueError(f"{job.job_key} is not in the registry")
    if lock_holder(lock_key(job.job_key, job.tenant_id)) is not None:
        raise JobLockedError()

    # The lock above exists only once a worker has started. Until then the PENDING row is the claim, taken under the
    # job's row lock so that two clicks at once queue one run (a row no worker picks up becomes LOST: `reap_stale_runs`).
    with transaction.atomic():
        ScheduledJob.objects.select_for_update(of=("self",)).get(pk=job.pk)
        if job.runs.filter(trigger=RunTrigger.MANUAL, status=RunStatus.PENDING).exists():
            raise JobLockedError()
        run = TaskRun.objects.create(
            job=job,
            task_name=spec.task,
            celery_task_id=str(uuid.uuid4()),
            tenant=job.tenant,
            trigger=RunTrigger.MANUAL,
            triggered_by=user,
            status=RunStatus.PENDING,
        )
    try:
        celery_app.send_task(
            spec.task,
            kwargs=spec.task_kwargs(job.tenant),
            task_id=run.celery_task_id,
            headers={"scheduler_trigger": RunTrigger.MANUAL},
        )
    except Exception as exc:  # noqa: BLE001
        run.finish(RunStatus.FAILURE, error=f"enqueue failed: {type(exc).__name__}: {exc}")
        raise EnqueueFailedError(str(exc)) from exc
    return run


# ---------------------------------------------------------------------------
# Health: next run and overdue
# ---------------------------------------------------------------------------

def next_cron_fire(schedule, reference):
    """The first time this celery crontab fires strictly after `reference`.

    Uses celery's *parsed* crontab (the `minute` / `hour` / `day_of_week` /
    `day_of_month` / `month_of_year` sets on the TzAwareCrontab, so "*/5" and
    "1-5" mean what beat thinks they mean) but NOT `crontab.remaining_delta`.
    That method decides "is there a later slot this hour / today" by comparing
    the reference's date with *its own* `now()`, because beat only ever calls
    it with a reference a few seconds old. Called with yesterday's last run at
    23:10 against `40 23 * * *`, it answers tomorrow 23:40 — measured
    2026-09-17 when the full suite ran at 23:5x Asia/Shanghai and the tz test
    went red. A day-by-day search over the parsed sets has no such assumption.

    Bounded: None when it does not fire within 367 days -- never (30 February), or
    not this year (29 February).
    """
    tz = getattr(schedule, "tz", None) or ZoneInfo("UTC")
    local = reference.astimezone(tz)
    hours, minutes = sorted(schedule.hour), sorted(schedule.minute)
    for day_offset in range(367):
        day = local.date() + timedelta(days=day_offset)
        if (
            day.month not in schedule.month_of_year
            or day.day not in schedule.day_of_month
            or (day.isoweekday() % 7) not in schedule.day_of_week  # celery: Sunday == 0
        ):
            continue
        for hour in hours:
            for minute in minutes:
                candidate = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
                if candidate > local:
                    return candidate.astimezone(ZoneInfo("UTC"))
    return None


def next_fire_after(periodic_task: PeriodicTask, reference):
    """The first time this row's schedule fires strictly after `reference`; None when it does not within a year."""
    if periodic_task.crontab_id is not None:
        return next_cron_fire(periodic_task.crontab.schedule, reference)
    if periodic_task.interval_id is not None:
        return reference + periodic_task.interval.schedule.run_every
    return None


def job_health(job: ScheduledJob, now=None) -> dict:
    """next_run_at, last_run, overdue, expected_at — the read-time computation.

    Overdue means: the schedule should have fired after the last evidence we
    have, plus a grace period, and no run appeared. Evidence is the newest of
    the last TaskRun's queued_at, the PeriodicTask's date_changed (an operator
    re-enabling a job re-arms the clock instead of inheriting the whole time
    it was off) and the job's own creation. Disabled jobs are never overdue.
    """
    now = now or timezone.now()
    pt = job.periodic_task
    last_run = job.runs.order_by("-queued_at").first()
    beat_reference = pt.last_run_at or pt.date_changed or job.created_at
    next_run_at = next_fire_after(pt, beat_reference) if pt.enabled else None

    overdue, expected_at = False, None
    if pt.enabled:
        evidence = [job.created_at, pt.date_changed, last_run.queued_at if last_run else None]
        reference = max(t for t in evidence if t is not None)
        expected_at = next_fire_after(pt, reference)
        grace = timedelta(seconds=_setting("SCHEDULER_OVERDUE_GRACE_SECONDS", 600))
        overdue = expected_at is not None and now > expected_at + grace
    return {"next_run_at": next_run_at, "last_run": last_run, "overdue": overdue, "expected_at": expected_at}


def overdue_jobs(now=None) -> list[ScheduledJob]:
    now = now or timezone.now()
    jobs = ScheduledJob.objects.filter(periodic_task__enabled=True).select_related("periodic_task", "tenant")
    return [job for job in jobs if job_health(job, now)["overdue"]]


# ---------------------------------------------------------------------------
# Alerting
# ---------------------------------------------------------------------------

#: A fault that has not gone away is told again this often (user 2027-01-01).
REMIND_EVERY = timedelta(days=1)
#: A job left switched off this long is mentioned, once per stretch of this length.
DISABLED_REMIND_AFTER = timedelta(days=3)


def alert_recipients(job: ScheduledJob):
    return fault_recipients(job.tenant_id)


def hall_names(tenant) -> dict:
    """`{{hall}}` per language; a job of no hall belongs to the whole system."""
    names = tenant.hall_names if tenant is not None else {"zh-Hans": "全系统", "en": "The whole system", "egy": "The whole system"}
    return {"hall": names["zh-Hans"], "hall_en": names["en"], "hall_egy": names["egy"]}


def fault_recipients(tenant_id):
    """Every active SYSTEM_ADMIN (and, for a hall's job, that hall's civilization ADMINs), plus the job's tenant's
    ADMINs and users who hold scheduler.manage.
    An ADMIN bound to another hall is not told about this hall's jobs (2026-10-29)."""
    from apps.authentication.models import User
    from apps.core.tenant import hall_less_admins_q
    from apps.perm.checker import holders

    # SYSTEM_ADMIN, and for a hall's job the civilization ADMINs of that hall's civilization (§7.5).
    users = list(User.objects.filter(hall_less_admins_q(tenant_id), is_active=True))
    if tenant_id is not None:
        users += holders([tenant_id], "scheduler.manage")  # ADMIN-only code: the hall's own ADMINs
    return users


def _notify(job: ScheduledJob, kind: str, **params) -> None:
    """存 zh-Hans 与 params(`kind` 是 apps/notifications/messages.py 的 SYSTEM_KINDS 之一),读时按请求语言重渲染。"""
    # `task` / `task_en` / `task_egy`: the name the scheduler page shows, per language (`messages.render`).
    slug = job.periodic_task.name
    names = {locale: pack.get(job.job_key.replace(".", "_"), slug) for locale, pack in JOB_NAMES.items()}
    params = {"task": names["zh-Hans"], "task_en": names["en"], "task_egy": names["egy"], **hall_names(job.tenant),
              **params, "kind": kind}
    title, message = messages.render(messages.DEFAULT_LOCALE, kind, params)
    for user in alert_recipients(job):
        notify_user(user, title=title, message=message, notification_type=NotificationType.SYSTEM_FAULT,
                    related_resource="scheduler", related_id=str(job.pk), params=params)
    ops_alert(f"{title}: {message} [{slug}]")


def ops_alert(text: str) -> bool:
    """POST one line to OPS_ALERT_WEBHOOK_URL (the same receiver scripts/ops-alert.sh uses).

    Unset → a warning says nobody outside the app was told; a failed POST → logged,
    never raised: the alert must not turn the task's own outcome into another error.
    """
    import requests

    url = getattr(settings, "OPS_ALERT_WEBHOOK_URL", "")
    if not url:
        logger.warning("ops alert (OPS_ALERT_WEBHOOK_URL not set; in-app only): %s", text)
        return False
    try:
        with outbound.watched("ops_alert"):
            requests.post(url, json={"text": text, "content": text}, timeout=10, allow_redirects=False).raise_for_status()
    except requests.RequestException:
        logger.exception("ops alert POST to OPS_ALERT_WEBHOOK_URL failed: %s", text)
        return False
    return True


def _tell_failed(job, run) -> None:
    """The class of the exception only (6-小1): its text can carry a path or a credential. The run's row has the rest,
    for whoever may open the scheduler page."""
    first = (run.error if run is not None else "").split(":", 1)[0].strip()
    _notify(job, "scheduled_task_failed", error=first if first.isidentifier() else "-", count=job.consecutive_failures)


def record_final_status(run: TaskRun) -> None:
    """Failure counter and the success→failure edge alert. Called from postrun.

    Alerts on the transition from 0 to 1 consecutive failures, then once a
    day while it keeps failing (`alert_unrecovered`). A job failing every 5
    minutes therefore produces one notification a day, not 288; the counter on the row shows how long it has
    been going on. Recovery resets the counter silently.
    """
    job = run.job
    if job is None:
        return
    if run.status == RunStatus.FAILURE:
        was_healthy = job.consecutive_failures == 0
        job.consecutive_failures += 1
        fields = ["consecutive_failures"]
        if was_healthy:
            job.last_alerted_at = timezone.now()
            fields.append("last_alerted_at")
        job.save(update_fields=fields)
        if was_healthy:
            _tell_failed(job, run)
    elif run.status == RunStatus.SUCCESS and job.consecutive_failures:
        job.consecutive_failures = 0
        job.save(update_fields=["consecutive_failures"])


def _in_schedule_zone(job, at) -> str:
    """`2026-12-29 23:55 (Asia/Shanghai)`: the zone the scheduler page writes this job's cron in."""
    crontab = job.periodic_task.crontab
    zone = str(crontab.timezone) if crontab is not None else "UTC"
    return f"{at.astimezone(ZoneInfo(zone)):%Y-%m-%d %H:%M} ({zone})"


def alert_overdue(now=None) -> int:
    """Notify when a job goes overdue and once a day while it stays so; clear the marker when the job runs again."""
    now = now or timezone.now()
    alerted = 0
    for job in ScheduledJob.objects.filter(periodic_task__enabled=True).select_related("periodic_task", "tenant"):
        health = job_health(job, now)
        if health["overdue"]:
            if job.overdue_alerted_at is None or job.overdue_alerted_at <= now - REMIND_EVERY:
                job.overdue_alerted_at = now
                job.save(update_fields=["overdue_alerted_at"])
                _notify(job, "scheduled_task_overdue", expected_at=_in_schedule_zone(job, health["expected_at"]))
                alerted += 1
        elif job.overdue_alerted_at is not None:
            job.overdue_alerted_at = None
            job.save(update_fields=["overdue_alerted_at"])
    return alerted


def alert_unrecovered(now=None) -> int:
    """Once a day: the jobs whose last run still failed. Every 3 days: the jobs someone switched off and left off,
    and the ones left on a schedule that never comes round (30 February): switched on, never overdue, never run."""
    now = now or timezone.now()
    alerted = 0
    failing = ScheduledJob.objects.filter(
        periodic_task__enabled=True, consecutive_failures__gt=0, last_alerted_at__lte=now - REMIND_EVERY)
    for job in failing.select_related("periodic_task", "tenant"):
        job.last_alerted_at = now
        job.save(update_fields=["last_alerted_at"])
        _tell_failed(job, job.runs.filter(status=RunStatus.FAILURE).order_by("-queued_at").first())
        alerted += 1
    since = now - DISABLED_REMIND_AFTER
    for job in ScheduledJob.objects.select_related("periodic_task__crontab", "periodic_task__interval", "tenant"):
        pt = job.periodic_task
        if pt.enabled and next_fire_after(pt, now) is not None:
            if job.disabled_alerted_at is not None:
                job.disabled_alerted_at = None
                job.save(update_fields=["disabled_alerted_at"])
            continue
        # `date_changed`: the save that stopped it, or any later edit.
        if pt.date_changed > since or (job.disabled_alerted_at is not None and job.disabled_alerted_at > since):
            continue
        job.disabled_alerted_at = now
        job.save(update_fields=["disabled_alerted_at"])
        _notify(job, "scheduled_task_never_runs" if pt.enabled else "scheduled_task_disabled",
                days=(now - pt.date_changed).days)
        alerted += 1
    return alerted


# ---------------------------------------------------------------------------
# Recovery: reap and prune
# ---------------------------------------------------------------------------

def mark_lost_for_worker(hostname: str) -> int:
    """worker_ready: whatever this hostname left RUNNING died with the old process."""
    lost = 0
    for run in TaskRun.objects.filter(status=RunStatus.RUNNING, worker_hostname=hostname):
        if run.finish(RunStatus.LOST, error=f"worker {hostname} restarted before this run finished",
                      only_from=RunStatus.RUNNING):
            lost += 1
    if lost:
        logger.warning("scheduler: %s run(s) marked LOST on worker_ready of %s", lost, hostname)
    return lost


def reap_stale_runs(now=None) -> dict:
    """RUNNING past max_runtime → LOST; PENDING never picked up → LOST; RETRY older than 2 × max_runtime → LOST.

    A SIGKILLed worker sends no signal at all, so worker_ready alone cannot
    cover a worker that never comes back — this pass is the floor. Per-job
    max_runtime comes from the registry (600s when the job is unknown).
    """
    now = now or timezone.now()
    stats: Counter = Counter()
    for run in TaskRun.objects.filter(status=RunStatus.RUNNING).select_related("job"):
        limit = run.job.max_runtime if run.job else 600
        if run.started_at and now - run.started_at > timedelta(seconds=limit):
            if run.finish(RunStatus.LOST, error=f"still RUNNING after max_runtime={limit}s; presumed dead",
                          only_from=RunStatus.RUNNING):
                stats["running_lost"] += 1
    # A RETRY whose retry message never comes back (broker lost it, worker died before re-queueing) used to stay open
    # forever (state-machine audit 2026-11-20 #5). User 2026-11-21: older than twice the task's own max_runtime,
    # counted from its first start (prerun keeps it), is lost. A late retry that does run gets its outcome after all.
    for run in TaskRun.objects.filter(status=RunStatus.RETRY).select_related("job"):
        limit = 2 * (run.job.max_runtime if run.job else 600)
        if now - (run.started_at or run.queued_at) > timedelta(seconds=limit):
            if run.finish(RunStatus.LOST, error=f"still RETRY after 2 x max_runtime={limit // 2}s; presumed dropped",
                          only_from=RunStatus.RETRY):
                stats["retry_lost"] += 1
    grace = timedelta(seconds=_setting("SCHEDULER_PENDING_GRACE_SECONDS", 900))
    for run in TaskRun.objects.filter(status=RunStatus.PENDING, queued_at__lt=now - grace):
        if run.finish(RunStatus.LOST, error=f"never picked up by a worker within {grace.total_seconds():.0f}s",
                      only_from=RunStatus.PENDING):
            stats["pending_lost"] += 1
    return dict(stats)


def prune_runs(now=None, *, batch_size: int = 1000) -> int:
    """Delete finished runs older than the retention window, keeping the newest
    M per job so a monthly job's history is not emptied by a daily sweep.

    FAILURE and LOST runs have their own, longer window
    (SCHEDULER_FAILED_RUN_RETENTION_DAYS): the failures are what someone comes
    back to look for, and they are a small fraction of the table.

    Open rows (PENDING/RUNNING/RETRY) are the reaper's business and are never
    pruned. Rows whose job is gone (SET_NULL) have no floor to keep.
    """
    now = now or timezone.now()
    cutoff = now - timedelta(days=_setting("SCHEDULER_RUN_RETENTION_DAYS", 30))
    failed_cutoff = now - timedelta(days=_setting("SCHEDULER_FAILED_RUN_RETENTION_DAYS", 365))
    keep = _setting("SCHEDULER_RUN_KEEP_MIN", 20)
    failed = (RunStatus.FAILURE, RunStatus.LOST)
    other_closed = [s for s in RunStatus.values if s not in OPEN_STATUSES and s not in failed]
    expired = TaskRun.objects.filter(
        Q(status__in=other_closed, queued_at__lt=cutoff) | Q(status__in=failed, queued_at__lt=failed_cutoff)
    )
    deleted = 0
    job_ids = list(expired.values_list("job_id", flat=True).distinct())
    for job_id in job_ids:
        candidates = expired.filter(job_id=job_id)
        if job_id is not None:
            newest = TaskRun.objects.filter(job_id=job_id).order_by("-queued_at").values_list("pk", flat=True)[:keep]
            candidates = candidates.exclude(pk__in=list(newest))
        while True:
            batch = list(candidates.order_by("queued_at").values_list("pk", flat=True)[:batch_size])
            if not batch:
                break
            count, _ = TaskRun.objects.filter(pk__in=batch).delete()
            deleted += count
    return deleted
