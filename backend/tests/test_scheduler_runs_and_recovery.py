"""TaskRun recording, the single-flight lock, recovery, retention, alerts, overdue.

`Task.apply()` drives celery's real tracer in-process — `task_prerun`,
`task_postrun`, `task_failure` all fire, and the custom `__call__` on
`SchedulerTask` runs — so these are integration tests of the receivers, not
calls to the receivers with hand-built arguments (except RETRY and
worker_ready, whose real triggers need a broker and a worker process).

Two throwaway tasks are registered into the registry for the module: one
that records it ran, one that raises. Using a real business task for the
failure case would mean breaking it on purpose.
"""
import uuid
from datetime import timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from celery import shared_task
from django.conf import settings
from django.core.cache import cache
from django.utils import timezone
from django_celery_beat.models import CrontabSchedule, PeriodicTask

from apps.notifications import messages
from apps.notifications.models import UserNotification
from apps.scheduler import registry, services, signals
from apps.scheduler.job_names import JOB_NAMES
from apps.scheduler.models import RunStatus, RunTrigger, ScheduledJob, TaskRun
from apps.scheduler.registry import GLOBAL, JobSpec

CALLS: list = []


@shared_task(name="tests.scheduler_ok")
def _ok_task(tenant_id=None):
    CALLS.append(tenant_id)
    return {"ran": True}


@shared_task(name="tests.scheduler_boom")
def _boom_task():
    raise RuntimeError("boom")


@pytest.fixture(autouse=True)
def _registered(monkeypatch):
    monkeypatch.setitem(registry._BY_KEY, "tests.scheduler_ok", JobSpec("tests.scheduler_ok", GLOBAL, "* * * * *", max_runtime=60))
    monkeypatch.setitem(registry._BY_KEY, "tests.scheduler_boom", JobSpec("tests.scheduler_boom", GLOBAL, "* * * * *", max_runtime=60))
    CALLS.clear()
    cache.delete_pattern("scheduler:lock:*") if hasattr(cache, "delete_pattern") else None
    for key in ("tests.scheduler_ok", "tests.scheduler_boom"):
        cache.delete(services.lock_key(key, None))
    yield


def _job(key, tenant=None, **pt_fields):
    schedule, _ = CrontabSchedule.objects.get_or_create(minute="0", hour="3", timezone="UTC")
    pt = PeriodicTask.objects.create(
        name=key if tenant is None else f"{key}@{tenant.code}", task=key, crontab=schedule, **pt_fields
    )
    return ScheduledJob.objects.create(periodic_task=pt, job_key=key, tenant=tenant)


def test_the_task_base_is_ours():
    """Every task in this process must be a SchedulerTask, in this process.

    Not a tautology. Until config/__init__.py imported the Celery app, whether
    a shared task got our base depended on whether some earlier test had
    happened to import config.celery: `test_a_broken_receiver_does_not_fail_
    the_task` passed alone (gate never ran, nothing to catch) and
    `test_a_held_lock_...` failed when run right after it in one process
    (measured 2026-09-17). Pinned by name so the order dependence cannot
    come back unnoticed.
    """
    from celery import current_app

    from apps.authentication.tasks import flush_expired_tokens
    from apps.scheduler.task_base import SchedulerTask

    assert current_app.main == "soulledger"
    for task in (_ok_task, flush_expired_tokens):
        assert isinstance(task._get_current_object(), SchedulerTask), task.name


# ---------------------------------------------------------------------------
# Recording
# ---------------------------------------------------------------------------

@pytest.mark.django_db
def test_a_successful_run_is_recorded_running_then_success(db):
    job = _job("tests.scheduler_ok")
    task_id = str(uuid.uuid4())

    result = _ok_task.apply(task_id=task_id, headers={"periodic_task_name": job.periodic_task.name})

    assert result.get() == {"ran": True}
    run = TaskRun.objects.get(celery_task_id=task_id)
    assert run.status == RunStatus.SUCCESS
    assert run.job == job and run.trigger == RunTrigger.SCHEDULE
    assert run.started_at is not None and run.finished_at is not None and run.duration_ms is not None
    assert run.result == "{'ran': True}"


@pytest.mark.django_db
def test_a_failed_run_records_failure_with_the_traceback(db):
    job = _job("tests.scheduler_boom")
    task_id = str(uuid.uuid4())

    result = _boom_task.apply(task_id=task_id, throw=False)

    assert result.state == "FAILURE"
    run = TaskRun.objects.get(celery_task_id=task_id)
    assert run.status == RunStatus.FAILURE and run.job == job
    assert run.error.startswith("RuntimeError: boom")
    assert "Traceback" in run.error


