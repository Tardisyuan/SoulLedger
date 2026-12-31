"""管理员改了一位官员的账号,就告诉这位官员(走查 5-M3,2026-12-31)。

- 还能登录的人:站内通知 `ACCOUNT_CHANGED`(账号安全类,不能关),邮件走通知自己的邮件通道。
- 登录不了的人(停用、删除、密码被重置):站内看不到,有邮箱的直接发一封邮件(`tasks.send_account_letter`)。

自己改自己不发。全部在提交之后发:业务回滚就没有这回事;通知或队列出错不影响已经做成的事。
"""
import logging

from django.db import transaction

from apps.notifications.messages import DEFAULT_LOCALE, render
from apps.notifications.models import NotificationType, notify_user
from apps.perm.models import Role

from .tasks import send_account_letter

logger = logging.getLogger(__name__)

#: 内置角色的名字,语言包 `users.roles` 的副本(镜像里没有 `packages/`;`tests/test_walk2_officer_accounts.py` 钉住一致)。
ROLE_NAMES = {
    "zh-Hans": {"ADMIN": "管理员", "SYSTEM_ADMIN": "系统管理员", "MODERATOR": "朋友圈审核员", "JUDGE": "判官",
                "GUARDIAN": "守护者", "VIEWER": "查看者"},
    "en": {"ADMIN": "Administrator", "SYSTEM_ADMIN": "System Administrator", "MODERATOR": "Circle Moderator",
           "JUDGE": "Judge", "GUARDIAN": "Guardian", "VIEWER": "Viewer"},
}


def role_name(role, locale) -> str:
    """自定义角色用角色表里的显示名;都没有就是角色代码。"""
    known = ROLE_NAMES.get(locale, ROLE_NAMES["en"])
    if role in known:
        return known[role]
    return Role.objects.filter(name=role).values_list("display_name", flat=True).first() or role


def _role_params(user) -> dict:
    roles = [user.role, *(user.extra_roles or [])]
    zh = "、".join(role_name(r, "zh-Hans") for r in roles)
    en = ", ".join(role_name(r, "en") for r in roles)
    return {"role": zh, "role_en": en, "role_egy": en}


def _after_commit(send):
    def run():
        try:
            send()
        except Exception:
            logger.exception("account change notice could not be sent")

    transaction.on_commit(run)


def tell(user, kind, *, actor, **params):
    """站内一条(邮件由通知的邮件通道跟着发)。`kind` 是 `messages.py` 里 `account_*` 的一种。"""
    if actor is None or user.pk == actor.pk or not user.is_active:
        return
    params = {"kind": kind, "by": actor.display_name or actor.username, **params}

    def send():
        title, body = render(DEFAULT_LOCALE, kind, params)
        notify_user(user, title=title, message=body, notification_type=NotificationType.ACCOUNT_CHANGED,
                    related_resource="user", related_id=str(user.pk), params=params)

    _after_commit(send)


def tell_roles(user, *, actor):
    tell(user, "account_role_changed", actor=actor, **_role_params(user))


def letter(user, kind, *, actor):
    """登录不了的人只收得到信。没有邮箱的收不到 —— 由管理员当面说。`kind` 是 `officer_reset.MESSAGES` 的一种。"""
    if user.email and (actor is None or user.pk != actor.pk):
        _after_commit(lambda: send_account_letter.delay(user.pk, kind))


def tell_mfa_now_required(tenant, roles, *, actor) -> int:
    """殿设置新要求两步验证的那些角色里,还没开的在职官员(5-U2:保存即生效,所以保存时就告诉他们)。
    只看主角色,与 `mfa.is_required` 同一条。"""
    people = tenant.tenant_users.filter(role__in=roles, is_active=True, is_deleted=False, mfa__confirmed_at__isnull=True)
    for user in people:
        tell(user, "account_mfa_required", actor=actor)
    return len(people)

