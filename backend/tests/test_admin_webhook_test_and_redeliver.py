"""「发测试事件」与「重投」(审计 2026-10-17 第 14 条):`POST admin-webhooks/<id>/test/`、
`POST webhook-deliveries/<id>/redeliver/`。

两个都走真投递同一条路:先写一行 `EventWebhookDelivery`,**提交后**才入队(事务回滚时什么都不发)。
重投新写一行、原行不动;只收不会再自动重试的失败(ABANDONED,或 FAILED 且已到次数上限),
还在重试的 409 `not_finished` —— 否则就是重复投递。停用的 webhook 两个都 409 `webhook_inactive`。
只给 ADMIN(与这两扇门的其余动作同一个守卫)。
"""
from unittest.mock import patch

import pytest
from rest_framework import status

from apps.events.models import EventWebhookDelivery, EventWebhookStatus
from tests.test_admin_webhooks import _key, _webhook
from tests.test_death_sync import _jwt_client

ADMIN_URL = "/api/v1/death-sync/admin-webhooks/"
DELIVERIES_URL = "/api/v1/death-sync/webhook-deliveries/"
DELAY = "apps.events.tasks.deliver_event_webhook.delay"


@pytest.fixture(autouse=True)
def _nothing_else_is_broken(monkeypatch):
    """`faults.remind` also reads counters other tests have flushed to this Redis."""
    monkeypatch.setattr("apps.scheduler.system_status.problems", lambda: [])


@pytest.fixture
def hall(db):
    from django.contrib.auth import get_user_model

    from apps.tenants.models import Tenant

    tenant = Tenant.objects.get_or_create(code="WHT_CN", defaults={"display_name": "WHT"})[0]
    User = get_user_model()
    admin = User.objects.create_user(username="wht_admin", password="x", role="ADMIN", tenant=tenant)
    judge = User.objects.create_user(username="wht_judge", password="x", role="JUDGE", tenant=tenant)
    hook = _webhook(tenant, _key(tenant, "WHT key")[0], max_retries=3)
    return {"tenant": tenant, "admin": _jwt_client(admin, tenant), "judge": _jwt_client(judge, tenant), "hook": hook}


def _delivery(hall, **extra):
    return EventWebhookDelivery.objects.create(
        webhook=hall["hook"], tenant=hall["tenant"], domain="death_sync", event_type="DEATH_SYNC_PROCESSED",
        payload_json={"event_type": "DEATH_SYNC_PROCESSED", "payload": {"soul_id": "s"}}, **extra,
    )


def test_send_test_records_a_webhook_test_delivery_and_enqueues_it_after_commit(hall, django_capture_on_commit_callbacks):
    with patch(DELAY) as delay, django_capture_on_commit_callbacks(execute=False) as callbacks:
        resp = hall["admin"].post(f"{ADMIN_URL}{hall['hook'].pk}/test/")
        assert resp.status_code == status.HTTP_201_CREATED, resp.data
        delay.assert_not_called()  # 还没提交
    row = EventWebhookDelivery.objects.get(pk=resp.data["id"])
    assert (row.event_type, row.status, row.webhook_id) == ("WEBHOOK_TEST", EventWebhookStatus.PENDING, hall["hook"].pk)
    assert row.payload_json["payload"]["test"] is True
    assert "payload_json" not in resp.data
    with patch(DELAY) as delay:
        for callback in callbacks:
            callback()
    delay.assert_called_once_with(str(row.pk))


def test_send_test_refuses_a_disabled_webhook_and_a_non_admin(hall):
    assert hall["judge"].post(f"{ADMIN_URL}{hall['hook'].pk}/test/").status_code == status.HTTP_403_FORBIDDEN
    hall["hook"].is_active = False
    hall["hook"].save(update_fields=["is_active"])
    resp = hall["admin"].post(f"{ADMIN_URL}{hall['hook'].pk}/test/")
    assert resp.status_code == status.HTTP_409_CONFLICT and resp.data["code"] == "webhook_inactive"
    assert not EventWebhookDelivery.objects.filter(event_type="WEBHOOK_TEST").exists()


