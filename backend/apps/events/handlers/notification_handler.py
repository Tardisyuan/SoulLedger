"""
NotificationHandler — handles NOTIFICATION events from EventBus.

Creates UserNotification records. WebSocket delivery is handled by the
WebSocketHandler which is also registered for the notification domain
via the EventBus registry.

EventEnvelope payload (two supported formats):
    Flat:   {"user_id": ..., "title": ..., "message": ...}
    Nested: {"notification": {"user_id": ..., "title": ..., "message": ...}}
"""
import logging

from apps.events.event_bus import DomainEventHandler, EventEnvelope

logger = logging.getLogger(__name__)


class NotificationHandler(DomainEventHandler):
    """
    Handles NOTIFICATION events from EventBus.

    Creates UserNotification records. WebSocket delivery is handled by the
    WebSocketHandler which is also registered for the notification domain.
    Filters: only handles events in the "notification" domain.
    """

    def should_handle(self, envelope: EventEnvelope) -> bool:
        """Only handle events in the notification domain."""
        return envelope.domain == "notification"

    def handle(self, envelope: EventEnvelope) -> None:
        from apps.scheduler.jobs import running

        try:
            self._write(envelope)
        except Exception:
            job = running.get()
            if job is not None:
                job.notice_lost = True  # the registry swallows this; the job must be tried again
            raise

    def _write(self, envelope: EventEnvelope) -> None:
        """
        Handle a NOTIFICATION event.

        Creates a UserNotification record. WebSocket delivery is handled by
        the WebSocketHandler which is also registered for the notification domain.
        """
        from apps.authentication.models import User
        from apps.notifications.models import NotificationType, UserNotification
        from apps.scheduler.jobs import running

        # Support both flat payload and nested {"notification": {...}} format
        payload = envelope.payload
        notif_data = payload.get("notification", payload)
        user_id = notif_data.get("user_id")
        title = notif_data.get("title", "")
        message = notif_data.get("message", "")
        notification_type = notif_data.get("notification_type", NotificationType.SYSTEM)
        related_resource = notif_data.get("related_resource")
        related_id = notif_data.get("related_id")
        params = notif_data.get("params") or {}

        if not user_id:
            logger.warning("NotificationHandler: missing user_id in payload")
            return

        try:
            user = User.objects.get(id=user_id)
        except User.DoesNotExist:
            logger.warning("NotificationHandler: user %s not found", user_id)
            return

        # 官员在「通知」表里关了这个类别的站内通道:不写行(没有未读数、没有角标),也不推。
        # 事项本身仍在待办里 —— 待办读业务表,不读这张通知表。锁定的格 `wants` 恒为真。
        from apps.notifications.categories import category_of, wants

        if not wants(user, category_of(notification_type, params), "site"):
            payload["_suppressed"] = True  # WebSocketHandler 跟在后面,看到它就不推
            return

        # Create the notification record
        fields = {
            "title": title[:200],  # Ensure max length
            "message": message,
            "notification_type": notification_type,
            "related_resource": related_resource,
            "related_id": related_id,
            "params": params,
        }
        once = notif_data.pop("once", None)  # ours, not the client's
        job = running.get()
        if once is None and job is not None:
            once = f"{job.pk}:{notification_type}:{params.get('kind', '')}:{related_id or ''}"
        if once is None:
            notification = UserNotification.objects.create(user=user, **fields)
        else:
            # `all_objects`: a notice the reader has deleted since is still one they had.
            notification, created = UserNotification.all_objects.get_or_create(
                user=user, dedupe_key=once, defaults=fields)
            if not created:
                payload["_suppressed"] = True
                return

        # The row's id goes into the payload the WebSocketHandler will send.
        #
        # Measured 2026-08-29, counting inside the handlers:
        #     rows before=0  at_WS_push=0  after=1
        #     push_payload_has_id=False    row_id=1
        # — the push carried no id, so a client could not deduplicate against
        # what it already had and had to re-fetch the list instead. Combined
        # with the push arriving first, "notification received → refresh →
        # the list does not have it" was a reproducible window.
        #
        # This handler is registered *before* WebSocketHandler (see
        # `configure_default_handlers`), and both read the same envelope
        # object, so mutating the payload here is what the socket sends.
        payload_target = payload.get("notification")
        if isinstance(payload_target, dict):
            payload_target["id"] = notification.id
        else:
            payload["id"] = notification.id

        # 实时提示框按读的人的语言显示:库里只有 zh-Hans 与 params,而频道组不知道每个连接用什么语言,
        # 所以把各语言的渲染一起带上,前端按当前语言取(缺了就用上面的 title / message)。
        from apps.notifications import messages

        i18n = messages.render_all(notification_type, params)
        if i18n:
            notif_data["i18n"] = i18n

        # WebSocket delivery is NOT done here — the EventBus registry also has
        # WebSocketHandler registered for the "notification" domain, so the WS
        # push happens automatically via the registry dispatch.  Pushing
        # from here as well would send the message twice.

        logger.debug(
            "NotificationHandler: created notification %s for user %s",
            notification.id,
            user_id,
        )