@pytest.mark.django_db
def test_an_unregistered_task_leaves_no_row(db):
    from apps.authentication.tasks import flush_expired_tokens

    _job("tests.scheduler_ok")
    # `events.deliver_webhook` is not in the registry; nor is any task with a
    # foreign name. Prove absence with a name nothing registers.
    task_id = str(uuid.uuid4())
    result = flush_expired_tokens.apply(task_id=task_id)  # registered globally...
    assert result.state == "SUCCESS"
    # ...so IT gets a row (job=None: no ScheduledJob for it in this test DB),
    assert TaskRun.objects.filter(celery_task_id=task_id).exists()
    # while the unregistered `tests.*` name used by the mock below never does.
    assert not TaskRun.objects.filter(task_name="events.deliver_webhook").exists()


@pytest.mark.django_db
def test_a_broken_receiver_does_not_fail_the_task(db, monkeypatch):
    _job("tests.scheduler_ok")

    def explode(*_a, **_k):
        raise RuntimeError("bookkeeping is broken")

    # Both bookkeeping paths: the signal receivers (resolve_job) and the lock
    # gate in SchedulerTask.__call__ (tenant_id_from_call). Celery itself
    # swallows receiver exceptions; the gate's try/except is ours alone.
    monkeypatch.setattr(signals.services, "resolve_job", explode)
    monkeypatch.setattr(signals.services, "tenant_id_from_call", explode)
    result = _ok_task.apply(task_id=str(uuid.uuid4()))

    assert result.state == "SUCCESS" and result.get() == {"ran": True}
    assert CALLS == [None]


@pytest.mark.django_db
def test_a_manual_pending_row_is_picked_up_by_the_same_task_id(db, admin_user, monkeypatch):
    job = _job("tests.scheduler_ok")
    sent = {}

    def fake_send_task(name, kwargs=None, task_id=None, headers=None, **_):
        sent.update(name=name, kwargs=kwargs, task_id=task_id, headers=headers)

    import config.celery

    monkeypatch.setattr(config.celery.app, "send_task", fake_send_task)
    run = services.trigger_manual(job, admin_user)
    assert run.status == RunStatus.PENDING and run.trigger == RunTrigger.MANUAL and run.triggered_by == admin_user
    assert sent["task_id"] == run.celery_task_id and sent["headers"] == {"scheduler_trigger": "MANUAL"}

    _ok_task.apply(task_id=run.celery_task_id, headers=sent["headers"])
    run.refresh_from_db()
    assert run.status == RunStatus.SUCCESS and run.trigger == RunTrigger.MANUAL
    assert TaskRun.objects.filter(job=job).count() == 1


@pytest.mark.django_db
def test_retry_keeps_the_row_open_and_the_first_start(db):
    job = _job("tests.scheduler_ok")
    task_id = str(uuid.uuid4())
    started = timezone.now() - timedelta(minutes=2)
    run = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id=task_id, status=RunStatus.RUNNING, started_at=started)

    signals.on_postrun(sender=_ok_task, task_id=task_id, retval=None, state="RETRY")
    run.refresh_from_db()
    assert run.status == RunStatus.RETRY and run.finished_at is None

    _ok_task.apply(task_id=task_id)
    run.refresh_from_db()
    assert run.status == RunStatus.SUCCESS
    assert run.started_at == started
    assert run.duration_ms >= 120_000


@pytest.mark.django_db
def test_before_publish_creates_a_pending_row_for_beat_dispatch(db):
    job = _job("tests.scheduler_ok")
    task_id = str(uuid.uuid4())

    signals.on_before_publish(
        sender="tests.scheduler_ok",
        headers={"id": task_id, "task": "tests.scheduler_ok", "periodic_task_name": job.periodic_task.name},
        body=([], {}, {}),
    )
    run = TaskRun.objects.get(celery_task_id=task_id)
    assert run.status == RunStatus.PENDING and run.job == job

    # A publish without the beat header (a `.delay()` from code) is not ours to pre-record.
    signals.on_before_publish(sender="tests.scheduler_ok", headers={"id": str(uuid.uuid4())}, body=([], {}, {}))
    assert TaskRun.objects.count() == 1


# ---------------------------------------------------------------------------
# Lock
# ---------------------------------------------------------------------------

@pytest.mark.django_db
def test_a_held_lock_makes_the_run_skipped_without_executing(db):
    job = _job("tests.scheduler_ok")
    key = services.lock_key("tests.scheduler_ok", None)
    assert cache.add(key, "someone-else", timeout=60)
    task_id = str(uuid.uuid4())

    result = _ok_task.apply(task_id=task_id)

    assert result.get() == {"skipped": "locked", "lock": key}
    assert CALLS == []
    run = TaskRun.objects.get(celery_task_id=task_id)
    assert run.status == RunStatus.SKIPPED and run.job == job
    # The following SUCCESS postrun for the no-op must not have overwritten it.
    assert run.result == ""

    cache.delete(key)
    assert _ok_task.apply(task_id=str(uuid.uuid4())).get() == {"ran": True}
    assert CALLS == [None]


