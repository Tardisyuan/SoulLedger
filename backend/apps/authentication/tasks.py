"""Celery tasks for authentication."""
from datetime import timedelta

from celery import shared_task
from django.core.management import call_command
from django.utils import timezone

from apps.authentication.mail import MAIL_RETRY, MailNotSentError
from apps.core.tenant import ADMIN_ROLES
from apps.notifications.messages import DEFAULT_LOCALE, render
from apps.notifications.models import NotificationType, UserNotification, notify_user
from apps.scheduler.registry import time_limits


@shared_task(name="authentication.flush_expired_tokens", **time_limits("authentication.flush_expired_tokens"))
def flush_expired_tokens():
    """Delete expired refresh-token rows (IS-18).

    Every refresh rotates and blacklists, so the simplejwt outstanding and
    blacklisted tables gain a row pair per refresh and nothing removed them.
    Blacklisted rows cascade from their outstanding row. Scheduled by
    `manage.py setup_scheduled_tasks` (apps/scheduler/registry.py).
    """
    call_command("flushexpiredtokens")


#: 灵魂端「最近登录」和登录设备只保留这么久(Design 第二十八批 S1);超过的每天清掉。
SOUL_SIGN_IN_KEEP_DAYS = 90


@shared_task(name="authentication.prune_soul_sign_ins", **time_limits("authentication.prune_soul_sign_ins"))
def prune_soul_sign_ins():
    """删 90 天前的灵魂登录记录(`LoginLog` 里 `soul:` 开头的行)和早已不活动的登录设备行。

    官员的 `LoginLog` 是审计的一部分,按 `LOGIN_LOG_RETENTION_DAYS` 另管(默认不清),这里不碰。
    `_raw_delete` 同 `audit/retention.py`:LoginLog 是被审计的模型,逐行 delete 会为每一行再写一条审计。
    """
    from apps.audit.retention import purge_in_batches

    from .models import LoginLog, SignInSession

    cutoff = timezone.now() - timedelta(days=SOUL_SIGN_IN_KEEP_DAYS)
    logs = purge_in_batches(LoginLog.all_objects.filter(timestamp__lt=cutoff, username__startswith="soul:"), 5000)
    sessions = purge_in_batches(SignInSession.objects.filter(last_seen_at__lt=cutoff), 5000)
    return {"sign_in_logs": logs, "sessions": sessions}


@shared_task(name="authentication.prune_expired_push_registrations", **time_limits("authentication.prune_expired_push_registrations"))
def prune_expired_push_registrations():
    """登录已到期、又没人在那台手机上重新登录的推送登记:停用,锁屏不再收到。

    官员端(24 小时刷新令牌)与灵魂端(`SOUL_REFRESH_LIFETIME_DAYS`,默认 30 天)各按自己的有效期判;判定见
    `signin_sessions.expired_devices`。发送路径同样跳过它们,所以这个任务只是把行收拾干净。"""
    from apps.officer_app.models import OfficerPushDevice
    from apps.soul_push.models import DeviceInvalidReason, PushDevice

    from . import signin_sessions as ss

    officer = ss.expired_devices(OfficerPushDevice.objects.filter(is_active=True), user_field="user_id",
                                 lifetime=ss.officer_app_lifetime()).update(is_active=False)
    soul = ss.expired_devices(PushDevice.objects.filter(is_active=True), user_field="account__user_id",
                              lifetime=ss.soul_lifetime()).update(
        is_active=False, invalid_reason=DeviceInvalidReason.UNREGISTERED)
    return {"officer": officer, "soul": soul}


#: Who hears about 「忘记密码」 in the account's own tenant: the officers who can
#: reset it — holders of this codename (ADMIN by default, or a role granted it in
#: the matrix). Chosen by codename, not role name, since 2026-11-07: it used to be
#: ("ADMIN", "MODERATOR"), and MODERATOR is now the circle moderator, who cannot
#: open user management. See `notify_password_help`.
PASSWORD_HELP_CODENAME = "user.manage"

#: The window of the 「近 24 小时第 N 次」 count on a password-help notification.
PASSWORD_HELP_COUNT_WINDOW = timedelta(hours=24)