@pytest.mark.parametrize("state, attempt", [(EventWebhookStatus.ABANDONED, 4), (EventWebhookStatus.FAILED, 4)])
def test_redeliver_a_finished_failure_writes_a_new_row_and_leaves_the_old_one(
    hall, state, attempt, django_capture_on_commit_callbacks,
):
    old = _delivery(hall, status=state, attempt=attempt, error="RuntimeError: HTTP 502")
    with patch(DELAY) as delay, django_capture_on_commit_callbacks(execute=True):
        resp = hall["admin"].post(f"{DELIVERIES_URL}{old.pk}/redeliver/")
    assert resp.status_code == status.HTTP_201_CREATED, resp.data
    new = EventWebhookDelivery.objects.get(pk=resp.data["id"])
    assert new.pk != old.pk and new.payload_json == old.payload_json and new.event_type == old.event_type
    assert (new.status, new.attempt) == (EventWebhookStatus.PENDING, 0)
    old.refresh_from_db()
    assert (old.status, old.attempt, old.error) == (state, attempt, "RuntimeError: HTTP 502")
    delay.assert_called_once_with(str(new.pk))
    # 连点两次从前建出两条、对方收到两次(6-小9 = 1-小9)。
    assert old.redelivered_at is not None
    again = hall["admin"].post(f"{DELIVERIES_URL}{old.pk}/redeliver/")
    assert (again.status_code, again.data["code"]) == (status.HTTP_409_CONFLICT, "already_redelivered")
    assert EventWebhookDelivery.objects.filter(webhook=hall["hook"]).count() == 2


@pytest.mark.parametrize("state, attempt", [
    (EventWebhookStatus.FAILED, 1),  # 还会自动重试
    (EventWebhookStatus.SUCCESS, 1),
    (EventWebhookStatus.PENDING, 0),
])
def test_redeliver_refuses_what_is_not_a_finished_failure(hall, state, attempt):
    row = _delivery(hall, status=state, attempt=attempt)
    with patch(DELAY) as delay:
        resp = hall["admin"].post(f"{DELIVERIES_URL}{row.pk}/redeliver/")
    assert resp.status_code == status.HTTP_409_CONFLICT and resp.data["code"] == "not_finished"
    assert EventWebhookDelivery.objects.filter(webhook=hall["hook"]).count() == 1
    delay.assert_not_called()


def test_redeliver_refuses_a_disabled_webhook_and_a_non_admin(hall):
    row = _delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=3)
    assert hall["judge"].post(f"{DELIVERIES_URL}{row.pk}/redeliver/").status_code == status.HTTP_403_FORBIDDEN
    hall["hook"].is_active = False
    hall["hook"].save(update_fields=["is_active"])
    resp = hall["admin"].post(f"{DELIVERIES_URL}{row.pk}/redeliver/")
    assert resp.status_code == status.HTTP_409_CONFLICT and resp.data["code"] == "webhook_inactive"


def test_redeliver_all_sends_every_given_up_one_once(hall, django_capture_on_commit_callbacks):
    """6-D4「全部重投」:只收已放弃、没重投过的;测试事件、别的端点、停用的端点不算。"""
    given_up = [_delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4) for _ in range(3)]
    _delivery(hall, status=EventWebhookStatus.FAILED, attempt=1)
    _delivery(hall, status=EventWebhookStatus.SUCCESS, attempt=1)
    test_event = _delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4)
    EventWebhookDelivery.objects.filter(pk=test_event.pk).update(event_type="WEBHOOK_TEST")
    off = _webhook(hall["tenant"], _key(hall["tenant"], "other")[0], url="https://1.1.1.1/x", is_active=False)
    EventWebhookDelivery.objects.create(webhook=off, tenant=hall["tenant"], domain="d", event_type="STATE_CHANGED",
                                        payload_json={}, status=EventWebhookStatus.ABANDONED, attempt=4)
    url = f"{DELIVERIES_URL}redeliver-all/"
    assert hall["judge"].post(url, {}, format="json").status_code == status.HTTP_403_FORBIDDEN
    with patch(DELAY) as delay, django_capture_on_commit_callbacks(execute=True):
        first = hall["admin"].post(url, {"webhook": str(hall["hook"].pk)}, format="json")
    assert (first.status_code, dict(first.data)) == (200, {"queued": 3, "remaining": 0})
    assert delay.call_count == 3
    assert hall["admin"].post(url, {}, format="json").data["queued"] == 0
    assert all(EventWebhookDelivery.objects.get(pk=r.pk).redelivered_at for r in given_up)


def test_redeliver_all_stays_in_the_callers_hall(hall):
    from django.contrib.auth import get_user_model

    from apps.tenants.models import Tenant

    other = Tenant.objects.get_or_create(code="WHT_EU", defaults={"display_name": "WHT EU"})[0]
    foreign = get_user_model().objects.create_user(username="wht_eu", password="x", role="ADMIN", tenant=other)
    _delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4)
    assert _jwt_client(foreign, other).post(f"{DELIVERIES_URL}redeliver-all/", {}, format="json").data["queued"] == 0