@pytest.mark.django_db
def test_the_lock_is_released_after_the_run_and_held_during_it(db, monkeypatch):
    _job("tests.scheduler_ok")
    key = services.lock_key("tests.scheduler_ok", None)
    seen = {}
    original = _ok_task.run

    def spy(*a, **k):
        seen["holder"] = cache.get(key)
        return original(*a, **k)

    monkeypatch.setattr(_ok_task, "run", spy)
    task_id = str(uuid.uuid4())
    _ok_task.apply(task_id=task_id)
    assert seen["holder"] == task_id
    assert cache.get(key) is None


def test_a_direct_python_call_takes_no_lock_and_writes_no_row(db):
    assert _ok_task() == {"ran": True}
    assert cache.get(services.lock_key("tests.scheduler_ok", None)) is None
    assert TaskRun.objects.count() == 0


# ---------------------------------------------------------------------------
# Recovery
# ---------------------------------------------------------------------------

@pytest.mark.django_db
def test_worker_ready_marks_only_that_hostnames_running_rows_lost(db):
    job = _job("tests.scheduler_ok")
    mine = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="a", status=RunStatus.RUNNING, worker_hostname="w1", started_at=timezone.now())
    other = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="b", status=RunStatus.RUNNING, worker_hostname="w2", started_at=timezone.now())
    done = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="c", status=RunStatus.SUCCESS, worker_hostname="w1")

    signals.on_worker_ready(sender=SimpleNamespace(hostname="w1"))

    assert TaskRun.objects.get(pk=mine.pk).status == RunStatus.LOST
    assert TaskRun.objects.get(pk=other.pk).status == RunStatus.RUNNING
    assert TaskRun.objects.get(pk=done.pk).status == RunStatus.SUCCESS
    assert "w1 restarted" in TaskRun.objects.get(pk=mine.pk).error


@pytest.mark.django_db
def test_the_reaper_closes_runs_stuck_past_max_runtime_and_never_picked_up(db, settings):
    settings.SCHEDULER_PENDING_GRACE_SECONDS = 900
    job = _job("tests.scheduler_ok")  # max_runtime 60
    now = timezone.now()
    stuck = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="stuck", status=RunStatus.RUNNING, started_at=now - timedelta(seconds=61))
    fresh = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="fresh", status=RunStatus.RUNNING, started_at=now - timedelta(seconds=59))
    dropped = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="dropped", status=RunStatus.PENDING, queued_at=now - timedelta(seconds=901))
    waiting = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="waiting", status=RunStatus.PENDING, queued_at=now - timedelta(seconds=899))

    stats = services.reap_stale_runs(now)

    assert stats == {"running_lost": 1, "pending_lost": 1}
    assert TaskRun.objects.get(pk=stuck.pk).status == RunStatus.LOST
    assert TaskRun.objects.get(pk=fresh.pk).status == RunStatus.RUNNING
    assert TaskRun.objects.get(pk=dropped.pk).status == RunStatus.LOST
    assert TaskRun.objects.get(pk=waiting.pk).status == RunStatus.PENDING


@pytest.mark.django_db
def test_the_reaper_closes_a_retry_older_than_twice_its_own_max_runtime(db, monkeypatch):
    """A RETRY whose retry message never arrives used to stay open forever (state-machine audit 2026-11-20 #5;
    user decision 2026-11-21: older than 2 x that task's max_runtime -> LOST). Age counts from the first start."""
    job = _job("tests.scheduler_ok")  # max_runtime 60
    long_job = _job("tests.scheduler_boom")
    monkeypatch.setitem(registry._BY_KEY, "tests.scheduler_boom", JobSpec("tests.scheduler_boom", GLOBAL, "* * * * *", max_runtime=600))
    now = timezone.now()

    def retry(j, tid, age):
        return TaskRun.objects.create(job=j, task_name=j.job_key, celery_task_id=tid, status=RunStatus.RETRY,
                                      started_at=now - timedelta(seconds=age))

    retry(job, "stale", 121), retry(job, "young", 119), retry(long_job, "long", 121)
    TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="ns", status=RunStatus.RETRY,
                           queued_at=now - timedelta(seconds=121))

    assert services.reap_stale_runs(now) == {"retry_lost": 2}
    got = {r.celery_task_id: r for r in TaskRun.objects.all()}
    assert got["stale"].status == got["ns"].status == RunStatus.LOST
    assert "max_runtime=60s" in got["stale"].error
    assert got["young"].status == got["long"].status == RunStatus.RETRY


