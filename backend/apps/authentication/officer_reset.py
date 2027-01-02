"""官员「忘记密码」(邮箱重置链接)与邮箱验证。2026-10-09 用户定。

灵魂走自己的六位验证码流程(`views.reset_password_request`);这里只管官员(`role != SOUL`)。

- **邮箱必须已验证**才会收到重置信:`User.email_verified`(存的是被验证的地址,改邮箱即失效)。
  验证 = 往资料页的邮箱发一条一次性链接,点开即标记。
- 令牌是 Django 的 `PasswordResetTokenGenerator`:HMAC(SECRET_KEY, 用户 pk + 密码哈希 + last_login +
  邮箱 + 时间戳),有效期 `settings.PASSWORD_RESET_TIMEOUT`(1 小时)。改了密码、登录过、改了邮箱都使它失效,
  所以一条链接只能用一次,不需要服务端存令牌。验证邮箱的令牌换了盐,且哈希里带「已验证地址」,验证过即失效。
- 申请端不查库(交给 worker,与 `password_help_request` 同一做法),所以应答与耗时都不泄露账号是否存在。
- 重置成功:校验器 → 改密 → 吊销该用户全部刷新令牌 → 清「不再询问」设备令牌(**不关两步验证**,
  下次登录仍要动态码)→ 审计行 → 给本人发一封「密码已修改」。
"""
import hashlib
import logging
from urllib.parse import quote

from django.conf import settings
from django.contrib.auth.tokens import PasswordResetTokenGenerator
from django.core.cache import cache
from django.db import transaction
from django.utils import timezone
from django.utils.encoding import force_bytes, force_str
from django.utils.http import urlsafe_base64_decode, urlsafe_base64_encode

from apps.audit.models import AuditAction
from apps.audit.signals import write_audit_row
from apps.core.cache import count_in_window
from apps.core.problems import Refusal
from apps.scheduler.jobs import enqueue

from .login_identity import login_account
from .mail import MailNotSentError, fill, send_neutral_mail
from .models import MfaRememberedDevice, User, UserRole
from .passwords import end_push_registrations, end_sessions, reason_errors, set_officer_password, weak_password_reasons

logger = logging.getLogger(__name__)

#: 同一账号、同一来源 IP 每小时最多发几封重置信(超出静默不发,应答不变)。
#: 按「账号 + IP」记而不是只按账号:只按账号时,陌生人三次申请就把本人当小时的重置信用光
#: (`OfficerPasswordResetThrottle` 每 IP 5 次/小时挡不住换 IP 的人)。现在陌生人只能用光**他自己那个 IP**的额度。
MAX_MAILS_PER_ACCOUNT_PER_HOUR = 3
#: 账号总量的天花板(任何 IP 合计),只防有人换很多 IP 去灌本人的邮箱,远高于本人会用到的次数。
MAX_MAILS_PER_ACCOUNT_TOTAL_PER_HOUR = 20
#: 资料页「发送验证邮件」每人每小时几封。
MAX_VERIFY_MAILS_PER_HOUR = 5
#: 同一个收件地址每小时最多收几封验证信(不分是谁申请的):邮箱是本人在资料页随手可改的,
#: 没有这一条,一个账号每小时能往别人的地址发 5 封,几个账号就是几倍。
MAX_VERIFY_MAILS_PER_ADDRESS_PER_HOUR = 2
_HOUR = 3600


class OfficerResetTokenGenerator(PasswordResetTokenGenerator):
    key_salt = "apps.authentication.officer_reset.OfficerResetTokenGenerator"


class EmailVerifyTokenGenerator(PasswordResetTokenGenerator):
    key_salt = "apps.authentication.officer_reset.EmailVerifyTokenGenerator"

    def _make_hash_value(self, user, timestamp):
        # 已验证的地址进哈希:验证成功后同一条链接立刻失效;改邮箱也使它失效(父类已含 email)。
        return f"{super()._make_hash_value(user, timestamp)}{user.email_verified_address}"


reset_tokens = OfficerResetTokenGenerator()
verify_tokens = EmailVerifyTokenGenerator()


def encode_uid(user) -> str:
    return urlsafe_base64_encode(force_bytes(user.pk))


def user_from_uid(uid) -> User | None:
    try:
        return User.objects.filter(pk=force_str(urlsafe_base64_decode(uid))).first()
    except (TypeError, ValueError, OverflowError, UnicodeDecodeError):
        return None


def locked_user_from_uid(uid) -> User | None:
    """The same account with its row locked: a one-time link is checked on what is in the database now. Without the
    lock several submissions of one link each passed the check, each answered "password set", and only the last
    one's password worked. In a transaction."""
    user = user_from_uid(uid)
    return user and User.objects.select_for_update(of=("self",)).filter(pk=user.pk).first()


