"""一次失败的 webhook 投递必须留下痕迹,并且有人会再试。

M26 分两次修。第一次(2026-08-31)把投递挪到事务提交之后 —— 那治的是
「一个开着的事务被租户配的慢端点占着连接和行锁」。**没治的是另外两半**:
投递仍在请求线程上,而且**失败之后没有任何东西记得这件事**。

这一次(2026-09-01,用户决定「建 Celery 任务 + 投递日志」)治的是后两半:

* handler 在**发布者的事务里**写 `EventWebhookDelivery` 行 —— 事务回滚时投递
  也不存在,一次没有发生的事件不留下投递记录;
* 提交之后尽力入队。**入队失败不算数据丢失**:行停在 PENDING,
  `events.retry_pending_webhooks` 会捡起来。这是它比「发不出去就算了」强的
  全部地方,所以这个文件主要在断它。
"""
from unittest.mock import patch

import pytest

from apps.death_sync.models import ExternalApiKey, WebhookConfig
from apps.events.event_bus import EventEnvelope
from apps.events.handlers.webhook_handler import WebhookHandler
from apps.events.models import EventWebhookDelivery, EventWebhookStatus
from apps.events.tasks import deliver_event_webhook, retry_pending_webhooks
from apps.tenants.models import Tenant


@pytest.fixture
def hook(db):
    tenant = Tenant.objects.get_or_create(
        code="CN_DIYU", defaults={"display_name": "CN_DIYU"}
    )[0]
    _, key_hash, key_prefix = ExternalApiKey.generate_key()
    key = ExternalApiKey.objects.create(
        tenant=tenant, name="fw", system_type="HOSPITAL",
        key_hash=key_hash, key_prefix=key_prefix,
    )
    return WebhookConfig.objects.create(
        tenant=tenant, api_key=key, url="https://example.invalid/hook",
        signing_secret="s", events=[], max_retries=3,
    )


def _envelope():
    return EventEnvelope(
        domain="soul", event_type="SOUL_CREATED",
        payload={"soul_id": "abc"}, tenant_code="CN_DIYU",
    )


def _record(envelope):
    from django.db import transaction

    connection = transaction.get_connection()
    start = len(connection.run_on_commit)
    WebhookHandler().handle(envelope)
    callbacks = [fn for _sids, fn, *_ in connection.run_on_commit[start:]]
    del connection.run_on_commit[start:]
    for fn in callbacks:
        fn()
    return list(EventWebhookDelivery.objects.all())


@pytest.mark.django_db
def test_the_delivery_is_written_down_before_anything_is_sent(hook):
    rows = _record(_envelope())
    assert len(rows) == 1
    row = rows[0]
    assert row.status == EventWebhookStatus.PENDING
    assert row.attempt == 0
    assert row.event_type == "SOUL_CREATED"
    assert row.payload_json, "载荷没存下来 —— 重试时就得重新拼一份"


@pytest.mark.django_db
def test_a_failure_is_recorded_not_swallowed(hook):
    """**这是这次改动买到的东西。** 从前失败只留一行 debug 日志。"""
    row = _record(_envelope())[0]

    def boom(*args, **kwargs):
        raise OSError("connection refused")

    with patch("requests.Session.post", side_effect=boom), patch(
        "apps.events.handlers.webhook_handler._reject_if_not_publicly_routable",
        lambda url: None,
    ):
        deliver_event_webhook.apply(args=[str(row.id)])

    row.refresh_from_db()
    # eager 一路重试到上限,最后一次写 ABANDONED(真 worker 上第一次失败之后是 FAILED);两种都把原因记下。
    assert row.status in (EventWebhookStatus.FAILED, EventWebhookStatus.ABANDONED)
    assert "connection refused" in row.error, (
        "失败的原因没有被记下来 —— 从前它只留一行 debug 日志"
    )
    # `attempt` 是 3 而不是 1:`.apply()` 是 eager 的,`self.retry()` 在同一个调用里
    # 同步重跑,直到撞上 `max_retries`。断 `>= 1` 而不是 `== 1`,因为这个数字取决于
    # 跑在 eager 还是真 worker 上 —— 而这条测试要说的是「失败被记下了」,
    # 不是「重试机制在这个执行模式下的圈数」。
    assert row.attempt >= 1


@pytest.mark.django_db
def test_it_gives_up_after_the_ceiling_and_says_so(hook):
    row = _record(_envelope())[0]
    row.attempt = 4  # 首次 + hook.max_retries 次重试
    row.save(update_fields=["attempt"])

    deliver_event_webhook.apply(args=[str(row.id)])

    row.refresh_from_db()
    assert row.status == EventWebhookStatus.ABANDONED, (
        "超过上限还在试 —— 一个挂掉的端点会一直占着 worker"
    )
    assert row.error.startswith("gave_up:")