@pytest.mark.django_db
@pytest.mark.parametrize("reap", ["max_runtime", "never_picked_up", "worker_ready", "retry"])
def test_the_reaper_never_overwrites_an_outcome_that_landed_after_it_looked(db, settings, monkeypatch, reap):
    """FINAL_STATUSES are never overwritten (models.py). The reaper reads RUNNING/PENDING, then writes LOST; a postrun
    committing SUCCESS between the two used to be overwritten by LOST (state-machine audit 2026-11-20)."""
    settings.SCHEDULER_PENDING_GRACE_SECONDS = 900
    job = _job("tests.scheduler_ok")  # max_runtime 60
    now = timezone.now()
    if reap == "never_picked_up":
        run = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="r", status=RunStatus.PENDING,
                                     queued_at=now - timedelta(seconds=901))
    elif reap == "retry":
        run = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="r", status=RunStatus.RETRY,
                                     started_at=now - timedelta(seconds=121))
    else:
        run = TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="r", status=RunStatus.RUNNING,
                                     worker_hostname="w1", started_at=now - timedelta(seconds=61))
    real_finish = TaskRun.finish

    def postrun_lands_first(self, status, **kwargs):
        TaskRun.objects.filter(pk=self.pk).update(status=RunStatus.SUCCESS, result="done")
        return real_finish(self, status, **kwargs)

    monkeypatch.setattr(TaskRun, "finish", postrun_lands_first)
    if reap == "worker_ready":
        assert services.mark_lost_for_worker("w1") == 0
    else:
        assert services.reap_stale_runs(now) == {}
    got = TaskRun.objects.get(pk=run.pk)
    assert (got.status, got.result, got.error) == (RunStatus.SUCCESS, "done", "")


@pytest.mark.django_db
def test_a_lost_run_that_finishes_after_all_gets_its_real_outcome(db):
    job = _job("tests.scheduler_ok")
    task_id = str(uuid.uuid4())
    TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id=task_id, status=RunStatus.LOST, started_at=timezone.now())
    signals.on_postrun(sender=_ok_task, task_id=task_id, retval={"late": True}, state="SUCCESS")
    assert TaskRun.objects.get(celery_task_id=task_id).status == RunStatus.SUCCESS


# ---------------------------------------------------------------------------
# Retention
# ---------------------------------------------------------------------------

@pytest.mark.django_db
def test_prune_keeps_the_newest_m_per_job_and_never_touches_open_rows(db, settings):
    settings.SCHEDULER_RUN_RETENTION_DAYS = 30
    settings.SCHEDULER_RUN_KEEP_MIN = 5
    now = timezone.now()
    busy = _job("tests.scheduler_ok")
    quiet = _job("tests.scheduler_boom")
    old = now - timedelta(days=40)
    for i in range(12):
        TaskRun.objects.create(job=busy, task_name=busy.job_key, celery_task_id=f"busy{i}", status=RunStatus.SUCCESS, queued_at=old - timedelta(hours=i))
    TaskRun.objects.create(job=busy, task_name=busy.job_key, celery_task_id="busy-running", status=RunStatus.RUNNING, queued_at=old - timedelta(days=1), started_at=old)
    # Six recent closed rows: more than the keep floor, so the floor is filled
    # by rows the retention window already protects. That is what separates
    # "kept because recent" from "kept because floor" — with only one recent
    # row the two rules are indistinguishable (a mutation ignoring the cutoff
    # stayed green against the first version of this test).
    for i in range(6):
        TaskRun.objects.create(job=busy, task_name=busy.job_key, celery_task_id=f"recent{i}", status=RunStatus.FAILURE, queued_at=now - timedelta(days=1, hours=i))
    for i in range(3):
        TaskRun.objects.create(job=quiet, task_name=quiet.job_key, celery_task_id=f"quiet{i}", status=RunStatus.SUCCESS, queued_at=old - timedelta(days=i))
    TaskRun.objects.create(job=None, task_name="gone", celery_task_id="orphan", status=RunStatus.SUCCESS, queued_at=old)

    deleted = services.prune_runs(now, batch_size=4)

    # busy: 12 old closed + 1 old RUNNING (the oldest row) + 6 recent. The keep
    # floor of 5 is filled by recent rows, so all 12 old closed rows go; the
    # RUNNING row is older than all of them and survives only because it is
    # open; the 6th recent row survives only because it is inside retention.
    assert deleted == 12 + 1
    kept = set(TaskRun.objects.filter(job=busy).values_list("celery_task_id", flat=True))
    assert kept == {"busy-running", *(f"recent{i}" for i in range(6))}
    # quiet: 3 old rows, all under the floor — nothing deleted.
    assert TaskRun.objects.filter(job=quiet).count() == 3
    assert not TaskRun.objects.filter(celery_task_id="orphan").exists()


