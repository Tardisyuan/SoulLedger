"""官员邮件通道:把**待你处理**的站内通知再发一封到邮箱。

只发「要人去做点什么」的那几种(`categories.EMAILED_TYPES`):待审批与审批超时(`WORKFLOW_ASSIGNED`,
`ApprovalWorkflow` 的指派与 `timeouts.py` 的转交 / 提醒都写它)、改派请求、密码求助。
受刑请求、申诉复核、联审邀请、死亡同步失败默认关,本人打开才发;后台故障必发。结论类(审判结束、受刑节点)不发:站内看得到,邮箱里只会是噪音。

谁收:本租户、在职、有邮箱、且这条通知的类别在「通知」表里邮件列为开的官员(`categories.wants`;锁定的格恒为开,
没存过的格跟旧总开关)。没邮箱的跳过,不记录 —— 没有尝试就没有结果。
发什么:标题与正文按收件人语言重渲染(`messages.render`,与站内读时一致),加一行「去站内处理」。
**不带密钥**:这几种通知的 params 里只有用户名、灵魂名、殿名与计数;密码求助说的是「有人求助」,
不含任何密码。标题 / 正文之外不附任何别的字段。
每条通知最多一行 `NotificationEmail`,一封最多发成一次;失败的按 webhook 的节奏再试(`retry_delay`,共 `MAX_TRIES` 次,
都在第一次失败后的 24 小时内),期间读了就不再发。只看未读、且**晚于本人打开开关**
(该类别的 `mail_since`,否则旧总开关的 `email_opted_at`)的:不设 24 小时上限,worker 停了几天之后积压的照发;而事后才打开开关,
不会把旧通知翻出来发一遍。没有该字段时(迁移 0018 之外的极少数)退回 24 小时窗口。
语言:界面语言只存在浏览器 cookie 里,服务端没有;前端在界面语言变动时同步 `email_locale`(见
`frontend/src/components/layout/EmailLocaleSync.tsx`),发送时读它,没有则按所属文明。
按租户一行(apps/scheduler/registry.py),与别的租户任务一样先设租户 contextvar;
`tenant=None` 的全局管理员由 `email_action_needed_global` 一行负责。
"""
from datetime import timedelta

from celery import shared_task
from django.conf import settings
from django.db.models import Q
from django.utils import timezone

from apps.events.tasks import RETRY_DELAYS, retry_delay
from apps.notifications import reminders
from apps.notifications.categories import EMAILED_TYPES, NOT_MAILED_KINDS
from apps.notifications.messages import kind_for
from apps.notifications.models import NotificationEmail, UserNotification
from apps.scheduler.registry import time_limits
from apps.tenants.managers import get_current_tenant, set_current_tenant
from apps.tenants.models import Tenant

WINDOW = timedelta(hours=24)
MAX_TRIES = 1 + len(RETRY_DELAYS)

MESSAGES = {
    "zh-Hans": {"subject": "SoulLedger {{title}}", "act": "这件事待你处理。打开 SoulLedger，在「通知」里查看。", "link": "通知"},
    "en": {"subject": "SoulLedger {{title}}", "act": "This needs your action. Open SoulLedger and see it under Notifications.", "link": "Notifications"},
}


def email_locale(user):
    from apps.authentication.mail import mail_locale

    locale = (user.preferences or {}).get("email_locale") or mail_locale(user=user)
    return locale if locale in MESSAGES else "en"


def render_email(notification, locale):
    """`(subject, text, title, body)`,按收件人语言;没有分语言文案的类型用存下来的原文。"""
    from apps.notifications import messages

    kind = messages.kind_for(notification.notification_type, notification.params)
    if kind and notification.params and locale in messages.MESSAGES:
        title, body = messages.render(locale, kind, notification.params)
    else:
        title, body = notification.title, notification.message
    pack = MESSAGES[locale]
    subject = pack["subject"].replace("{{title}}", title)
    return subject, f"{body}\n{pack['act']}\n{notification_url(notification)}", title, body


def notification_url(notification):
    """The notifications page opens what this one is about (`NotificationTarget.tsx` alone knows where that is)."""
    return f"{settings.DESK_URL}/notifications?n={notification.pk}"


def _opted_since(user, category):
    """这位官员打开这个类别邮件的时刻(`categories.mail_since`,PATCH 偏好时写;老账号用迁移 authentication/0018
    补的 `email_opted_at`)。都没有的(从没存过、锁定的类别)退回「24 小时内」,不把历史一次性倒出去。"""
    from django.utils.dateparse import parse_datetime

    from apps.notifications.categories import mail_since

    stamp = parse_datetime(mail_since(user, category) or "")
    return stamp or timezone.now() - WINDOW