def test_giving_up_tells_the_administrators_once_a_day_until_it_delivers(hall):
    """6-M4 / 6-D2:放弃从前不告诉任何人。只写主机名,地址里可能带令牌。"""
    from datetime import timedelta

    from django.contrib.auth import get_user_model
    from django.utils import timezone

    from apps.notifications.models import UserNotification
    from apps.scheduler import faults

    system = get_user_model().objects.create_user(username="wht_sys", password="x", role="SYSTEM_ADMIN")
    hall["hook"].url = "https://hooks.example.com/t/secret-token"
    hall["hook"].save(update_fields=["url"])
    _delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4)
    assert faults.tell_webhook_gave_up(hall["hook"]) == 3  # 系统管理员(连同播种的 sysadmin)与本殿管理员
    assert faults.tell_webhook_gave_up(hall["hook"]) == 0  # 同一天只说一次,哪怕收件人删了那条
    UserNotification.objects.get(user=system).delete()  # as the inbox does: soft
    assert faults.tell_webhook_gave_up(hall["hook"]) == 0
    note = UserNotification.all_objects.get(user=system)
    assert note.notification_type == "SYSTEM_FAULT" and note.related_resource == "webhook"
    assert "hooks.example.com" in note.message and "secret-token" not in note.message
    assert faults.remind(timezone.now() + timedelta(hours=25)) == 3  # 还没恢复:第二天再说
    later = _delivery(hall, status=EventWebhookStatus.SUCCESS, attempt=1)
    EventWebhookDelivery.objects.filter(pk=later.pk).update(update_time=timezone.now() + timedelta(hours=26))
    assert faults.remind(timezone.now() + timedelta(hours=60)) == 0


@pytest.mark.parametrize("extra", [{"event_type": "WEBHOOK_TEST"}, {"redelivered_at": "now"}])
def test_nothing_is_said_while_nothing_is_left_to_redeliver(hall, extra):
    """R6 小1:只有测试事件失败、或都已重投还没结果时,从前天天提醒「有 0 条没有送到,可以全部重投」。"""
    from django.utils import timezone

    from apps.notifications.models import UserNotification
    from apps.scheduler import faults

    row = _delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4)
    EventWebhookDelivery.objects.filter(pk=row.pk).update(
        **{k: timezone.now() if v == "now" else v for k, v in extra.items()})
    assert faults.tell_webhook_gave_up(hall["hook"]) == 0 and faults.remind() == 0
    lost = [_delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4) for _ in range(2)]
    assert faults.remind() == len(faults.fault_recipients(hall["tenant"].pk)) > 0
    note = UserNotification.objects.filter(params__kind="webhook_gave_up").first()
    assert note.params["count"] == len(lost)


@pytest.mark.parametrize("field", ["is_active", "is_deleted"])
def test_a_delivery_row_says_when_its_webhook_is_off(hall, field):
    """R6 小2:停用或已删的端点,页面据此不再给「重投」。"""
    row = _delivery(hall, status=EventWebhookStatus.ABANDONED, attempt=4)

    def active():
        rows = hall["admin"].get(DELIVERIES_URL).data["results"]
        return next(r["webhook_active"] for r in rows if str(r["id"]) == str(row.pk))

    assert active() is True
    type(hall["hook"]).objects.filter(pk=hall["hook"].pk).update(**{field: field == "is_deleted"})
    assert active() is False


def test_mail_that_cannot_leave_is_told_to_the_system_administrators(db, monkeypatch):
    """6-M2 / 6-D2。收件地址本身被拒不算发信故障。"""
    import smtplib

    from django.contrib.auth import get_user_model
    from django.core.cache import cache
    from django.core.mail import EmailMultiAlternatives

    from apps.authentication.mail import mail_fault, send_neutral_mail
    from apps.notifications.models import UserNotification
    from apps.scheduler import faults

    system = get_user_model().objects.create_user(username="mail_sys", password="x", role="SYSTEM_ADMIN")
    cache.delete("mail:failing")

    def send():
        send_neutral_mail("s", "t", heading="h", rows=[], notes=[], to=["a@example.com"])

    def failing(error):
        def _send(self, *a, **k):
            raise error
        monkeypatch.setattr(EmailMultiAlternatives, "send", _send)

    try:
        failing(smtplib.SMTPRecipientsRefused({}))
        with pytest.raises(smtplib.SMTPRecipientsRefused):
            send()
        assert mail_fault() is None and faults.remind() == 0
        failing(ConnectionRefusedError("user:password@smtp"))
        with pytest.raises(ConnectionRefusedError):
            send()
        assert mail_fault() == "ConnectionRefusedError"
        assert faults.remind() == 2 and faults.remind() == 0
        assert "password" not in UserNotification.objects.get(user=system).message
        monkeypatch.setattr(EmailMultiAlternatives, "send", lambda self, *a, **k: 1)
        send()
        assert mail_fault() is None
    finally:
        cache.delete("mail:failing")
