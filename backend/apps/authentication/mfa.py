"""官员两步验证(TOTP,A12)。规则与数字都在这一个文件里;模型在 models.py,视图在 mfa_views.py。

TOTP 是 RFC 6238 的 SHA-1 / 6 位 / 30 秒,标准库 hmac 就够,没有引 pyotp。

**过期与不对分开报(用户 2026-10-09 决定)**:当前时间步 ±1 判对;再往前 2–4 步(60–120 秒内)
对得上判 `expired`;都对不上判 `wrong`。同一个时间步只能通过一次(`last_step`),重放判 `expired`
—— 那个码确实用过了,对用户是「等下一个」。

**锁定**:连续 5 次不通过(错误与重放计次;过期不计,用户 2026-10-09 决定),锁 15 分钟,与登录页的 5 次 / 15 分钟同一组数字,
按账号记在 OfficerMfa 行上(不按 IP:第二步只有持 pending token 的人到得了)。

**待验证令牌**:密码对了、还没验码时发的 simplejwt Token,`token_type="mfa_pending"`,5 分钟。
默认认证类只认 `access`,所以它打不开任何接口;只有 `/auth/mfa/verify/` 收它。

**设备令牌**:「30 天内不再询问」是**另一个**令牌,不是刷新令牌 —— 32 字节随机值放 httpOnly cookie,
库里存 sha256。登出不清它;管理员重置时连同验证器、恢复码一起清,并吊销刷新令牌。
"""
import base64
import hashlib
import hmac
import secrets
import struct
import time
from datetime import timedelta
from urllib.parse import quote

from django.contrib.auth.hashers import PBKDF2PasswordHasher, get_hasher, identify_hasher, make_password
from django.db import transaction
from django.utils import timezone
from rest_framework_simplejwt.tokens import Token

from apps.audit.models import AuditAction
from apps.audit.signals import write_audit_row
from apps.core.client_ip import get_client_ip

from .models import MfaRecoveryCode, MfaRememberedDevice, OfficerMfa, UserRole

TOTP_STEP_SECONDS = 30
TOTP_DIGITS = 6
#: ±N 步判对。
TOTP_VALID_SKEW = 1
#: 比有效窗口更早、但还判「过期」的步数(2..4 → 60–120 秒前)。
TOTP_EXPIRED_STEPS = 4

MFA_MAX_ATTEMPTS = 5
MFA_LOCK_SECONDS = 900

RECOVERY_CODE_COUNT = 10
#: 不含 0/O/1/I/L 的小写字母数字:手抄不会错。
RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"

#: PBKDF2 rounds for a recovery code, not the 1,000,000 a password gets. A wrong code is checked against every
#: unused one (10) under the row lock: 0.84 s idle, 18 s under load (2026-10-23). The rounds are there to slow
#: an offline guess at a human-chosen password; a recovery code is ~40 random bits. Old hashes keep their own
#: count (the encoded string carries it) until the codes are regenerated.
RECOVERY_CODE_ITERATIONS = 100_000

PENDING_TOKEN_LIFETIME = timedelta(minutes=5)
DEVICE_COOKIE = "soulledger_mfa_device"
DEVICE_LIFETIME = timedelta(days=30)
DEVICE_COOKIE_PATH = "/api/v1/auth/"

ISSUER = "SoulLedger"

#: 「确认是本人」(重新生成恢复码)只收当前的 6 位动态码(用户 2026-11-01:此前也收密码,而新恢复码能关掉
#: 两步验证 —— 偷到密码就拆得掉第二因素)。关闭两步验证只收第二因素本身(2026-10-29)。
#: 两组都钉了 OpenAPI 枚举名(config/settings.py ENUM_NAME_OVERRIDES)。
OWNER_CONFIRM_METHODS = ["totp"]
SECOND_FACTOR_METHODS = ["totp", "recovery"]
#: 重新生成时不再收、但客户端可能还会带来的办法:答 `totp_required`(400),而不是一条字段校验错。
RETIRED_OWNER_CONFIRM_METHODS = ("password", "recovery")

