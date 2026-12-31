"""What the second walk (2026-12-31) found in the approval flows, each held where it broke."""
import datetime

import pytest

from apps.audit.models import AuditLog
from apps.disposition.expiry import has_served_a_tenth
from apps.souls.models import Soul
from apps.workflow.models import ApprovalNode, ApprovalWorkflow
from apps.workflow.services import WorkflowService
from tests import sentence_plan_support as sp
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db


def _flow(hall, *roles, case_type="ROUTINE"):
    """A running flow of one stop a role, the first one current."""
    soul = Soul.objects.create(name="过审魂", tenant=hall)
    flow = ApprovalWorkflow.objects.create(soul=soul, tenant=hall, workflow_name="走查流程", case_type=case_type,
                                           status="IN_PROGRESS")
    stops = [ApprovalNode.objects.create(
        workflow=flow, node_name=f"第{i}站", node_order=i, approver_type="ROLE", approver_role=role,
        node_type="FINAL" if i == len(roles) else "TRIAL") for i, role in enumerate(roles, 1)]
    for here, following in zip(stops, stops[1:], strict=False):
        here.on_pass = following
        here.save(update_fields=["on_pass"])
    flow.current_node = stops[0]
    flow.save(update_fields=["current_node"])
    return flow, stops


def _decide(user, node, verdict="PASSED"):
    return officer_client(user).post(f"/api/v1/workflows/{node.workflow_id}/approve_node/",
                                     {"node_id": str(node.pk), "verdict": verdict}, format="json")


# ── a hall with no administrator (4-D4) ──────────────────────────────────────


def test_a_stop_of_the_hall_administrator_is_done_by_the_one_above_and_audited():
    hall = sp.tenant("EU_HEAVEN_HELL")
    system, judge = sp.officer("w2_system", "SYSTEM_ADMIN", None), sp.officer("w2_judge", "JUDGE", hall)
    flow, [final] = _flow(hall, "ADMIN")
    assert WorkflowService.designated_users(final, hall.pk) == [system]
    todo = officer_client(system).get("/api/v1/officer-app/todo/?kind=approval&offset=0").data
    assert [(row["id"], row["soul_name"]) for row in todo["items"]] == [(str(flow.pk), "过审魂")]

    assert _decide(judge, final).status_code == 403
    assert _decide(system, final).status_code == 200
    row = AuditLog.objects.get(resource="workflow.stand_in")
    assert (row.resource_id, row.user_id, row.tenant_id) == (str(flow.pk), system.pk, hall.pk)


def test_a_hall_that_has_an_administrator_keeps_its_own_stop():
    hall = sp.tenant("EU_HEAVEN_HELL")
    system, admin = sp.officer("w2_system", "SYSTEM_ADMIN", None), sp.officer("w2_admin", "ADMIN", hall)
    _flow_, [final] = _flow(hall, "ADMIN")
    assert final.can_approve(system) is False
    assert _decide(admin, final).status_code == 200
    assert not AuditLog.objects.filter(resource="workflow.stand_in").exists()


def test_a_stop_of_another_role_waits_for_that_role():
    """Only the administrator's stops, and only an administrator: a hall short of judges is not run from above."""
    hall = sp.tenant("EU_HEAVEN_HELL")
    _flow_, [stop] = _flow(hall, "JUDGE")
    assert stop.can_approve(sp.officer("w2_system", "SYSTEM_ADMIN", None)) is False


def test_the_hall_list_says_which_hall_has_no_administrator():
    hall = sp.tenant("EU_HEAVEN_HELL")
    system = officer_client(sp.officer("w2_system", "SYSTEM_ADMIN", None))

    def missing():
        rows = {row["code"]: row["missing"] for row in system.get("/api/v1/tenants/setup-gaps/").data}
        return rows.get(hall.code, [])

    assert "admin" in missing()
    admin = sp.officer("w2_admin", "ADMIN", hall)
    assert "admin" not in missing()
    admin.is_active = False
    admin.save(update_fields=["is_active"])
    assert "admin" in missing()


# ── 炼狱复核 and 封圣审查: a different person at every stop (2-R10) ───────────


@pytest.mark.parametrize("case_type", ["PURGATORY_REVIEW", "CANONIZATION"])
def test_no_two_stops_are_decided_by_one_person(case_type):
    hall = sp.tenant("EU_HEAVEN_HELL")
    one, two = sp.officer("w2_one", "JUDGE", hall), sp.officer("w2_two", "JUDGE", hall)
    admin = sp.officer("w2_admin", "ADMIN", hall)
    _flow_, [first, second, third] = _flow(hall, "JUDGE", "JUDGE", "JUDGE", case_type=case_type)
    assert first.can_approve(admin) is False  # two judges can: nobody stands in yet
    assert _decide(one, first).status_code == 200

    refused = _decide(one, second)
    assert (refused.status_code, refused.data["code"]) == (403, "signed_elsewhere")
    assert _decide(two, second).status_code == 200

    # Both judges have decided a stop: the third is the administrator's, and it is audited.
    third.refresh_from_db()
    assert third.can_approve(two) is False
    assert WorkflowService.designated_users(third, hall.pk) == [admin]
    assert _decide(admin, third).status_code == 200
    assert AuditLog.objects.filter(resource="workflow.stand_in", user=admin).count() == 1


def test_other_flows_may_still_be_walked_by_one_judge():
    hall = sp.tenant("EU_HEAVEN_HELL")
    judge = sp.officer("w2_one", "JUDGE", hall)
    _flow_, stops = _flow(hall, "JUDGE", "JUDGE")
    assert [_decide(judge, stop).status_code for stop in stops] == [200, 200]


# ── 炼狱复核 waits for a tenth of the term ───────────────────────────────────


@pytest.mark.parametrize("start,years,today,lost,served", [
    ((2020, 1, 1), 100, (2029, 12, 30), 0, False),
    ((2020, 1, 1), 100, (2030, 1, 1), 0, True),
    ((2020, 1, 1), 100, (2030, 1, 1), 30, False),      # days lost do not count as served
    ((2020, None, None), 100, (2030, 6, 1), 0, False),  # only the year is known: its last day
    ((-10, 1, 1), 100, (1, 1, 1), 0, True),             # 10 BCE to 1 CE is ten years: there is no year 0
    ((-3, 1, 1), 100, (1, 1, 1), 0, False),
    ((2020, 1, 1), 100_000, (2030, 1, 1), 0, False),
    ((2020, 1, 1), None, (2020, 1, 2), 0, True),        # no recorded term: nothing to measure
])
def test_a_tenth_of_the_term(start, years, today, lost, served):
    assert has_served_a_tenth(start, years, datetime.date(*today), lost) is served
