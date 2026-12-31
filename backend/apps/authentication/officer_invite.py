"""邮件邀请官员(2026-10-25 用户决定):管理员填邮箱,官员点一次性链接自己设密码。

复用邮箱重置的那一套(`officer_reset.py`):Django 的 `PasswordResetTokenGenerator`(换了盐)、同一个发信函数、
同一种 `uid` + `token` 链接,落在 Web 的 `/accept-invite`。

- 被邀请的人先建成**在职、无可用密码**的官员(`set_unusable_password`),所以在设好密码之前登不进来。
- 令牌哈希里有密码哈希、`last_login`、邮箱:设了密码、改了邮箱,链接即失效 —— 只能用一次,服务端不存令牌。
  另外只接受「还没有可用密码」的账号:一个已经设过密码的人,旧邀请链接永远无效。
- 有效期 7 天(`INVITE_TIMEOUT`),与重置的 1 小时分开:邀请信常常隔几天才被打开。
- 设好密码 = 邮箱已验证(点链接就是证明),之后忘记密码能走邮箱重置。
- 同一殿里对同一邮箱再邀请一次 = 重发(还没接受时),角色以最后一次为准(2026-12-31 用户决定);邮箱已属于别的账号 → `email_taken`。
- 批量导入(`UserViewSet.import_csv`)里不写密码而写了邮箱的行,也走这里发邀请。
"""
import logging

from django.contrib.auth.tokens import PasswordResetTokenGenerator
from django.db import IntegrityError, transaction
from django.utils import timezone
from django.utils.crypto import constant_time_compare
from django.utils.http import base36_to_int

from apps.core.problems import Refusal

from .models import User, UserRole, is_assignable_role
from .officer_reset import ResetRefusedError, _audit, _link, _send, locked_user_from_uid
from .passwords import set_officer_password, weak_password_reasons

logger = logging.getLogger(__name__)

INVITE_TIMEOUT = 7 * 24 * 3600
#: 管理员重置密码发的一次性设置链接(2026-10-29 用户决定第 8 条:不再回明文):24 小时。
SETUP_LINK_TIMEOUT = 24 * 3600


class InviteTokenGenerator(PasswordResetTokenGenerator):
    key_salt = "apps.authentication.officer_invite.InviteTokenGenerator"
    timeout = INVITE_TIMEOUT

    def check_token(self, user, token):
        """父类同一套比较,只是有效期读 `self.timeout` 而不是 `PASSWORD_RESET_TIMEOUT`。"""
        if not (user and token):
            return False
        try:
            ts = base36_to_int(token.split("-")[0])
        except ValueError:
            return False
        if not any(constant_time_compare(self._make_token_with_timestamp(user, ts, secret), token)
                   for secret in [self.secret, *self.secret_fallbacks]):
            return False
        return (self._num_seconds(self._now()) - ts) <= self.timeout


class SetupLinkTokenGenerator(InviteTokenGenerator):
    """管理员重置密码的链接:换了盐(邀请链接不能当它用,反之亦然),24 小时。"""
    key_salt = "apps.authentication.officer_invite.SetupLinkTokenGenerator"
    timeout = SETUP_LINK_TIMEOUT


invite_tokens = InviteTokenGenerator()
setup_tokens = SetupLinkTokenGenerator()


class InviteRefusedError(Refusal):
    """Code first (`InviteRefusedError("email_taken", "…", field="email")`); always 400, `field` rides as an extra."""

    def __init__(self, code, message, field=None):
        super().__init__(message, code, 400, **({"field": field} if field else {}))
        self.message, self.field = message, field


def is_pending(user) -> bool:
    """邀请了、还没设密码。"""
    return user.is_active and user.role != UserRole.SOUL and not user.has_usable_password()


def _free_username(email):
    base = (email.split("@", 1)[0] or "officer")[:140]
    name, n = base, 1
    # `all_objects`: the unique constraint counts deleted accounts too; `objects` hid them and the insert was a 500.
    while User.all_objects.filter(username=name).exists():
        n += 1
        name = f"{base}{n}"
    return name


def validate(email, role, tenant, *, username=""):
    """返回已有的、可重发的被邀请人(或 None);不合规则抛 `InviteRefusedError`。"""
    from django.core.exceptions import ValidationError
    from django.core.validators import validate_email

    try:
        validate_email(email)
    except ValidationError:
        raise InviteRefusedError("email_invalid", "invalid email", "email") from None
    if not is_assignable_role(role):  # SOUL and SYSTEM_ADMIN are not; who may invite an ADMIN is `may_assign_role`'s
        raise InviteRefusedError("role_invalid", f"invalid role '{role}'", "role")
    existing = User.objects.filter(email__iexact=email).first()
    if existing is not None:
        if existing.tenant_id == tenant.pk and is_pending(existing):
            return existing
        raise InviteRefusedError("email_taken", "email already belongs to another account", "email")
    if username and User.all_objects.filter(username=username).exists():
        raise InviteRefusedError("username_taken", f"username '{username}' already exists", "username")
    return None