#: `Tenant.settings` 里的键:要求开启两步验证的角色名列表。ADMIN 不在列表里也始终要求。
MFA_REQUIRED_ROLES_SETTING = "mfa_required_roles"


# ── TOTP ─────────────────────────────────────────────────────────────────────


def generate_secret() -> str:
    """160 位随机,base32 无填充(验证器 App 都认)。"""
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def totp_at(secret: str, step: int) -> str:
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF) % (10 ** TOTP_DIGITS)
    return f"{code:0{TOTP_DIGITS}d}"


def otpauth_url(secret: str, username: str) -> str:
    label = quote(f"{ISSUER}:{username}", safe="")
    return f"otpauth://totp/{label}?secret={secret}&issuer={ISSUER}&algorithm=SHA1&digits={TOTP_DIGITS}&period={TOTP_STEP_SECONDS}"


def normalize_code(raw) -> str:
    """去掉空格与连字符;粘贴来的「123 456」「123-456」照收。"""
    return "".join(ch for ch in str(raw or "") if ch not in " -‑–")


def classify_code(secret: str, code: str, *, now: float | None = None, last_step: int | None = None):
    """→ ("ok", step) | ("expired", None) | ("wrong", None)。常数时间比较。"""
    code = normalize_code(code)
    if len(code) != TOTP_DIGITS or not code.isdigit():
        return "wrong", None
    current = int((time.time() if now is None else now) // TOTP_STEP_SECONDS)
    for delta in range(-TOTP_VALID_SKEW, TOTP_VALID_SKEW + 1):
        step = current + delta
        if hmac.compare_digest(totp_at(secret, step), code):
            if last_step is not None and step <= last_step:
                return "expired", None
            return "ok", step
    for delta in range(TOTP_VALID_SKEW + 1, TOTP_EXPIRED_STEPS + 1):
        if hmac.compare_digest(totp_at(secret, current - delta), code):
            return "expired", None
    return "wrong", None


# ── 状态 ─────────────────────────────────────────────────────────────────────


def get_mfa(user) -> OfficerMfa | None:
    return OfficerMfa.objects.filter(user=user).first()


def is_enabled(user) -> bool:
    mfa = get_mfa(user)
    return mfa is not None and mfa.enabled


def required_roles(tenant) -> list[str]:
    roles = ((tenant.settings if tenant is not None else None) or {}).get(MFA_REQUIRED_ROLES_SETTING) or []
    return [r for r in roles if isinstance(r, str)]


def is_required(user, hall=None) -> bool:
    """ADMIN 始终要求;其余看殿设置。灵魂账号永远不要求。

    `hall`:调用方手里已有的殿行(请求上的 `request.tenant`,中间件的进程内副本)。只在它就是本人的殿时才用,
    否则照旧读 `user.tenant` —— 那是一次外键懒加载,每个官员请求一条 Tenant 查询(2026-11-16 实测)。"""
    role = getattr(user, "role", None)
    if role == UserRole.SOUL:
        return False
    if role in (UserRole.ADMIN, UserRole.SYSTEM_ADMIN):
        return True
    if hall is None or hall.pk != getattr(user, "tenant_id", None):
        hall = getattr(user, "tenant", None)
    return role in required_roles(hall)


#: 必需角色还没开两步验证时,令牌只开这几个口子:设置两步验证、退出、读自己(资料与偏好)、改密码
#: (首登改密与它会同时成立)。其余官员接口 403 `mfa_setup_required`(用户 2026-10-29 决定 P)。
MFA_SETUP_ALLOWED = frozenset({
    ("GET", "/api/v1/auth/mfa/status/"),
    ("POST", "/api/v1/auth/mfa/setup/"), ("DELETE", "/api/v1/auth/mfa/setup/"),
    ("POST", "/api/v1/auth/mfa/confirm/"), ("POST", "/api/v1/auth/mfa/complete/"),
    ("POST", "/api/v1/auth/logout/"),
    ("GET", "/api/v1/auth/profile/"), ("GET", "/api/v1/auth/profile/preferences/"),
    ("POST", "/api/v1/auth/change-password/"),
})


def setup_required(user, hall=None) -> bool:
    """角色要求两步验证而本人还没开:登录照常成功,但除 `MFA_SETUP_ALLOWED` 外一概 403。
    `settings.MFA_SETUP_ENFORCED` 只为测试套件存在(根 conftest 默认关掉,专门的测试再打开);生产恒为真。"""
    from django.conf import settings

    return bool(getattr(settings, "MFA_SETUP_ENFORCED", True)) and is_required(user, hall) and not is_enabled(user)


def status_of(user) -> dict:
    mfa = get_mfa(user)
    enabled = mfa is not None and mfa.enabled
    return {
        "enabled": enabled,
        "required": is_required(user),
        "confirmed_at": mfa.confirmed_at if enabled else None,
        "last_used_at": mfa.last_used_at if enabled else None,
        "last_used_method": mfa.last_used_method if enabled else "",
        "recovery_codes_remaining": mfa.recovery_codes.filter(used_at__isnull=True).count() if enabled else 0,
    }


# ── 审计 ─────────────────────────────────────────────────────────────────────


def audit(action, user, description, *, actor=None, request=None, changes=None):
    write_audit_row(
        tenant=getattr(user, "tenant", None),
        user=actor if actor is not None else user,
        action=action,
        resource="mfa",
        resource_id=str(user.pk),
        description=description[:500],
        changes=changes,
        ip_address=get_client_ip(request) if request is not None else None,
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:500] if request is not None else "",
    )