def _email_pending(users):
    """给 `users` 里每位发他们**开关之后**产生、未读、还没有 `NotificationEmail` 行、且类别邮件列为开的待处理通知。
    不再按「24 小时内」截断:worker 停了几天之后恢复,积压的照发(每条仍最多一封)。"""
    from apps.authentication.mail import send_neutral_mail
    from apps.notifications.categories import category_of, wants

    sent = failed = 0
    now = timezone.now()
    due = Q(email__isnull=True)
    for attempt in range(1, MAX_TRIES):
        due |= Q(email__sent=False, email__attempts=attempt, email__created_at__gt=now - WINDOW,
                 email__tried_at__lte=now - timedelta(seconds=retry_delay(attempt)))
    # ponytail: 关着邮件的人的未读旧通知每轮都被扫到再丢弃;量大了给这里加 created_at 下界。
    pending = (
        UserNotification.objects.filter(user__in=users, notification_type__in=EMAILED_TYPES, is_read=False)
        .filter(due)
        .select_related("user", "email")
        .order_by("created_at")
    )
    for notification in pending:
        user = notification.user
        category = category_of(notification.notification_type, notification.params)
        if not wants(user, category, "mail") or notification.created_at < _opted_since(user, category):
            continue
        if kind_for(notification.notification_type, notification.params) in NOT_MAILED_KINDS:
            continue
        row = _claim(notification)
        if row is None:
            continue
        locale = email_locale(user)
        subject, text, title, body = render_email(notification, locale)
        try:
            send_neutral_mail(
                subject, text, heading=title, rows=[(MESSAGES[locale]["link"], notification_url(notification))], notes=[body, MESSAGES[locale]["act"]],
                to=[user.email], locale=locale,
            )
        except Exception as exc:  # noqa: BLE001 — 一封失败不拦下一封;原因记在行上
            _record(row, sent=False, error=str(exc)[:300])
            failed += 1
        else:
            _record(row, sent=True, error="")
            sent += 1
    return sent, failed


def _claim(notification):
    """The attempt is on record before the letter leaves: of two runs at once one sends, and a run that dies in
    mid-send is a failed attempt (tried again after its wait, `MAX_TRIES` in all), not a letter nobody knows about."""
    row, now = getattr(notification, "email", None), timezone.now()
    if row is None:
        row, created = NotificationEmail.objects.get_or_create(
            notification=notification, defaults={"sent": False, "attempts": 1, "tried_at": now})
        return row if created else None
    won = NotificationEmail.objects.filter(pk=row.pk, sent=False, attempts=row.attempts).update(
        attempts=row.attempts + 1, tried_at=now)
    return row if won else None


def _record(row, *, sent, error):
    NotificationEmail.objects.filter(pk=row.pk).update(sent=sent, error=error, tried_at=timezone.now())


def _close_for_inactive(**scope):
    """What reached an account while it was switched off is not mailed when it comes back (6-小24): its row is written
    now, untried, with no error text."""
    from apps.authentication.models import User

    waiting = UserNotification.objects.filter(
        user__in=User.objects.filter(is_active=False, **scope), notification_type__in=EMAILED_TYPES, is_read=False,
        email__isnull=True,
    )
    NotificationEmail.objects.bulk_create(
        [NotificationEmail(notification=n, sent=False, attempts=MAX_TRIES) for n in waiting], ignore_conflicts=True)


def _recipients(**scope):
    from apps.authentication.models import User

    _close_for_inactive(**scope)
    return User.objects.filter(is_active=True, **scope).exclude(email="")


@shared_task(name="notifications.email_action_needed_for_tenant", **time_limits("notifications.email_action_needed_for_tenant"))
def email_action_needed_for_tenant(tenant_id: str):
    from apps.tenants.managers import clear_current_tenant

    tenant = Tenant.objects.get(id=tenant_id)
    set_current_tenant(tenant)
    try:
        sent, failed = _email_pending(_recipients(tenant_id=tenant_id))
        return {"tenant": tenant.code, "sent": sent, "failed": failed}
    finally:
        clear_current_tenant()


@shared_task(name="notifications.email_action_needed_global", **time_limits("notifications.email_action_needed_global"))
def email_action_needed_global():
    """全局管理员(`tenant=None`)不属于任何租户,按租户那一行永远扫不到他们:单独一行。"""
    sent, failed = _email_pending(_recipients(tenant__isnull=True))
    return {"tenant": None, "sent": sent, "failed": failed}


@shared_task(name="notifications.daily_digest_for_tenant", **time_limits("notifications.daily_digest_for_tenant"))
def daily_digest_for_tenant(tenant_id: str):
    """每日到期汇总给殿管理员,超期审判另外告诉认领的判官(`apps/notifications/reminders.py`)。幂等。"""
    tenant = Tenant.objects.get(id=tenant_id)
    outer = get_current_tenant()
    set_current_tenant(tenant)
    try:
        return {"tenant": tenant.code, "digests": reminders.send_digest(tenant),
                "judges": reminders.tell_overdue_judges(tenant)}
    finally:
        set_current_tenant(outer)
