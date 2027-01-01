"""官员邮箱重置密码与邮箱验证的接口。规则在 officer_reset.py。

    POST /auth/officer-reset/request/   申请(用户名或邮箱;永远同一个 200,按 IP 限频)
    POST /auth/officer-reset/confirm/   uid + token + 新密码
    POST /auth/officer-link/check/      uid + token + kind:打开链接时先问它还能不能用(邀请与重置共用)
    POST /auth/email/send-verification/ 本人:往资料页的邮箱发验证链接
    POST /auth/email/verify/            uid + token(邮件里的链接落在 Web 的 /verify-email)

拒绝体是 `{"error", "code"}`(`rate_limited` 另带 `retry_after`),`code` 是契约。
"""
import logging
import threading

from drf_spectacular.utils import extend_schema
from rest_framework import serializers, status
from rest_framework.decorators import api_view, authentication_classes, permission_classes, throttle_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response

from apps.core.client_ip import get_client_ip
from apps.core.problems import ProblemSerializer
from apps.core.schema import DetailResponseSerializer
from apps.core.throttling import AnonRateThrottle

from . import officer_invite, officer_reset
from .officer_reset import ResetRefusedError
from .passwords import reason_errors
from .views import _rate_limited, _reset_refusal, _throttle_wait

logger = logging.getLogger(__name__)

OFFICER_RESET_ACCEPTED = {"detail": "如果账号存在且邮箱已验证,重置邮件已发送"}


class OfficerResetRequestSerializer(serializers.Serializer):
    identifier = serializers.CharField(max_length=254)


class OfficerResetConfirmSerializer(serializers.Serializer):
    uid = serializers.CharField(max_length=64)
    token = serializers.CharField(max_length=128)
    # No min_length: the length rule is a validator too, and answers with its code
    # (`password_too_short`) like every other reason.
    new_password = serializers.CharField(write_only=True, max_length=128)


class OfficerLinkCheckSerializer(serializers.Serializer):
    kind = serializers.ChoiceField(choices=["invite", "reset"])
    uid = serializers.CharField(max_length=64)
    token = serializers.CharField(max_length=128)


class OfficerLinkStateSerializer(serializers.Serializer):
    state = serializers.ChoiceField(choices=["ok", "expired", "hall_inactive", "invalid"])


class EmailVerifySerializer(serializers.Serializer):
    uid = serializers.CharField(max_length=64)
    token = serializers.CharField(max_length=128)


class OfficerResetRefusalSerializer(ProblemSerializer):
    """Doc-only. `code`: rate_limited / reset_link_invalid / verify_link_invalid / invite_link_invalid / weak_password /
    hall_inactive (409, accepting an invitation into a closed hall)."""

    code = serializers.ChoiceField(
        choices=["rate_limited", "reset_link_invalid", "verify_link_invalid", "invite_link_invalid", "weak_password",
                 "hall_inactive"]
    )
    retry_after = serializers.IntegerField(required=False)
    # `weak_password` only: one `errors` item per validator, `field: new_password`, each with Django's stable code.


def _refusal(exc: ResetRefusedError):
    extra = {"errors": reason_errors(exc.reasons)} if exc.reasons else {}
    http = status.HTTP_409_CONFLICT if exc.code == "hall_inactive" else status.HTTP_400_BAD_REQUEST
    return _reset_refusal(exc.message, exc.code, http, **extra)


def _run_reset_mail(*args):
    from django.db import close_old_connections

    from .tasks import send_officer_reset_mail

    try:
        send_officer_reset_mail.run(*args)
    except Exception:
        logger.error("officer password reset mail could not be sent", exc_info=False)
    finally:
        close_old_connections()


@extend_schema(
    request=OfficerResetRequestSerializer,
    # 200 for an unknown / unverified / non-officer identifier too: one body for everything.
    responses={200: DetailResponseSerializer, 429: OfficerResetRefusalSerializer},
)
@api_view(["POST"])
@authentication_classes([])  # a stale token in the tab must not turn a public page into a 401
@permission_classes([AllowAny])
@throttle_classes([])
def officer_reset_request(request):
    """
    POST /api/v1/auth/officer-reset/request/
    官员「忘记密码」。不读用户表:按 IP 限频(拒绝对所有标识一视同仁),然后交给 worker 查人发信。
    账号存在与否、邮箱是否已验证、是不是灵魂,应答与耗时都看不出来。
    """
    from .tasks import send_officer_reset_mail
    from .throttles import OfficerPasswordResetThrottle

    wait = _throttle_wait(request, [AnonRateThrottle(), OfficerPasswordResetThrottle()])
    if wait is not None:
        return _rate_limited(wait)

    serializer = OfficerResetRequestSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)

    args = (
        serializer.validated_data["identifier"], get_client_ip(request),
        request.META.get("HTTP_USER_AGENT", "")[:500],
    )
    try:
        send_officer_reset_mail.delay(*args)
    except Exception:
        # Broker down: do the work off the request thread, for every identifier alike. Running it
        # inline made the response slower exactly when the account was eligible (a mail to send).
        threading.Thread(target=_run_reset_mail, args=args, daemon=True).start()
    return Response(OFFICER_RESET_ACCEPTED)