# ── 向导 ─────────────────────────────────────────────────────────────────────


def _lock(mfa):
    """Re-read the row under `SELECT ... FOR UPDATE`. Every path that reads then writes `last_step` /
    `failed_attempts` / the recovery codes goes through this inside `transaction.atomic()`, as the soul side
    does (`soul_accounts/mfa.py::_lock`): without it two parallel submissions both read the same counter
    and both pass the replay check for one code, or spend one failed attempt between them. None = the row
    was deleted meanwhile (disabled / reset)."""
    # The row's own model: the soul side (`soul_accounts/mfa.py`) passes its `SoulMfa` rows through the same
    # verify / confirm-owner kernel, already locked by its own `_lock`; re-reading them as `OfficerMfa` found nothing.
    return type(mfa)._default_manager.select_for_update(of=("self",)).filter(pk=mfa.pk).first()


def begin_setup(user) -> OfficerMfa:
    """新密钥,未确认。已开启的不走这里(视图答 409);上一次没走完的直接丢掉。"""
    with transaction.atomic():
        OfficerMfa.objects.filter(user=user, confirmed_at__isnull=True).delete()
        return OfficerMfa.objects.create(user=user, secret=generate_secret())


def new_recovery_codes() -> list[tuple[str, str]]:
    """`RECOVERY_CODE_COUNT` 个新恢复码 → [(给人看的 "xxxx-xxxx", 哈希)]。官员与灵魂两侧共用这一处生成与哈希。"""
    out = []
    for _ in range(RECOVERY_CODE_COUNT):
        raw = "".join(secrets.choice(RECOVERY_ALPHABET) for _ in range(8))
        out.append((f"{raw[:4]}-{raw[4:]}", _hash_recovery_code(raw)))
    return out


def _hash_recovery_code(raw: str) -> str:
    hasher = get_hasher()
    if isinstance(hasher, PBKDF2PasswordHasher):
        return hasher.encode(raw, hasher.salt(), iterations=RECOVERY_CODE_ITERATIONS)
    return make_password(raw)


def _check_recovery_code(raw: str, encoded: str) -> bool:
    """`hasher.verify`, not `check_password`: on a wrong guess against a hash with fewer rounds than the default,
    `check_password` runs `harden_runtime` -- the missing 900,000 rounds -- so a wrong code cost as much as before."""
    try:
        return identify_hasher(encoded).verify(raw, encoded)
    except ValueError:
        return False


