"""`escalate` moves the workflow, and its audit record says something true.

`advance_to_next()` computed the next node as `get_next_node()`, which returns
the first PENDING node -- i.e. the node `current_node` already pointed at. It
assigned that to itself, saved, and returned True. Measured 2026-08-29:

    advance_to_next()          -> True,  current_node unchanged
    POST /escalate/            -> 200,   all three nodes still PENDING
    AuditLog.changes = {'skipped_node': 'fcd8f091…',
                        'advanced_to':  'fcd8f091…'}
    skipped_node == advanced_to ? True

The audit row carried its own refutation: the node it said was skipped is the
node it said it advanced to. `NodeStatus.SKIPPED` and `ESCALATED` were
declared values that no production code ever assigned.

This is not a cosmetic bug. `ApprovalNode.can_approve` fails closed for a node
that designates nobody, and every refusal points the caller at `escalate` as
"the sanctioned way past". There was no way past: any workflow whose current
node designated nobody was stuck permanently, and the operator was handed a
200 and an audit row saying it had been moved.

The two tests that covered this could not fail. One asserted
`current_node.node_order in [2, 3]` -- 2 is the answer when advance does
nothing and 3 is the answer when it works, and the comment above it argued
both ways and accepted both. The other, named
`test_denied_node_can_still_be_moved_by_escalate`, asserted only a 200 and an
AuditLog count, and never read the node.
"""
import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from apps.workflow.models import (
    ApprovalNode,
    ApprovalWorkflow,
    ApprovalWorkflowStatus,
    NodeStatus,
)

User = get_user_model()
WORKFLOWS = "/api/v1/workflows"


def _jwt_client(user, tenant):
    client = APIClient()
    from rest_framework_simplejwt.tokens import RefreshToken

    token = RefreshToken.for_user(user)
    token["tenant_code"] = tenant.code
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token.access_token}")
    return client


@pytest.fixture
def stuck(db):
    tenant = Tenant.objects.get_or_create(
        code="ESC_T", defaults={"display_name": "Escalate"}
    )[0]
    soul = Soul.objects.create(
        name="StuckSoul", current_state=SoulState.JUDGING, tenant=tenant
    )
    wf = ApprovalWorkflow.objects.create(
        workflow_name="卡住的流程", soul=soul, tenant=tenant,
        status=ApprovalWorkflowStatus.IN_PROGRESS,
    )
    nodes = [
        ApprovalNode.objects.create(
            workflow=wf, node_name=f"N{i}", node_order=i,
            node_type="TRIAL", status=NodeStatus.PENDING,
            # SYSTEM designates nobody -- `can_approve` fails closed, which is
            # the situation escalate exists for.
            approver_type="SYSTEM",
        )
        for i in (1, 2, 3)
    ]
    wf.current_node = nodes[0]
    wf.save()
    admin = User.objects.create_user(
        username="esc_admin", password="x", role="ADMIN", tenant=tenant
    )
    return wf, nodes, _jwt_client(admin, tenant)


@pytest.mark.django_db
def test_escalate_moves_off_the_node_it_skipped(stuck):
    wf, nodes, client = stuck
    resp = client.post(
        f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "审批人不在"}, format="json"
    )
    assert resp.status_code == 200, resp.data

    wf.refresh_from_db()
    assert wf.current_node_id == nodes[1].pk, (
        f"the flow is still on "
        f"{wf.current_node.node_name if wf.current_node else None}"
    )
    nodes[0].refresh_from_db()
    assert nodes[0].status == NodeStatus.ESCALATED, (
        f"the skipped node is {nodes[0].status}. Leaving it PENDING means "
        f"get_next_node() hands it straight back."
    )


@pytest.mark.django_db
def test_the_audit_row_names_two_different_nodes(stuck):
    """The row that used to carry its own refutation."""
    from apps.audit.models import AuditLog

    wf, nodes, client = stuck
    assert client.post(
        f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json"
    ).status_code == 200

    row = AuditLog.objects.filter(resource="workflow.escalate").order_by(
        "-timestamp"
    ).first()
    assert row is not None, "no audit row was written"
    changes = row.changes or {}
    assert changes.get("skipped_node") == str(nodes[0].pk)
    assert changes.get("advanced_to") == str(nodes[1].pk)
    assert changes["skipped_node"] != changes["advanced_to"], (
        "the audit row says the node it skipped is the node it advanced to"
    )