def create_invitee(email, role, tenant, *, username="", display_name=""):
    from .serializers import default_officer_organization

    return User.objects.create_user(username=username or _free_username(email), email=email, password=None,
                                    role=role, tenant=tenant, display_name=display_name,
                                    organization=default_officer_organization(tenant, role, None))


def send_after_commit(user):
    """邀请信在提交后发(账号回滚就不发);发不出去只记日志 —— 管理员可以再点一次重发。"""
    def send():
        try:
            _send(user, "invite", _link("/accept-invite", user, invite_tokens))
        except Exception:
            logger.error("officer invite mail could not be sent", exc_info=False)

    transaction.on_commit(send)


def invite(email, role, tenant, *, actor, username="", display_name="", request=None) -> tuple[User, bool]:
    """(被邀请人, 是否新建)。"""
    from .serializers import may_assign_role

    email = email.strip()
    existing = validate(email, role, tenant, username=username)
    # The ceiling every other way of giving a role applies (create, update, assign_roles, CSV import, the role
    # drawer): an invitation is an account with that role, sent to an address the inviter chooses (audit P-04).
    # A resend may replace the role the account has, so that one counts too.
    if not all(may_assign_role(actor, r) for r in {role, existing.role if existing else role}):
        raise InviteRefusedError("role_forbidden", "Cannot assign a role more privileged than your own.", "role")
    if existing is None:
        try:
            with transaction.atomic():
                created = create_invitee(email, role, tenant, username=username, display_name=display_name)
                _invited(created, email, actor=actor, resent=False, request=request)
            return created, True
        except IntegrityError:
            # Two invitations of one address at once: the other one has the row now, and its mail is on the way.
            existing = validate(email, role, tenant, username=username)
            if existing is None:
                raise
            return existing, False
    with transaction.atomic():
        existing = User.objects.select_for_update().get(pk=existing.pk)
        if not is_pending(existing):  # accepted since `validate` read it
            raise InviteRefusedError("email_taken", "email already belongs to another account", "email")
        _take_role(existing, role)
        _invited(existing, email, actor=actor, resent=True, request=request)
    return existing, False


def _take_role(user, role):
    """The last invitation decides the role of somebody who never signed in. An officer whose password an admin
    reset is `is_pending` too, but accepted long ago: a resend leaves their role alone."""
    from .serializers import default_officer_organization

    if role == user.role or user.last_login is not None:
        return
    user.role = role
    user.extra_roles = [r for r in user.extra_roles or [] if r != role]
    user.organization = default_officer_organization(user.tenant, role, user.organization)
    user.save(update_fields=["role", "extra_roles", "organization"])


def _invited(user, email, *, actor, resent, request):
    """The audit line and the letter of one invitation. In a transaction."""
    _audit(user, f"管理员邀请官员 {email}" + ("(重发)" if resent else ""), request=request,
           changes={"invited_by": str(actor.pk), "role": user.role, "resent": resent})
    send_after_commit(user)


def issue_setup_link(user, *, actor, request=None) -> tuple[str, int]:
    """管理员重置密码(第 8 条):旧密码当场作废(设成不可用,账号回到「待设密码」),所有设备退出、推送登记删掉,
    返回 24 小时、只能用一次的设置链接与有效秒数,由管理员转交本人。明文密码不再经过管理员。
    令牌哈希里有密码哈希:再重置一次(新的不可用哈希)或本人设好密码,旧链接都失效。调用方负责权限。"""
    from .passwords import end_push_registrations, end_sessions

    with transaction.atomic():
        user.set_unusable_password()
        user.must_change_password = False
        user.save(update_fields=["password", "must_change_password"])
        end_sessions(user)
        end_push_registrations(user)
        _audit(user, "管理员重置官员密码:旧密码作废、所有设备已退出,发出 24 小时一次性设置链接", request=request,
               changes={"password_reset": True, "sessions_revoked": True, "setup_link": True, "by": str(actor.pk)})
    return _link("/accept-invite", user, setup_tokens) + "&kind=reset", SETUP_LINK_TIMEOUT


def accept(uid, token, new_password, *, request=None) -> User:
    """邀请链接或管理员重置的设置链接,同一个接口。只有邀请链接把邮箱记成已验证(信是发到那个邮箱的);
    重置链接是管理员转交的,证明不了邮箱。"""
    with transaction.atomic():
        user = locked_user_from_uid(uid)
        invited = user is not None and invite_tokens.check_token(user, token)
        if user is None or not is_pending(user) or not (invited or setup_tokens.check_token(user, token)):
            raise ResetRefusedError("invite_link_invalid", "邀请链接无效或已过期,请联系管理员重新邀请")
        reasons = weak_password_reasons(new_password, user)
        if reasons:
            raise ResetRefusedError("weak_password", " ".join(r["message"] for r in reasons), reasons)
        set_officer_password(user, new_password)
        if invited:
            user.email_verified_address = user.email
            user.email_verified_at = timezone.now()
            user.save(update_fields=["email_verified_address", "email_verified_at"])
        _audit(user, "官员通过邀请链接设置了密码" if invited else "官员通过管理员发的设置链接设置了密码", request=request,
               changes={"invite_accepted": True, "email_verified": [False, True]} if invited else {"setup_link_used": True})
    return user