def _issue_recovery_codes(mfa) -> list[str]:
    with transaction.atomic():
        mfa.recovery_codes.all().delete()
        pairs = new_recovery_codes()
        for _, code_hash in pairs:
            MfaRecoveryCode.objects.create(mfa=mfa, code_hash=code_hash)
    return [shown for shown, _ in pairs]


def confirm_setup(mfa, code) -> tuple[str, list[str]]:
    """第三步:验一次码。对了 → 记 verified_at、生成恢复码并返回明文(只此一次)。"""
    with transaction.atomic():
        mfa = _lock(mfa)
        if mfa is None or mfa.confirmed_at is not None:
            return "wrong", []
        outcome, step = classify_code(mfa.secret, code)
        if outcome != "ok":
            return outcome, []
        mfa.verified_at = timezone.now()
        mfa.last_step = step
        mfa.save(update_fields=["verified_at", "last_step"])
        return "ok", _issue_recovery_codes(mfa)


def complete_setup(mfa, *, request=None) -> OfficerMfa:
    """第四步「完成」:只有这里把它打开。"""
    mfa.confirmed_at = timezone.now()
    mfa.failed_attempts = 0
    mfa.locked_until = None
    mfa.save(update_fields=["confirmed_at", "failed_attempts", "locked_until"])
    audit(AuditAction.UPDATE, mfa.user, "两步验证已开启", request=request, changes={"mfa_enabled": [False, True]})
    return mfa


def cancel_setup(user) -> bool:
    """中途退出:未确认的密钥作废。已开启的不动。"""
    deleted, _ = OfficerMfa.objects.filter(user=user, confirmed_at__isnull=True).delete()
    return deleted > 0


def regenerate_recovery_codes(mfa, *, request=None) -> list[str]:
    codes = _issue_recovery_codes(mfa)
    audit(AuditAction.UPDATE, mfa.user, "恢复码已重新生成,旧码作废", request=request)
    return codes


def disable(user, *, request=None, actor=None):
    """关闭:密钥、恢复码、设备令牌一起删。"""
    with transaction.atomic():
        OfficerMfa.objects.filter(user=user).delete()
        MfaRememberedDevice.objects.filter(user=user).delete()
    audit(AuditAction.UPDATE, user, "两步验证已关闭", request=request, actor=actor, changes={"mfa_enabled": [True, False]})


def admin_reset(user, *, actor, reason, request=None):
    """管理员重置:验证器、恢复码、「不再询问」设备令牌全清,并结束该用户全部会话。
    理由进审计行的 changes。

    `passwords.end_sessions` 而不只是吊销刷新令牌:后者留着手里的访问令牌一直有效到过期,
    而重置两步验证的前提往往是「手机丢了 / 账号可能落在别人手里」。`session_version` 加一
    让已签发的访问令牌与已连上的 socket 当场作废,登录设备表同步。"""
    from .passwords import end_sessions

    was_enabled = is_enabled(user)
    with transaction.atomic():
        OfficerMfa.objects.filter(user=user).delete()
        MfaRememberedDevice.objects.filter(user=user).delete()
        end_sessions(user, reason="signed_out")
    audit(
        AuditAction.EXECUTE, user, f"管理员重置两步验证:{reason}", actor=actor, request=request,
        changes={"mfa_enabled": [was_enabled, False], "reason": reason, "sessions_revoked": True},
    )


# ── 登录第二步 ─────────────────────────────────────────────────────────────────


class PendingToken(Token):
    token_type = "mfa_pending"
    lifetime = PENDING_TOKEN_LIFETIME


# 待验证凭据一次性:验码成功即把它的 jti 记进缓存(到它过期为止),同一张凭据再来答 `pending_invalid`。
# 此前 5 分钟内它可以反复换令牌 —— 偷看到一次凭据加下一个动态码(或一枚恢复码)就够再登一次。
# 官员与灵魂两种凭据共用这一份(jti 是随机串,不会撞)。

