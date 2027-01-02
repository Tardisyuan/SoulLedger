"""The one error envelope: RFC 9457 `application/problem+json` (2026-11-14 用户决定,一次切换,不双写).

Every 4xx/5xx body the API sends is::

    {"type": "about:blank", "title": "Conflict", "status": 409,
     "code": "not_claimant",            # ProblemCode: the stable key clients branch on
     "detail": "…one sentence…",        # optional
     "instance": "9f3c2a1b…",           # the request id (X-Request-ID), when there is one
     "errors": [{"field": "reason", "code": "blank", "detail": "…"}],  # validation only
     "claimed_by": 12}                  # extension members stay flat

Three ways in, all end in `body()`:

* a view returns `problem(status, code, detail, **extra)`;
* anything raises — DRF's own exceptions, `ValidationError`, `Problem(...)`, a service's `Refusal` — and
  `exception_handler` (settings `REST_FRAMEWORK["EXCEPTION_HANDLER"]`) converts it;
* what never reaches a view or is a bug -- an unknown path, a refused Host, an uncaught exception -- goes to the
  `handler4xx` / `handler500` at the end of this file (config/urls.py). nginx answers the same shape for what never
  reaches Django (nginx.conf `@throttled` / `@unavailable` / `@too_large`).

Before this there were three shapes (`{"error": …}`, `{"detail": …}`, DRF's field dict)
and the client carried a reader per shape. `tests/test_problem_envelope.py` fails on a
view that builds its own error dict again.
"""
import http
import logging
import re
import warnings

from django.db import IntegrityError
from django.http import JsonResponse
from django.views import defaults
from rest_framework import exceptions, serializers
from rest_framework.response import Response
from rest_framework.views import exception_handler as drf_exception_handler

from apps.core.problem_codes import DEFAULT_CODE_BY_STATUS, PROBLEM_CODE_CHOICES, PROBLEM_CODES, UnknownProblemCode
from apps.core.trace import get_trace_id

logger = logging.getLogger(__name__)

CONTENT_TYPE = "application/problem+json"
#: Members RFC 9457 defines, plus the two this API adds. An extension may not reuse them.
RESERVED = frozenset({"type", "title", "status", "detail", "instance", "code", "errors"})


def default_code(status: int) -> str:
    return DEFAULT_CODE_BY_STATUS.get(status, "error" if status >= 500 else "bad_request")


def body(status: int, code=None, detail=None, *, errors=None, **extra) -> dict:
    clash = RESERVED & extra.keys()
    if clash:
        raise TypeError(f"problem extension members may not reuse {sorted(clash)}")
    code = str(code) if code else default_code(status)
    if code not in PROBLEM_CODES:
        # Production keeps the answer; pytest turns this into a failure (pytest.ini filterwarnings).
        warnings.warn(f"problem code {code!r} is not in ProblemCode", UnknownProblemCode, stacklevel=3)
    out = {"type": "about:blank", "title": _title(status), "status": status, "code": code}
    if detail not in (None, ""):
        out["detail"] = str(detail)
    trace_id = get_trace_id()
    if trace_id:
        out["instance"] = trace_id
    if errors is not None:
        out["errors"] = errors
    out.update(extra)
    return out


def problem(status: int, code=None, detail=None, *, headers=None, **extra) -> Response:
    """The response a view returns instead of a hand-built `Response({...}, status=4xx)`."""
    return Response(body(status, code, detail, **extra), status=status, headers=headers, content_type=CONTENT_TYPE)


class Problem(exceptions.APIException):
    """Raise-able `problem()`: `raise Problem(409, "name_taken", "…", name=value)`."""

    def __init__(self, status: int, code=None, detail=None, **extra):
        self.status_code = status
        self.problem_code = str(code) if code else default_code(status)
        self.problem_detail = detail
        self.extra = extra
        super().__init__(detail=detail or _title(status), code=self.problem_code)