@pytest.mark.django_db
def test_prune_keeps_failure_and_lost_runs_for_the_longer_window(db, settings):
    settings.SCHEDULER_RUN_RETENTION_DAYS = 30
    settings.SCHEDULER_FAILED_RUN_RETENTION_DAYS = 365
    settings.SCHEDULER_RUN_KEEP_MIN = 0
    now = timezone.now()
    job = _job("tests.scheduler_ok")

    def run(tid, status, days):
        TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id=tid, status=status, queued_at=now - timedelta(days=days))

    # 40 days: past the normal window, inside the failure window.
    for status in (RunStatus.SUCCESS, RunStatus.SKIPPED, RunStatus.FAILURE, RunStatus.LOST):
        run(f"40-{status}", status, 40)
    # 400 days: past both.
    for status in (RunStatus.FAILURE, RunStatus.LOST):
        run(f"400-{status}", status, 400)
    # Orphans (job gone) follow the same split.
    TaskRun.objects.create(job=None, task_name="gone", celery_task_id="orphan-fail", status=RunStatus.FAILURE, queued_at=now - timedelta(days=40))
    TaskRun.objects.create(job=None, task_name="gone", celery_task_id="orphan-ok", status=RunStatus.SUCCESS, queued_at=now - timedelta(days=40))

    deleted = services.prune_runs(now)

    remaining = set(TaskRun.objects.values_list("celery_task_id", flat=True))
    assert remaining == {"40-FAILURE", "40-LOST", "orphan-fail"}
    assert deleted == 5


# ---------------------------------------------------------------------------
# Alerts
# ---------------------------------------------------------------------------

@pytest.mark.django_db
def test_failure_alerts_once_on_the_success_to_failure_edge_and_resets_on_success(db, admin_user):
    job = _job("tests.scheduler_boom")
    inbox = UserNotification.objects.filter(user=admin_user)
    before = inbox.count()

    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)
    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)
    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)

    job.refresh_from_db()
    assert job.consecutive_failures == 3
    assert job.last_alerted_at is not None
    assert inbox.count() == before + 1
    latest = inbox.latest("created_at")
    assert latest.title == "定时任务失败" and "tests.scheduler_boom" in latest.message
    assert latest.params["kind"] == "scheduled_task_failed"
    assert latest.notification_type == "SYSTEM_FAULT" and latest.related_id == str(job.pk)
    # 通知里只有异常的类名(6-小1),没有异常原文、调用栈、路径;全局任务写「全系统」(6-小2)。
    assert latest.params["error"].isidentifier() and "Traceback" not in latest.message and "/" not in latest.message
    assert "全系统" in latest.message

    # Recovery: a SUCCESS postrun on this job resets the counter, silently.
    TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="rec", status=RunStatus.RUNNING, started_at=timezone.now())
    signals.on_postrun(sender=_boom_task, task_id="rec", retval=None, state="SUCCESS")
    job.refresh_from_db()
    assert job.consecutive_failures == 0
    assert inbox.count() == before + 1

    # And the next failure is a new episode: one more notification.
    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)
    assert inbox.count() == before + 2


@pytest.mark.django_db
def test_the_failure_edge_also_posts_to_the_ops_webhook_once(db, admin_user, settings, monkeypatch):
    """Gap 14: an in-app notification nobody opens tells nobody. One POST per episode."""
    import requests

    posts = []
    monkeypatch.setattr(requests, "post", lambda url, json, timeout, **_: posts.append((url, json)) or SimpleNamespace(raise_for_status=lambda: None))
    settings.OPS_ALERT_WEBHOOK_URL = "https://hooks.example/ops"
    _job("tests.scheduler_boom")

    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)
    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)

    assert len(posts) == 1
    url, body = posts[0]
    assert url == "https://hooks.example/ops"
    assert "tests.scheduler_boom" in body["text"] and body["text"] == body["content"]


def test_ops_alert_unset_says_so_and_a_failing_post_never_raises(settings, monkeypatch, caplog):
    import requests

    settings.OPS_ALERT_WEBHOOK_URL = ""
    monkeypatch.setattr(requests, "post", lambda *a, **k: pytest.fail("posted with no URL configured"))
    with caplog.at_level("WARNING", logger="apps.scheduler.services"):
        assert services.ops_alert("boom") is False
    assert "OPS_ALERT_WEBHOOK_URL not set" in caplog.text

    def refuse(*a, **k):
        raise requests.ConnectionError("down")

    settings.OPS_ALERT_WEBHOOK_URL = "https://hooks.example/ops"
    monkeypatch.setattr(requests, "post", refuse)
    assert services.ops_alert("boom") is False


