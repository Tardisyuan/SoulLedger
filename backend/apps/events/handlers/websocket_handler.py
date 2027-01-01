"""
WebSocketHandler — publishes events to Django Channels layer.

Replaces: RealtimeEventPublisher.publish() and its convenience methods.

Delivers to:
    - Tenant-wide broadcast (rt_tenant_{code})
    - Per-user targeted delivery (rt_user_{id})
"""
import logging

from django.db import transaction

from apps.events.event_bus import DomainEventHandler, EventEnvelope

logger = logging.getLogger(__name__)


class WebSocketHandler(DomainEventHandler):
    """
    Publishes events to the Django Channels layer for real-time delivery.

    This handler is domain-agnostic — it publishes any event that reaches it,
    regardless of domain. The channel layer handles the actual delivery.

    Note: Each user_id triggers a separate async_to_sync(group_send) call.
    For high fan-out scenarios (>100 users), consider batching via a
    dedicated async function with a real channel layer (not mocked).
    """

    def handle(self, envelope: EventEnvelope) -> None:
        if envelope.payload.get("_suppressed"):  # NotificationHandler: the recipient switched this category off
            return
        try:
            from asgiref.sync import async_to_sync
            from channels.layers import get_channel_layer

            from apps.events.realtime import ChannelNaming

            channel_layer = get_channel_layer()
            if channel_layer is None:
                return

            message = {
                "type": "realtime_event",
                "data": {
                    "domain": envelope.domain,
                    "event": envelope.event_type,
                    **envelope.payload,
                },
            }

            if envelope.permission:
                message["data"]["_permission"] = envelope.permission

            # 有收件人就只发收件人的用户组;没有才发全殿组。
            # 2026-10-29 之前两组都发:每条个人通知(密码求助、代看、调拨理由……)
            # 都经 `rt_tenant_<殿>` 推给了同殿每位在线官员,收件人自己收两次。
            # `_recipients` 让 consumer 再按收件人核对一次(纵深)。
            if envelope.user_ids:
                groups = [ChannelNaming.user_group(uid) for uid in envelope.user_ids]
                message["data"]["_recipients"] = list(envelope.user_ids)
            elif envelope.tenant_code:
                groups = [ChannelNaming.tenant_group(envelope.tenant_code)]
                # 殿组里每条连接按自己的数据范围丢弃(B5);标签现在取,事务里看得见这一行。
                from apps.events.realtime import scope_tag

                tag = scope_tag(envelope.payload)
                if tag is not None:
                    message["data"]["_scope"] = tag
            else:
                groups = []

            def _publish():
                # The try/except lives HERE, not only around `handle`.
                #
                # With the delivery deferred to `on_commit`, the callback runs
                # from whatever code commits the transaction — outside this
                # method's own `try`. A channel-layer failure would then
                # propagate into the request that happened to commit, turning
                # "the realtime push did not go out" into a 500 on an
                # unrelated write. `handle` has always been documented to
                # swallow publish failures; this keeps that true.
                try:
                    for group_name in groups:
                        async_to_sync(channel_layer.group_send)(group_name, message)
                except Exception:
                    logger.debug(
                        "WebSocketHandler: publish failed for %s.%s",
                        envelope.domain,
                        envelope.event_type,
                    )

            # `on_commit`, not a bare call.
            #
            # These handlers run inside the publisher's transaction — measured
            # 2026-08-29: "WS push happens inside an uncommitted transaction?
            # **True**". The row the push announces is invisible to every other
            # database connection until that transaction commits, and the
            # connection serving the client's follow-up `GET /notifications/`
            # is a different one. So the client could be told about a row it
            # provably could not yet read.
            #
            # Outside a transaction `on_commit` runs the callback immediately,
            # so this is not a behaviour change for callers that publish
            # without one. If the transaction rolls back, the push is never
            # sent — which is correct: there is nothing to announce.
            # `on_commit` only when there *is* a transaction to commit.
            #
            # `transaction.on_commit` needs a live connection, and a bare
            # `on_commit` broke ten existing tests that publish with no
            # database at all — silently, because this method swallows its
            # exceptions. Outside a transaction `on_commit` runs the
            # callback immediately anyway, so this is the same semantics
            # without requiring a connection to say so. `in_atomic_block`
            # is a plain attribute — no query, so it works under
            # pytest-django's DB blocker.
            if transaction.get_connection().in_atomic_block:
                transaction.on_commit(_publish)
            else:
                _publish()

        except Exception:
            logger.debug("WebSocketHandler: publish failed for %s.%s", envelope.domain, envelope.event_type)


#: Timeline events another officer's open page must follow (2027-01-02): until then a case concluded by a colleague
#: stayed open on screen for as long as nobody reloaded. Not the whole "soul" domain: state changes and recalculations
#: run to thousands a night and have no list waiting for them.
CASE_EVENTS = (
    "JUDGMENT_INITIATED", "JUDGMENT_CONCLUDED", "JUDGMENT_CONCLUSION_WITHDRAWN",
    "JUDGMENT_APPEAL_FILED", "JUDGMENT_APPEAL_WITHDRAWN", "JUDGMENT_APPEAL_DECIDED",
    "DISPOSITION_CREATED", "DISPOSITION_EXECUTED", "CROSS_JUDGMENT_CONVENED", "CROSS_JUDGMENT_ENDED",
    "CITY_GOD_RECEIVED", "CITY_GOD_SENT_ON", "CITY_GOD_RETURNED",
    "WANGSI_GRIEVANCE_FILED", "WANGSI_GRIEVANCE_UPHELD", "WANGSI_GRIEVANCE_REJECTED", "WANGSI_GRIEVANCE_DELIVERED",
)


class CaseWebSocketHandler(WebSocketHandler):
    """Sends the ids alone, to those who may read judgments: the timeline payload carries reasons and pleas, and the
    page asks the API for what it may see anyway."""

    def handle(self, envelope: EventEnvelope) -> None:
        super().handle(EventEnvelope(
            event_type=envelope.event_type, domain=envelope.domain, tenant_code=envelope.tenant_code,
            payload={k: envelope.payload[k] for k in ("soul_id", "judgment_id") if envelope.payload.get(k)},
            permission="judgment.read", actor=envelope.actor))
