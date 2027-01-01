"""`apps/scheduler/jobs.py`: work asked for in a transaction is done once it commits, whatever dies in between.

`tests/conftest.py` runs a job in place when its message is sent; the tests here replace `apply_async` to lose it.
"""
from datetime import timedelta
from unittest import mock

import pytest
from django.core import mail
from django.db import transaction
from django.utils import timezone

from apps.authentication import officer_invite, officer_reset
from apps.authentication.models import User
from apps.notifications.fanout import notify_later
from apps.notifications.models import UserNotification
from apps.scheduler import jobs
from apps.scheduler.models import JobState, QueuedJob
from apps.scheduler.tasks import run_job

pytestmark = pytest.mark.django_db

KEY = "authentication.send_account_letter"


@pytest.fixture
def sent():
    """Messages to the broker, kept instead of delivered."""
    with mock.patch.object(run_job, "apply_async") as apply_async:
        yield apply_async


@pytest.fixture
def officer(cn_tenant):
    return User.objects.create_user(username="job_officer", email="job@example.org", password="x", role="JUDGE",
                                    tenant=cn_tenant)


@pytest.fixture
def calls(monkeypatch):
    """What the handler did; `calls.script` holds the errors it raises first."""
    class Calls(list):
        script = []

    made = Calls()

    def handler(**args):
        made.append(args)
        if made.script:
            raise made.script.pop(0)

    monkeypatch.setattr("apps.authentication.tasks.send_account_letter", handler)
    return made


def _job(**args):
    return jobs.enqueue(KEY, **{"user_id": 1, "kind": "changed", **args})


def _six_minutes_pass():
    QueuedJob.objects.update(next_at=timezone.now() - timedelta(minutes=6))


def test_a_lost_message_is_sent_again_by_the_sweep(calls, django_capture_on_commit_callbacks):
    with (mock.patch.object(run_job, "apply_async", side_effect=ConnectionError("broker down")),
          django_capture_on_commit_callbacks(execute=True)):
        job = _job()
    assert calls == []
    assert jobs.sweep()["sent"] == 0, "a job just written is not late yet"
    _six_minutes_pass()
    assert jobs.sweep()["sent"] == 1
    assert calls == [{"user_id": 1, "kind": "changed"}]
    job.refresh_from_db()
    assert (job.state, job.args) == (JobState.DONE, {})


def test_a_second_delivery_does_nothing(calls):
    """Mutation: drop `state=QUEUED` from the claim in `run` -> the handler runs twice."""
    job = _job()
    assert jobs.run(job.pk) == JobState.DONE
    assert jobs.run(job.pk) is None
    assert len(calls) == 1


def test_a_delivery_during_the_run_does_nothing(calls, monkeypatch):
    job = _job()
    during = []
    monkeypatch.setattr("apps.authentication.tasks.send_account_letter", lambda **_: during.append(jobs.run(job.pk)))
    assert jobs.run(job.pk) == JobState.DONE
    assert during == [None]


def test_a_worker_that_died_in_mid_run_is_replaced_after_its_claim_is_old(calls):
    job = _job()
    calls.script = [SystemExit()]  # no `except Exception` sees it: the process is gone
    with pytest.raises(SystemExit):
        jobs.run(job.pk)
    job.refresh_from_db()
    assert job.state == JobState.RUNNING
    assert jobs.sweep()["sent"] == 0, "a live worker may still hold it"
    assert len(calls) == 1
    now = timezone.now()
    QueuedJob.objects.filter(pk=job.pk).update(claimed_at=now - jobs.STALE_CLAIM - timedelta(seconds=1))
    assert jobs.sweep()["sent"] == 1
    job.refresh_from_db()
    assert (job.state, job.attempts, len(calls)) == (JobState.DONE, 2, 2)


def test_a_late_worker_does_not_close_the_job_another_one_took_over(calls, monkeypatch):
    job = _job()
    other = "00000000-0000-4000-8000-000000000001"
    monkeypatch.setattr("apps.authentication.tasks.send_account_letter",
                        lambda **_: QueuedJob.objects.filter(pk=job.pk).update(claim_token=other))
    jobs.run(job.pk)
    job.refresh_from_db()
    assert job.state == JobState.RUNNING