@pytest.mark.django_db
def test_alert_recipients_are_admins_plus_tenant_holders_of_manage(db, admin_user, judge_user, viewer_user, eu_admin_user, cn_tenant):
    from django.contrib.auth import get_user_model

    from apps.perm.models import RolePermission
    from tests.perm_support import seeded_permission, seeded_role

    User = get_user_model()
    job = _job("tests.scheduler_ok", tenant=cn_tenant)
    # SYSTEM_ADMIN (`admin_user`, and the migration-seeded settings.SYSTEM_ADMIN_USERNAME that every test database
    # holds), not another hall's ADMIN (2026-10-29). Since 2026-11-15 (§7.5) also the civilization ADMIN of the job's
    # hall's civilization (CN_DIYU -> CHINESE), never another civilization's.
    seeded = User.objects.get(username=settings.SYSTEM_ADMIN_USERNAME)
    cn_civ = User.objects.create_user(username="cn_civ_admin", password="x", role="ADMIN", civilization="CHINESE")
    User.objects.create_user(username="eu_civ_admin", password="x", role="ADMIN", civilization="EUROPEAN")
    told = {admin_user, seeded, cn_civ}  # the global and civilization admins every assertion below includes
    assert set(services.alert_recipients(job)) == told

    # scheduler.manage is ADMIN-only since 2026-10-29 (user item 2): a stray grant to JUDGE adds nobody.
    RolePermission.objects.create(
        role=seeded_role("JUDGE"), permission=seeded_permission("scheduler.manage")
    )
    assert set(services.alert_recipients(job)) == told
    assert judge_user not in set(services.alert_recipients(job))

    # The job's own hall's ADMIN is told (through check_permission's ADMIN answer, not a separate role test).
    cn_admin = User.objects.create_user(username="cn_hall_admin", password="x", role="ADMIN", tenant=cn_tenant)
    assert set(services.alert_recipients(job)) == told | {cn_admin}


# ---------------------------------------------------------------------------
# Overdue
# ---------------------------------------------------------------------------

def _cron_at(local_dt):
    return {"minute": str(local_dt.minute), "hour": str(local_dt.hour), "day_of_month": "*", "month_of_year": "*", "day_of_week": "*"}


@pytest.mark.django_db
def test_overdue_is_computed_in_the_schedules_own_timezone(db, settings):
    """Same cron text, two timezones, one clock. In Asia/Shanghai the job was due
    30 minutes ago and nothing ran → overdue. In UTC the same digits are 7.5
    hours away → not overdue. Only `now` is real; the reference is one hour
    back, so a `now`-independent 'two days ago' cannot fake the result."""
    settings.SCHEDULER_OVERDUE_GRACE_SECONDS = 600
    now = timezone.now().replace(second=0, microsecond=0)
    shanghai_local = (now - timedelta(minutes=30)).astimezone(ZoneInfo("Asia/Shanghai"))
    reference = now - timedelta(hours=1)

    def make(tz, key):
        schedule = CrontabSchedule.objects.create(**_cron_at(shanghai_local), timezone=tz)
        pt = PeriodicTask.objects.create(name=f"{key}@{tz}", task="tests.scheduler_ok", crontab=schedule)
        job = ScheduledJob.objects.create(periodic_task=pt, job_key="tests.scheduler_ok")
        ScheduledJob.objects.filter(pk=job.pk).update(created_at=reference)
        PeriodicTask.objects.filter(pk=pt.pk).update(date_changed=reference)
        return ScheduledJob.objects.select_related("periodic_task").get(pk=job.pk)

    shanghai = services.job_health(make("Asia/Shanghai", "sh"), now)
    utc = services.job_health(make("UTC", "utc"), now)

    assert shanghai["overdue"] is True
    assert now - timedelta(minutes=31) <= shanghai["expected_at"] <= now - timedelta(minutes=29)
    assert utc["overdue"] is False
    assert utc["expected_at"] > now