@pytest.mark.django_db
def test_the_last_failed_try_is_abandoned_on_the_spot_and_keeps_its_error(hook):
    """状态机审计 2026-11-20 第 14 条:「不会再自动重试」只有一种写法。此前最后一次失败写 FAILED(次数到上限),
    兜底任务过五分钟把它再入队,才翻成 ABANDONED,并把错误改写成「已试 N 次」;管理员调高上限后,它又会被自动重发。"""
    from datetime import timedelta

    from django.utils import timezone

    row = _record(_envelope())[0]
    row.attempt = 3  # 首次 + 3 次重试:这是最后一次
    row.save(update_fields=["attempt"])

    with patch("requests.Session.post", side_effect=OSError("connection refused")), patch(
        "apps.events.handlers.webhook_handler._reject_if_not_publicly_routable", lambda url: None,
    ):
        deliver_event_webhook.apply(args=[str(row.id)])

    row.refresh_from_db()
    assert row.status == EventWebhookStatus.ABANDONED, row.status
    assert row.status != EventWebhookStatus.FAILED
    assert row.attempt == 4
    # 开头是页面认的原因码,原文跟在后面(6-小7)。
    assert row.error.startswith("unreachable:") and "connection refused" in row.error, row.error

    EventWebhookDelivery.objects.filter(pk=row.pk).update(update_time=timezone.now() - timedelta(days=1))
    hook.max_retries = 5
    hook.save(update_fields=["max_retries"])
    enqueued = []
    with patch.object(deliver_event_webhook, "delay", side_effect=enqueued.append):
        assert retry_pending_webhooks(older_than_seconds=300) == 0
    assert enqueued == [], "an abandoned try came back when the ceiling was raised"


@pytest.mark.django_db
def test_a_delivered_one_is_not_sent_twice(hook):
    """队列是 at-least-once 的,**一定**会重复。重复投递比漏投更难查。"""
    row = _record(_envelope())[0]
    row.status = EventWebhookStatus.SUCCESS
    row.save(update_fields=["status"])

    sent = []
    with patch("requests.Session.post", side_effect=lambda *a, **k: sent.append(1)):
        deliver_event_webhook.apply(args=[str(row.id)])
    assert sent == []


@pytest.mark.django_db
def test_an_abandoned_one_is_not_sent_either(hook):
    """ABANDONED is terminal like SUCCESS (state-machine audit 2026-11-20). A row abandoned for a missing secret has
    attempt 0, under the ceiling; a duplicate queue message after the secret was set used to send it -- while the
    admin's 「重新投递」 (death_sync/views.py) had already made a copy of it, so the endpoint got it twice."""
    row = _record(_envelope())[0]
    row.status = EventWebhookStatus.ABANDONED
    row.save(update_fields=["status"])

    sent = []
    with patch("requests.Session.post", side_effect=lambda *a, **k: sent.append(1)):
        deliver_event_webhook.apply(args=[str(row.id)])
    assert sent == []
    assert EventWebhookDelivery.objects.get(pk=row.pk).status == EventWebhookStatus.ABANDONED


@pytest.mark.django_db
def test_a_row_the_enqueue_never_reached_is_picked_up(hook):
    """**入队是尽力而为的。** broker 不可达时行停在 PENDING —— 兜底任务要能捡到。"""
    from datetime import timedelta

    from django.utils import timezone

    row = _record(_envelope())[0]
    # 装成一条 broker 挂掉那会儿写下的行
    EventWebhookDelivery.objects.filter(pk=row.pk).update(
        create_time=timezone.now() - timedelta(seconds=600)
    )

    enqueued = []
    with patch.object(deliver_event_webhook, "delay", side_effect=enqueued.append):
        picked = retry_pending_webhooks(older_than_seconds=300)

    assert picked == 1, "兜底任务没捡到那条 PENDING"
    assert enqueued == [str(row.id)]


@pytest.mark.django_db
def test_a_fresh_row_is_not_double_enqueued(hook):
    """**断存在的反面。** 刚写下的行已经入过队了,兜底不该再来一次。"""
    _record(_envelope())
    enqueued = []
    with patch.object(deliver_event_webhook, "delay", side_effect=enqueued.append):
        picked = retry_pending_webhooks(older_than_seconds=300)
    assert picked == 0 and enqueued == []


@pytest.mark.django_db
def test_a_webhook_that_lost_its_secret_is_abandoned_not_retried_forever(hook):
    row = _record(_envelope())[0]
    hook.signing_secret = ""
    hook.save(update_fields=["signing_secret"])

    deliver_event_webhook.apply(args=[str(row.id)])

    row.refresh_from_db()
    assert row.status == EventWebhookStatus.ABANDONED
    assert row.error.startswith("no_secret:")


@pytest.mark.django_db
@pytest.mark.parametrize("off", ["is_active", "is_deleted"])
def test_a_webhook_switched_off_or_deleted_gets_nothing_more(hook, off):
    """6-小11:停用之后,已经在重试的投递从前照样发。变异:去掉 `_deliver_locked` 里那段 → 红。"""
    row = _record(_envelope())[0]
    row.status, row.attempt = EventWebhookStatus.FAILED, 1
    row.save(update_fields=["status", "attempt"])
    setattr(hook, off, off == "is_deleted")
    hook.save(update_fields=[off])
    sent = []
    with patch("requests.Session.post", side_effect=lambda *a, **k: sent.append(1)):
        deliver_event_webhook.apply(args=[str(row.id)])
    row.refresh_from_db()
    assert sent == [] and row.status == EventWebhookStatus.ABANDONED and row.error.startswith("disabled:")