def test_a_failure_waits_longer_each_time_and_ends(calls, sent):
    job = _job()
    calls.script = [OSError("smtp: job@example.org refused")] * jobs.MAX_ATTEMPTS
    waits = []
    for _ in range(jobs.MAX_ATTEMPTS):
        QueuedJob.objects.filter(pk=job.pk).update(next_at=timezone.now())
        jobs.run(job.pk)
        waits += [c.kwargs["countdown"] for c in sent.call_args_list]
        sent.reset_mock()
    assert waits == [60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]
    job.refresh_from_db()
    assert (job.state, job.last_error) == (JobState.FAILED, "OSError"), "the address is not stored"
    assert jobs.run(job.pk) is None


def test_a_retry_is_not_taken_before_its_time(calls):
    job = _job()
    calls.script = [OSError()]
    assert jobs.run(job.pk) == JobState.QUEUED
    assert jobs.run(job.pk) is None
    assert len(calls) == 1


def test_a_rolled_back_transaction_leaves_no_job(calls, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True), pytest.raises(ZeroDivisionError), transaction.atomic():
        _job()
        raise ZeroDivisionError
    assert not QueuedJob.objects.exists() and calls == []


def test_one_open_job_per_key_and_a_new_one_after_it_is_done(calls):
    first, second = (_job(dedupe_key="k") for _ in range(2))
    assert first.pk == second.pk
    jobs.run(first.pk)
    assert _job(dedupe_key="k").pk != first.pk


def test_a_round_of_notices_that_broke_off_is_finished_without_repeats(officer, cn_tenant, monkeypatch, sent):
    """Mutation: drop the key in `NotificationHandler` -> the first reader has two notices."""
    other = User.objects.create_user(username="job_other", password="x", role="JUDGE", tenant=cn_tenant)
    notify_later([officer, other], notification_type="SYSTEM", related_resource="soul", related_id="s",
                 params={"kind": "soul_missing", "soul": "甲"})
    job = QueuedJob.objects.get()
    pushed = []
    monkeypatch.setattr("apps.events.handlers.websocket_handler.WebSocketHandler.handle",
                        lambda self, e: e.payload.get("_suppressed") or pushed.append(e.user_ids[0]))
    real = UserNotification.all_objects.get_or_create

    def second_insert_fails(**kwargs):
        if kwargs["user"].pk == other.pk:
            raise OSError("database went away")
        return real(**kwargs)

    with mock.patch.object(UserNotification.all_objects, "get_or_create", second_insert_fails):
        assert jobs.run(job.pk) == JobState.QUEUED, "a notice was lost and the job said it was done"
    QueuedJob.objects.update(next_at=timezone.now())
    assert jobs.run(job.pk) == JobState.DONE
    rows = UserNotification.objects.filter(related_id="s").values_list("user_id", flat=True)
    assert sorted(rows) == sorted([officer.pk, other.pk])
    assert pushed.count(officer.pk) == 1 and other.pk in pushed


def test_a_rebirth_round_survives_a_lost_message(cn_tenant, admin_user, sent):
    """Who is told of an application and its decision is written with them. Mutation: put `_tell_soul` back on
    `on_commit` -> no row is there while the broker is down."""
    from apps.workflow.models import ApprovalWorkflow
    from tests.test_rebirth_seats import LIST, rebirth_ready_soul

    account, client = rebirth_ready_soul(cn_tenant, name="甲")
    made = client.post(LIST, {"desired_form": "HUMAN"}, format="json")
    assert made.status_code == 201, made.data
    flow = ApprovalWorkflow._base_manager.get(rebirth_application__pk=made.data["id"])
    asked = QueuedJob.objects.get(task="workflow.announce")
    assert str(asked.args["workflow_id"]) == str(flow.pk)
    while flow.current_node_id:
        flow.complete_node(flow.current_node_id, "PASSED", "", user=admin_user)
        flow.refresh_from_db()

    rows = QueuedJob.objects.filter(task="notifications.fan_out")
    told = {r.args["kind"]: r.args["users"] for r in rows}
    assert told.keys() == {"rebirth_status_approved", "rebirth_ready"}
    assert told["rebirth_status_approved"] == [account.user_id]
    assert admin_user.pk in told["rebirth_ready"] and account.user_id not in told["rebirth_ready"]
    assert not UserNotification.objects.filter(params__kind="rebirth_ready").exists(), "nothing was delivered"
    for row in rows:
        assert jobs.run(row.pk) == JobState.DONE
    assert UserNotification.objects.filter(user=admin_user, params__kind="rebirth_ready").count() == 1