@extend_schema(
    request=OfficerResetConfirmSerializer,
    responses={200: DetailResponseSerializer, 400: OfficerResetRefusalSerializer, 429: OfficerResetRefusalSerializer},
)
@api_view(["POST"])
@authentication_classes([])  # a stale token in the tab must not turn a public page into a 401
@permission_classes([AllowAny])
@throttle_classes([])
def officer_reset_confirm(request):
    """POST /api/v1/auth/officer-reset/confirm/ — 令牌 + 新密码。成功后该官员所有设备的登录退出。"""
    wait = _throttle_wait(request, [AnonRateThrottle()])
    if wait is not None:
        return _rate_limited(wait)
    serializer = OfficerResetConfirmSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    try:
        officer_reset.confirm_reset(**serializer.validated_data, request=request)
    except ResetRefusedError as exc:
        return _refusal(exc)
    return Response({"detail": "密码已重置,请用新密码登录"})


@extend_schema(
    request=None,
    responses={200: DetailResponseSerializer, 400: OfficerResetRefusalSerializer, 429: OfficerResetRefusalSerializer},
)
@api_view(["POST"])
@permission_classes([IsAuthenticated])
def email_send_verification(request):
    """POST /api/v1/auth/email/send-verification/ — 往本人资料页的邮箱发验证链接(每小时 5 封)。"""
    user = request.user
    if not user.email:
        return _reset_refusal("请先在资料页填写邮箱", "no_email", status.HTTP_400_BAD_REQUEST)
    if user.email_verified:
        return Response({"detail": "邮箱已验证"})
    try:
        officer_reset.send_verification(user)
    except ResetRefusedError as exc:
        return _rate_limited(3600) if exc.code == "rate_limited" else _refusal(exc)
    return Response({"detail": "验证邮件已发送"})


@extend_schema(
    request=EmailVerifySerializer,
    responses={200: DetailResponseSerializer, 400: OfficerResetRefusalSerializer, 429: OfficerResetRefusalSerializer},
)
@api_view(["POST"])
@authentication_classes([])  # a stale token in the tab must not turn a public page into a 401
@permission_classes([AllowAny])
@throttle_classes([])
def email_verify(request):
    """POST /api/v1/auth/email/verify/ — 邮件里的链接。令牌本身就是凭据,所以不要求已登录。"""
    wait = _throttle_wait(request, [AnonRateThrottle()])
    if wait is not None:
        return _rate_limited(wait)
    serializer = EmailVerifySerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    try:
        officer_reset.verify_email(**serializer.validated_data, request=request)
    except ResetRefusedError as exc:
        return _refusal(exc)
    return Response({"detail": "邮箱已验证"})


@extend_schema(
    request=OfficerResetConfirmSerializer,
    responses={200: DetailResponseSerializer, 400: OfficerResetRefusalSerializer, 409: OfficerResetRefusalSerializer,
               429: OfficerResetRefusalSerializer},
)
@api_view(["POST"])
@authentication_classes([])  # a stale token in the tab must not turn a public page into a 401
@permission_classes([AllowAny])
@throttle_classes([])
def officer_invite_accept(request):
    """POST /api/v1/auth/officer-invite/accept/ — 邀请信里的链接:uid + token + 自己定的密码(规则在 officer_invite.py)。
    无效 / 过期 / 已用一律 400 `invite_link_invalid`;殿停用着 409 `hall_inactive`。成功后用新密码登录。"""
    wait = _throttle_wait(request, [AnonRateThrottle()])
    if wait is not None:
        return _rate_limited(wait)
    serializer = OfficerResetConfirmSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    try:
        officer_invite.accept(**serializer.validated_data, request=request)
    except ResetRefusedError as exc:
        return _refusal(exc)
    return Response({"detail": "密码已设置,请登录"})


@extend_schema(
    request=OfficerLinkCheckSerializer,
    responses={200: OfficerLinkStateSerializer, 400: ProblemSerializer, 429: OfficerResetRefusalSerializer},
)
@api_view(["POST"])
@authentication_classes([])  # a stale token in the tab must not turn a public page into a 401
@permission_classes([AllowAny])
@throttle_classes([])
def officer_link_check(request):
    """POST /api/v1/auth/officer-link/check/ — 邀请链接(含管理员重置的设置链接)或重置链接现在还能不能用。
    只读;真正的判断仍在提交密码那一步。"""
    wait = _throttle_wait(request, [AnonRateThrottle()])
    if wait is not None:
        return _rate_limited(wait)
    serializer = OfficerLinkCheckSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    data = serializer.validated_data
    check = officer_invite.link_state if data["kind"] == "invite" else officer_reset.reset_link_state
    return Response({"state": check(data["uid"], data["token"])})