def notify_password_help(username, ip_address=None, user_agent=""):
    """「忘记密码」: tell the account's administrators and realm leads, and write it down. A job (scheduler/jobs.py).

    WHY THE LOOKUP HAPPENS HERE AND NOT IN THE VIEW. `password_help_request`
    enqueues this for every username it is given — known, unknown, inactive —
    and answers the same 200 without reading the user table. Everything that
    differs between those cases (a query that finds a row, the notification
    inserts, the audit insert) happens in the worker, after the response has
    gone. So the endpoint cannot say whether an account exists either in its
    body or in how long it takes to answer.

    RECIPIENTS: the active officers of the account's own tenant who hold
    `user.manage` (ADMIN by default) — they can actually reset it. From
    2026-09-25 to 2026-11-07 this also named MODERATOR (殿主) by role; MODERATOR
    is now the circle moderator (user decision 2026-11-07). If that tenant has
    nobody — or the account has no tenant, i.e. it is itself a global
    ADMIN — the global ADMINs (tenant NULL, the only role `scope_to_tenant`
    lets across tenants). Never anyone
    of another tenant: they cannot manage this user
    (`UserViewSet.get_queryset` scopes them out), and the request names an
    account in a tenant that is not theirs. The requester is never their own
    recipient.

    Soul accounts are skipped: their password is reset through
    `/soul-accounts/` (72 hours, forced change on first login), not by an
    officer reading a notification.
    """
    from django.contrib.auth import get_user_model

    from apps.audit.models import AuditAction, AuditLog
    from apps.audit.signals import write_audit_row

    from .login_identity import login_account

    User = get_user_model()
    user = login_account(username)
    if user is None or not user.is_active or user.role == "SOUL":
        return 0

    from apps.perm.checker import holders

    active = User.objects.filter(is_active=True).exclude(pk=user.pk)
    recipients = holders([user.tenant_id], PASSWORD_HELP_CODENAME, exclude=user.pk) if user.tenant_id else []
    # 数据范围(B5):持码人的范围看不到这个人就不收(ADMIN 不受范围限制)。
    from apps.perm.data_scope import visible_to

    cache = {}
    recipients = [r for r in recipients if visible_to(r, user, cache)]
    # An ADMIN target can only be reset by a hall-less ADMIN (`_admin_target_refusal`): telling the hall's own
    # holders of user.manage sends them to a 403 (F-ADM-04). Fall through to the global-admin fallback below.
    if user.role in ADMIN_ROLES:
        recipients = []
    if not recipients:
        from apps.core.tenant import hall_less_admins_q

        recipients = list(active.filter(hall_less_admins_q(user.tenant_id)).order_by("pk"))

    # 「近 24 小时第 N 次」: this request's place among the account's requests in
    # the last 24 hours. Read from the audit rows this task writes below, so the
    # count is of requests that reached a real account — the only ones recorded.
    recent = AuditLog.objects.filter(
        resource="password_help",
        resource_id=str(user.pk),
        timestamp__gte=timezone.now() - PASSWORD_HELP_COUNT_WINDOW,
    ).count()
    context = {
        # {locale: hall name}; the serializer picks the reader's language.
        "hall": user.tenant.hall_names if user.tenant_id else None,
        "role": user.role,
        "count_24h": recent + 1,
    }

    for admin in recipients:
        # Every recipient holds user.manage, so every one gets the "open user
        # management" text. `password_help_requested_moderator` ("ask an
        # administrator") was the MODERATOR variant; it stays in the message
        # table only so notifications stored before 2026-11-07 still re-render.
        params = {"username": user.username, **context}
        title, message = render(DEFAULT_LOCALE, "password_help_requested", params)
        notify_user(
            admin,
            title=title,
            message=message,
            notification_type=NotificationType.PASSWORD_HELP_REQUESTED,
            related_resource="user",
            related_id=str(user.pk),
            params=params,
        )

    write_audit_row(
        tenant=user.tenant,
        user=None,  # nobody is signed in; the account is the subject, not the actor
        action=AuditAction.EXECUTE,
        resource="password_help",
        resource_id=str(user.pk),
        description=f"忘记密码求助:{user.username},已通知 {len(recipients)} 位能管理用户的官员"[:500],
        changes={"notified_admin_ids": [admin.pk for admin in recipients]},
        ip_address=ip_address,
        user_agent=(user_agent or "")[:500],
    )
    return len(recipients)


@shared_task(name="authentication.send_officer_reset_mail", bind=True, **MAIL_RETRY)
def send_officer_reset_mail(self, identifier, ip_address=None, user_agent=""):
    """官员「忘记密码」的查人与发信,放在 worker 里 —— 与 `notify_password_help` 同一理由:
    申请端不读用户表,应答与耗时都不因账号存在与否而不同。见 `officer_reset.py`。"""
    from .officer_reset import send_reset_mail_if_eligible

    return send_reset_mail_if_eligible(identifier, ip=ip_address, ua=user_agent, retrying=self.request.retries > 0)


