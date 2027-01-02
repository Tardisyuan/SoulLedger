"""「系统状态」 and its alerts (2027-01-02): Redis memory, queue backlog, 5xx share (apps/scheduler/system_status.py)."""
from datetime import UTC, datetime, timedelta

import pytest
import requests
from django.utils import timezone
from rest_framework.test import APIClient

from apps.authentication.models import User
from apps.core import obs, outbound
from apps.notifications.models import UserNotification
from apps.scheduler import faults, system_status
from apps.scheduler.models import JobState, QueuedJob
from apps.tenants.models import Tenant
from tests.conftest import sign_in

pytestmark = pytest.mark.django_db
URL = "/api/v1/scheduler/jobs/system-status/"
MB = 1024 * 1024


def _client(user):
    client = APIClient()
    sign_in(client, user)
    return client


@pytest.fixture
def system_admin():
    return User.objects.create_user(username="ss_sys", password="x", role="SYSTEM_ADMIN")


@pytest.fixture
def quiet(monkeypatch):
    """Every source below its threshold; a test raises one of them."""
    values = {"memory": {"used": 10 * MB, "limit": 192 * MB, "percent": 5},
              "queues": [{"name": "celery", "waiting": 0}], "hours": [{"total": 1000, "errors": 19, "slow": 0}], "outbound": {}}
    real = obs.read_hours
    monkeypatch.setattr(obs, "read_hours", lambda marks: [values["outbound"], {}] if len(marks) == 2 else real(marks))
    monkeypatch.setattr(system_status, "redis_memory", lambda: values["memory"])
    monkeypatch.setattr(system_status, "queues", lambda: values["queues"])
    monkeypatch.setattr(system_status, "requests_by_hour", lambda hours=24, now=None: values["hours"])
    return values


def test_only_the_system_administrator_reads_it(system_admin):
    hall = Tenant.objects.get_or_create(code="CN_DIYU", defaults={"display_name": "Diyu"})[0]
    hall_admin = User.objects.create_user(username="ss_hall", password="x", role="ADMIN", tenant=hall)
    assert _client(hall_admin).get(URL).status_code == 403
    body = _client(system_admin).get(URL).json()
    assert body["redis"]["used"] > 0
    assert {q["name"] for q in body["queues"]} == {"celery", "batch", "outbound"}
    assert len(body["requests"]) == 24
    assert [r["service"] for r in body["outbound"]] == list(outbound.SERVICES)


def test_the_hours_are_read_back_as_they_were_counted(monkeypatch):
    monkeypatch.setattr(obs, "key", lambda name: f"ss-test:{name}")
    now = datetime(2001, 2, 3, 4, 30, tzinfo=UTC)
    client = obs._redis()
    bucket = f"ss-test:obs:h:{now:%Y%m%d%H}"
    try:
        client.hset(bucket, mapping={"http|GET|souls/|2xx": 90, "http|POST|souls/|5xx": 10,
                                     "http_le|GET|souls/|800": 80, "http_le|GET|souls/|1500": 7,
                                     "http_le|GET|souls/|inf": 3, "ws|open": 5})
        last = system_status.requests_by_hour(now=now)
        assert len(last) == 24 and last[-1]["hour"] == now.replace(minute=0)
        assert {k: last[-1][k] for k in ("total", "errors", "slow")} == {"total": 100, "errors": 10, "slow": 10}
        assert last[0]["total"] == 0 and last[0]["hour"] == now.replace(minute=0) - timedelta(hours=23)
    finally:
        client.delete(bucket)


def test_nothing_is_said_while_everything_is_under_its_limit(quiet, system_admin):
    assert system_status.problems() == []
    assert faults.remind() == 0


@pytest.mark.parametrize("source, value, kind", [
    ("memory", {"used": 150 * MB, "limit": 192 * MB, "percent": 78}, "redis_memory_high"),
    ("queues", [{"name": "batch", "waiting": 500}], "queue_backlog"),
    ("hours", [{"total": 300, "errors": 5, "slow": 0}, {"total": 100, "errors": 15, "slow": 0}], "error_rate_high"),
    ("outbound", {"outbound|expo|ok": 10, "outbound|expo|timeout": 4, "outbound|expo|http_5xx": 6}, "outbound_failing"),
])
def test_one_notice_a_day_for_each_thing_over_its_limit(quiet, system_admin, source, value, kind):
    quiet[source] = value
    assert faults.remind() >= 1  # the seeded administrator is told too
    notice = UserNotification.objects.get(user=system_admin)
    assert notice.params["kind"] == kind and "{{" not in notice.title + notice.message
    assert faults.remind() == 0, "told twice on one day"


def test_a_source_that_does_not_answer_is_not_an_alert_and_not_a_zero(monkeypatch, settings, system_admin):
    settings.REDIS_URL = settings.CELERY_BROKER_URL = "redis://127.0.0.1:1/0"
    assert system_status.redis_memory() is None
    assert system_status.requests_by_hour() is None
    assert system_status.outbound_calls() is None


@pytest.mark.parametrize("counts", [
    {"outbound|expo|timeout": 9},  # too few
    {"outbound|expo|timeout": 10, "outbound|expo|ok": 11},  # under half
    {"outbound|webhook|http_5xx": 500},  # a hall's own endpoint: `webhook_gave_up` tells that
    {"outbound|ops_alert|connection": 500},
])
def test_these_outside_failures_raise_no_alarm(quiet, counts):
    quiet["outbound"] = counts
    assert system_status.problems() == []
    assert sum(r["failures"] for r in system_status.outbound_calls()) == sum(n for k, n in counts.items() if "|ok" not in k)


def test_both_hours_are_added_up(monkeypatch):
    monkeypatch.setattr(obs, "read_hours", lambda marks: [{"outbound|smtp|ok": 2, "outbound_ms|smtp": 900},
                                                          {"outbound|smtp|other": 1, "http|GET|x|5xx": 9}])
    row = next(r for r in system_status.outbound_calls() if r["service"] == "smtp")
    assert row == {"service": "smtp", "calls": 3, "failures": 1, "over": False}


def test_a_dead_service_goes_from_the_call_to_the_notice(monkeypatch, system_admin):
    """The whole path through the real counter store: failing calls, flush, the alarm."""
    monkeypatch.setattr(obs, "key", lambda name: f"ss-test-outbound:{name}")
    monkeypatch.setattr(system_status, "requests_by_hour", lambda hours=24, now=None: [])
    obs._reset_for_tests()
    try:
        for _ in range(system_status.OUTBOUND_MIN):
            with pytest.raises(requests.ConnectTimeout), outbound.watched("matrix"):
                raise requests.ConnectTimeout("https://token@host")
        assert obs.flush()
        faults.remind()
        notice = UserNotification.objects.get(user=system_admin, params__kind="outbound_failing")
        assert notice.params["service"] == "matrix" and notice.params["count"] == system_status.OUTBOUND_MIN
    finally:
        client = obs._redis()
        client.delete(*client.keys("ss-test-outbound:*"))
        obs._reset_for_tests()


def test_work_given_up_after_every_attempt_is_told(quiet):
    job = QueuedJob.objects.create(task="workflow.announce", state=JobState.FAILED, finished_at=timezone.now())
    assert system_status.problems() == [("jobs_given_up", "jobs", {"count": 1})]
    QueuedJob.objects.filter(pk=job.pk).update(finished_at=timezone.now() - timedelta(days=2))
    assert system_status.problems() == []
