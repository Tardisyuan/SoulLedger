"""EventBus webhook 的投递任务。

`WebhookHandler` 只负责**记下要投递什么**(在发布者的事务里),投递本身在这里。
两件事因此分开:一次投递的存在性由事务决定,一次投递的成败由 worker 决定。
"""
import hashlib
import hmac
import json
import logging
import time
from datetime import timedelta

import requests
from celery import shared_task
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from apps.scheduler.faults import tell_webhook_gave_up
from apps.scheduler.registry import time_limits

logger = logging.getLogger(__name__)

#: 第 n 次失败后等多久再试(用户 2027-01-01):1 分钟、5 分钟、30 分钟、2 小时、6 小时。
RETRY_DELAYS = (60, 300, 1800, 7200, 21600)
#: 首次之外最多重试几次。与 `WebhookConfig.max_retries` 取小者。
MAX_RETRIES = len(RETRY_DELAYS)
#: 超过它的等待不交给 celery 的 `countdown`:Redis broker 一小时没确认就把消息再发一遍(visibility_timeout 的默认值),
#: 等六小时会攒出好几份。这几档由 `retry_pending_webhooks` 到点捡起。
MAX_COUNTDOWN = 3000


def attempt_ceiling(webhook) -> int:
    """这个端点的一条投递最多试几次(首次 + 重试)。`AdminWebhookDeliveryViewSet.redeliver` 用同一个数判「不会再自动重试了」。"""
    return 1 + min(getattr(webhook, "max_retries", MAX_RETRIES) or MAX_RETRIES, MAX_RETRIES)


def retry_delay(attempt: int) -> int:
    """第 `attempt` 次失败之后等几秒再试。`deliver_event_webhook` 的 `countdown` 与 `retry_pending_webhooks`
    判「该不该捡」用的是同一个数。"""
    return RETRY_DELAYS[min(max(attempt, 1), MAX_RETRIES) - 1]


