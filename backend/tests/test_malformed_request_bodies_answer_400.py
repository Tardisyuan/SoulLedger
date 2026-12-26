"""A malformed body field is a 400 problem, never a 500 from the ORM.

These views read `request.data.get(...)` and handed the raw value to a query (`filter(id=...)`), where a non-UUID
string raises Django's ValidationError inside the queryset and reaches the client as a 500. Each field is now
declared on the action's serializer and read from `validated_data`.
"""
import uuid

import pytest
from rest_framework.test import APIClient

from apps.actors.models import Actor, ActorRole
from apps.authentication.models import User, UserRole
from apps.realms.models import Realm
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from apps.workflow.models import ApprovalNode, ApprovalWorkflow, NodeStatus
from tests.conftest import sign_in


@pytest.fixture
def admin(db):
    tenant, _ = Tenant.objects.get_or_create(code="CN_DIYU", defaults={"display_name": "CN_DIYU"})
    user = User.objects.create_user(username="boundary_admin", password="x", role=UserRole.SYSTEM_ADMIN, tenant=None)
    client = APIClient(raise_request_exception=False)
    sign_in(client, user)
    return client, user, tenant


def _is_validation_problem(response, field):
    assert response.status_code == 400, (response.status_code, getattr(response, "data", response.content[:300]))
    assert response["Content-Type"].startswith("application/problem+json"), response["Content-Type"]
    assert any(e.get("field") == field for e in response.json().get("errors", [])), response.json()


@pytest.mark.django_db
def test_approve_node_with_a_non_uuid_node_id(admin):
    client, user, tenant = admin
    realm = Realm.objects.create(realm_code="BOUNDARY", name_en="B", civilization="CHINESE", tenant=tenant)
    actor = Actor.objects.create(name="判官", role=ActorRole.JUDGE, realm=realm, tenant=tenant)
    user.actor = actor
    user.save(update_fields=["actor"])
    workflow = ApprovalWorkflow.objects.create(soul=Soul.objects.create(name="s", tenant=tenant), tenant=tenant)
    node = ApprovalNode.objects.create(workflow=workflow, node_name="n", node_order=1, status=NodeStatus.PENDING,
                                       approver_type="ACTOR", approver_actor=actor)
    response = client.post(f"/api/v1/workflows/{workflow.id}/approve_node/",
                           {"node_id": "not-a-uuid", "verdict": "PASSED"}, format="json")
    _is_validation_problem(response, "node_id")
    node.refresh_from_db()
    assert node.status == NodeStatus.PENDING


@pytest.mark.django_db
def test_approve_node_still_finds_the_node_by_a_valid_id(admin):
    """Presence: the declared field is the one the view reads (an unknown valid id is still 404)."""
    client, user, tenant = admin
    workflow = ApprovalWorkflow.objects.create(soul=Soul.objects.create(name="s", tenant=tenant), tenant=tenant)
    response = client.post(f"/api/v1/workflows/{workflow.id}/approve_node/",
                           {"node_id": str(uuid.uuid4()), "verdict": "PASSED"}, format="json")
    assert response.status_code == 404, response.status_code


@pytest.mark.django_db
@pytest.mark.parametrize("body, field", [
    ({"judgment_id": "not-a-uuid"}, "judgment_id"),
    ({"judgment_id": str(uuid.uuid4()), "priority": "urgent"}, "priority"),
    ({"judgment_id": str(uuid.uuid4()), "is_appeal": "maybe"}, "is_appeal"),
])
def test_create_from_judgment_with_a_malformed_field(admin, body, field):
    client, _, _ = admin
    _is_validation_problem(client.post("/api/v1/workflows/create_from_judgment/", body, format="json"), field)


@pytest.mark.django_db
def test_create_from_judgment_without_a_judgment_id_is_still_400(admin):
    client, _, _ = admin
    _is_validation_problem(client.post("/api/v1/workflows/create_from_judgment/", {}, format="json"), "judgment_id")


@pytest.mark.django_db
@pytest.mark.parametrize("field", ["soul_id", "disposition_id"])
def test_reborn_with_a_non_uuid_id(admin, field):
    client, _, tenant = admin
    soul = Soul.objects.create(name="s", tenant=tenant, current_state=SoulState.DISPOSED)
    body = {"soul_id": str(soul.id), field: "not-a-uuid"}
    _is_validation_problem(client.post("/api/v1/reincarnation/reborn/", body, format="json"), field)
    soul.refresh_from_db()
    assert soul.current_state == SoulState.DISPOSED


@pytest.mark.django_db
@pytest.mark.parametrize("body", [{"death_date": "yesterday"}, {"death_date": {"year": "x"}}, {"location": 5},
                                  {"location": "x" * 256}])
def test_die_with_a_malformed_field(admin, body):
    client, _, tenant = admin
    soul = Soul.objects.create(name="s", tenant=tenant, current_state=SoulState.ALIVE)
    response = client.post(f"/api/v1/souls/{soul.id}/die/", body, format="json")
    assert response.status_code == 400, (response.status_code, response.content[:300])
    assert response["Content-Type"].startswith("application/problem+json")
    soul.refresh_from_db()
    assert soul.current_state == SoulState.ALIVE
