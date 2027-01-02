"""One-off work that must survive the process that asked for it: a mail, a push, a round of notices.

`transaction.on_commit(lambda: task.delay(...))` loses the work when the process dies after the commit, when the broker
is down, or when the worker dies with the message. Here the request writes a `QueuedJob` row in its own transaction
(no commit, no job) and the message carries the row's id. The row, not the message, says whether the work is done:

* `run` claims the row with one conditional UPDATE, so a second delivery finds nothing to do;
* a failure puts it back with a longer wait each time (`MAX_ATTEMPTS`, then FAILED);
* `sweep` (every 5 minutes) sends again what nobody picked up, and takes back the claims of dead workers.

AT LEAST ONCE. A worker that dies between the send and DONE leaves a claim that is taken back, and the work is done
again. Per key, what a repeat costs is written in `HANDLERS`. In-app notices repeat nothing: see `running`.

Arguments are ids and message parameters, never a password, a code, a token or a link that carries one: the handler
reads or makes those itself.
"""
import logging
import uuid
from contextvars import ContextVar
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import F
from django.utils import timezone
from django.utils.module_loading import import_string

from apps.audit.retention import BATCH_SIZE, purge_in_batches
from apps.core.shard_reads import FANOUT, read_context
from apps.scheduler.models import JobState, QueuedJob
from apps.scheduler.registry import route_task
from apps.tenants.managers import get_current_tenant, set_current_tenant
from apps.tenants.models import Tenant

logger = logging.getLogger(__name__)

#: Job key -> the function that does it. The comment says what a repeat after a crash in mid-send does.
HANDLERS = {
    # One more "N items waiting" on the same phone, with the count of that moment.
    "officer_app.send_todo_push": "apps.officer_app.push.send_todo_push",
    # The notices repeat nothing; the audit row is written last, in one transaction with nothing else.
    "authentication.notify_password_help": "apps.authentication.tasks.notify_password_help",
    # One more copy of the same letter. It carries no secret.
    "authentication.send_account_letter": "apps.authentication.tasks.send_account_letter",
    # One more letter with another link; both work until one of them is used.
    "authentication.send_invite": "apps.authentication.officer_invite.send_invite",
    "authentication.send_verification": "apps.authentication.officer_reset.send_verification_mail",
    # One more copy; after a finished send the cache entry is gone and a repeat sends nothing.
    "soul_accounts.send_contact_email_changed": "apps.soul_accounts.contact_email.send_changed_notice",
    # One more copy of the same password to the same address; a credential already SENT sends nothing.
    "soul_accounts.send_credential": "apps.soul_accounts.services.send_credential",
    # Synapse answers the second logout / deactivation as it did the first.
    "chat.end_matrix_sessions": "apps.chat.identity.logout_everywhere",
    "chat.deactivate_matrix": "apps.chat.services.deactivate_matrix_job",
    # In-app notices: a row each person already has is neither written nor pushed again.
    "notifications.fan_out": "apps.notifications.fanout.fan_out",
    "workflow.announce": "apps.workflow.notices.announce",
    "workflow.notify_designated": "apps.workflow.notices.notify_designated",
    "workflow.notify_pick_tasks": "apps.workflow.segments.notify_pick_tasks",
    "workflow.notify_segment": "apps.workflow.segments.notify_segment",
}

MAX_ATTEMPTS = 10
#: Wait after the n-th failure: min(30 * 2^n s, 1 hour), as soul push does. Ten attempts span about four hours.
BACKOFF_BASE_SECONDS = 30
BACKOFF_CAP_SECONDS = 3600
#: A claim older than this belongs to a dead worker: above Celery's hard limit, which ends a live one.
STALE_CLAIM = timedelta(seconds=settings.CELERY_TASK_TIME_LIMIT + 240)
#: Due this long and still not claimed: the message is lost, or never left.
STALE_QUEUED = timedelta(minutes=5)
#: The web server that wrote `next_at` and the worker that reads it have two clocks.
CLOCK_SLACK = timedelta(seconds=30)
#: Finished jobs are kept this long. What they did is in the business rows.
KEEP_FINISHED = timedelta(days=30)
#: Messages one sweep sends. 20,000 every 5 minutes is 5.7 million a day.
SWEEP_LIMIT = 20_000

#: The job whose handler is running. `NotificationHandler` derives each notice's key from it, and reports a notice it
#: could not write (`notice_lost`): the event bus swallows that error, and the job must be tried again.
running: ContextVar[QueuedJob | None] = ContextVar("running_job", default=None)


class NoticeLostError(Exception):
    """A notice of this job was not written."""


