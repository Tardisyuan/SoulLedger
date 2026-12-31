"""转生申请:复用审批工作流;一份进行中、申诉一次、冷却、前世只读。"""
import json
from datetime import timedelta

import pytest
from django.utils import timezone

from apps.authentication.models import User
from apps.events.models import SoulEvent
from apps.notifications.models import UserNotification
from apps.soul_accounts.models import RebirthApplication, RebirthApplicationStatus
from apps.workflow.models import ApprovalWorkflow, CaseType
from tests.migration_schema_editor import SCHEMA_EDITOR
from tests.soul_account_support import officer_client, ready_soul, rebirth_ready_soul

pytestmark = pytest.mark.django_db

APPLY = "/api/v1/me/rebirth-applications/"


@pytest.fixture
def cn_admin(cn_tenant):
    return User.objects.create_user(username="yanluo", password="x", role="ADMIN", tenant=cn_tenant)


def _decide(officer, application, verdict, *, appeal=False, notes="", reason="", capture):
    """用官员的真实接口走完当前节点。驳回默认附一段给灵魂的理由。"""
    application.refresh_from_db()
    workflow = application.appeal_workflow if appeal else application.workflow
    if verdict not in ("PASSED", "CONFIRMED") and not reason:
        reason = "默认给灵魂的理由"
    with capture(execute=True):
        response = officer_client(officer).post(
            f"/api/v1/workflows/{workflow.pk}/approve_node/",
            {"verdict": verdict, "notes": notes, "rejection_reason_for_soul": reason}, format="json",
        )
    assert response.status_code == 200, response.data
    application.refresh_from_db()
    return application


def _submit(client, capture, form="HUMAN"):
    with capture(execute=True):
        response = client.post(APPLY, {"desired_form": form, "statement": "愿为人"}, format="json")
    return response


def test_the_application_and_its_appeal_start_their_first_nodes_clock(cn_tenant, judge_user,
                                                                       django_capture_on_commit_callbacks):
    """State-machines audit §4-8: `_create_workflow` set `current_node` by hand, so `activated_at` (what timeouts,
    the overdue filter and the officer's to-do order read) stayed empty. It now goes through `_make_current`."""
    capture = django_capture_on_commit_callbacks
    _, client = rebirth_ready_soul(cn_tenant)
    before = timezone.now()
    application = RebirthApplication.objects.get(pk=_submit(client, capture).data["id"])
    first = application.workflow.current_node
    assert first.node_order == 1 and first.activated_at is not None and first.activated_at >= before
    _decide(judge_user, application, "FAILED", capture=capture)
    with capture(execute=True):
        assert client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "再议"},
                           format="json").status_code == 200
    application.refresh_from_db()
    appeal_first = application.appeal_workflow.current_node
    assert appeal_first.node_order == 1 and appeal_first.activated_at is not None


