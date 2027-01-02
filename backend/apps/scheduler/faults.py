"""Faults outside the scheduled tasks that the system administrators are told of (user 2027-01-01): a webhook that
gave up delivering, mail that cannot be sent, Redis filling up, a queue nobody empties, many 5xx answers, an outside
service that keeps failing. One notice when it happens, one a day until it works again.

No state of its own: "told today" is the notice already in the recipient's inbox, "still failing" is the webhook's
last finished delivery, and for mail the cache key `apps/authentication/mail.py` keeps.
"""
from urllib.parse import urlsplit

from django.utils import timezone

from apps.authentication.mail import mail_fault
from apps.death_sync.models import WebhookConfig
from apps.events.models import UNDELIVERED, EventWebhookStatus
from apps.notifications import messages
from apps.notifications.models import NotificationType, UserNotification, notify_user
from apps.scheduler import system_status
from apps.scheduler.services import REMIND_EVERY, fault_recipients, hall_names, ops_alert


def _tell(kind, tenant, related_id, now=None, *, related_resource, **params) -> int:
    params = {**hall_names(tenant), **params, "kind": kind}
    title, body = messages.render(messages.DEFAULT_LOCALE, kind, params)
    since = (now or timezone.now()) - REMIND_EVERY
    told = 0
    for user in fault_recipients(tenant.pk if tenant is not None else None):
        # all_objects: a notice the reader deleted was still given.
        if UserNotification.all_objects.filter(
            user=user, created_at__gt=since, related_id=related_id, params__kind=kind,
        ).exists():
            continue
        notify_user(user, title=title, message=body, notification_type=NotificationType.SYSTEM_FAULT,
                    related_resource=related_resource, related_id=related_id, params=params)
        told += 1
    if told:
        ops_alert(f"{title}: {body}")
    return told


def tell_webhook_gave_up(webhook, now=None) -> int:
    """The host only: a webhook address may carry a token in its path or query. Nothing is said while nothing is left
    to redeliver: only a test event failed, or every lost one is already on its way again."""
    lost = webhook.event_deliveries.filter(UNDELIVERED).count()
    if not lost:
        return 0
    return _tell("webhook_gave_up", webhook.tenant, str(webhook.pk), now, related_resource="webhook",
                 host=urlsplit(webhook.url).hostname or "-", count=lost)


def remind(now=None) -> int:
    """Every 15 minutes (`scheduler.check_overdue`): what is still broken a day after it was last told."""
    now = now or timezone.now()
    told = 0
    for webhook in WebhookConfig.objects.filter(is_active=True).select_related("tenant"):
        last = (
            webhook.event_deliveries.filter(status__in=(EventWebhookStatus.SUCCESS, EventWebhookStatus.ABANDONED))
            .order_by("-update_time").first()
        )
        if last is not None and last.status == EventWebhookStatus.ABANDONED:
            told += tell_webhook_gave_up(webhook, now)
    if error := mail_fault():
        told += _tell("mail_not_sent", None, "mail", now, related_resource="mail", error=error)
    for kind, about, params in system_status.problems():
        told += _tell(kind, None, about, now, related_resource="system", **params)
    return told