def is_officer(user) -> bool:
    return user is not None and user.is_active and user.role != UserRole.SOUL


def can_receive_reset(user) -> bool:
    return is_officer(user) and user.email_verified


# ── 邮件 ─────────────────────────────────────────────────────────────────────

MESSAGES = {
    "zh-Hans": {
        "reset": {
            "title": "重置密码",
            "link_label": "重置链接",
            "note": "链接 1 小时内有效,只能用一次。如非本人操作,请忽略本邮件,密码不会改变。",
            "text": "重置密码的链接(1 小时内有效,只能用一次):\n{{url}}\n如非本人操作,请忽略本邮件,密码不会改变。",
        },
        "verify": {
            "title": "验证邮箱",
            "link_label": "验证链接",
            "note": "链接 1 小时内有效。验证后,忘记密码时可用此邮箱重置。如非本人操作,请忽略本邮件。",
            "text": "验证邮箱的链接(1 小时内有效):\n{{url}}\n如非本人操作,请忽略本邮件。",
        },
        "invite": {
            "title": "加入 SoulLedger",
            "link_label": "设置密码链接",
            "username": "用户名",
            "facts": {"hall": "所属殿", "role": "角色", "inviter": "邀请人"},
            "note": "管理员邀请你成为官员。链接 7 天内有效,只能用一次;设好密码后,用用户名或这个邮箱登录。如不认识发件方,请忽略本邮件。",
            "text": "管理员邀请你成为 SoulLedger 官员。设置密码的链接(7 天内有效,只能用一次):\n{{url}}\n登录用的用户名:{{username}}(也可以用这个邮箱)。\n如不认识发件方,请忽略本邮件。",
        },
        "changed": {
            "title": "密码已修改",
            "note": "你的 SoulLedger 密码刚刚被修改,所有设备上的登录已退出。如非本人操作,请立即联系管理员。",
            "text": "你的 SoulLedger 密码刚刚被修改,所有设备上的登录已退出。如非本人操作,请立即联系管理员。",
        },
        # 发到改之前的地址(`views.profile_view`)。
        "email_changed": {
            "title": "邮箱已修改",
            "note": "你的 SoulLedger 账号邮箱改成了 {{address}},以后的邮件发到那里。如非本人操作,请立即修改密码并联系管理员。",
            "text": "你的 SoulLedger 账号邮箱改成了 {{address}},以后的邮件发到那里。如非本人操作,请立即修改密码并联系管理员。",
        },
        # 下面三封是登录不了的人唯一看得到的通知(`account_notices.letter`)。
        "deactivated": {
            "title": "账号已停用",
            "note": "管理员停用了你的 SoulLedger 账号,所有设备已退出,暂时不能登录。如有疑问,请联系本殿管理员。",
            "text": "管理员停用了你的 SoulLedger 账号,所有设备已退出,暂时不能登录。如有疑问,请联系本殿管理员。",
        },
        "deleted": {
            "title": "账号已删除",
            "note": "管理员删除了你的 SoulLedger 账号,所有设备已退出,不能再登录。如有疑问,请联系本殿管理员。",
            "text": "管理员删除了你的 SoulLedger 账号,所有设备已退出,不能再登录。如有疑问,请联系本殿管理员。",
        },
        "admin_reset": {
            "title": "密码已被管理员重置",
            "note": "管理员重置了你的 SoulLedger 密码,旧密码已作废,所有设备已退出。请向管理员索取设置新密码的链接(24 小时内有效)。如果你没有请人重置,请立即联系管理员。",
            "text": "管理员重置了你的 SoulLedger 密码,旧密码已作废,所有设备已退出。请向管理员索取设置新密码的链接(24 小时内有效)。如果你没有请人重置,请立即联系管理员。",
        },
    },
    "en": {
        "reset": {
            "title": "Reset your password",
            "link_label": "Reset link",
            "note": "The link works once and expires in 1 hour. If you did not ask for this, ignore this email; your password stays the same.",
            "text": "Link to reset your password (works once, expires in 1 hour):\n{{url}}\nIf you did not ask for this, ignore this email; your password stays the same.",
        },
        "verify": {
            "title": "Verify your email",
            "link_label": "Verification link",
            "note": "The link expires in 1 hour. Once verified, this address can reset your password. If you did not ask for this, ignore this email.",
            "text": "Link to verify your email (expires in 1 hour):\n{{url}}\nIf you did not ask for this, ignore this email.",
        },
        "invite": {
            "title": "Join SoulLedger",
            "link_label": "Set your password",
            "username": "Username",
            "facts": {"hall": "Hall", "role": "Role", "inviter": "Invited by"},
            "note": "An administrator invited you as an officer. The link works once and expires in 7 days; set a password, then sign in with the username or this email. If you do not know the sender, ignore this email.",
            "text": "An administrator invited you as a SoulLedger officer. Link to set your password (works once, expires in 7 days):\n{{url}}\nYour username: {{username}} (this email address works too).\nIf you do not know the sender, ignore this email.",
        },
        "changed": {
            "title": "Your password was changed",
            "note": "Your SoulLedger password was just changed and every device was signed out. If this was not you, contact an administrator now.",
            "text": "Your SoulLedger password was just changed and every device was signed out. If this was not you, contact an administrator now.",
        },
        "email_changed": {
            "title": "Your email was changed",
            "note": "The email of your SoulLedger account is now {{address}}; later messages go there. If this was not you, change your password now and contact an administrator.",
            "text": "The email of your SoulLedger account is now {{address}}; later messages go there. If this was not you, change your password now and contact an administrator.",
        },
        "deactivated": {
            "title": "Your account was deactivated",
            "note": "An administrator deactivated your SoulLedger account. Every device was signed out and you cannot sign in for now. If you have questions, contact your hall administrator.",
            "text": "An administrator deactivated your SoulLedger account. Every device was signed out and you cannot sign in for now. If you have questions, contact your hall administrator.",
        },
        "deleted": {
            "title": "Your account was deleted",
            "note": "An administrator deleted your SoulLedger account. Every device was signed out and you can no longer sign in. If you have questions, contact your hall administrator.",
            "text": "An administrator deleted your SoulLedger account. Every device was signed out and you can no longer sign in. If you have questions, contact your hall administrator.",
        },
        "admin_reset": {
            "title": "An administrator reset your password",
            "note": "An administrator reset your SoulLedger password. The old password no longer works and every device was signed out. Ask the administrator for the link to set a new one (valid for 24 hours). If you did not ask for this, contact an administrator now.",
            "text": "An administrator reset your SoulLedger password. The old password no longer works and every device was signed out. Ask the administrator for the link to set a new one (valid for 24 hours). If you did not ask for this, contact an administrator now.",
        },
    },
}