def test_the_retries_wait_minutes_then_hours():
    """6-D4:从前 2、4、8、16 秒,对方停一分钟就全部放弃。"""
    from apps.events.tasks import retry_delay

    assert [retry_delay(n) for n in range(1, 6)] == [60, 300, 1800, 7200, 21600]


@pytest.mark.django_db
def test_an_hours_long_wait_is_left_to_the_sweep(hook):
    """Redis 上 countdown 超过一小时的消息会被再发一遍;两小时、六小时那两档由 `retry_pending_webhooks` 捡。"""
    from datetime import timedelta

    from django.utils import timezone

    hook.max_retries = 5
    hook.save(update_fields=["max_retries"])
    row = _record(_envelope())[0]
    row.attempt = 3
    row.save(update_fields=["attempt"])
    with patch("requests.Session.post", side_effect=OSError("down")), patch(
        "apps.events.handlers.webhook_handler._reject_if_not_publicly_routable", lambda url: None,
    ), patch.object(deliver_event_webhook, "retry", side_effect=AssertionError("queued a two-hour countdown")):
        deliver_event_webhook.apply(args=[str(row.id)], throw=True)
    row.refresh_from_db()
    assert (row.status, row.attempt) == (EventWebhookStatus.FAILED, 4)
    enqueued = []
    with patch.object(deliver_event_webhook, "delay", side_effect=enqueued.append):
        assert retry_pending_webhooks(older_than_seconds=300) == 0
        EventWebhookDelivery.objects.filter(pk=row.pk).update(update_time=timezone.now() - timedelta(hours=2, minutes=6))
        assert retry_pending_webhooks(older_than_seconds=300) == 1
    assert enqueued == [str(row.id)]


@pytest.mark.django_db
def test_the_body_carries_no_internal_routing(hook):
    """6-小10:`user_ids` 与 `permission` 是站内推送的字段,从前随请求体发出去。"""
    body = _record(_envelope())[0].payload_json
    assert body["event_type"] == "SOUL_CREATED" and body["payload"] == {"soul_id": "abc"}
    assert not {"user_ids", "permission"} & set(body)


@pytest.mark.django_db
def test_a_failed_row_is_picked_by_its_own_backoff_not_by_when_it_was_created(hook):
    """FAILED 的行建得早不等于该再试了:刚失败的那条由 `self.retry` 排着,兜底在
    `update_time + retry_delay(attempt) + older_than` 之前不碰它(2026-10-31;此前按 `create_time` 选)。"""
    from datetime import timedelta

    from django.utils import timezone

    from apps.events.tasks import retry_delay

    for _ in range(4):
        _record(_envelope())
    rows = list(EventWebhookDelivery.objects.order_by("id"))
    now = timezone.now()
    cutoff = now - timedelta(seconds=300)
    # (失败时刻, attempt):刚失败 / 退避到期前 / 到期后 / 很久以前。每条都早在十分钟前就建好了。
    shapes = [(now, 1), (cutoff - timedelta(seconds=retry_delay(4) - 3), 4),
              (cutoff - timedelta(seconds=retry_delay(4) + 3), 4), (now - timedelta(hours=1), 2)]
    for row, (failed_at, attempt) in zip(rows, shapes, strict=True):
        EventWebhookDelivery.objects.filter(pk=row.pk).update(
            status=EventWebhookStatus.FAILED, attempt=attempt, update_time=failed_at,
            create_time=now - timedelta(seconds=600))

    enqueued = []
    with patch.object(deliver_event_webhook, "delay", side_effect=enqueued.append):
        picked = retry_pending_webhooks(older_than_seconds=300)

    assert sorted(enqueued) == sorted([str(rows[2].id), str(rows[3].id)])
    assert str(rows[0].id) not in enqueued and str(rows[1].id) not in enqueued
    assert picked == 2


@pytest.mark.django_db
def test_a_failure_stamps_the_time_its_backoff_counts_from(hook):
    """上面那条依赖「失败的那次保存写下 `update_time`」。不写的话,兜底读到的是建行时的时间。"""
    from datetime import timedelta

    from django.utils import timezone

    row = _record(_envelope())[0]
    EventWebhookDelivery.objects.filter(pk=row.pk).update(update_time=timezone.now() - timedelta(days=1))

    def boom(*args, **kwargs):
        raise OSError("connection refused")

    with patch("requests.Session.post", side_effect=boom), patch(
        "apps.events.handlers.webhook_handler._reject_if_not_publicly_routable",
        lambda url: None,
    ):
        deliver_event_webhook.apply(args=[str(row.id)])

    row.refresh_from_db()
    assert row.status in (EventWebhookStatus.FAILED, EventWebhookStatus.ABANDONED)  # eager: see above
    assert timezone.now() - row.update_time < timedelta(minutes=1)