def enqueue(task: str, *, dedupe_key: str | None = None, **args) -> QueuedJob:
    """Write the job in the caller's transaction; send it once that commits. `dedupe_key`: while an open job has the
    key, this answers that one instead of writing a second."""
    if task not in HANDLERS:
        raise KeyError(task)
    row = {"task": task, "args": args, "hall_id": getattr(get_current_tenant(), "pk", None)}
    if dedupe_key is None:
        job = QueuedJob.objects.create(**row)
    else:
        job, created = QueuedJob.objects.get_or_create(
            dedupe_key=dedupe_key, state__in=[JobState.QUEUED, JobState.RUNNING], defaults=row)
        if not created:
            return job
    # Control's own commit: sharded, it is the last one, and the row is there.
    transaction.on_commit(lambda: _send(job.pk, task), using="default")
    return job


def withdraw(task: str, **args) -> int:
    """Nobody needs the waiting jobs with these arguments any more: they end undone. -> how many. One a worker has
    already claimed runs on."""
    return QueuedJob.objects.filter(task=task, state=JobState.QUEUED, **{f"args__{k}": v for k, v in args.items()}).update(
        state=JobState.DONE, args={}, finished_at=timezone.now())


def _send(job_id, task, countdown=None) -> bool:
    from apps.scheduler.tasks import run_job  # cycle: tasks imports this module

    try:
        run_job.apply_async(args=[str(job_id)], countdown=countdown, **(route_task(task) or {}))
    except Exception:  # noqa: BLE001 -- the row is committed; the sweep sends it
        logger.warning("job %s (%s): not sent, left to the sweep", job_id, task, exc_info=False)
        return False
    return True


def run(job_id) -> str | None:
    """Claim the job and do it. -> its state afterwards, or None when it was not there to claim."""
    now = timezone.now()
    token = uuid.uuid4()
    if not QueuedJob.objects.filter(pk=job_id, state=JobState.QUEUED, next_at__lte=now + CLOCK_SLACK).update(
            state=JobState.RUNNING, claim_token=token, claimed_at=now, attempts=F("attempts") + 1):
        return None
    job = QueuedJob.objects.get(pk=job_id)
    mine = QueuedJob.objects.filter(pk=job_id, claim_token=token, state=JobState.RUNNING)
    try:
        _call(job)
    except Exception as exc:  # noqa: BLE001 -- recorded, tried again
        # The class only: the text of a mail error can hold the address.
        error = type(exc).__name__[:200]
        if job.attempts >= MAX_ATTEMPTS:
            logger.error("job %s (%s): given up after %s attempts: %s", job.pk, job.task, job.attempts, error)
            mine.update(state=JobState.FAILED, last_error=error, finished_at=timezone.now())
            return JobState.FAILED
        wait = min(BACKOFF_BASE_SECONDS * 2 ** job.attempts, BACKOFF_CAP_SECONDS)
        logger.warning("job %s (%s): attempt %s failed: %s", job.pk, job.task, job.attempts, error)
        if mine.update(state=JobState.QUEUED, last_error=error, next_at=timezone.now() + timedelta(seconds=wait)):
            _send(job.pk, job.task, countdown=wait)
        return JobState.QUEUED
    mine.update(state=JobState.DONE, args={}, last_error="", finished_at=timezone.now())
    return JobState.DONE


def _call(job) -> None:
    """The handler, reading every hall (ids may be another civilization's) and with the hall that asked on the audit
    rows, as in the request."""
    handler = import_string(HANDLERS[job.task])
    outer = get_current_tenant()
    job.notice_lost = False
    token = running.set(job)
    set_current_tenant(Tenant.objects.filter(pk=job.hall_id).first() if job.hall_id else None)
    try:
        with read_context(FANOUT):  # MASTER merges only inside a transaction
            handler(**job.args)
    finally:
        set_current_tenant(outer)
        running.reset(token)
    if job.notice_lost:
        raise NoticeLostError(job.task)


def sweep(now=None, limit=SWEEP_LIMIT) -> dict:
    now = now or timezone.now()
    stale = QueuedJob.objects.filter(state=JobState.RUNNING, claimed_at__lt=now - STALE_CLAIM)
    # A job that kills its worker every time must end too.
    failed = stale.filter(attempts__gte=MAX_ATTEMPTS).update(
        state=JobState.FAILED, last_error="WorkerLost", finished_at=now)
    stale.update(state=JobState.QUEUED, last_error="WorkerLost", next_at=now - STALE_QUEUED)
    due = list(QueuedJob.objects.filter(state=JobState.QUEUED, next_at__lte=now - STALE_QUEUED)
               .order_by("next_at").values_list("pk", "task")[:limit])
    # Behind the rest of the line until the next sweeps, so a full queue does not get the same rows every time.
    QueuedJob.objects.filter(pk__in=[pk for pk, _ in due], state=JobState.QUEUED).update(next_at=now)
    sent = 0
    for pk, task in due:
        if not _send(pk, task):
            break  # the broker is down: the next sweep finds them
        sent += 1
    pruned = purge_in_batches(QueuedJob.objects.filter(finished_at__lt=now - KEEP_FINISHED), BATCH_SIZE)
    return {"sent": sent, "failed": failed, "pruned": pruned}
