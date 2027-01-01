"""What the second walk (2026-12-31) found in the approval flows, each held where it broke."""
import datetime
from importlib import import_module

import pytest
from django.apps import apps as django_apps
from django.utils import timezone

from apps.actors.models import Actor
from apps.audit.models import AuditLog
from apps.authentication.models import User
from apps.disposition.expiry import has_served_a_tenth
from apps.judgment.models import Judgment
from apps.souls.models import Soul
from apps.workflow import timeouts
from apps.workflow.models import ApprovalNode, ApprovalWorkflow, WorkflowTemplate
from apps.workflow.services import WorkflowService
from tests import sentence_plan_support as sp
from tests.migration_schema_editor import SCHEMA_EDITOR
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
    seeded = User.objects.get(username="sysadmin")  # authentication/0030
    assert set(WorkflowService.designated_users(final, hall.pk)) == {system, seeded}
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


def test_an_administrator_who_never_signed_in_does_not_hold_the_stop():
    """2027-01-01. Mutation: `is_active=True` instead of `IN_SERVICE_Q` -> the one above gets a 403, and the stop waits
    on an account nobody can sign in as."""
    hall = sp.tenant("EU_HEAVEN_HELL")
    system, invited = sp.officer("w2_system", "SYSTEM_ADMIN", None), sp.officer("w2_invited", "ADMIN", hall)
    invited.set_unusable_password()
    invited.save(update_fields=["password"])
    flow, [final] = _flow(hall, "ADMIN")
    told = WorkflowService.designated_users(final, hall.pk)
    assert system in told and invited not in told
    todo = officer_client(system).get("/api/v1/officer-app/todo/?kind=approval&offset=0").data
    assert [row["id"] for row in todo["items"]] == [str(flow.pk)]

    # The invitation accepted, the stop is the hall's own again.
    invited.set_password("x")
    invited.save(update_fields=["password"])
    assert final.can_approve(system) is False and final.can_approve(invited) is True
    assert set(WorkflowService.designated_users(final, hall.pk)) == {invited}

    invited.set_unusable_password()
    invited.save(update_fields=["password"])
    assert _decide(system, final).status_code == 200
    assert AuditLog.objects.filter(resource="workflow.stand_in", user=system).count() == 1


def test_a_deity_only_an_invited_officer_acts_as_is_nobodys():
    hall = sp.tenant("EU_HEAVEN_HELL")
    actor = Actor.objects.first() or Actor.objects.create(name="代审神", civilization="EUROPEAN")
    system, judge = sp.officer("w2_system", "SYSTEM_ADMIN", None), sp.officer("w2_judge", "JUDGE", hall, actor=actor)
    _flow_, [final] = _flow(hall, "JUDGE")
    final.approver_type, final.approver_actor = "ACTOR", actor
    final.save(update_fields=["approver_type", "approver_actor"])
    assert final.can_approve(system) is False
    judge.set_unusable_password()
    judge.save(update_fields=["password"])
    assert final.can_approve(system) is True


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
    assert "指定的审批人" not in refused.data["detail"]
    assert _decide(two, second).status_code == 200

    # Both judges have decided a stop: the third is the administrator's, and it is audited.
    third.refresh_from_db()
    assert third.can_approve(two) is False
    assert WorkflowService.designated_users(third, hall.pk) == [admin]
    assert _decide(admin, third).status_code == 200
    assert AuditLog.objects.filter(resource="workflow.stand_in", user=admin).count() == 1


def test_whoever_gave_the_original_verdict_is_told_that_and_not_that_the_stop_is_another_role_s():
    """R2-新9. The stop IS the judge's role: "only the approver this stop names" was false."""
    hall = sp.tenant("EU_HEAVEN_HELL")
    judge, other = sp.officer("w2_judge", "JUDGE", hall), sp.officer("w2_other", "JUDGE", hall)
    flow, [stop] = _flow(hall, "JUDGE", case_type="APPEAL")
    flow.judgment = Judgment.objects.create(soul=flow.soul, civilization="EUROPEAN", court="—", tenant=hall,
                                            concluded_by=judge)
    flow.save(update_fields=["judgment"])

    def reason(user):
        return officer_client(user).get(f"/api/v1/workflows/{flow.pk}/").data["blocked_reason"]

    assert (reason(judge), reason(other)) == ("original_judge", None)
    refused = _decide(judge, stop)
    assert (refused.status_code, refused.data["code"]) == (403, "original_judge")
    assert "指定的审批人" not in refused.data["detail"]
    item = officer_client(judge).get(f"/api/v1/officer-app/items/approval/{flow.pk}/").data
    assert (item["actionable"], item["state"]) == (False, "original_judge")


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


# ── one template in service per case type, and every station with somebody in it (2-R13) ──