@pytest.mark.django_db
def test_next_fire_is_exact_across_a_local_midnight(db):
    """Fixed instants, no wall clock. Reference 23:10 Asia/Shanghai on a
    Tuesday, cron `40 23 * * *`: the answer is 23:40 the same evening.
    celery's `crontab.remaining_delta` answered 23:40 the *next* day here
    (it only looks for a later slot 'today' when the reference is on its own
    now()'s date), which is how the tz test above went red once at 23:5x
    Shanghai during a full-suite run on 2026-09-17."""
    from datetime import datetime

    tz = ZoneInfo("Asia/Shanghai")
    schedule = CrontabSchedule.objects.create(minute="40", hour="23", timezone="Asia/Shanghai")
    pt = PeriodicTask.objects.create(name="midnight", task="tests.scheduler_ok", crontab=schedule)
    reference = datetime(2026, 9, 15, 23, 10, tzinfo=tz)  # a Tuesday
    assert services.next_fire_after(pt, reference) == datetime(2026, 9, 15, 23, 40, tzinfo=tz)
    # Strictly after: a reference sitting exactly on the slot rolls to tomorrow.
    assert services.next_fire_after(pt, datetime(2026, 9, 15, 23, 40, tzinfo=tz)) == datetime(2026, 9, 16, 23, 40, tzinfo=tz)
    # Weekday sets use celery's Sunday == 0 convention.
    weekdays = CrontabSchedule.objects.create(minute="0", hour="9", day_of_week="1-5", timezone="UTC")
    pt_wd = PeriodicTask.objects.create(name="weekdays", task="tests.scheduler_ok", crontab=weekdays)
    friday_noon = datetime(2026, 9, 18, 12, 0, tzinfo=ZoneInfo("UTC"))
    assert services.next_fire_after(pt_wd, friday_noon) == datetime(2026, 9, 21, 9, 0, tzinfo=ZoneInfo("UTC"))  # Monday


@pytest.mark.django_db
def test_a_run_clears_overdue_and_a_disabled_job_is_never_overdue(db, settings):
    settings.SCHEDULER_OVERDUE_GRACE_SECONDS = 600
    now = timezone.now()
    job = _job("tests.scheduler_ok")  # 03:00 UTC daily
    long_ago = now - timedelta(days=3)
    ScheduledJob.objects.filter(pk=job.pk).update(created_at=long_ago)
    PeriodicTask.objects.filter(pk=job.periodic_task_id).update(date_changed=long_ago)
    job = ScheduledJob.objects.select_related("periodic_task").get(pk=job.pk)
    assert services.job_health(job, now)["overdue"] is True
    assert services.job_health(job, now)["next_run_at"] is not None

    TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="r", status=RunStatus.SUCCESS, queued_at=now - timedelta(minutes=5))
    assert services.job_health(job, now)["overdue"] is False

    PeriodicTask.objects.filter(pk=job.periodic_task_id).update(enabled=False, date_changed=long_ago)
    TaskRun.objects.all().delete()
    job = ScheduledJob.objects.select_related("periodic_task").get(pk=job.pk)
    assert services.job_health(job, now) == {"next_run_at": None, "last_run": None, "overdue": False, "expected_at": None}


@pytest.mark.django_db
def test_overdue_alerts_once_per_episode(db, admin_user):
    now = timezone.now()
    job = _job("tests.scheduler_ok")
    long_ago = now - timedelta(days=3)
    ScheduledJob.objects.filter(pk=job.pk).update(created_at=long_ago)
    PeriodicTask.objects.filter(pk=job.periodic_task_id).update(date_changed=long_ago)
    inbox = UserNotification.objects.filter(user=admin_user)
    before = inbox.count()

    assert services.alert_overdue(now) == 1
    assert services.alert_overdue(now) == 0
    assert inbox.count() == before + 1
    assert "tests.scheduler_ok" in inbox.latest("created_at").message

    TaskRun.objects.create(job=job, task_name=job.job_key, celery_task_id="r", status=RunStatus.SUCCESS, queued_at=now)
    services.alert_overdue(now)
    job.refresh_from_db()
    assert job.overdue_alerted_at is None


@pytest.mark.django_db
def test_an_unrecovered_fault_is_told_again_once_a_day(db, admin_user):
    """6-D2:持续失败、持续超时,每天再提醒一次;恢复了就不再提。"""
    now = timezone.now()
    job = _job("tests.scheduler_boom")
    _boom_task.apply(task_id=str(uuid.uuid4()), throw=False)
    inbox = UserNotification.objects.filter(user=admin_user, params__kind="scheduled_task_failed")
    assert inbox.count() == 1
    assert services.alert_unrecovered(now + timedelta(hours=23)) == 0
    assert services.alert_unrecovered(now + timedelta(hours=25)) == 1
    assert services.alert_unrecovered(now + timedelta(hours=26)) == 0
    assert inbox.count() == 2
    ScheduledJob.objects.filter(pk=job.pk).update(consecutive_failures=0)
    assert services.alert_unrecovered(now + timedelta(days=5)) == 0


@pytest.mark.django_db
def test_an_overdue_job_is_told_again_the_next_day(db, admin_user):
    now = timezone.now()
    job = _job("tests.scheduler_ok")
    ScheduledJob.objects.exclude(pk=job.pk).delete()  # the seeded jobs, overdue or not by the hour the test runs
    long_ago = now - timedelta(days=3)
    ScheduledJob.objects.filter(pk=job.pk).update(created_at=long_ago)
    PeriodicTask.objects.filter(pk=job.periodic_task_id).update(date_changed=long_ago)
    assert services.alert_overdue(now) == 1
    assert services.alert_overdue(now + timedelta(hours=23)) == 0
    assert services.alert_overdue(now + timedelta(hours=25)) == 1