def mask_email(value: str) -> str:
    """`ab***@example.com`: enough for the owner to know it, as the soul side writes it (`contact_email.mask`)."""
    # cycle: it imports user_admin, which is still loading when this file is reached
    from apps.soul_accounts.contact_email import mask

    return mask(value)


def _send(user, kind: str, url: str | None = None, facts: dict | None = None, to: str | None = None,
          address: str = "") -> None:
    """`facts`:`{键: {语言: 值}}`,键的标签在 `MESSAGES[语言][kind]["facts"]`;空值不写。"""
    from apps.notifications.tasks import email_locale

    locale = email_locale(user)
    pack = MESSAGES[locale][kind]
    rows = [(pack["link_label"], url)] if url else []
    if "username" in pack:
        rows.insert(0, (pack["username"], user.username))
    text = fill(pack["text"], url=url or "", username=user.username, address=address)
    told = [(pack["facts"][key], value[locale]) for key, value in (facts or {}).items() if value[locale]]
    if told:
        rows = told + rows
        text += "\n" + "\n".join(f"{label}: {value}" for label, value in told)
    title = pack["title"]
    send_neutral_mail(
        title if "SoulLedger" in title else f"SoulLedger {title}",
        text,
        heading=title, rows=rows, notes=[fill(pack["note"], address=address)], to=[to or user.email], locale=locale,
    )


def _link(path: str, user, generator) -> str:
    return f"{settings.DESK_URL}{path}?uid={encode_uid(user)}&token={quote(generator.make_token(user))}"


def _audit(user, description, *, request=None, changes=None, ip=None, ua=""):
    # The worker has no request: it was handed the address and agent of the one that asked.
    sender = {"request": request} if request is not None else {"ip_address": ip, "user_agent": ua}
    write_audit_row(
        tenant=user.tenant, user=user, action=AuditAction.EXECUTE, resource="auth", resource_id=str(user.pk),
        description=description[:500], changes=changes, **sender,
    )


# ── 申请重置(worker 里跑) ──────────────────────────────────────────────────


def _take(key: str, limit: int) -> bool:
    """One use of an hourly budget; False when it is spent."""
    return count_in_window(cache, key, _HOUR, sliding=False) <= limit