def _pending_used_key(jti) -> str:
    return f"mfa_pending_used:{jti}"


def pending_used(jti) -> bool:
    from django.core.cache import cache

    return not jti or cache.get(_pending_used_key(jti)) is not None


def claim_pending(jti) -> bool:
    """原子地占用这张凭据;已被占用(或没有 jti)→ False。`cache.add` 在 Redis 上是 SET NX。"""
    from django.core.cache import cache

    return bool(jti) and cache.add(_pending_used_key(jti), 1, timeout=int(PENDING_TOKEN_LIFETIME.total_seconds()) + 60)


def _lock_remaining(mfa) -> int:
    if mfa.locked_until is None:
        return 0
    return max(0, int((mfa.locked_until - timezone.now()).total_seconds()))


def _count_failure(mfa, outcome, *, request=None) -> dict:
    mfa.failed_attempts += 1
    remaining = MFA_MAX_ATTEMPTS - mfa.failed_attempts
    if remaining <= 0:
        mfa.locked_until = timezone.now() + timedelta(seconds=MFA_LOCK_SECONDS)
        mfa.failed_attempts = 0
        mfa.save(update_fields=["failed_attempts", "locked_until"])
        audit(AuditAction.LOGIN, mfa.user, f"两步验证连续 {MFA_MAX_ATTEMPTS} 次不通过,锁定 {MFA_LOCK_SECONDS // 60} 分钟", request=request)
        return {"code": "locked", "retry_after": MFA_LOCK_SECONDS}
    mfa.save(update_fields=["failed_attempts"])
    audit(AuditAction.LOGIN, mfa.user, f"两步验证不通过({outcome})", request=request)
    return {"code": outcome, "remaining_attempts": remaining, "lock_minutes": MFA_LOCK_SECONDS // 60}


def verify_login_code(mfa, *, code=None, recovery_code=None, request=None) -> dict:
    """登录第二步的一次尝试。→ {"code": "ok", "method": …} 或 {"code": wrong|expired|locked, …}。

    整个读-判-写在一个事务里、行锁之下(`_lock`):并发的两次提交排队,于是同一个动态码只能通过一次,
    错误计数也不会丢次数。"""
    with transaction.atomic():
        locked = _lock(mfa)
        if locked is None:
            return {"code": "wrong", "remaining_attempts": 0, "lock_minutes": MFA_LOCK_SECONDS // 60}
        return _verify_locked(locked, code=code, recovery_code=recovery_code, request=request)


def _verify_locked(mfa, *, code, recovery_code, request) -> dict:
    if _lock_remaining(mfa) > 0:
        return {"code": "locked", "retry_after": _lock_remaining(mfa)}
    now = timezone.now()
    if recovery_code is not None:
        raw = normalize_code(recovery_code).lower()
        for row in mfa.recovery_codes.filter(used_at__isnull=True):
            if _check_recovery_code(raw, row.code_hash):
                row.used_at = now
                row.save(update_fields=["used_at"])
                mfa.last_used_at, mfa.last_used_method, mfa.failed_attempts = now, "recovery", 0
                mfa.save(update_fields=["last_used_at", "last_used_method", "failed_attempts"])
                audit(AuditAction.LOGIN, mfa.user, "用恢复码通过两步验证", request=request)
                return {"code": "ok", "method": "recovery"}
        return _count_failure(mfa, "wrong", request=request)
    outcome, step = classify_code(mfa.secret, code)
    if outcome == "ok" and mfa.last_step is not None and step <= mfa.last_step:
        if mfa.last_used_at is None and step == mfa.last_step:
            # The code that finished the setup wizard, typed again as the first sign-in. It is refused
            # (a code is single-use) but it is not a guess: told as `expired` — wait for the next code —
            # and not counted, so finishing setup never costs an attempt.
            audit(AuditAction.LOGIN, mfa.user, "两步验证不通过(expired,配置向导刚用过的码,不计次)", request=request)
            return {"code": "expired", "remaining_attempts": MFA_MAX_ATTEMPTS - mfa.failed_attempts,
                    "lock_minutes": MFA_LOCK_SECONDS // 60}
        # A replay is reported as `expired` (the code really was used) but still counts toward the lock.
        return _count_failure(mfa, "expired", request=request)
    if outcome == "expired":
        # A code from the last two minutes is clock drift or a slow typist, not guessing: told apart,
        # and not counted (user 2026-10-09).
        audit(AuditAction.LOGIN, mfa.user, "两步验证不通过(expired,不计次)", request=request)
        return {"code": "expired", "remaining_attempts": MFA_MAX_ATTEMPTS - mfa.failed_attempts,
                "lock_minutes": MFA_LOCK_SECONDS // 60}
    if outcome != "ok":
        return _count_failure(mfa, outcome, request=request)
    mfa.last_step, mfa.last_used_at, mfa.last_used_method, mfa.failed_attempts = step, now, "totp", 0
    mfa.save(update_fields=["last_step", "last_used_at", "last_used_method", "failed_attempts"])
    return {"code": "ok", "method": "totp"}


def confirm_owner(mfa, *, method, code="", request=None) -> dict:
    """重新生成恢复码前的「确认是本人」:只收当前的 6 位动态码(`method=totp`)。密码与恢复码都不行
    (用户 2026-11-01:新恢复码能关掉两步验证,所以拿到它要的就是第二因素本身;恢复码换恢复码也不算)。
    官员与灵魂共用这一处 —— 原因码、错误计数、锁定都与登录第二步同一把锁;锁着时连对的也不行。
    → {"code": "ok"} 或 {"code": wrong|expired|locked|totp_required, …}。"""
    if method != "totp":
        return {"code": "totp_required"}
    return verify_login_code(mfa, code=code or "", request=request)


def retired_owner_method(data) -> bool:
    """请求体还带着已不收的确认办法(`password` / `recovery`)。视图据此答 `totp_required`。"""
    return hasattr(data, "get") and data.get("method") in RETIRED_OWNER_CONFIRM_METHODS


def confirm_second_factor(mfa, *, method, code="", request=None) -> dict:
    """关闭两步验证前的确认:必须是第二因素本身 —— 当前的 6 位动态码(`method=totp`)或一枚未用的恢复码
    (`method=recovery`,用掉即作废)。只凭密码不行(用户 2026-10-29 决定 Q:偷到密码的人不能顺手关掉它)。
    官员与灵魂共用;计数与锁定同登录第二步。"""
    if method == "recovery":
        return verify_login_code(mfa, recovery_code=code or "", request=request)
    return verify_login_code(mfa, code=code or "", request=request)


# ── 设备令牌 ───────────────────────────────────────────────────────────────────


def hash_device(raw: str) -> str:
    """The stored form of a device credential or remembered-device token (officer and soul sides)."""
    return hashlib.sha256(raw.encode()).hexdigest()


_hash_device = hash_device


def remember_device(user) -> str:
    raw = secrets.token_urlsafe(32)
    MfaRememberedDevice.objects.create(user=user, token_hash=_hash_device(raw), expires_at=timezone.now() + DEVICE_LIFETIME)
    return raw


def device_remembered(request, user) -> bool:
    raw = request.COOKIES.get(DEVICE_COOKIE) if request is not None else None
    if not raw:
        return False
    row = MfaRememberedDevice.objects.filter(user=user, token_hash=_hash_device(raw), expires_at__gt=timezone.now()).first()
    if row is None:
        return False
    row.last_used_at = timezone.now()
    row.save(update_fields=["last_used_at"])
    return True


def set_device_cookie(response, raw: str):
    from django.conf import settings

    response.set_cookie(
        DEVICE_COOKIE, raw, max_age=int(DEVICE_LIFETIME.total_seconds()), path=DEVICE_COOKIE_PATH,
        httponly=True, samesite="Lax", secure=not settings.DEBUG,
    )