@pytest.mark.django_db
def test_escalating_the_last_node_is_refused_and_writes_nothing(stuck):
    """Escalation goes at most as far as the final review (user 2026-10-29, review A).

    It used to complete the flow on the last node: a workflow nobody decided ended COMPLETED. A flow without a
    FINAL-type stop is held to the same rule at its last stop.
    """
    wf, nodes, client = stuck
    for _ in range(2):
        resp = client.post(
            f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json"
        )
        assert resp.status_code == 200, resp.data

    resp = client.post(f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json")
    assert (resp.status_code, resp.data["code"]) == (400, "escalate_past_final")
    wf.refresh_from_db()
    nodes[2].refresh_from_db()
    assert wf.status == ApprovalWorkflowStatus.IN_PROGRESS and wf.completed_at is None
    assert wf.current_node_id == nodes[2].pk
    assert nodes[2].status == NodeStatus.PENDING
    from apps.audit.models import AuditLog

    assert AuditLog.objects.filter(resource="workflow.escalate").count() == 2


@pytest.mark.django_db
def test_a_final_type_stop_is_refused_even_with_a_stop_after_it(stuck):
    wf, nodes, client = stuck
    ApprovalNode.objects.filter(pk=nodes[0].pk).update(node_type="FINAL")
    resp = client.post(f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json")
    assert (resp.status_code, resp.data["code"]) == (400, "escalate_past_final")
    nodes[0].refresh_from_db()
    assert nodes[0].status == NodeStatus.PENDING
    # The stop before a final one still escalates — onto the final, not past it.
    ApprovalNode.objects.filter(pk=nodes[0].pk).update(node_type="TRIAL")
    ApprovalNode.objects.filter(pk=nodes[1].pk).update(node_type="FINAL")
    assert client.post(f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json").status_code == 200
    wf.refresh_from_db()
    assert wf.current_node_id == nodes[1].pk


@pytest.mark.django_db
def test_escalate_still_demands_a_reason(stuck):
    """The cost of the override is that it is visible. Unchanged."""
    wf, _, client = stuck
    resp = client.post(f"{WORKFLOWS}/{wf.pk}/escalate/", {}, format="json")
    assert (resp.status_code, resp.data["code"]) == (400, "reason_required")
    wf.refresh_from_db()
    assert wf.current_node.node_order == 1


@pytest.mark.django_db
def test_nothing_left_to_escalate_past_is_a_coded_refusal(stuck):
    wf, _, client = stuck
    ApprovalNode.objects.filter(workflow=wf).update(status=NodeStatus.SKIPPED)
    resp = client.post(f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json")
    assert (resp.status_code, resp.data["code"]) == (400, "no_pending_node")


@pytest.mark.django_db
def test_stats_still_add_up_after_an_escalation(stuck):
    """ESCALATED was in neither the completed nor the pending bucket.

    Latent while nothing assigned that status; reachable now.
    """
    from apps.workflow.services import WorkflowService

    wf, _, client = stuck
    client.post(f"{WORKFLOWS}/{wf.pk}/escalate/", {"reason": "r"}, format="json")
    stats = WorkflowService.get_workflow_stats(wf)
    assert stats["completed_nodes"] + stats["pending_nodes"] == stats["total_nodes"], (
        f"{stats} -- a node fell out of both buckets"
    )
    assert stats["completed_nodes"] == 1


@pytest.mark.django_db
@pytest.mark.parametrize("action", ["advance", "escalate"])
def test_whoever_sealed_the_verdict_cannot_push_its_flow(stuck, action):
    """落印的人不推自己案子的审批(管理员也一样);换一个人就能推。"""
    from apps.judgment.models import Judgment

    wf, nodes, client = stuck
    sealer = User.objects.get(username="esc_admin")
    judgment = Judgment.objects.create(soul=wf.soul, tenant=wf.tenant)
    Judgment.objects.filter(pk=judgment.pk).update(concluded_by=sealer)
    ApprovalWorkflow.objects.filter(pk=wf.pk).update(judgment=judgment)

    assert client.get(f"{WORKFLOWS}/{wf.pk}/").data["sealed_by_me"] is True
    refused = client.post(f"{WORKFLOWS}/{wf.pk}/{action}/", {"reason": "催一催"}, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "own_sealed_case")
    wf.refresh_from_db()
    assert wf.current_node_id == nodes[0].pk

    colleague = _jwt_client(
        User.objects.create_user(username="esc_admin_2", password="x", role="ADMIN", tenant=wf.tenant), wf.tenant)
    assert colleague.get(f"{WORKFLOWS}/{wf.pk}/").data["sealed_by_me"] is False
    moved = colleague.post(f"{WORKFLOWS}/{wf.pk}/{action}/", {"reason": "审批人不在"}, format="json")
    assert moved.status_code == 200, moved.data
    wf.refresh_from_db()
    assert wf.current_node_id == nodes[1].pk


@pytest.mark.django_db
def test_whoever_sealed_the_verdict_cannot_push_the_appeal_against_it(stuck):
    """An appeal's flow carries no judgment of its own; the one appealed is on the appeal."""
    from apps.judgment.models import Judgment, JudgmentAppeal

    wf, nodes, client = stuck
    judgment = Judgment.objects.create(soul=wf.soul, tenant=wf.tenant)
    Judgment.objects.filter(pk=judgment.pk).update(concluded_by=User.objects.get(username="esc_admin"))
    JudgmentAppeal.objects.create(judgment=judgment, soul=wf.soul, tenant=wf.tenant, round=2, reason="r",
                                  original_verdict="FAILED", workflow=wf)
    refused = client.post(f"{WORKFLOWS}/{wf.pk}/advance/", {"reason": "r"}, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "own_sealed_case")
    wf.refresh_from_db()
    assert wf.current_node_id == nodes[0].pk
