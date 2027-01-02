"""Every error is one RFC 9457 problem (apps/core/problems.py, 2026-11-14 用户决定).

Two halves: the source guard (no view builds its own error body again) and the converter (every way an error
leaves the API ends in the same shape).
"""
import ast
import builtins
import json
import re
import warnings
from pathlib import Path

import pytest
import yaml
from rest_framework import exceptions
from rest_framework.test import APIRequestFactory

from apps.core.problem_codes import PROBLEM_CODES, UnknownProblemCode
from apps.core.problems import CONTENT_TYPE, Problem, body, exception_handler, problem

APPS = Path(__file__).resolve().parents[1] / "apps"
SCHEMA = Path(__file__).resolve().parents[2] / "packages" / "core" / "openapi" / "schema.yml"

#: `Response(…, status=<4xx/5xx>)` that is not an error envelope: the health probe's own report, and the
#: idempotency replay of a stored 2xx (its status is a variable).
RESPONSE_ALLOWED = {"core/health.py", "core/idempotency.py"}
#: Dicts with an `"error"` key that never reach an HTTP error body: tool results handed to the model, the
#: assistant's stream events, a workflow event payload, a notification's last delivery failure.
ERROR_KEY_ALLOWED = {
    "judgment/ai_statutes.py", "soul_assist/tools.py", "soul_assist/officer_tools.py", "soul_assist/features.py",
    "soul_assist/serializers.py", "workflow/timeouts.py", "notifications/views.py",
}


def _sources():
    for path in sorted(APPS.rglob("*.py")):
        rel = path.relative_to(APPS).as_posix()
        if "/tests" in f"/{rel}" or "/migrations/" in rel or path.name.startswith("test_") or rel == "core/problems.py":
            continue
        yield rel, path.read_text(encoding="utf-8")


def _status(call: ast.Call):
    node = next((k.value for k in call.keywords if k.arg == "status"), call.args[1] if len(call.args) > 1 else None)
    if node is None:
        return None
    if isinstance(node, ast.Constant) and isinstance(node.value, int):
        return node.value
    match = re.search(r"HTTP_(\d{3})", ast.unparse(node))
    return int(match.group(1)) if match else "dynamic"


def hand_built_errors(sources) -> list[str]:
    found = []
    for rel, src in sources:
        for node in ast.walk(ast.parse(src)):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "Response":
                status = _status(node)
                data = node.args[0] if node.args else None
                if rel in RESPONSE_ALLOWED or status is None:
                    continue
                if status == "dynamic" and not isinstance(data, ast.Dict):
                    continue
                if status == "dynamic" or status >= 400:
                    found.append(f"{rel}:{node.lineno} Response(..., status={status}) — use problem()")
            elif isinstance(node, ast.Dict) and rel not in ERROR_KEY_ALLOWED:
                if any(isinstance(k, ast.Constant) and k.value == "error" for k in node.keys):
                    found.append(f"{rel}:{node.lineno} a dict with an \"error\" key — a problem says `detail`")
    return found


def test_no_view_builds_its_own_error_body():
    found = hand_built_errors(_sources())
    assert not found, "\n".join(found)


@pytest.mark.parametrize("snippet", [
    'from rest_framework.response import Response\ndef v(r):\n    return Response({"error": "x"}, status=400)\n',
    'from rest_framework.response import Response\ndef v(r):\n    return Response({"detail": "x"}, status=status.HTTP_409_CONFLICT)\n',
    'from rest_framework.response import Response\ndef v(r, e):\n    return Response({"code": e.code}, status=e.status)\n',
    'def refusal():\n    return {"error": "x", "code": "y"}\n',
])
def test_the_guard_sees_each_shape(snippet):
    assert hand_built_errors([("judgment/views.py", snippet)])


def test_the_guard_leaves_success_bodies_alone():
    ok = 'def v(r):\n    return Response({"detail": "saved"})\n    return Response(data, status=201)\n'
    assert not hand_built_errors([("judgment/views.py", ok)])


# ── refusals a view only repeats ────────────────────────────────────────