class Refusal(Exception):  # noqa: N818  a base, named for what it is; subclasses keep their Error names
    """A service's business refusal, free of DRF: `raise SomeRefusedError("…", "code", status=409, **facts)`.

    Not an `APIException` on purpose, so services stay importable without a request. Uncaught in a view, the
    handler below answers it as `problem(status, code, str(exc), **extra)`; a view catches it only to answer
    differently. A subclass may set `code` / `status` as class defaults (a falsy `code`, a `None` status keep them).
    """

    code = ""
    status = 400

    def __init__(self, message="", code="", status=None, **extra):
        super().__init__(message)
        if code:
            self.code = code
        if status is not None:
            self.status = status
        self.extra = extra

    def as_payload(self) -> dict:
        return {"code": self.code, "detail": str(self), **self.extra}


def exception_handler(exc, context):
    from apps.core.sharding import CrossCivilizationKeyError

    if isinstance(exc, Refusal) and not isinstance(exc, exceptions.APIException):
        # (a refusal that is also an APIException, `NoCityGodError`, already says how DRF answers it)
        exc = Problem(exc.status, exc.code, str(exc), **exc.extra)
    elif isinstance(exc, CrossCivilizationKeyError):
        # A save the pre_save guard refused (a key naming another civilization's row): the request named it, so
        # 400 with the field, not a 500. Other Django ValidationErrors keep their current handling.
        exc = exceptions.ValidationError(exc.message_dict, code="cross_civilization")
    elif _is_redis_error(exc):
        # The state cache (`default`: lockouts, one-time markers, idempotency keys, locks) is unreachable. It fails
        # CLOSED -- answering without the lockout counter would let a password be guessed -- but as 503 with a code,
        # not a bare 500 (apps/core/cache.py). The pure cache (`data`) and the default throttles never get here.
        logger.error("state cache unavailable: %s: %s", type(exc).__name__, exc)
        exc = Problem(503, "unavailable", "A required service is temporarily unavailable; try again shortly.")
    elif _is_unique_violation(exc):
        # Two requests creating the same name at once: both pass the serializer's lookup, the second loses on the
        # UNIQUE index. That is the same refusal a moment later, not a server error (5-小6). Logged, so a unique
        # index hit by something other than such a race is still seen.
        logger.warning("unique constraint refused a write: %s", exc)
        exc = Problem(409, "duplicate", "Something with the same name or code already exists.")
    elif _is_write_elsewhere(exc):
        # The row is mastered on a database this request's transaction does not hold -- a soul residing in another
        # civilization, saved from its home hall. Refused before the write, the whole transaction rolled back; the
        # caller acts again from the hall the row is on, or once it is back. 423 like `soul_in_transit`, not a 500.
        exc = Problem(423, "write_elsewhere", "This record is held by another civilization's hall right now "
                      "(a soul residing there) and cannot be changed from here.")
    response = drf_exception_handler(exc, context)
    if response is None:
        return None
    response.data = from_exception(exc, response.status_code, response.data)
    response.content_type = CONTENT_TYPE
    return response


def _is_unique_violation(exc) -> bool:
    """A UNIQUE index (or `global_codes.claim`, its cross-database stand-in) refused the row. Every other
    IntegrityError -- a missing foreign key, a CHECK, NOT NULL -- is a defect of ours and stays a 500."""
    if not isinstance(exc, IntegrityError):
        return False
    text = str(exc)
    return (getattr(exc.__cause__, "sqlstate", None) == "23505"  # PostgreSQL unique_violation
            or "UNIQUE constraint failed" in text or "already taken" in text)


def _is_write_elsewhere(exc) -> bool:
    from apps.core.shard_reads import WriteOutsideTransaction
    from apps.tenants.shard_saga import StepOutsideTransaction

    return isinstance(exc, (WriteOutsideTransaction, StepOutsideTransaction))