def test_submit_creates_a_rebirth_workflow_and_shows_only_the_role(cn_tenant, judge_user,
                                                                  django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    response = _submit(client, django_capture_on_commit_callbacks)
    assert response.status_code == 201, response.data
    application = RebirthApplication.objects.get(pk=response.data["id"])
    workflow = application.workflow
    assert workflow.case_type == CaseType.REBIRTH_APPLICATION and workflow.soul_id == account.soul_id
    assert [(n.approver_type, n.approver_role) for n in workflow.nodes.order_by("node_order")] == [
        ("ROLE", "JUDGE"), ("ROLE", "ADMIN")]
    # Built by `WorkflowService._build` (2026-11-26) in the shape it always had: home hall, no realm segment, these
    # names and court; `required_verdicts` is `[]` like every other flow (SKIPPED, the one verdict the old list left
    # out, is refused by `complete_node` anyway).
    assert (workflow.tenant_id, workflow.original_workflow_id, workflow.segments.count()) == (
        account.soul.home_tenant.pk, None, 0)
    assert [(n.node_name, n.node_name_en, n.node_type, n.court_code, n.segment_id, n.required_verdicts)
            for n in workflow.nodes.order_by("node_order")] == [
        ("判官初审", "Judge's first review", "EVALUATION", "转生申请", None, []),
        ("终审", "Final review", "FINAL", "转生申请", None, [])]
    assert SoulEvent.objects.filter(soul=account.soul, event_type="WORKFLOW_CREATED").count() == 1
    assert response.data["status"] == "UNDER_REVIEW"
    assert response.data["current_step"] == {"node_type": "EVALUATION", "approver_role": "JUDGE",
                                             "is_appeal": False}
    assert set(response.data) == {
        "id", "cycle", "desired_form", "statement", "appeal_statement", "status", "cross_civilization",
        "target_hall", "rejection_reason", "decided_at", "first_rejection_reason", "first_decided_at", "current_step", "can_appeal",
        "reconsidered_at", "cooldown_until", "path_change", "created_at", "updated_at"}
    assert set(response.data["current_step"]) == {"node_type", "approver_role", "is_appeal"}
    assert SoulEvent.objects.filter(soul=account.soul, event_type="REBIRTH_APPLICATION_SUBMITTED").exists()


def test_only_one_open_application_at_a_time(cn_tenant, django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    assert _submit(client, django_capture_on_commit_callbacks).status_code == 201
    second = _submit(client, django_capture_on_commit_callbacks, form="DIVINE")
    assert second.status_code == 409 and second.data["code"] == "application_open"
    listing = client.get(APPLY).data
    assert listing["can_apply"] is False and listing["reason"] == "application_open"
    assert RebirthApplication.objects.filter(soul=account.soul).count() == 1


def test_the_open_application_rule_is_also_a_database_constraint(cn_tenant, django_capture_on_commit_callbacks):
    from django.db import IntegrityError, transaction

    account, client = rebirth_ready_soul(cn_tenant)
    _submit(client, django_capture_on_commit_callbacks)
    existing = RebirthApplication.objects.get(soul=account.soul)
    with pytest.raises(IntegrityError), transaction.atomic():
        RebirthApplication.objects.create(
            soul=account.soul, account=account, cycle=account.cycle, desired_form="HUMAN",
            status=RebirthApplicationStatus.APPEALING,
            workflow=ApprovalWorkflow.objects.create(soul=account.soul, workflow_name="x",
                                                     case_type=CaseType.REBIRTH_APPLICATION),
        )
    assert existing.status == "UNDER_REVIEW"


def test_approval_flows_through_the_workflow_and_notifies_the_soul(cn_tenant, judge_user, cn_admin,
                                                                   django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    application = _decide(judge_user, application, "PASSED", capture=django_capture_on_commit_callbacks)
    assert application.status == "UNDER_REVIEW"
    assert client.get(f"{APPLY}{application.pk}/").data["current_step"]["approver_role"] == "ADMIN"
    application = _decide(cn_admin, application, "PASSED", capture=django_capture_on_commit_callbacks)
    assert application.status == "APPROVED" and application.decided_at is not None
    assert UserNotification.objects.filter(user=account.user, related_id=str(application.pk)).exists()
    assert SoulEvent.objects.filter(soul=account.soul, event_type="REBIRTH_STATUS_CHANGED").exists()
    assert client.get(APPLY).data["reason"] == "application_approved"


def test_appeal_once_then_cooldown(cn_tenant, judge_user, cn_admin, django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    application = _decide(judge_user, application, "FAILED", notes="内部备注:此魂可疑", reason="业障未消",
                          capture=django_capture_on_commit_callbacks)
    assert application.status == "REJECTED" and application.rejection_reason == "业障未消"
    detail = client.get(f"{APPLY}{application.pk}/").data
    assert detail["can_appeal"] is True and detail["rejection_reason"] == "业障未消"
    for url in (f"{APPLY}{application.pk}/", APPLY, "/api/v1/me/life/"):
        assert "内部备注" not in json.dumps(client.get(url).data, ensure_ascii=False, default=str), url
    # 空的申诉不收(只有一次;走查 2027-01-01 中 24),也不算用掉。
    for blank in ({}, {"statement": "  "}):
        assert client.post(f"{APPLY}{application.pk}/appeal/", blank, format="json").status_code == 400
    # 驳回后立即重新提交:冷却中。
    again = _submit(client, django_capture_on_commit_callbacks)
    assert again.status_code == 409 and again.data["code"] == "cooldown"

    with django_capture_on_commit_callbacks(execute=True):
        appealed = client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    assert appealed.status_code == 200 and appealed.data["status"] == "APPEALING"
    assert appealed.data["current_step"] == {"node_type": "APPEAL", "approver_role": "JUDGE", "is_appeal": True}
    application.refresh_from_db()
    assert application.appeal_workflow.is_appeal and application.appeal_workflow.original_workflow_id == \
        application.workflow_id

    second_appeal = client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    assert second_appeal.status_code == 409 and second_appeal.data["code"] == "appeal_used"

    application = _decide(judge_user, application, "FAILED", appeal=True, notes="内部备注:申诉无新证",
                          reason="维持原判", capture=django_capture_on_commit_callbacks)
    assert application.status == "APPEAL_REJECTED" and application.rejection_reason == "维持原判"
    assert "内部备注" not in json.dumps(client.get(f"{APPLY}{application.pk}/").data, ensure_ascii=False, default=str)
    third = client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    assert third.status_code == 409 and third.data["code"] == "appeal_used"

    listing = client.get(APPLY).data
    assert listing["can_apply"] is False and listing["reason"] == "cooldown"
    until = listing["cooldown_until"]
    assert timedelta(days=29, hours=23) < until - timezone.now() <= timedelta(days=30)

    # 从首次驳回起算(用户 2027-01-01),过了冷却可以重新申请。
    RebirthApplication.objects.filter(pk=application.pk).update(first_decided_at=timezone.now() - timedelta(days=31))
    assert _submit(client, django_capture_on_commit_callbacks).status_code == 201


def test_past_life_applications_are_read_only(cn_tenant, judge_user, django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    application = _decide(judge_user, application, "FAILED", capture=django_capture_on_commit_callbacks)
    # 假装这份申请属于前世:本世账号不能替前世申诉。
    RebirthApplication.objects.filter(pk=application.pk).update(cycle=account.cycle + 1)
    response = client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    assert response.status_code == 403 and response.data["code"] == "past_life_read_only"


def test_terminal_cosmologies_and_wrong_states_cannot_apply(eu_tenant, cn_tenant,
                                                           django_capture_on_commit_callbacks):
    _, eu_client = ready_soul(eu_tenant, name="Virgil")
    response = _submit(eu_client, django_capture_on_commit_callbacks)
    assert response.status_code == 409 and response.data["code"] == "terminal_cosmology"
    _, settled = ready_soul(cn_tenant, name="已安息", state="SETTLED")
    assert _submit(settled, django_capture_on_commit_callbacks).data["code"] == "soul_state"
    assert _submit(settled, django_capture_on_commit_callbacks, form="OTHER").status_code == 400


def test_a_disposed_soul_with_a_finished_plan_still_may_not_apply(cn_tenant, django_capture_on_commit_callbacks):
    """D12(2026-09-19 用户改定):只有 REINCARNATING 能申请。计划已完成而灵魂仍停在 DISPOSED
    (ADMIN 修过数据的形状)不再放口子 —— 答 soul_state,什么都不写。"""
    from apps.souls.models import Soul

    account, client = rebirth_ready_soul(cn_tenant)
    Soul.all_objects.filter(pk=account.soul_id).update(current_state="DISPOSED")
    listing = client.get(APPLY).data
    assert listing["can_apply"] is False and listing["reason"] == "soul_state"
    response = _submit(client, django_capture_on_commit_callbacks)
    assert response.status_code == 409 and response.data["code"] == "soul_state"
    assert not RebirthApplication.objects.filter(soul_id=account.soul_id).exists()


def test_no_reviewer_decides_a_cross_civilization_rebirth_any_more(cn_tenant, judge_user,
                                                                   django_capture_on_commit_callbacks):
    """用户 2027-01-01:转生只在本文明。初审的接口与字段都没有了。"""
    _, client = rebirth_ready_soul(cn_tenant)
    pk = _submit(client, django_capture_on_commit_callbacks).data["id"]
    base = f"/api/v1/soul-accounts/rebirth-applications/{pk}/"
    officer = officer_client(judge_user)
    assert officer.post(f"{base}cross-civilization/", {"cross_civilization": False}, format="json").status_code == 404
    assert not {"can_decide_cross_civilization", "cross_civilization_targets"} & set(officer.get(base).data)


def test_officer_rebirth_list_is_tenant_scoped(cn_tenant, eu_tenant, judge_user,
                                               django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    _submit(client, django_capture_on_commit_callbacks)
    eu_judge = User.objects.create_user(username="eu_judge", password="x", role="JUDGE", tenant=eu_tenant)
    rows = officer_client(eu_judge).get("/api/v1/soul-accounts/rebirth-applications/").data
    rows = rows["results"] if isinstance(rows, dict) else rows
    assert rows == []
    rows = officer_client(judge_user).get("/api/v1/soul-accounts/rebirth-applications/").data
    rows = rows["results"] if isinstance(rows, dict) else rows
    assert len(rows) == 1


def test_rejecting_a_rebirth_application_requires_a_reason_for_the_soul(cn_tenant, judge_user,
                                                                      django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    url = f"/api/v1/workflows/{application.workflow_id}/approve_node/"
    for body in ({"verdict": "FAILED", "notes": "只有内部备注"},
                 {"verdict": "REJECTED", "rejection_reason_for_soul": "   "}):
        response = officer_client(judge_user).post(url, body, format="json")
        assert response.status_code == 400, body
    application.refresh_from_db()
    assert application.status == "UNDER_REVIEW"
    assert application.workflow.nodes.get(node_order=1).status == "PENDING", "被拒的请求不能留下决定"
    # 通过不需要理由。
    with django_capture_on_commit_callbacks(execute=True):
        assert officer_client(judge_user).post(url, {"verdict": "PASSED"}, format="json").status_code == 200


def test_other_workflows_do_not_require_the_soul_reason(cn_tenant, judge_user):
    from apps.souls.models import Soul
    from apps.workflow.models import ApprovalNode, NodeStatus

    soul = Soul.objects.create(name="普通案件", tenant=cn_tenant, current_state="JUDGING")
    workflow = ApprovalWorkflow.objects.create(soul=soul, workflow_name="x", tenant=cn_tenant, status="IN_PROGRESS")
    node = ApprovalNode.objects.create(workflow=workflow, node_name="n", node_order=1, approver_type="ROLE",
                                       approver_role="JUDGE", status=NodeStatus.PENDING)
    workflow.current_node = node
    workflow.save()
    response = officer_client(judge_user).post(f"/api/v1/workflows/{workflow.pk}/approve_node/",
                                               {"verdict": "FAILED", "notes": "内部备注"}, format="json")
    assert response.status_code == 200, response.data


OFFICER_KEYS = {
    "id", "soul", "soul_code", "soul_name", "account", "cycle", "desired_form", "statement", "appeal_statement",
    "status", "workflow", "appeal_workflow", "cross_civilization", "rejection_reason", "decided_at",
    "first_rejection_reason", "first_decided_at",
    "current_step", "can_appeal", "cooldown_until", "created_at", "updated_at",
    "target_hall",  # the hall of an old cross-civilization rebirth
}


def test_officer_view_carries_the_same_derived_fields_as_me(cn_tenant, judge_user,
                                                            django_capture_on_commit_callbacks):
    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    officer_url = f"/api/v1/soul-accounts/rebirth-applications/{application.pk}/"
    officer = officer_client(judge_user)

    under_review = officer.get(officer_url).data
    assert set(under_review) == OFFICER_KEYS
    assert under_review["current_step"] == client.get(f"{APPLY}{application.pk}/").data["current_step"] == {
        "node_type": "EVALUATION", "approver_role": "JUDGE", "is_appeal": False}
    assert under_review["can_appeal"] is False and under_review["cooldown_until"] is None

    application = _decide(judge_user, application, "FAILED", notes="内部备注:不给灵魂看", reason="给灵魂的理由",
                          capture=django_capture_on_commit_callbacks)
    rejected = officer.get(officer_url).data
    me = client.get(f"{APPLY}{application.pk}/").data
    assert rejected["can_appeal"] is me["can_appeal"] is True
    assert rejected["current_step"] is None and me["current_step"] is None
    assert rejected["rejection_reason"] == "给灵魂的理由"
    assert "内部备注" not in json.dumps(rejected, ensure_ascii=False, default=str)
    until = rejected["cooldown_until"]
    assert until is not None and timedelta(days=29, hours=23) < until - timezone.now() <= timedelta(days=30)

    # 殿把天数调成 0:在途的跟着调短(用户 2027-01-01)。
    cn_admin = User.objects.create_user(username="cd_admin", password="x", role="ADMIN", tenant=cn_tenant)
    assert officer_client(cn_admin).patch(f"/api/v1/tenants/{cn_tenant.code}/settings/",
                                          {"soul_rebirth_cooldown_days": 0}, format="json").status_code == 200
    assert officer.get(officer_url).data["cooldown_until"] is None

    with django_capture_on_commit_callbacks(execute=True):
        client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    appealing = officer.get(officer_url).data
    assert appealing["can_appeal"] is False
    assert appealing["current_step"] == {"node_type": "APPEAL", "approver_role": "JUDGE", "is_appeal": True}


def test_an_old_cross_civilization_application_reads_by_what_happened(cn_tenant, judge_user,
                                                                        django_capture_on_commit_callbacks):
    """从前定过跨文明的申请照常可读(用户 2027-01-01):还没转的,没有去向(按本文明办);真的转过去的,写去了哪个殿。"""
    from apps.reincarnation.models import Reincarnation
    from apps.tenants.models import Tenant

    account, client = rebirth_ready_soul(cn_tenant)
    pk = _submit(client, django_capture_on_commit_callbacks).data["id"]
    RebirthApplication.objects.filter(pk=pk).update(cross_civilization=True, target_tenant_code="GR_HADES")
    officer_url = f"/api/v1/soul-accounts/rebirth-applications/{pk}/"
    for data in (client.get(f"{APPLY}{pk}/").data, officer_client(judge_user).get(officer_url).data):
        assert (data["cross_civilization"], data["target_hall"]) == (True, None)

    greece = Tenant.objects.get_or_create(code="GR_HADES", defaults={"display_name": "Hades"})[0]
    Reincarnation.objects.create(soul=account.soul, rebirth_form="HUMAN", cycle_count=account.cycle + 1,
                                 tenant=cn_tenant, from_tenant=cn_tenant, to_tenant=greece)
    assert officer_client(judge_user).get(officer_url).data["target_hall"] == {
        "code": "GR_HADES", "display_name": greece.display_name}


def test_appeal_keeps_the_first_rejection_and_the_cooldown_starts_from_it(
        cn_tenant, judge_user, cn_admin, django_capture_on_commit_callbacks):
    """申诉时首次驳回的理由与时间留档;申诉被驳回后两次理由都在;冷却从首次驳回起算(用户 2027-01-01)。"""
    from django.utils.dateparse import parse_datetime

    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    application = _decide(judge_user, application, "FAILED", reason="业障未消",
                          capture=django_capture_on_commit_callbacks)
    first_at = timezone.now() - timedelta(days=10)
    RebirthApplication.objects.filter(pk=application.pk).update(decided_at=first_at)

    with django_capture_on_commit_callbacks(execute=True):
        appealed = client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    assert appealed.status_code == 200
    officer_url = f"/api/v1/soul-accounts/rebirth-applications/{application.pk}/"
    for data in (client.get(f"{APPLY}{application.pk}/").data, officer_client(judge_user).get(officer_url).data):
        assert data["status"] == "APPEALING"
        assert data["first_rejection_reason"] == "业障未消" and parse_datetime(data["first_decided_at"]) == first_at
        assert data["rejection_reason"] == "" and data["decided_at"] is None

    application = _decide(judge_user, application, "FAILED", appeal=True, reason="维持原判",
                          capture=django_capture_on_commit_callbacks)
    for data in (client.get(f"{APPLY}{application.pk}/").data, officer_client(judge_user).get(officer_url).data):
        assert data["status"] == "APPEAL_REJECTED"
        assert (data["first_rejection_reason"], data["rejection_reason"]) == ("业障未消", "维持原判")
        assert parse_datetime(data["first_decided_at"]) == first_at < parse_datetime(data["decided_at"])
    until = officer_client(judge_user).get(officer_url).data["cooldown_until"]
    # 从首次驳回(10 天前)算起,还剩约 20 天;申诉审了多久不多等多久。
    assert timedelta(days=19, hours=23) < until - timezone.now() <= timedelta(days=20)
    listing = client.get(APPLY).data
    assert listing["reason"] == "cooldown" and listing["cooldown_until"] == until


def test_backfill_restores_the_first_decision_time_of_existing_appeals(cn_tenant, judge_user,
                                                                        django_capture_on_commit_callbacks):
    import importlib

    from django.apps import apps as django_apps

    migration = importlib.import_module("apps.soul_accounts.migrations.0002_rebirth_first_rejection")
    account, client = rebirth_ready_soul(cn_tenant)
    application = RebirthApplication.objects.get(pk=_submit(client, django_capture_on_commit_callbacks).data["id"])
    application = _decide(judge_user, application, "FAILED", capture=django_capture_on_commit_callbacks)
    with django_capture_on_commit_callbacks(execute=True):
        client.post(f"{APPLY}{application.pk}/appeal/", {"statement": "请复核"}, format="json")
    # 模拟旧代码留下的行:首次驳回没有留档。
    RebirthApplication.objects.filter(pk=application.pk).update(first_decided_at=None, first_rejection_reason="")
    application.refresh_from_db()

    migration.backfill(django_apps, SCHEMA_EDITOR)

    application.refresh_from_db()
    assert application.workflow.completed_at is not None
    assert application.first_decided_at == application.workflow.completed_at
    assert application.first_rejection_reason == ""