def send_account_letter(user_id, kind, to=None, address=""):
    """`to`:发到别的地址(改了邮箱,告诉旧地址);`address`:信里写的新地址(已遮住)。
    后台工作(`scheduler/jobs.py`)。停用、删除、管理员重置密码、密码已修改:本人登录不了,站内看不到,发一封邮件(`account_notices.letter`)。删除的也要发,所以 `all_objects`。"""
    import logging

    from .models import User
    from .officer_reset import _send

    user = User.all_objects.filter(pk=user_id).first()
    if user is None or not (to or user.email):
        return False
    try:
        _send(user, kind, to=to, address=address)
    except Exception:
        logging.getLogger(__name__).error("account letter could not be sent", exc_info=False)
        raise MailNotSentError(f"account letter {kind}") from None
    return True


#: 只回看这么久:更早过期的已经说过(那条通知可能已被清理),不再说第二遍。
EXPIRED_INVITE_LOOKBACK = timedelta(days=3)


@shared_task(name="authentication.notify_expired_invites", **time_limits("authentication.notify_expired_invites"))
def notify_expired_invites():
    """邀请过期了还没人接受 → 告诉发邀请的人(5-U4)。每小时一次,所以是过期当天;每次邀请(含重发)只说一次。
    邀请人停用或删除了就不说:用户列表照样标「已过期」。"""

    from .models import User
    from .officer_invite import INVITE_TIMEOUT, expires_at, is_pending

    now = timezone.now()
    due = now - timedelta(seconds=INVITE_TIMEOUT)
    told = 0
    for user in User.objects.filter(invited_at__lte=due, invited_at__gt=due - EXPIRED_INVITE_LOOKBACK,
                                    last_login__isnull=True, invited_by__is_active=True,
                                    invited_by__is_deleted=False).select_related("invited_by"):
        if not is_pending(user) or UserNotification.objects.filter(
                user=user.invited_by, related_resource="officer_invite", related_id=str(user.pk),
                created_at__gte=expires_at(user)).exists():
            continue
        params = {"kind": "officer_invite_expired", "email": user.email}
        title, body = render(DEFAULT_LOCALE, "officer_invite_expired", params)
        notify_user(user.invited_by, title=title, message=body, notification_type=NotificationType.SYSTEM,
                    related_resource="officer_invite", related_id=str(user.pk), params=params,
                    once=f"invite_expired:{user.pk}:{expires_at(user).isoformat()}")
        told += 1
    return {"notified": told}


#: A soul's forgot-password mail waits here under a random token until its task runs (perf-audit A4, 2026-10-30).
RESET_OUTBOX_SECONDS = 300


def reset_outbox_key(token):
    return f"pwd_reset_outbox:{token}"


@shared_task(name="authentication.send_reset_code_mail", **MAIL_RETRY)
def send_reset_code_mail(token):
    """Send one forgot-password code. The message carries only `token`; the code is read from the cache here
    (`pwd_reset:<address>`), never put on the broker. An entry without a user (unregistered / ambiguous address)
    sends nothing — the view enqueued it all the same, so both kinds of address cost the request the same."""
    import logging

    from django.core.cache import cache

    from apps.soul_accounts.models import SoulAccount

    from .mail import MESSAGES, fill, mail_locale, send_neutral_mail
    from .models import User

    entry = cache.get(reset_outbox_key(token))
    if not entry or entry["user_id"] is None:
        return False
    user = User.objects.filter(pk=entry["user_id"], is_active=True).first()
    code = cache.get(f"pwd_reset:{entry['email']}")
    if user is None or code is None:
        return False
    try:
        locale = mail_locale(user=user)
        pack = MESSAGES[locale]["reset_code"]
        text, rows = fill(pack["text"], code=code), [(pack["code_label"], code)]
        # S2 (2026-11-15): the soul code rides along, so a soul that lost the number with the password gets both back.
        account = SoulAccount.objects.filter(user=user).first()  # no soul join: control's mirror of it lags the shard (soul_accounts.views.scoped_accounts)
        if account is not None:
            soul_code = account.soul.soul_code
            text += "\n" + fill(pack["soul_code_line"], soul_code=soul_code)
            rows.append((MESSAGES[locale]["credential"]["soul_code_label"], soul_code))
        send_neutral_mail(f"SoulLedger {pack['title']}", text, heading=pack["title"],
                          rows=rows, notes=[pack["note"]], to=[entry["email"]],
                          locale=locale)
    except Exception:  # logged without the code; retried (MAIL_RETRY) while the outbox entry and the code live
        logging.getLogger(__name__).error("password reset mail could not be sent", exc_info=False)
        raise MailNotSentError("password reset code") from None
    cache.delete(reset_outbox_key(token))
    return True