TEMPLATES = "/api/v1/workflow/templates/"


def _draft(client, name, *nodes, **extra):
    body = {"name": name, "civilization": "EUROPEAN", "case_type": "ROUTINE", "nodes": [
        {"id": f"n{i}", "node_name": f"第{i}站", "node_type": "TRIAL", "node_order": i, "approver_type": "ROLE",
         "approver_role": "JUDGE", **node} for i, node in enumerate(nodes, 1)], **extra}
    res = client.post(TEMPLATES, body, format="json")
    assert res.status_code == 201, res.data
    return res.data["id"]


def _publish(client, pk, **body):
    return client.post(f"{TEMPLATES}{pk}/publish/", body, format="json")


def _live(hall):
    return list(WorkflowTemplate.objects.filter(tenant=hall, is_active=True).exclude(nodes_json=[])
                .values_list("name", flat=True))


def test_publishing_names_what_it_replaces_and_waits_for_a_yes():
    hall = sp.tenant("EU_HEAVEN_HELL")
    sp.officer("w2_judge", "JUDGE", hall)
    client = officer_client(sp.officer("w2_admin", "ADMIN", hall))
    first, second = _draft(client, "甲流程", {}), _draft(client, "乙流程", {})

    asked = _publish(client, first)
    assert (asked.status_code, asked.data["code"]) == (409, "replaces_active")
    assert [r["id"] for r in asked.data["replaces"]] == [None] and asked.data["replaces"][0]["name"]  # the built-in one
    assert _live(hall) == []
    assert _publish(client, first, confirm=True).status_code == 200

    asked = _publish(client, second)
    assert [r["name"] for r in asked.data["replaces"]] == ["甲流程"]
    assert _live(hall) == ["甲流程"]
    assert _publish(client, second, confirm=True).status_code == 200
    assert _live(hall) == ["乙流程"]

    # A new version of the one already in use replaces nobody else's flow: no question.
    client.patch(f"{TEMPLATES}{second}/", {"nodes": [{"id": "n1", "node_name": "改过", "node_type": "TRIAL",
                                                      "node_order": 1, "approver_type": "ROLE",
                                                      "approver_role": "JUDGE"}]}, format="json")
    assert _publish(client, second).status_code == 200

    # Switching the first back on is the same change by another door.
    assert client.patch(f"{TEMPLATES}{first}/", {"is_active": True}, format="json").data["code"] == "replaces_active"
    assert _live(hall) == ["乙流程"]
    assert client.patch(f"{TEMPLATES}{first}/", {"is_active": True, "confirm": True}, format="json").status_code == 200
    assert _live(hall) == ["甲流程"]


@pytest.mark.parametrize("node", [
    {"approver_role": ""},                                                        # names nobody
    {"approver_role": "GUARDIAN"},                                                # a role that may not approve
    {"approver_role": "MODERATOR"},                                               # nobody of the hall has it
    {"kind": "COUNTERSIGN", "signers": [{"role": "JUDGE"}]},                      # misspelt: stored as nobody
])
def test_a_station_nobody_can_decide_is_not_published(node):
    hall = sp.tenant("EU_HEAVEN_HELL")
    sp.officer("w2_judge", "JUDGE", hall), sp.officer("w2_guard", "GUARDIAN", hall)
    client = officer_client(sp.officer("w2_admin", "ADMIN", hall))
    res = _publish(client, _draft(client, "缺人流程", {}, node), confirm=True)
    assert (res.status_code, res.data["code"]) == (400, "invalid_draft")
    assert res.data["issues"] == [{"node": "n2", "code": "nobody_can_act", "name": "第2站"}]
    assert _live(hall) == []


_JUDGE_SLOT = {"approver_type": "ROLE", "approver_role": "JUDGE"}