#: `file::function Exception` of each `except` that returns the exception's own message as a problem, and why it may.
#: A refusal the handler would answer the same way derives from `Refusal` and is not caught.
REPEATED_ALLOWED = {
    "chat/views.py::OfficerInboxViewSet.reply MatrixError": "the chat server's failure, not a refusal",
    "judgment/appeal_views.py::MeJudgmentAppealsView.post AppealRefusedError":
        "answers the soul without the facts (`deadline`)",
    "judgment/views.py::JudgmentViewSet.reopen_cancelled WeighingRefusedError":
        "inside the transaction: returning commits, raising would roll back",
    "judgment/views.py::JudgmentViewSet.save_draft DraftConflictError": "adds `current`, which needs the serializer",
    "judgment/views.py::JudgmentViewSet.save_draft JudgmentFrozenError": "adds `current: null`, as the conflict does",
    "judgment/wangsi_views.py::MeWangsiView.post WangsiRefusedError":
        "answers the soul without the facts (`grievance_status`, `refile_on`)",
    "soul_assist/admin_views.py::ConfigView.patch KeyRequiredError":
        "inside the transaction: returning keeps the configuration row made above",
    **{f"workflow/views.py::ApprovalWorkflowViewSet.{action} _hook_refusals()":
       "409 whatever the refusal's own status: the flow is fine, what its end sets off is not"
       for action in ("advance", "approve_node", "escalate")},
}


def _answers_with(call, name: str, functions: dict) -> bool:
    """`call` builds a problem out of the exception `name`, itself or through one helper of the same file."""
    def repeats(node, exc):
        text = ast.unparse(node)
        return bool(re.search(rf"\bstr\({exc}\)|\b{exc}\.(detail\b|as_payload\(\))", text))

    if not isinstance(call, ast.Call):
        return False
    called = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
    if called == "problem":
        return repeats(call, name)
    helper = functions.get(called)
    at = next((i for i, a in enumerate(call.args) if isinstance(a, ast.Name) and a.id == name), None)
    if helper is None or at is None:
        return False
    params = [a.arg for a in helper.args.args if a.arg not in ("self", "cls")]
    return any(isinstance(n, ast.Return) and isinstance(n.value, ast.Call)
               and ast.unparse(n.value.func) == "problem" and repeats(n.value, params[at]) for n in ast.walk(helper))


def repeated_refusals(sources) -> set[str]:
    """Every `except <class of ours> as exc: return problem(… str(exc) …)`. A bare `ValueError` has no status or code
    of its own, so a view has to give it one; only classes outside `builtins` count."""
    found = set()
    for rel, src in sources:
        tree = ast.parse(src)
        functions = {n.name: n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)}
        places = [("", n) for n in tree.body] + [(f"{c.name}.", n) for c in tree.body if isinstance(c, ast.ClassDef)
                                                 for n in c.body]
        for owner, function in places:
            if not isinstance(function, ast.FunctionDef):
                continue
            for node in ast.walk(function):
                if not (isinstance(node, ast.ExceptHandler) and node.type and node.name and len(node.body) == 1
                        and isinstance(node.body[0], ast.Return)):
                    continue
                types = node.type.elts if isinstance(node.type, ast.Tuple) else [node.type]
                names = [ast.unparse(t).rsplit(".", 1)[-1] for t in types]
                if _answers_with(node.body[0].value, node.name, functions):
                    found |= {f"{rel}::{owner}{function.name} {n}" for n in names if not hasattr(builtins, n)}
    return found


def test_no_view_catches_a_refusal_only_to_repeat_it():
    found = repeated_refusals(_sources())
    assert not found - REPEATED_ALLOWED.keys(), "let the handler answer these (derive from Refusal, drop the catch)"
    assert not REPEATED_ALLOWED.keys() - found, "no longer there; take it off the list"


@pytest.mark.parametrize("answer", [
    "problem(exc.status, exc.code, str(exc))",
    "problem(status.HTTP_409_CONFLICT, None, str(exc), archivable=exc.archivable)",
    "problem(exc.status, **exc.as_payload())",
    "_refused(exc)",
    "self._refused(exc)",
])
def test_the_guard_sees_a_repeated_refusal(answer):
    src = ("def _refused(e):\n    return problem(e.status, e.code, str(e))\n"
           f"def post(self, r):\n    try:\n        go()\n    except svc.SeatRefusedError as exc:\n        return {answer}\n")
    assert repeated_refusals([("dispatch/views.py", src)]) == {"dispatch/views.py::post SeatRefusedError"}


