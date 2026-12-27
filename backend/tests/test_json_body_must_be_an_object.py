"""A JSON body whose top level is not an object is a 400 problem, never a 500.

Views read `request.data.get(...)`; with `[...]` (or `"x"`, `1`, `null`) as the body `request.data` is that value and
`.get` raised AttributeError -> 500. No endpoint takes a top-level array (every documented request body is an
object), so `apps.core.parsers.JSONObjectParser` refuses it at parse time for all of them.
"""
import pytest
from rest_framework.test import APIClient

from apps.authentication.models import User, UserRole
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from apps.workflow.models import ApprovalWorkflow
from tests.conftest import sign_in

CODE = "json_body_not_an_object"


@pytest.fixture
def admin(db):
    tenant, _ = Tenant.objects.get_or_create(code="CN_DIYU", defaults={"display_name": "CN_DIYU"})
    user = User.objects.create_user(username="body_admin", password="x", role=UserRole.SYSTEM_ADMIN, tenant=None)
    client = APIClient(raise_request_exception=False)
    sign_in(client, user)
    return client, tenant


def _urls(tenant):
    soul = Soul.objects.create(name="s", tenant=tenant, current_state=SoulState.ALIVE)
    workflow = ApprovalWorkflow.objects.create(soul=Soul.objects.create(name="w", tenant=tenant), tenant=tenant)
    return {
        "workflow": f"/api/v1/workflows/{workflow.id}/advance/",
        "souls": f"/api/v1/souls/{soul.id}/die/",
        "authentication": "/api/v1/auth/logout/",
    }, soul


@pytest.mark.django_db
@pytest.mark.parametrize("where", ["workflow", "souls", "authentication"])
@pytest.mark.parametrize("raw", ['[{"reason": "x"}]', "[]", '"reason"', "1", "null"])
def test_a_non_object_json_body_is_a_400_problem(admin, where, raw):
    client, tenant = admin
    urls, soul = _urls(tenant)
    response = client.post(urls[where], raw, content_type="application/json")
    assert response.status_code == 400, (response.status_code, response.content[:300])
    assert response["Content-Type"].startswith("application/problem+json")
    assert response.json()["code"] == CODE
    soul.refresh_from_db()
    assert soul.current_state == SoulState.ALIVE


@pytest.mark.django_db
def test_an_object_body_still_reaches_the_view(admin):
    client, tenant = admin
    urls, soul = _urls(tenant)
    # The view's own refusal, so the body was parsed and read.
    response = client.post(urls["workflow"], {}, format="json")
    assert (response.status_code, response.json()["code"]) == (400, "reason_required")
    response = client.post(urls["souls"], {"location": 5}, format="json")
    assert response.status_code == 400, response.content[:300]
    assert [e.get("field") for e in response.json().get("errors", [])] == ["location"], response.json()
    response = client.post(urls["authentication"], {"refresh": "not-a-token"}, format="json")
    assert response.status_code != 500 and response.json()["code"] != CODE, response.content[:300]


@pytest.mark.django_db
def test_form_and_multipart_bodies_are_unaffected(admin):
    client, tenant = admin
    urls, _ = _urls(tenant)
    for fmt in ("multipart", None):
        kwargs = {"format": fmt} if fmt else {"content_type": "application/x-www-form-urlencoded"}
        body = {} if fmt else ""
        response = client.post(urls["workflow"], body, **kwargs)
        assert (response.status_code, response.json()["code"]) == (400, "reason_required"), fmt


@pytest.mark.django_db
def test_malformed_json_is_still_parse_error(admin):
    client, tenant = admin
    urls, _ = _urls(tenant)
    response = client.post(urls["workflow"], "{not json", content_type="application/json")
    assert (response.status_code, response.json()["code"]) == (400, "parse_error")
