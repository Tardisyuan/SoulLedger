"""What the whole system is doing now: the 「系统状态」 tab (SYSTEM_ADMIN) and the alerts every 15 minutes read the same
numbers. Every source is one that already exists: Redis INFO, the Celery queues, the hourly request counters
(apps/core/obs.py), the undelivered rows."""
import logging
from datetime import UTC, datetime, timedelta

from django.conf import settings
from django.utils import timezone

from apps.core import obs, outbound
from apps.events.models import EventWebhookDelivery, EventWebhookStatus
from apps.scheduler.models import JobState, QueuedJob
from apps.scheduler.services import overdue_jobs
from apps.soul_push.models import PushDelivery, PushStatus

logger = logging.getLogger(__name__)

#: `noeviction`: at 100 % every write is refused -- queues, sessions, locks. 75 % leaves time to act.
REDIS_MEMORY_PERCENT = 75
#: Messages waiting in one queue. The nightly fan-out is a few per hall, far below.
QUEUE_BACKLOG = 500
#: Share of answers that are 5xx over the current and the previous clock hour, and how many there must be for the
#: share to mean anything.
ERROR_PERCENT, ERROR_MIN = 5, 20
#: The same for the failed calls to one outside service. Not told: a tenant's own endpoint (`webhook_gave_up` is), mail
#: (`mail_not_sent` is), and the alert channel, which would carry the news of its own failure.
OUTBOUND_PERCENT, OUTBOUND_MIN = 50, 10
OUTBOUND_UNTOLD = ("webhook", "ops_alert", "smtp")
#: Slower than this counts as slow (an edge of obs.BUCKETS_MS).
SLOW_MS = 800


def redis_memory():
    """{"used", "limit", "percent"} in bytes of the cache Redis; `percent` None where no limit is set. None: no answer."""
    import redis

    try:
        info = redis.Redis.from_url(settings.REDIS_URL, socket_timeout=2, socket_connect_timeout=2).info("memory")
    except redis.RedisError:
        logger.warning("system status: Redis did not answer INFO", exc_info=True)
        return None
    used, limit = info["used_memory"], info.get("maxmemory", 0)
    return {"used": used, "limit": limit, "percent": round(100 * used / limit) if limit else None}


def queues():
    """[{"name", "waiting"}] of the Celery queues; None when the broker does not answer."""
    import redis

    from config.celery import app

    try:
        client = redis.Redis.from_url(settings.CELERY_BROKER_URL, socket_timeout=2, socket_connect_timeout=2)
        return [{"name": q.name, "waiting": client.llen(q.name)} for q in app.conf.task_queues]
    except redis.RedisError:
        logger.warning("system status: the broker did not answer", exc_info=True)
        return None


def requests_by_hour(hours=24, now=None):
    """[{"hour", "total", "errors", "slow"}], oldest first; None when the counter store does not answer. `slow` leaves
    out the 5xx, which have no latency recorded."""
    now = (now or datetime.now(UTC)).replace(minute=0, second=0, microsecond=0)
    marks = [now - timedelta(hours=i) for i in reversed(range(hours))]
    try:
        raw = obs.read_hours(marks)
    except Exception:
        logger.warning("system status: counter store unreachable", exc_info=True)
        return None
    fast_edges = {str(e) for e in obs.BUCKETS_MS if e <= SLOW_MS}
    out = []
    for mark, counts in zip(marks, raw, strict=True):
        row = {"hour": mark, "total": 0, "errors": 0, "slow": 0}
        for field, n in counts.items():
            kind, *labels = field.split(obs.SEP)
            if kind == "http":
                row["total"] += n
                row["errors"] += n if labels[-1] == "5xx" else 0
            elif kind == "http_le" and labels[-1] not in fast_edges:
                row["slow"] += n
        out.append(row)
    return out


def outbound_calls(now=None):
    """[{"service", "calls", "failures", "over"}] over the current and the previous clock hour; None when the counter
    store does not answer. `over`: what the administrators are told of."""
    now = now or datetime.now(UTC)
    try:
        raw = obs.read_hours([now - timedelta(hours=1), now])
    except Exception:
        logger.warning("system status: counter store unreachable", exc_info=True)
        return None
    rows = {s: {"service": s, "calls": 0, "failures": 0} for s in outbound.SERVICES}
    for counts in raw:
        for field, n in counts.items():
            kind, *labels = field.split(obs.SEP)
            if kind == "outbound" and labels[0] in rows:
                rows[labels[0]]["calls"] += n
                rows[labels[0]]["failures"] += n if labels[1] != "ok" else 0
    for row in rows.values():
        row["over"] = (row["service"] not in OUTBOUND_UNTOLD and row["failures"] >= OUTBOUND_MIN
                       and 100 * row["failures"] >= OUTBOUND_PERCENT * row["calls"])
    return list(rows.values())


def snapshot():
    obs.flush()  # this process's own last seconds; the others' arrive within 10 s
    return {
        "redis": redis_memory(),
        "queues": queues(),
        "requests": requests_by_hour(),
        "outbound": outbound_calls(),
        "webhooks_pending": EventWebhookDelivery.objects.filter(status=EventWebhookStatus.PENDING).count(),
        "pushes_unsent": PushDelivery.objects.filter(status__in=(PushStatus.QUEUED, PushStatus.SENDING)).count(),
        "overdue_jobs": len(list(overdue_jobs())),
        "thresholds": {"redis_percent": REDIS_MEMORY_PERCENT, "queue_waiting": QUEUE_BACKLOG,
                       "error_percent": ERROR_PERCENT, "slow_ms": SLOW_MS},
    }


def problems():
    """[(notice kind, what it is about, params)] of what is over its threshold now."""
    found = []
    memory = redis_memory()
    if memory and (memory["percent"] or 0) >= REDIS_MEMORY_PERCENT:
        found.append(("redis_memory_high", "redis", {"percent": memory["percent"]}))
    found += [("queue_backlog", f"queue:{q['name']}", {"queue": q["name"], "count": q["waiting"]})
              for q in queues() or [] if q["waiting"] >= QUEUE_BACKLOG]
    recent = requests_by_hour(hours=2) or []
    total, errors = sum(r["total"] for r in recent), sum(r["errors"] for r in recent)
    if errors >= ERROR_MIN and 100 * errors >= ERROR_PERCENT * total:
        found.append(("error_rate_high", "requests", {"percent": round(100 * errors / total), "count": errors}))
    found += [("outbound_failing", f"outbound:{r['service']}",
               {"service": r["service"], "count": r["failures"], "percent": round(100 * r["failures"] / r["calls"])})
              for r in outbound_calls() or [] if r["over"]]
    given_up = QueuedJob.objects.filter(state=JobState.FAILED, finished_at__gt=timezone.now() - timedelta(days=1)).count()
    if given_up:
        found.append(("jobs_given_up", "jobs", {"count": given_up}))
    return found
