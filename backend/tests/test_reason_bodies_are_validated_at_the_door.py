"""Action bodies that carry a `reason` (and the other hand-read bodies next to them) are validated, not read raw.

Measured on 64ecc5598 before the fix: a JSON array body, or a non-string reason, made `request.data.get(...)` /
`.strip()` raise -> 500; a reason longer than its `CharField(500)` column was accepted (SQLite does not enforce
the width; PostgreSQL would have raised -> 500). Each now answers a 400 RFC 9457 problem naming the field.

The schema half: these @action endpoints had no `request=`, so drf-spectacular documented the viewset's model
serializer as their body and response. The table at the bottom pins what each really takes and returns.
"""
import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from apps.disposition.models import Disposition
from apps.judgment.models import Judgment
from apps.menus.models import Menu
from apps.souls.models import Soul, SoulState
from apps.workflow.models import ApprovalNode, ApprovalWorkflow, ApprovalWorkflowStatus, NodeStatus
from tests.conftest import sign_in

pytestmark = pytest.mark.django_db
User = get_user_model()
LONG = "理" * 501
PROBLEM = "application/problem+json"


def _assert_problem(resp, field=None, sent=None):
    """A top-level array never reaches the view: the JSON parser refuses it (apps/core/parsers.py)."""
    assert resp.status_code == 400, (resp.status_code, getattr(resp, "data", resp.content[:300]))
    assert resp["Content-Type"].startswith(PROBLEM)
    body = resp.json()
    expected = "json_body_not_an_object" if isinstance(sent, list) else "invalid"
    assert body["status"] == 400 and body["code"] == expected, body
    if field:
        assert [e.get("field") for e in body["errors"]] == [field], body


@pytest.fixture
def client(cn_tenant):
    admin = User.objects.create_user(username="reason_admin", password="x", role="ADMIN", tenant=cn_tenant)
    return sign_in(APIClient(raise_request_exception=False), admin)


@pytest.fixture
def soul(cn_tenant):
    return Soul.objects.create(name="理由魂", tenant=cn_tenant, current_state=SoulState.ALIVE)


@pytest.fixture
def judgment(soul, cn_tenant):
    return Judgment.objects.create(soul=soul, tenant=cn_tenant, civilization="CHINESE", verdict="FAILED",
                                   is_final=True, concluded_at=timezone.now())


@pytest.fixture
def workflow(soul, cn_tenant):
    wf = ApprovalWorkflow.objects.create(workflow_name="理由流程", soul=soul, tenant=cn_tenant,
                                         status=ApprovalWorkflowStatus.IN_PROGRESS)
    node = ApprovalNode.objects.create(workflow=wf, node_name="N1", node_order=1, node_type="TRIAL",
                                       status=NodeStatus.PENDING, approver_type="SYSTEM")
    wf.current_node = node
    wf.save()
    return wf


# ---- workflow: advance / escalate / terminate ---------------------------------------------------------------

@pytest.mark.parametrize("verb", ["advance", "escalate", "terminate"])
@pytest.mark.parametrize("body,field", [([1], None), ({"reason": {"x": 1}}, "reason"), ({"reason": ["a"]}, "reason"),
                                        ({"reason": 0}, "reason"), ({"reason": 5}, "reason"),
                                        ({"reason": "理" * 1001}, "reason")])
def test_workflow_reason_bodies_are_400_not_500(client, workflow, verb, body, field):
    _assert_problem(client.post(f"/api/v1/workflows/{workflow.pk}/{verb}/", body, format="json"), field, body)


@pytest.mark.parametrize("verb", ["advance", "escalate", "terminate"])
@pytest.mark.parametrize("body", [{}, {"reason": ""}, {"reason": "   "}, {"reason": None}])
def test_an_empty_workflow_reason_still_answers_reason_required(client, workflow, verb, body):
    resp = client.post(f"/api/v1/workflows/{workflow.pk}/{verb}/", body, format="json")
    assert (resp.status_code, resp.json()["code"]) == (400, "reason_required")


# ---- archive / delete reasons (CharField(500) columns) --------------------------------------------------------

def _targets(soul, judgment, disposition, menu):
    return [
        ("post", f"/api/v1/souls/{soul.pk}/archive/"),
        ("delete", f"/api/v1/souls/{soul.pk}/"),
        ("post", f"/api/v1/judgment/{judgment.pk}/archive/"),
        ("delete", f"/api/v1/judgment/{judgment.pk}/"),
        ("post", f"/api/v1/disposition/{disposition.pk}/archive/"),
        ("delete", f"/api/v1/disposition/{disposition.pk}/"),
        ("delete", f"/api/v1/menus/{menu.pk}/"),
    ]