@pytest.mark.parametrize("threshold,slots,judges,has", [
    (None, [_JUDGE_SLOT] * 3, 2, 2),                                                 # three slots, two judges
    (2, [_JUDGE_SLOT] * 3, 1, 1),                                                    # the threshold, not the slots
    (2, [_JUDGE_SLOT, {"approver_type": "ROLE", "approver_role": "MODERATOR"}], 2, 1),  # a slot nobody fills
    (2, [_JUDGE_SLOT] * 3, 2, None),                                                 # enough
    (None, [_JUDGE_SLOT, {"approver_type": "ROLE", "approver_role": "ADMIN"}], 1, None),
])
def test_a_countersign_wanting_more_people_than_the_hall_has_is_not_put_in_service(threshold, slots, judges, has):
    """One person is one signature, so slots do not count: the different people who could fill them do."""
    hall = sp.tenant("EU_HEAVEN_HELL")
    officers = [sp.officer(f"w2_judge{i}", "JUDGE", hall) for i in range(judges)]
    client = officer_client(sp.officer("w2_admin", "ADMIN", hall))
    node = {"kind": "COUNTERSIGN", "signers": [{"label": f"签{i}", **slot} for i, slot in enumerate(slots)]}
    if threshold:
        node["threshold"] = threshold
    pk = _draft(client, "会签流程", {}, node)
    res = _publish(client, pk, confirm=True)
    if has is not None:
        assert (res.status_code, res.data["code"]) == (400, "invalid_draft")
        assert res.data["issues"] == [{"node": "n2", "code": "too_few_signers", "name": "第2站",
                                       "needs": threshold or len(slots), "has": has}]
        assert _live(hall) == []
        return
    assert res.status_code == 200, res.data
    # Switched off, and a judge gone since: switching it back on asks the same question.
    assert client.patch(f"{TEMPLATES}{pk}/", {"is_active": False}, format="json").status_code == 200
    type(officers[0]).objects.filter(pk=officers[0].pk).update(is_active=False)
    res = client.patch(f"{TEMPLATES}{pk}/", {"is_active": True, "confirm": True}, format="json")
    assert (res.status_code, res.data["code"]) == (400, "invalid_draft")
    assert _live(hall) == []


def test_a_station_of_the_administrator_is_published_in_a_hall_without_one():
    """The administrator above the hall decides it (4-D4), so it is not a station without anybody."""
    hall = sp.tenant("EU_HEAVEN_HELL")
    system = officer_client(sp.officer("w2_system", "SYSTEM_ADMIN", None))
    pk = _draft(system, "终审流程", {"approver_role": "ADMIN"}, tenant=hall.pk)
    assert _publish(system, pk, confirm=True).status_code == 200


def test_the_migration_keeps_the_template_the_engine_was_using():
    hall = sp.tenant("EU_HEAVEN_HELL")
    node = [{"id": "n1", "node_name": "一站", "node_order": 1}]
    for name, nodes in (("丙", node), ("乙", node), ("甲", [])):
        WorkflowTemplate.objects.create(name=name, civilization="EUROPEAN", case_type="ROUTINE", tenant=hall,
                                        nodes_json=nodes)
    used, _priority = WorkflowService._resolve_template("EUROPEAN", "ROUTINE", hall)
    import_module("apps.workflow.migrations.0038_one_template_in_service").forwards(django_apps, SCHEMA_EDITOR)
    assert _live(hall) == [used["name"]]


def test_the_egyptian_appeal_template_is_off_and_stays_off():
    """A judgment of the Two Truths cannot be appealed, so the template serves nobody (R2-新11)."""
    hall = sp.tenant("EG_DUAT")
    row = WorkflowTemplate.objects.create(name="埃及申诉流程", civilization="EGYPTIAN", case_type="APPEAL", tenant=hall,
                                          nodes_json=[{"id": "n1", "node_name": "一站", "node_order": 1}])
    import_module("apps.workflow.migrations.0040_egyptian_appeal_template_off").forwards(django_apps, SCHEMA_EDITOR)
    assert _live(hall) == []
    client = officer_client(sp.officer("w2_admin", "ADMIN", hall))
    res = client.patch(f"{TEMPLATES}{row.pk}/", {"is_active": True, "confirm": True}, format="json")
    assert (res.status_code, res.data["code"]) == (400, "case_type_not_for_civilization")
    assert _live(hall) == []


# ── what a timeout really does (中14) ────────────────────────────────────────


@pytest.mark.parametrize("case_type,with_judgment,effect", [
    ("ROUTINE", True, "ESCALATE"), ("HERESY_TRIAL", False, "ESCALATE"),
    ("ROUTINE", False, "AUTO_REJECT"), ("APPEAL", True, "AUTO_REJECT"),
])
def test_a_stop_says_what_its_clock_will_do(case_type, with_judgment, effect):
    hall = sp.tenant("EU_HEAVEN_HELL")
    judge = sp.officer("w2_judge", "JUDGE", hall)
    flow, [stop] = _flow(hall, "JUDGE", case_type=case_type)
    if with_judgment:
        flow.judgment = Judgment.objects.create(soul=flow.soul, civilization="EUROPEAN", court="—", tenant=hall)
        flow.save(update_fields=["judgment"])
    ApprovalNode.objects.filter(pk=stop.pk).update(
        timeout_hours=1, timeout_action="AUTO_REJECT", activated_at=timezone.now() - datetime.timedelta(hours=2))
    shown = officer_client(judge).get(f"/api/v1/workflows/{flow.pk}/").data["current_node_detail"]
    assert (shown["timeout_action"], shown["timeout_effect"]) == ("AUTO_REJECT", effect)
    assert timeouts.process_due(tenant_id=hall.pk)[effect] == 1  # and that is what it does