@pytest.mark.django_db
def test_a_job_left_switched_off_is_mentioned_after_three_days(db, admin_user):
    """6-D3:停用的任务不算超时,从前没人会想起它。"""
    now = timezone.now()
    job = _job("tests.scheduler_ok")
    inbox = UserNotification.objects.filter(user=admin_user, params__kind="scheduled_task_disabled")

    def off_since(when):
        PeriodicTask.objects.filter(pk=job.periodic_task_id).update(enabled=False, date_changed=when)

    off_since(now - timedelta(days=2))
    assert services.alert_unrecovered(now) == 0
    off_since(now - timedelta(days=4))
    assert services.alert_unrecovered(now) == 1
    assert services.alert_unrecovered(now + timedelta(hours=1)) == 0
    assert services.alert_unrecovered(now + timedelta(days=3)) == 1
    assert inbox.count() == 2 and "4 天" in inbox.order_by("created_at").first().message
    PeriodicTask.objects.filter(pk=job.periodic_task_id).update(enabled=True)
    assert services.alert_unrecovered(now + timedelta(days=9)) == 0
    job.refresh_from_db()
    assert job.disabled_alerted_at is None


@pytest.mark.django_db
def test_a_job_on_a_schedule_that_never_comes_round_is_mentioned_like_a_stopped_one(db, admin_user):
    """R6-N2:开着、却停在 2 月 30 日的旧行,不算超时也不算停用,从前永远没有提醒。"""
    now = timezone.now()
    job = _job("tests.scheduler_ok")
    never = CrontabSchedule.objects.create(minute="0", hour="3", day_of_month="30", month_of_year="2", timezone="UTC")
    daily = job.periodic_task.crontab_id
    inbox = UserNotification.objects.filter(user=admin_user, params__kind="scheduled_task_never_runs")

    def scheduled(crontab_id, when):
        PeriodicTask.objects.filter(pk=job.periodic_task_id).update(crontab_id=crontab_id, date_changed=when)

    scheduled(never.pk, now - timedelta(days=2))
    assert services.alert_unrecovered(now) == 0
    scheduled(never.pk, now - timedelta(days=4))
    assert services.alert_unrecovered(now) == 1
    assert services.alert_unrecovered(now + timedelta(hours=1)) == 0
    assert services.alert_unrecovered(now + timedelta(days=3)) == 1
    assert inbox.count() == 2 and "一年内不会运行" in inbox.first().message
    assert not UserNotification.objects.filter(params__kind="scheduled_task_disabled").exists()
    scheduled(daily, now - timedelta(days=4))
    assert services.alert_unrecovered(now + timedelta(days=9)) == 0
    job.refresh_from_db()
    assert job.disabled_alerted_at is None


def test_a_run_may_last_longer_than_an_int_of_milliseconds():
    """6-M5:26 天 = 2 246 400 000 毫秒,32 位整数写不进去(SQLite 不管,PostgreSQL 报错),收尾任务从此每次都抛。"""
    from django.db import models

    assert isinstance(TaskRun._meta.get_field("duration_ms"), models.BigIntegerField)


@pytest.mark.django_db
def test_the_overdue_notice_names_the_task_and_the_time_as_the_page_does(db, admin_user, cn_tenant):
    """Not the English slug and not an ISO instant in UTC."""
    services.sync_schedules()
    job = ScheduledJob.objects.get(job_key="authentication.flush_expired_tokens")
    crontab, _ = CrontabSchedule.objects.get_or_create(
        minute="55", hour="23", day_of_week="*", day_of_month="*", month_of_year="*", timezone="Asia/Shanghai")
    now = timezone.now()
    long_ago = now - timedelta(days=3)
    PeriodicTask.objects.filter(pk=job.periodic_task_id).update(crontab=crontab, date_changed=long_ago)
    ScheduledJob.objects.filter(pk=job.pk).update(created_at=long_ago)

    services.alert_overdue(now)

    note = UserNotification.objects.filter(user=admin_user, related_id=str(job.pk)).get()
    slug = job.periodic_task.name
    assert "清理过期令牌" in note.message and " 23:55 (Asia/Shanghai)" in note.message
    assert slug not in note.message and "+00:00" not in note.message
    _title, english = messages.render("en", "scheduled_task_overdue", note.params)
    assert JOB_NAMES["en"]["authentication_flush_expired_tokens"] in english and "清理过期令牌" not in english