def _is_redis_error(exc) -> bool:
    from redis.exceptions import RedisError

    return isinstance(exc, RedisError)


def from_exception(exc, status: int, data) -> dict:
    if isinstance(exc, Problem):
        return body(status, exc.problem_code, exc.problem_detail, **exc.extra)
    if isinstance(exc, exceptions.ValidationError):
        errors = list(_flatten(data))
        general = next((e["detail"] for e in errors if "field" not in e), None)
        first = errors[0]["detail"] if errors else None
        return body(status, "invalid", general or first, errors=errors)
    if isinstance(data, dict):
        data = dict(data)
        code = data.pop("code", None) or _code_of(exc)
        detail = data.pop("detail", None)
        return body(status, code, detail, **{k: _plain(v) for k, v in data.items() if k not in RESERVED})
    if isinstance(data, list):
        return body(status, _code_of(exc), str(data[0]) if data else None)
    return body(status, _code_of(exc), data)


def _code_of(exc):
    if not isinstance(exc, exceptions.APIException):
        return None
    try:
        codes = exc.get_codes()
    except (AttributeError, TypeError):
        # `detail` carries plain values next to the message (the login view adds `remaining_attempts: 3`), which
        # DRF's get_codes cannot walk; the exception's own default code still names it.
        return getattr(exc, "default_code", None)
    return codes if isinstance(codes, str) else None


def _plain(value):
    """ErrorDetail → str, recursively: the extension members of a raised refusal."""
    if isinstance(value, list):
        return [_plain(v) for v in value]
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    return str(value) if isinstance(value, exceptions.ErrorDetail) else value


def _flatten(data, path: str = ""):
    """DRF's nested `{field: [ErrorDetail]}` → `[{field, code, detail}]`; object-level errors have no `field`.

    Nested serializers and list items join with dots: `items.0.name`. A dict whose `code` is a code (not a
    sentence) is one error of its field, not a nested object: the password validators' `{code, message}`
    (`apps/authentication/passwords.py`), or a coded refusal with its facts (`city_god_views._refusal`:
    `{code, region, city_god}`) — the facts ride on the item.
    """
    if isinstance(data, dict) and _is_reason(data):
        facts = {k: _plain(v) for k, v in data.items() if k not in ("code", "message", "detail", "field")}
        yield {**_entry(path, data["code"], data.get("message") or data.get("detail") or data["code"]), **facts}
    elif isinstance(data, dict):
        for key, value in data.items():
            if key in ("non_field_errors", "detail"):
                yield from _flatten(value, path)
            else:
                yield from _flatten(value, f"{path}.{key}" if path else str(key))
    elif isinstance(data, list):
        for i, value in enumerate(data):
            if isinstance(value, (dict, list)) and not (isinstance(value, dict) and _is_reason(value)):
                yield from _flatten(value, f"{path}.{i}" if path else str(i))
            else:
                yield from _flatten(value, path)
    else:
        yield _entry(path, getattr(data, "code", None) or "invalid", data)


_CODE = re.compile(r"^[a-z][a-z0-9_]*$")


def _is_reason(data: dict) -> bool:
    return isinstance(data.get("code"), str) and bool(_CODE.match(data["code"]))


def _entry(path, code, detail) -> dict:
    entry = {"code": str(code), "detail": str(detail)}
    if path:
        entry["field"] = path
    return entry


def _title(status: int) -> str:
    try:
        return http.HTTPStatus(status).phrase
    except ValueError:
        return "Error"


# ── Outside DRF (config/urls.py handler400 … handler500) ────────────────
# Django's own pages are HTML, without the request id a reader can quote. `/api/` only: `/admin/` keeps Django's.
# The traceback is logged by `django.request` before this runs, and Sentry hooks in before it too.


def _outside_drf(status: int, page):
    def handler(request, *args, **kwargs):
        if not request.path.startswith("/api/"):
            return page(request, *args, **kwargs)
        return JsonResponse(body(status), status=status, content_type=CONTENT_TYPE)
    return handler