def test_no_link_and_no_address_is_in_the_arguments(officer, sent, cn_tenant, django_capture_on_commit_callbacks):
    invited = User.objects.create_user(username="job_new", email="new@example.org", password=None, role="JUDGE",
                                       tenant=cn_tenant)
    with django_capture_on_commit_callbacks(execute=True):
        officer_invite.stamp_and_send(invited, actor=officer)
        officer_reset.send_verification(officer)
    assert [(j.task, j.args) for j in QueuedJob.objects.order_by("created_at")] == [
        ("authentication.send_invite", {"user_id": invited.pk}),
        ("authentication.send_verification", {"user_id": officer.pk})]
    assert mail.outbox == []
    for job in QueuedJob.objects.all():
        jobs.run(job.pk)
    assert ["token=" in m.body for m in mail.outbox] == [True, True]


def test_push_and_matrix_jobs_wait_in_the_outbound_queue_and_mail_does_not(sent, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        jobs.enqueue("officer_app.send_todo_push", user_id=1, target=None)
        jobs.enqueue("chat.end_matrix_sessions", account_id=1)
        _job()
    assert [c.kwargs.get("queue") for c in sent.call_args_list] == ["outbound", "outbound", None]
    sent.reset_mock()
    _six_minutes_pass()
    jobs.sweep()
    assert sorted(str(c.kwargs.get("queue")) for c in sent.call_args_list) == ["None", "outbound", "outbound"]


def test_every_key_names_a_function():
    from django.utils.module_loading import import_string

    assert all(callable(import_string(path)) for path in jobs.HANDLERS.values())


def test_the_sweep_drops_finished_jobs_after_thirty_days(calls, sent):
    """Open jobs stay however old; finished ones go."""
    old = timezone.now() - timedelta(days=31)
    gone, kept, still_open = _job(), _job(), _job()
    QueuedJob.objects.filter(pk=gone.pk).update(state=JobState.DONE, finished_at=old)
    QueuedJob.objects.filter(pk=kept.pk).update(state=JobState.DONE, finished_at=timezone.now())
    QueuedJob.objects.filter(pk=still_open.pk).update(created_at=old)
    assert jobs.sweep()["pruned"] == 1
    assert set(QueuedJob.objects.values_list("pk", flat=True)) == {kept.pk, still_open.pk}


@pytest.mark.sharded
@pytest.mark.django_db(databases="__all__", transaction=True)
def test_a_job_finds_the_row_it_is_about_on_another_shard():
    """Asked for in a Greek hall: the job is on control, the soul it is about on civ_greek, and the worker has neither
    hall nor database in its context. Rolled back, there is no job."""
    from tests.shard_support import HAS_SHARDS

    if not HAS_SHARDS:
        pytest.skip("needs the four civ_* aliases (--ds=config.settings_sharded)")
    from apps.souls.models import Soul
    from tests.test_sharded_writes import GREEK, _assign, _halls, _in_hall, cut

    hall = _halls()["GREEK"]
    _assign("GREEK")
    admin = User.objects.create_user(username="job_greek_admin", password="x", role="ADMIN", tenant=hall)

    def ask(fail=False):
        with _in_hall(hall), transaction.atomic():
            soul = Soul.objects.create(name="希腊通知", tenant=hall)
            notify_later([admin], notification_type="CITY_GOD_CASE_RECEIVED",
                         params={"soul": soul.name, "city_god": "x"}, visible=soul,
                         related_resource="soul", related_id=soul.pk)
            if fail:
                raise RuntimeError
        return soul

    with cut(), mock.patch.object(run_job, "apply_async") as apply_async:
        with pytest.raises(RuntimeError):
            ask(fail=True)
        assert not QueuedJob.objects.exists() and not apply_async.called
        soul = ask()
        assert Soul._base_manager.using(GREEK).filter(pk=soul.pk).exists()
        job = QueuedJob.objects.using("default").get()
        assert jobs.run(job.pk) == JobState.DONE
        assert UserNotification.objects.filter(user=admin, related_id=str(soul.pk)).count() == 1