@pytest.fixture
def targets(soul, judgment, cn_tenant):
    disposition = Disposition.objects.create(soul=soul, tenant=cn_tenant, judgment=judgment)
    menu = Menu.objects.create(name="理由菜单", path="/reason-menu", roles=["ADMIN"], order=990)
    return _targets(soul, judgment, disposition, menu)


@pytest.mark.parametrize("index", range(7))
@pytest.mark.parametrize("body,field", [([1], None), ({"reason": {"x": 1}}, "reason"), ({"reason": LONG}, "reason"),
                                        ({"reason": 5}, "reason")])
def test_archive_and_delete_reasons_are_validated(client, targets, index, body, field):
    method, url = targets[index]
    if "/menus/" in url:  # menus are the global administrator's
        root = User.objects.create_user(username="reason_root", password="x", role="SYSTEM_ADMIN", tenant=None)
        client = sign_in(APIClient(raise_request_exception=False), root)
    _assert_problem(getattr(client, method)(url, body, format="json"), field, body)


def test_a_valid_archive_reason_is_kept(client, soul, judgment):
    resp = client.post(f"/api/v1/souls/{soul.pk}/archive/", {"reason": "理" * 500}, format="json")
    assert resp.status_code == 200, resp.json()
    soul.refresh_from_db()
    assert soul.is_archived and soul.archive_reason == "理" * 500


# ---- souls: correct_settlement / die / transition / add_record --------------------------------------------

@pytest.mark.parametrize("body,field", [([1], None), ({"reason": {"x": 1}}, "reason"),
                                        ({"reason": "理" * 1001}, "reason")])
def test_correct_settlement_reason_is_validated(client, soul, body, field):
    _assert_problem(client.post(f"/api/v1/souls/{soul.pk}/correct_settlement/", body, format="json"), field, body)


def test_correct_settlement_still_needs_a_reason(client, soul):
    resp = client.post(f"/api/v1/souls/{soul.pk}/correct_settlement/", {}, format="json")
    assert resp.status_code == 400 and resp.json()["code"] == "bad_request"


@pytest.mark.parametrize("body,field", [([1], None), ({"location": {"x": 1}}, "location"), ({"location": 5}, "location"),
                                        ({"location": "地" * 256}, "location")])
def test_die_body_is_validated(client, soul, body, field):
    _assert_problem(client.post(f"/api/v1/souls/{soul.pk}/die/", body, format="json"), field, body)


@pytest.mark.parametrize("verb", ["transition", "add_record"])
def test_transition_and_add_record_refuse_an_array_body(client, soul, verb):
    _assert_problem(client.post(f"/api/v1/souls/{soul.pk}/{verb}/", [1], format="json"), sent=[1])


# ---- the schema says what these endpoints take and return -------------------------------------------------

SOUL = "/api/v1/souls/{id}/"
RECORD = SOUL + "records/{record_id}/"
EXPECTED = {
    # path: (request component or None for no body, {status: response component})
    "/api/v1/workflows/{id}/escalate/": ("WorkflowReason", {"200": "ApprovalWorkflow"}),
    SOUL + "archive/": ("Reason", {"200": "Soul"}),
    SOUL + "unarchive/": (None, {"200": "Soul"}),
    SOUL + "correct_settlement/": ("SettlementCorrection", {"200": "Soul"}),
    SOUL + "die/": ("SoulDie", {"200": "Soul"}),
    SOUL + "transition/": ("SoulTransition", {"200": "Soul"}),
    SOUL + "add_record/": ("SoulRecord", {"201": "SoulRecord"}),
    RECORD + "acknowledge-date-warning/": (None, {"200": "SoulRecord"}),
    RECORD + "unacknowledge-date-warning/": (None, {"200": "SoulRecord"}),
    "/api/v1/judgment/{id}/archive/": ("Reason", {"200": "Judgment"}),
    "/api/v1/judgment/{id}/unarchive/": (None, {"200": "Judgment"}),
    "/api/v1/disposition/{id}/archive/": ("Reason", {"200": "Disposition"}),
    "/api/v1/disposition/{id}/unarchive/": (None, {"200": "Disposition"}),
}


def _ref(content):
    schema = next(iter(content.values()))["schema"]
    return schema["$ref"].rsplit("/", 1)[-1]


@pytest.fixture(scope="module")
def schema():
    from drf_spectacular.generators import SchemaGenerator

    return SchemaGenerator().get_schema(request=None, public=True)


@pytest.mark.parametrize("path", sorted(EXPECTED))
def test_the_schema_documents_the_real_body_and_answer(schema, path):
    request, responses = EXPECTED[path]
    op = schema["paths"][path]["post"]
    body = op.get("requestBody")
    assert (body and _ref(body["content"])) == request, (path, body)
    for code, component in responses.items():
        assert _ref(op["responses"][code]["content"]) == component, (path, op["responses"])
    assert "200" not in op["responses"] or "201" not in responses, (path, op["responses"])