bad_request = _outside_drf(400, defaults.bad_request)
permission_denied = _outside_drf(403, defaults.permission_denied)
not_found = _outside_drf(404, defaults.page_not_found)
server_error = _outside_drf(500, defaults.server_error)


# ── OpenAPI ─────────────────────────────────────────────────────────────


class ProblemFieldErrorSerializer(serializers.Serializer):
    """One validation error. A coded field refusal adds its facts as further members (`region`, `city_god` …)."""

    field = serializers.CharField(required=False, help_text="Dotted path (`items.0.name`); absent = the whole request.")
    code = serializers.CharField(help_text="DRF's validation code (`required`, `blank`, `max_length` …) or the view's own.")
    detail = serializers.CharField()


class ProblemSerializer(serializers.Serializer):
    """RFC 9457 problem details. Every 4xx/5xx of this API is one (`apps/core/problems.py`).

    A named error component that adds members subclasses this; one that adds nothing is folded into
    `Problem` by `problem_responses` below.
    """

    type = serializers.CharField(help_text="Always `about:blank`: `code` is the discriminator.")
    title = serializers.CharField(help_text="The HTTP status phrase.")
    status = serializers.IntegerField()
    code = serializers.ChoiceField(choices=PROBLEM_CODE_CHOICES)
    detail = serializers.CharField(required=False)
    instance = serializers.CharField(required=False, help_text="The request id (`X-Request-ID`).")
    errors = ProblemFieldErrorSerializer(many=True, required=False, help_text="Validation problems only.")


def problem_responses(result, generator, request, public):
    """Spectacular post-processing hook: every 4xx/5xx is `application/problem+json`, and a component that is
    exactly `Problem` (a subclass that added nothing, an untyped object, `DetailResponse`) becomes a `$ref` to it."""
    schemas = result.get("components", {}).get("schemas", {})
    problem_props = schemas["Problem"]["properties"]
    same = {name for name, comp in schemas.items() if name != "Problem" and comp.get("properties") == problem_props}
    ref = {"$ref": "#/components/schemas/Problem"}
    for path in result.get("paths", {}).values():
        for operation in path.values():
            if not isinstance(operation, dict):
                continue
            for code, response in (operation.get("responses") or {}).items():
                if str(code)[:1] not in ("4", "5") or not response.get("content"):
                    continue
                content = response["content"]
                schema = (content.get("application/json") or next(iter(content.values()))).get("schema") or {}
                name = schema.get("$ref", "").rsplit("/", 1)[-1]
                if not name or name in same or name == "DetailResponse":
                    schema = ref
                response["content"] = {CONTENT_TYPE: {"schema": schema}}
    text = repr(result.get("paths")) + repr(schemas)
    for name in same:
        if f"#/components/schemas/{name}'" not in text:
            del schemas[name]
    return result


def field_errors(response_or_data) -> dict:
    """`{field: [detail, …]}` from a problem body's `errors[]` — the shape DRF's 400 had before the envelope, for
    the tests (and any caller) that ask which fields were refused. Object-level errors sit under `non_field_errors`."""
    data = getattr(response_or_data, "data", response_or_data)
    if data is None and hasattr(response_or_data, "json"):
        data = response_or_data.json()
    out: dict = {}
    for e in (data or {}).get("errors", []) if isinstance(data, dict) else []:
        out.setdefault(e.get("field", "non_field_errors"), []).append(e.get("detail", ""))
    return out


def without_instance(response) -> bytes:
    """The body bytes with the per-request `instance` (the request id) blanked: two refusals that must not tell
    callers apart are byte-identical except for it."""
    data = getattr(response, "data", None)
    instance = data.get("instance") if isinstance(data, dict) else None
    return response.content.replace(instance.encode(), b"") if instance else response.content