def send_reset_mail_if_eligible(identifier: str, ip=None, ua="", retrying=False) -> bool:
    """查人、按账号限频、发信。任何一步不满足都**静默**返回 False —— 调用方的应答不变。
    发信失败抛 `MailNotSentError`,任务重试;`retrying` 时不再扣一次限频:还是同一次申请。"""
    user = login_account(identifier)  # 与登录认人同一条规则;灵魂账号由下一行挡掉
    if not can_receive_reset(user):
        return False
    if not retrying and not _take(f"officer_reset_mails:{user.pk}:{ip or '-'}", MAX_MAILS_PER_ACCOUNT_PER_HOUR):
        return False
    if not retrying and not _take(f"officer_reset_mails_total:{user.pk}", MAX_MAILS_PER_ACCOUNT_TOTAL_PER_HOUR):
        return False
    try:
        _send(user, "reset", _link("/reset-password", user, reset_tokens))
    except Exception:
        logger.error("officer password reset mail could not be sent", exc_info=False)
        raise MailNotSentError("officer password reset") from None
    _audit(user, "官员申请邮箱重置密码,重置信已发出", ip=ip, ua=ua)
    return True


# ── 确认重置 ─────────────────────────────────────────────────────────────────


class ResetRefusedError(Refusal):
    """`reasons` (`weak_password` only): `[{code, message}]`, one per validator that refused; the answer's `errors`."""

    def __init__(self, code, message, reasons=None, status=None):
        super().__init__(message, code, status, **({"errors": reason_errors(reasons)} if reasons else {}))
        self.reasons = reasons


def reset_link_state(uid, token) -> str:
    """打开重置链接时先问一句(5-小1):`ok` / `invalid`。过期与已用不分,同 `confirm_reset`。"""
    user = user_from_uid(uid)
    return "ok" if can_receive_reset(user) and reset_tokens.check_token(user, token) else "invalid"


def confirm_reset(uid, token, new_password, *, request=None) -> User:
    with transaction.atomic():
        user = locked_user_from_uid(uid)
        # 无效 / 过期 / 已用 / 非官员 / 邮箱未验证 / 已停用,一律同一个答案。
        if not can_receive_reset(user) or not reset_tokens.check_token(user, token):
            raise ResetRefusedError("reset_link_invalid", "链接无效或已过期,请重新申请")
        reasons = weak_password_reasons(new_password, user)
        if reasons:
            raise ResetRefusedError("weak_password", " ".join(r["message"] for r in reasons), reasons)
        set_officer_password(user, new_password)
        end_sessions(user)  # 刷新令牌进黑名单 + session_version +1:已签发的 access 也立刻失效
        end_push_registrations(user)  # 所有设备都退出了,推送登记一并删
        # 只清「不再询问」设备令牌,不碰 OfficerMfa:两步验证仍开着,下次登录照问动态码。
        MfaRememberedDevice.objects.filter(user=user).delete()
        _audit(user, "官员通过邮箱链接重置密码", request=request,
               changes={"password_reset": True, "sessions_revoked": True, "mfa_devices_cleared": True})
        enqueue("authentication.send_account_letter", user_id=user.pk, kind="changed")
    return user


# ── 邮箱验证 ─────────────────────────────────────────────────────────────────


def send_verification(user) -> bool:
    """给资料页的邮箱发验证链接(后台工作)。已验证 / 无邮箱返回 False;超过频率抛 `ResetRefusedError('rate_limited')`。"""
    if not user.email or user.email_verified:
        return False
    address = hashlib.sha256(user.email.strip().lower().encode()).hexdigest()
    # The address first: a send it refuses must not spend the user's own budget (`and` short-circuits).
    if not _take(f"officer_verify_addr:{address}", MAX_VERIFY_MAILS_PER_ADDRESS_PER_HOUR) or not _take(
        f"officer_verify_mails:{user.pk}", MAX_VERIFY_MAILS_PER_HOUR
    ):
        raise ResetRefusedError("rate_limited", "请求过于频繁，请稍后再试", status=429)
    enqueue("authentication.send_verification", user_id=user.pk)
    return True


def send_verification_mail(user_id) -> bool:
    """后台工作。链接在这里才生成,不进队列;发到本人此刻的邮箱。"""
    user = User.objects.filter(pk=user_id, is_active=True).exclude(email="").first()
    if user is None or user.email_verified:
        return False
    try:
        _send(user, "verify", _link("/verify-email", user, verify_tokens))
    except Exception:
        logger.error("officer verification mail could not be sent", exc_info=False)
        raise MailNotSentError("officer verification") from None
    return True


def verify_email(uid, token, *, request=None) -> User:
    user = user_from_uid(uid)
    if not is_officer(user) or not user.email or not verify_tokens.check_token(user, token):
        raise ResetRefusedError("verify_link_invalid", "链接无效或已过期,请在资料页重新发送")
    user.email_verified_address = user.email
    user.email_verified_at = timezone.now()
    user.save(update_fields=["email_verified_address", "email_verified_at"])
    _audit(user, "官员邮箱已验证", request=request, changes={"email_verified": [False, True]})
    return user