@pytest.mark.parametrize("handler", [
    "except ValueError as exc:\n        return problem(400, None, str(exc))",  # no status or code of its own
    'except svc.SeatRefusedError:\n        return problem(409, "seat_taken", "Another sentence.")',
    "except svc.SeatRefusedError as exc:\n        count(exc)\n        return problem(409, exc.code, str(exc))",
    "except svc.SeatRefusedError:\n        raise",
])
def test_the_guard_leaves_a_catch_that_does_more_alone(handler):
    src = f"def post(self, r):\n    try:\n        go()\n    {handler}\n"
    assert not repeated_refusals([("dispatch/views.py", src)])


# ── the converter ───────────────────────────────────────────────────────


def _handled(exc):
    request = APIRequestFactory().get("/")
    return exception_handler(exc, {"request": request, "view": None})


def test_a_view_problem_has_the_rfc_members_and_the_problem_media_type():
    response = problem(409, "not_claimant", "Someone else holds it.", claimed_by=7)
    assert response.content_type == CONTENT_TYPE
    data = response.data
    assert data["type"] == "about:blank" and data["title"] == "Conflict" and data["status"] == 409
    assert data["code"] == "not_claimant" and data["detail"] == "Someone else holds it." and data["claimed_by"] == 7
    assert "error" not in data and "errors" not in data


def test_no_code_gets_the_generic_name_of_its_status():
    assert body(404)["code"] == "not_found"
    assert body(429)["code"] == "throttled"


def test_an_extension_may_not_reuse_a_member_name():
    with pytest.raises(TypeError, match="reuse"):
        body(409, "not_cancellable", **{"title": "APPROVED"})


def test_a_code_outside_the_enum_warns():
    assert "no_such_code_anywhere" not in PROBLEM_CODES
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        body(400, "no_such_code_anywhere")
    assert [w.category for w in caught] == [UnknownProblemCode]


def test_validation_errors_become_errors_with_field_paths_and_codes():
    exc = exceptions.ValidationError({
        "reason": [exceptions.ErrorDetail("This field may not be blank.", code="blank")],
        "items": [{}, {"name": [exceptions.ErrorDetail("Required.", code="required")]}],
        "non_field_errors": [exceptions.ErrorDetail("Pick one.", code="pick_one")],
        "new_password": [{"code": "password_too_short", "message": "Too short."}],
    })
    data = _handled(exc).data
    assert data["status"] == 400 and data["code"] == "invalid"
    assert data["detail"] == "Pick one."  # the object-level sentence, not a field's
    assert data["errors"] == [
        {"field": "reason", "code": "blank", "detail": "This field may not be blank."},
        {"field": "items.1.name", "code": "required", "detail": "Required."},
        {"code": "pick_one", "detail": "Pick one."},
        {"field": "new_password", "code": "password_too_short", "detail": "Too short."},
    ]


def test_a_key_across_civilizations_is_a_400_naming_the_field():
    """The pre_save guard raises a Django ValidationError; unconverted, DRF let it through as a 500."""
    from apps.core.sharding import CrossCivilizationKeyError

    response = _handled(CrossCivilizationKeyError({"realm": ["realms.Realm 3 is a row of a EGYPTIAN hall"]}))
    assert response.status_code == 400 and response.content_type == CONTENT_TYPE
    data = response.data
    assert (data["status"], data["code"]) == (400, "invalid")
    assert data["errors"] == [{"field": "realm", "code": "cross_civilization",
                               "detail": "realms.Realm 3 is a row of a EGYPTIAN hall"}]


def test_drf_exceptions_keep_their_code():
    data = _handled(exceptions.NotAuthenticated()).data
    assert (data["status"], data["code"], data["title"]) == (401, "not_authenticated", "Unauthorized")
    refused = exceptions.PermissionDenied({"detail": "请先修改密码。", "code": "password_change_required"})
    data = _handled(refused).data
    assert (data["status"], data["code"], data["detail"]) == (403, "password_change_required", "请先修改密码。")


def test_a_raised_problem_keeps_its_extension_types():
    response = _handled(Problem(409, "rebirth_blocked", "Not yet.", term_end={"year": 2029}))
    assert response.content_type == CONTENT_TYPE
    assert response.data["term_end"] == {"year": 2029}