def _sign(secret: str, payload: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()


def signature_headers(secret: str, payload: bytes, now: float | None = None) -> dict:
    """`X-SoulLedger-Signature` signs the body alone, so a captured delivery verifies forever and can be replayed.
    `-V2` signs `"<timestamp>." + body` with the same secret; a receiver checks it and refuses a timestamp older
    than a few minutes (and may dedupe on `X-SoulLedger-Delivery`). The old header stays for receivers already
    built on it (2026-10-23)."""
    ts = str(int(now if now is not None else time.time()))
    return {
        "X-SoulLedger-Signature": _sign(secret, payload),
        "X-SoulLedger-Timestamp": ts,
        "X-SoulLedger-Signature-V2": _sign(secret, f"{ts}.".encode() + payload),
    }


@shared_task(name="events.deliver_webhook", bind=True, max_retries=MAX_RETRIES)
def deliver_event_webhook(self, delivery_id):
    """投递一条已记录的 EventBus webhook。

    幂等:已经 SUCCESS 的行直接返回 —— 重复投递比漏投更难查,而 at-least-once
    的队列**一定**会重复。

    并发:整次投递在这一行的行锁下(2026-10-31)。同一条投递会同时在两个 worker 上:队列重投,或
    `retry_pending_webhooks` 每 5 分钟把 FAILED 的行再入队一次、而它自己的 `self.retry` 还排着。
    此前两边各读到「还没成功」、各发一次;现在后到的在锁上等,醒来重读,看到 SUCCESS 就不发,
    看到 FAILED 则作为下一次尝试(`attempt` 也不再被两边各自 +1 覆盖)。
    """
    # ponytail: the row lock is held across the POST (up to the endpoint's timeout); one row per delivery, so
    # it only ever blocks a duplicate of the same delivery. A lease column would free it, if that ever matters.
    with transaction.atomic():
        outcome = _deliver_locked(delivery_id)
    if outcome is not None:
        attempt, ceiling = outcome
        if attempt < ceiling and retry_delay(attempt) <= MAX_COUNTDOWN:
            raise self.retry(countdown=retry_delay(attempt), exc=None)


def _deliver_locked(delivery_id):
    """一次尝试,调用方持有事务。失败且还能再试时返回 `(attempt, ceiling)`,其余返回 None。"""
    from apps.events.models import EventWebhookDelivery, EventWebhookStatus

    try:
        delivery = EventWebhookDelivery.objects.select_for_update(of=("self",)).select_related("webhook").get(
            id=delivery_id
        )
    except EventWebhookDelivery.DoesNotExist:
        logger.error("deliver_event_webhook: 投递记录 %s 不存在", delivery_id)
        return None

    if delivery.status in (EventWebhookStatus.SUCCESS, EventWebhookStatus.ABANDONED):
        return None  # terminal: ABANDONED is redelivered as a copy (death_sync/views.py), never re-sent itself

    webhook = delivery.webhook
    if not webhook.is_active or webhook.is_deleted:
        # 停用之后不再往那个地址发,已经在重试的也停(6-小11)。重新启用后可以「重投」。
        return _abandon(delivery, "disabled: webhook is disabled", tell=False)
    ceiling = attempt_ceiling(webhook)
    if delivery.attempt >= ceiling:
        return _abandon(delivery, delivery.error or f"gave_up: {delivery.attempt} attempts")

    secret = webhook.signing_secret
    if not secret:
        # 与 handler 里同一个理由:没有密钥就不发,而不是用空密钥签一个
        # 谁都能伪造的签名。
        return _abandon(delivery, "no_secret: webhook has no signing_secret")

    payload = json.dumps(delivery.payload_json, default=str).encode()
    delivery.attempt += 1

    try:
        from apps.core.outbound import public_only_session, watched
        from apps.events.handlers.webhook_handler import (
            _reject_if_not_publicly_routable,
        )

        _reject_if_not_publicly_routable(webhook.url)
        timeout = getattr(webhook, "timeout_seconds", None) or 10
        # 上面那次检查与这里的连接各解析一次域名;`public_only_session` 在连上之后再查一次
        # 真正连到的地址(DNS rebinding:第一次答公网、第二次答 169.254.169.254)。
        with watched("webhook") as call, public_only_session() as session:
            response = session.post(
                webhook.url,
                data=payload,
                headers={
                    "Content-Type": "application/json",
                    "X-SoulLedger-Domain": delivery.domain,
                    "X-SoulLedger-Event": delivery.event_type,
                    **signature_headers(secret, payload),
                    "X-SoulLedger-Delivery": str(delivery.id),
                },
                timeout=timeout,
                # 与 `apps/core/outbound.py`(原 death_sync/webhook_service.py)同一个洞:上面的校验器只看过
                # 这一个 URL。从前这里是 `urllib.request.urlopen`,默认 opener 跟随
                # 302,于是一个公网端点答 `302 -> http://169.254.169.254/` 就能让
                # 服务端带着租户的 HMAC 签名去请求内网。
                allow_redirects=False,
            )
            call.status = response.status_code
        delivery.response_status = response.status_code
        if not 200 <= response.status_code < 300:
            # 3xx 不抛异常(没跟随),4xx/5xx 在 requests 里也不抛 —— 都得自己判。
            raise RuntimeError(f"HTTP {response.status_code}")
        delivery.status = EventWebhookStatus.SUCCESS
        delivery.delivered_at = timezone.now()
        delivery.error = ""
        delivery.save(update_fields=["status", "attempt", "response_status", "delivered_at", "error"])
        return
    except Exception as exc:  # noqa: BLE001 — 记下来再决定重试
        error = f"{_error_code(exc)}: {type(exc).__name__}: {exc}"
        if delivery.attempt >= ceiling:
            return _abandon(delivery, error, "attempt", "response_status")
        delivery.status = EventWebhookStatus.FAILED
        delivery.error = error[:2000]
        delivery.save(update_fields=["status", "attempt", "response_status", "error"])
    return delivery.attempt, ceiling


def _error_code(exc) -> str:
    """`EventWebhookDelivery.error` 的开头:页面按它写当前语言的一句话(`death_sync.webhooks.delivery.reason.*`),
    后面的原文留给排查。"""
    if isinstance(exc, requests.Timeout):
        return "timeout"
    if isinstance(exc, OSError):  # every other `requests` error is one
        return "unreachable"
    return "address_refused" if isinstance(exc, ValueError) else "http_status"


def _abandon(delivery, error, *fields, tell=True):
    """「不会再自动重试」只有这一种写法:ABANDONED(状态机审计 2026-11-20 第 14 条)。

    此前最后一次失败写的是 FAILED、`attempt` 到上限:看着像还会重试,`AdminWebhookDeliveryViewSet.redeliver`
    得另判一次次数;`retry_pending_webhooks` 过五分钟把它再入队,只为翻成 ABANDONED,还把最后一次的错误改写成
    「已试 N 次」;管理员调高 `max_retries` 后,已被「重新投递」复制过的那一行又会被自动重发 —— 端点收两次。"""
    from apps.events.models import EventWebhookStatus

    delivery.status = EventWebhookStatus.ABANDONED
    delivery.error = error[:2000]
    delivery.save(update_fields=["status", "error", *fields])
    if tell:
        transaction.on_commit(lambda: tell_webhook_gave_up(delivery.webhook), robust=True)


@shared_task(name="events.retry_pending_webhooks", **time_limits("events.retry_pending_webhooks"))
def retry_pending_webhooks(older_than_seconds=300, limit=200):
    """把没人接手的投递捡回来。

    **入队是尽力而为的**:`WebhookHandler` 在事务提交之后才 `.delay()`,而那时
    broker 可能是不可达的。行已经写下了,所以那种情况下投递不会丢——它只是停在
    PENDING。这个任务就是那条兜底路径。

    `older_than_seconds` 给正常入队的投递留出被 worker 取走的时间,免得刚写下的
    行立刻被这里重复入队一次。

    FAILED 的行按**它自己的下一次尝试时间**算,不按 `create_time`(2026-10-31):失败的那次保存写下
    `update_time`(`AuditUserFields` 的部分保存也写它),下一次尝试在 `update_time + retry_delay(attempt)`,
    那是 `self.retry` 排好的时刻(等得久的两档没有 `self.retry`,就靠这里);过了它再加 `older_than_seconds`
    还是 FAILED,就该由这里再投。
    此前按 `create_time`:一条早就建好、刚刚失败的投递会被立刻再入队,在退避到期之前多试一次。
    """
    from apps.events.models import EventWebhookDelivery, EventWebhookStatus

    cutoff = timezone.now() - timedelta(seconds=older_than_seconds)
    due = Q(status=EventWebhookStatus.PENDING, create_time__lt=cutoff)
    # 逐档写进查询,而不是取 `limit` 条再逐行判:等着两小时、六小时那两档的行会把名额占满。
    for attempt in range(MAX_RETRIES + 1):
        at = Q(attempt=attempt) if attempt < MAX_RETRIES else Q(attempt__gte=attempt)
        due |= at & Q(status=EventWebhookStatus.FAILED, update_time__lte=cutoff - timedelta(seconds=retry_delay(attempt)))
    stale = EventWebhookDelivery.objects.filter(due).order_by("create_time")[:limit]

    picked = 0
    for delivery in stale:
        try:
            deliver_event_webhook.delay(str(delivery.id))
            picked += 1
        except Exception:
            logger.exception("retry_pending_webhooks: 入队 %s 失败", delivery.id)
    if picked:
        logger.info("retry_pending_webhooks: 重新入队 %s 条", picked)
    return picked
