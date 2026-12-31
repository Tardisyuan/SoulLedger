"""Throttle classes for the authentication endpoints.

Both are keyed on the validated client IP (`apps/core/throttling.py`) rather
than DRF's `get_ident`, which returns the client's own `X-Forwarded-For` when
`NUM_PROXIES` is unset — so rotating one header used to buy a fresh bucket per
request (IS-01). Both also apply to authenticated callers: these endpoints
exist for people who are not logged in, and `AnonRateThrottle` exempts anyone
holding a token.

`LoginThrottle` (scope "login", 10/minute) is gone, with its rate. It was
declared here and referenced by nothing — `LoginView.post` has always used its
own cache counter (5 attempts / 15 minutes per IP), which is stricter, so the
class was a second, dead answer to a question already answered (BP-14).
"""
from rest_framework.throttling import SimpleRateThrottle
from rest_framework_simplejwt.exceptions import TokenBackendError
from rest_framework_simplejwt.settings import api_settings
from rest_framework_simplejwt.state import token_backend

from apps.authentication.refresh_cookie import REFRESH_COOKIE
from apps.core.throttling import ClientIPIdentMixin, ClientIPRateThrottle, FailOpenMixin


class RefreshThrottle(FailOpenMixin, ClientIPIdentMixin, SimpleRateThrottle):
    """Refresh, per account: a phone carrier puts thousands of souls behind one address, and the anonymous limit (60 a
    minute per address) then signed some of them out. The account is read from a token whose signature holds, so
    nobody can spend another's budget; anything else is counted by address."""

    scope = "refresh"

    def get_cache_key(self, request, view):
        raw = request.data.get("refresh") if isinstance(request.data, dict) else None
        raw = raw or request.COOKIES.get(REFRESH_COOKIE)
        try:
            ident = f"u{token_backend.decode(raw)[api_settings.USER_ID_CLAIM]}" if isinstance(raw, str) else None
        except (TokenBackendError, KeyError):
            ident = None
        return self.cache_format % {"scope": self.scope, "ident": ident or self.get_ident(request)}


class PasswordResetThrottle(ClientIPRateThrottle):
    """Password-reset requests: 3 per 5 minutes per IP.

    Wired into `reset_password_request` as of BP-03. Until then it was
    unreferenced, and its rate string `"3/5minute"` was unparseable by DRF —
    instantiating it raised `KeyError: '5'`. A throttle nobody constructs
    cannot reveal that its own rate is malformed.
    """

    scope = "password_reset"


class PasswordHelpThrottle(ClientIPRateThrottle):
    """「忘记密码」 help requests: 5 per hour per IP. Called by
    `password_help_request`. This is the endpoint's only limit: the
    per-username counter it used to pair with let anyone lock a colleague out
    of their own help request, and was removed."""

    scope = "password_help"


class OfficerPasswordResetThrottle(ClientIPRateThrottle):
    """官员邮箱重置密码的申请:5 per hour per IP。Called by `officer_reset_request`."""

    scope = "officer_password_reset"