def test_an_uncaught_refusal_is_answered_as_its_own_problem():
    """A service's `Refusal` reaching the handler answers exactly what the views' `except` blocks used to build:
    `problem(exc.status, exc.code, str(exc), **exc.extra)`, with the subclass's default status."""
    from apps.core.problems import Refusal
    from apps.judgment.city_gods import NoCityGodError
    from apps.judgment.claims import ClaimRefusedError

    response = _handled(ClaimRefusedError("Someone else holds it.", "not_claimant", claimed_by=7))
    assert response.status_code == 409 and response.content_type == CONTENT_TYPE
    assert response.data == body(409, "not_claimant", "Someone else holds it.", claimed_by=7)

    bare = _handled(Refusal()).data
    assert (bare["status"], bare["code"]) == (400, "bad_request") and "detail" not in bare

    # A refusal that is also an APIException keeps DRF's answer: its message, not the repr of its `detail` dict.
    held = _handled(NoCityGodError())
    assert (held.status_code, held.data["code"]) == (409, "no_city_god")
    assert held.data["detail"].startswith("No city god of this hall")


@pytest.mark.django_db
def test_instance_is_the_request_id(api_client):
    response = api_client.get("/api/v1/souls/", HTTP_X_REQUEST_ID="abcdef0123456789")
    assert response.status_code == 401
    assert response["Content-Type"] == CONTENT_TYPE
    assert response.json()["instance"] == "abcdef0123456789"


# ── the document ────────────────────────────────────────────────────────


def test_every_error_response_in_the_committed_schema_is_a_problem():
    doc = yaml.safe_load(SCHEMA.read_text(encoding="utf-8"))
    schemas = doc["components"]["schemas"]
    problem_members = set(schemas["Problem"]["properties"])
    assert {"type", "title", "status", "code", "detail", "instance", "errors"} <= problem_members
    wrong = []
    for path, operations in doc["paths"].items():
        for method, operation in operations.items():
            for status, response in operation.get("responses", {}).items():
                if not status.startswith(("4", "5")) or "content" not in response:
                    continue
                if list(response["content"]) != [CONTENT_TYPE]:
                    wrong.append(f"{method.upper()} {path} {status}: {list(response['content'])}")
                    continue
                name = response["content"][CONTENT_TYPE]["schema"].get("$ref", "").rsplit("/", 1)[-1]
                if not problem_members <= set(schemas.get(name, {}).get("properties", {})):
                    wrong.append(f"{method.upper()} {path} {status}: {name or 'inline'} is not a Problem")
    assert not wrong, "\n".join(wrong[:30])


def _outside_drf(settings, client, path, **extra):
    settings.DEBUG = False
    client.raise_request_exception = False
    return client.get(path, **extra)


@pytest.mark.django_db
def test_what_no_view_answers_is_a_problem_too(settings, client, monkeypatch):
    """Until 2027-01-02 an uncaught exception, an unknown path and a refused Host answered Django's HTML page."""
    from rest_framework.views import APIView

    settings.ALLOWED_HOSTS = ["testserver"]
    answers = [(404, "not_found", _outside_drf(settings, client, "/api/v1/nope/")),
               (400, "bad_request", _outside_drf(settings, client, "/api/v1/souls/", HTTP_HOST="evil.test"))]

    def boom(*args, **kwargs):
        raise RuntimeError("secret detail")

    monkeypatch.setattr(APIView, "initial", boom)
    answers.append((500, "error", _outside_drf(settings, client, "/api/v1/souls/")))
    for status, code, response in answers:
        assert response.status_code == status
        assert response["Content-Type"] == CONTENT_TYPE
        data = response.json()
        assert (data["status"], data["code"]) == (status, code)
        assert data["instance"] == response["X-Request-ID"]
        assert "secret detail" not in response.content.decode()


def test_a_page_outside_the_api_keeps_djangos_html(settings, client):
    response = _outside_drf(settings, client, "/nope/")
    assert response.status_code == 404
    assert response["Content-Type"].startswith("text/html")


def test_nginx_answers_the_same_shape_for_what_never_reaches_django():
    """Over the rate nginx answered 503 with an HTML page: the clients' "too many requests" notice
    (`throttledListener`, 429 + `throttled`) never fired, and the officer app read it as an outage."""
    conf = (Path(__file__).resolve().parents[2] / "nginx.conf").read_text(encoding="utf-8")
    assert re.search(r"^    limit_req_status 429;", conf, re.M)
    bodies = [json.loads(b) for b in re.findall(r"return \d{3} '(\{.*?\})';", conf)]
    assert {(b["status"], b["code"]) for b in bodies} >= {(429, "throttled"), (503, "unavailable"), (413, "payload_too_large")}
    assert all(b["code"] in PROBLEM_CODES for b in bodies)
