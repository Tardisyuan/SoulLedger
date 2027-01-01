"""用户 2026-10-29 拍板的六件事,各一组:

1. 执行处置 = 开始服刑,刑期满了才往下走(`expiry.serving`、`DispositionService.finish_serving`、`release` 动作)。
2. 地府判无罪不发落、不建刑期节点,结案(流程走完)后直接候转世(`acquitted_to_rebirth`)。
3. 「再审」的裁决(RETRY,欧洲以外的 PURGATORY)四文明统一重开一案(`hears_again`);重开 / 申诉改判里拒绝。
4. 转世按灵魂已批准申请里的意愿六道,官员改道要写原因并留痕(`resolve_rebirth_form`)。
5. souls/0051 回填存量的地府善判灵魂。
6. 转世完成时出生日是当天,部洲阳寿从这天算。
"""
import datetime

import pytest
from django.utils import timezone

from apps.core.dates import hall_today
from apps.disposition.expiry import expire_for_tenant, releasable, serving
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.events.models import SoulEvent
from apps.judgment.models import Judgment, Verdict
from apps.reincarnation.services import RebirthBlocked, ReincarnationService, assert_may_be_reborn
from apps.sentence_plan.models import SentenceNode, SentencePlan
from apps.souls.models import Soul, SoulState
from tests import sentence_plan_support as sp
from tests.soul_account_support import officer_client, ready_soul

pytestmark = pytest.mark.django_db


@pytest.fixture
def cn():
    return sp.tenant("CN_DIYU")


def _moderator(tenant, name="serve_mod"):
    return sp.officer(name, "ADMIN", tenant)


def _termed(cn, years=3):
    """地府 FAILED 结案、判官定了刑期:一份挂在原属节点上的有期处置。返回 (soul, plan, disposition)。"""
    soul, case = sp.open_case(cn)
    case.conclude(Verdict.FAILED, "", term_years=years)
    sp.walk_flow(case)  # 原审的处置等审批流程走完才执行(2026-10-29)
    soul.refresh_from_db()
    disposition = Disposition.all_objects.get(judgment=case)
    return soul, SentencePlan.all_objects.get(soul=soul), disposition


# ── 1. 执行即服刑 ─────────────────────────────────────────────────────────


def test_executing_a_termed_disposition_starts_serving_and_holds_the_plan(cn):
    soul, plan, disposition = _termed(cn)
    assert DispositionService.execute(disposition) is True
    disposition.refresh_from_db()
    soul.refresh_from_db()
    plan.refresh_from_db()
    assert serving(disposition) and not releasable(disposition)
    assert sp.node(plan, 1).status == "ACTIVE"  # 受刑中
    assert (plan.status, soul.current_state) == ("ACTIVE", SoulState.DISPOSED)
    with pytest.raises(RebirthBlocked) as blocked:
        assert_may_be_reborn(soul)
    assert blocked.value.problem_code == "term_not_served"
    assert blocked.value.extra["term_end"]["year"] == hall_today(cn).year + 3


def test_a_disposition_without_a_term_is_served_on_execution_as_before(cn):
    soul, case = sp.open_case(cn)
    case.conclude(Verdict.FAILED, "")
    sp.walk_flow(case)  # 原审的处置等审批流程走完才执行(2026-10-29)
    disposition = Disposition.all_objects.get(judgment=case)
    assert DispositionService.execute(disposition) is True
    soul.refresh_from_db()
    assert soul.current_state == SoulState.REINCARNATING
    assert SentencePlan.all_objects.get(soul=soul).status == "COMPLETED"


def test_release_refuses_before_the_term_ends_and_releases_once_it_has(cn):
    soul, plan, disposition = _termed(cn)
    mod = officer_client(_moderator(cn))
    assert mod.post(f"/api/v1/disposition/{disposition.pk}/release/").data["code"] == "not_serving"
    assert mod.post(f"/api/v1/disposition/{disposition.pk}/execute/", {}, format="json").status_code == 200
    early = mod.post(f"/api/v1/disposition/{disposition.pk}/release/")
    assert (early.status_code, early.data["code"]) == (409, "term_not_ended")
    soul.refresh_from_db()
    assert soul.current_state == SoulState.DISPOSED

    # 起算日改到五年前:刑期已满,每日检查还没跑到 —— 官员「期满释放」。
    Disposition.all_objects.filter(pk=disposition.pk).update(term_start_year=hall_today(cn).year - 5)
    listed = mod.get(f"/api/v1/disposition/{disposition.pk}/").data
    assert listed["can_release"] is True
    done = mod.post(f"/api/v1/disposition/{disposition.pk}/release/")
    assert done.status_code == 200, done.data
    assert done.data["expired_at"] is not None and done.data["can_release"] is False
    soul.refresh_from_db()
    plan.refresh_from_db()
    assert sp.node(plan, 1).status == "COMPLETED"
    assert (plan.status, soul.current_state) == ("COMPLETED", SoulState.REINCARNATING)
    assert SoulEvent.objects.filter(soul=soul, event_type="DISPOSITION_EXPIRED").count() == 1
    assert SoulEvent.objects.filter(soul=soul, event_type="REINCARNATION_TRIGGERED").count() == 1


def test_the_daily_sweep_ends_the_serving_stop_too(cn):
    soul, plan, disposition = _termed(cn, years=1)
    DispositionService.execute(disposition)
    later = hall_today(cn) + datetime.timedelta(days=400)
    assert expire_for_tenant(cn, later)["expired"] == 1
    soul.refresh_from_db()
    plan.refresh_from_db()
    assert (plan.status, soul.current_state) == ("COMPLETED", SoulState.REINCARNATING)


def test_release_needs_the_execute_permission(cn):
    _soul, _plan, disposition = _termed(cn)
    viewer = sp.officer("serve_judge", "JUDGE", cn)  # disposition.read,没有 disposition.execute
    assert officer_client(viewer).post(f"/api/v1/disposition/{disposition.pk}/release/").status_code == 403


# ── 2. 地府判无罪 ──────────────────────────────────────────────────────────


def test_a_diyu_acquittal_cannot_skip_its_flow(cn):
    """原审一律走审批流程(2026-10-29):判无罪也不能明说不要流程,当场候转世的出口只剩免审(枉死城超度)。"""
    from apps.judgment.weighing import WeighingRefusedError

    soul, case = sp.open_case(cn)
    with pytest.raises(WeighingRefusedError) as refused:
        case.conclude(Verdict.PASSED, "", create_workflow=False)
    assert refused.value.code == "approval_flow_required"
    soul.refresh_from_db()
    assert soul.current_state == SoulState.JUDGING and not SentencePlan.all_objects.filter(soul=soul).exists()


def test_a_rejected_flow_on_a_diyu_acquittal_withdraws_the_nodeless_plan_and_hears_the_case_again(cn):
    """无罪没有处置,只有一份没有节点的计划:流程驳回时计划不能停在 ACTIVE、灵魂不能卡在 DISPOSED。"""
    from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus

    soul, case = sp.open_case(cn)
    case.conclude(Verdict.PASSED, "")
    plan = SentencePlan.all_objects.get(soul=soul)
    assert not Disposition.all_objects.filter(judgment=case).exists()
    assert not SentenceNode.all_objects.filter(plan=plan).exists()
    flow = ApprovalWorkflow.objects.get(judgment=case)
    flow.complete_node(flow.current_node.pk, "FAILED")
    flow.refresh_from_db()
    assert flow.status == ApprovalWorkflowStatus.REJECTED

    soul.refresh_from_db()
    plan = SentencePlan.all_objects.get(pk=plan.pk)
    assert plan.is_deleted and plan.status == "ACTIVE"  # 系统作废,不是完成
    assert soul.current_state == SoulState.JUDGING
    retrial = Judgment.objects.get(retrial_of=case)
    assert retrial.verdict is None and not retrial.is_final


def test_a_diyu_acquittal_waits_for_its_flow_then_goes_to_rebirth(cn):
    from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus

    soul, case = sp.open_case(cn)
    case.conclude(Verdict.PASSED, "", create_workflow=True)
    soul.refresh_from_db()
    plan = SentencePlan.all_objects.get(soul=soul)
    assert (plan.status, soul.current_state) == ("ACTIVE", SoulState.DISPOSED)

    flow = ApprovalWorkflow.objects.get(judgment=case)
    flow._finish(ApprovalWorkflowStatus.COMPLETED, timezone.now())
    flow.save()
    soul.refresh_from_db()
    plan.refresh_from_db()
    assert (plan.status, soul.current_state) == ("COMPLETED", SoulState.REINCARNATING)


def test_a_finished_flow_is_not_finished_again(cn):
    """审计 2026-11-20 §4 #9:`_finish` 被跨 app 调用(申诉作废、联审、段),自己不看流程是否已终态:第二次调用
    改写状态、结束时间、结束原因,再跑一遍钩子(驳回 → 撤回结案、重开一案)。现在已终态就什么都不做。"""
    from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus

    soul, case = sp.open_case(cn)
    case.conclude(Verdict.PASSED, "", create_workflow=True)
    flow = ApprovalWorkflow.objects.get(judgment=case)
    first = timezone.now()
    flow._finish(ApprovalWorkflowStatus.COMPLETED, first)
    flow.save()
    flow._finish(ApprovalWorkflowStatus.REJECTED, first + datetime.timedelta(hours=1), end_reason="AGAIN")
    flow.save()
    flow.refresh_from_db()
    assert (flow.status, flow.completed_at, flow.end_reason) == (ApprovalWorkflowStatus.COMPLETED, first, "")
    assert not Judgment.all_objects.filter(retrial_of_id=case.pk).exists()


def test_a_diyu_acquittal_with_a_merged_cross_judgment_gets_its_foreign_stops(cn):
    """F-DISP-02(2026-11-12):判无罪的计划没有站,联审以 PASS 结束时 `append_cross_stops` 对空列表取 `max()`,
    ValueError 被包成 CrossConclusionRefusedError,流程终审永远批不过。外地站应从 2 起。"""
    from apps.dispatch.models import CrossTenantJudgment, ParticipantRole
    from apps.dispatch.services import CrossTenantJudgmentService
    from tests.test_workflow_segments import _template

    eg = sp.tenant("EG_DUAT")
    _template(cn, "CHINESE")
    _template(eg, "EGYPTIAN")
    soul, case = sp.open_case(cn)
    cj = CrossTenantJudgmentService.create("联审", "d", cn)
    cj.judgment = case
    cj.save(update_fields=["judgment"])
    seat = CrossTenantJudgmentService.add_participant(cj, eg, None, ParticipantRole.CO_JUDGE, node_order=2)
    CrossTenantJudgmentService.submit_sentence(seat, sp.stop_realm(eg), 5, "", None)
    CrossTenantJudgmentService.activate(cj)
    case.conclude(Verdict.PASSED, "", create_workflow=True)
    plan = SentencePlan.all_objects.get(soul=soul)
    assert not SentenceNode.all_objects.filter(plan=plan).exists()

    CrossTenantJudgmentService.conclude(CrossTenantJudgment.all_objects.get(pk=cj.pk), "PASS", None, by_workflow=True)
    stops = list(SentenceNode.all_objects.filter(plan=plan).order_by("order").values_list("order", "tenant_code", "is_home"))
    assert stops == [(2, "EG_DUAT", False)]


def test_a_european_acquittal_is_still_placed(eu_tenant):
    soul, case = sp.open_case(eu_tenant)
    case.conclude(Verdict.PASSED, "")
    assert Disposition.all_objects.filter(judgment=case).exists()


# ── 3. 再审统一为重开一案 ────────────────────────────────────────────────


@pytest.mark.parametrize("home, verdict", [
    ("CN_DIYU", "RETRY"), ("CN_DIYU", "PURGATORY"), ("GR_HADES", "RETRY"),
    ("EU_HEAVEN_HELL", "RETRY"),
])
def test_an_undecided_original_verdict_opens_a_retrial_and_places_nothing(home, verdict):
    soul, case = sp.open_case(sp.tenant(home))
    case.conclude(verdict, "")
    soul.refresh_from_db()
    assert soul.current_state == SoulState.JUDGING
    assert not Disposition.all_objects.filter(soul=soul).exists()
    assert not SentencePlan.all_objects.filter(soul=soul).exists()
    retrial = Judgment.objects.get(retrial_of=case)
    assert retrial.verdict is None
    assert SoulEvent.objects.get(soul=soul, event_type="JUDGMENT_INITIATED",
                                 payload__retrial_of=str(case.pk)).payload["reason"] == verdict


def test_a_european_purgatory_verdict_is_still_a_destination(eu_tenant):
    soul, case = sp.open_case(eu_tenant)
    case.conclude(Verdict.PURGATORY, "")
    assert Disposition.all_objects.filter(judgment=case).exists()


def test_a_greek_purgatory_verdict_is_a_destination_not_a_retrial():
    """希腊的 PURGATORY 是普通亡灵去阿斯福得草原(2026-11-11 用户定,docs/04 §三),不再重开一案。"""
    soul, case = sp.open_case(sp.tenant("GR_HADES"))
    case.conclude(Verdict.PURGATORY, "")
    assert Disposition.all_objects.filter(judgment=case).exists()
    assert not Judgment.objects.filter(retrial_of=case).exists()


@pytest.mark.parametrize("home, verdict, refused", [
    ("CN_DIYU", "PURGATORY", True), ("GR_HADES", "RETRY", True), ("EG_DUAT", "PURGATORY", True),
    ("GR_HADES", "PURGATORY", False),
    ("EU_HEAVEN_HELL", "PURGATORY", False), ("CN_DIYU", "FAILED", False),
])
def test_reopen_and_appeal_refuse_an_undecided_verdict(home, verdict, refused):
    from apps.sentence_plan.requests import PlanChangeRefusedError, _refuse_undecided

    soul = Soul.objects.create(name="再审", tenant=sp.tenant(home))
    if refused:
        with pytest.raises(PlanChangeRefusedError) as exc:
            _refuse_undecided(soul, verdict)
        assert exc.value.code == "retry_not_a_destination"
    else:
        _refuse_undecided(soul, verdict)


# ── 4. 转世按灵魂所愿 ─────────────────────────────────────────────────────


def _approved(cn, desired):
    from apps.soul_accounts import rebirth
    from apps.soul_accounts.models import RebirthApplication
    from tests.soul_account_support import sentence_served

    account, _client = ready_soul(cn, name="愿转")
    sentence_served(account)
    application = rebirth.submit(account, desired_form=desired)
    RebirthApplication.objects.filter(pk=application.pk).update(status="APPROVED")
    return Soul.objects.get(pk=account.soul_id)


def _reborn(client, soul, **body):
    return client.post("/api/v1/reincarnation/reborn/", {"soul_id": str(soul.pk), **body}, format="json")


def test_the_officer_reborn_defaults_to_the_souls_approved_wish(cn, admin_user):
    soul = _approved(cn, "ANIMAL")
    assert officer_client(admin_user).get(f"/api/v1/souls/{soul.pk}/").data["desired_rebirth_form"] == "ANIMAL"
    response = _reborn(officer_client(admin_user), soul)
    assert response.status_code == 201, response.data
    assert response.data["rebirth_form"] == "ANIMAL"
    payload = SoulEvent.objects.get(soul=soul, event_type="REINCARNATION_COMPLETED").payload
    assert (payload["desired_form"], payload["rebirth_form_reason"]) == ("ANIMAL", "")


def test_another_path_than_the_wish_needs_a_reason_and_is_recorded(cn, admin_user):
    soul = _approved(cn, "ANIMAL")
    client = officer_client(admin_user)
    refused = _reborn(client, soul, rebirth_form="HUMAN")
    assert (refused.status_code, refused.data["code"], refused.data["desired_form"]) == (
        400, "rebirth_form_reason_required", "ANIMAL")
    assert Soul.objects.get(pk=soul.pk).current_state == SoulState.REINCARNATING  # nothing moved

    done = _reborn(client, soul, rebirth_form="HUMAN", rebirth_form_reason="阎罗复核:功德足人道")
    assert done.status_code == 201, done.data
    payload = SoulEvent.objects.get(soul=soul, event_type="REINCARNATION_COMPLETED").payload
    assert (payload["rebirth_form"], payload["desired_form"], payload["rebirth_form_reason"]) == (
        "HUMAN", "ANIMAL", "阎罗复核:功德足人道")


def test_without_an_application_the_merit_balance_suggests_and_another_path_needs_a_reason(cn, admin_user):
    """用户 2027-01-01:默认是系统按功过的建议,改了要写原因;此前没有申请就随官员选,不留原因。"""
    from tests.soul_account_support import sentence_served

    account, _ = ready_soul(cn, name="无申请")
    sentence_served(account)
    soul = Soul.objects.get(pk=account.soul_id)
    client = officer_client(admin_user)
    assert client.get(f"/api/v1/souls/{soul.pk}/").data["suggested_rebirth_form"] == "HUMAN"
    refused = _reborn(client, soul, rebirth_form="ASURA")
    assert (refused.status_code, refused.data["code"], refused.data["suggested_form"]) == (
        400, "rebirth_form_reason_required", "HUMAN")
    assert refused.data["desired_form"] is None  # was the string "None", which the page printed (复查 3 小3)
    response = _reborn(client, soul, rebirth_form="ASURA", rebirth_form_reason="常怀忌慢")
    assert (response.status_code, response.data["rebirth_form"]) == (201, "ASURA")


def test_a_balance_that_suggests_no_path_must_be_given_one(cn, admin_user):
    """-100~-499 没有建议:官员必须选一道,不再默认人道;本来就没有默认,选哪道都不用写原因。"""
    from tests.soul_account_support import sentence_served

    account, _ = ready_soul(cn, name="小过")
    sentence_served(account)
    Soul.objects.filter(pk=account.soul_id).update(merit_score=0, demerit_score=200)
    soul = Soul.objects.get(pk=account.soul_id)
    client = officer_client(admin_user)
    assert client.get(f"/api/v1/souls/{soul.pk}/").data["suggested_rebirth_form"] is None
    refused = _reborn(client, soul)
    assert (refused.status_code, refused.data["code"]) == (400, "rebirth_form_required")
    assert _reborn(client, soul, rebirth_form="ANIMAL").status_code == 201


# ── 6. 出生日 = 转世那天 ────────────────────────────────────────────────


def test_rebirth_is_born_today_and_the_continent_lifespan_counts_from_today(cn):
    soul = Soul.objects.create(name="旧生", tenant=cn, birth_year=1900, birth_month=3, birth_day=4,
                               current_state=SoulState.REINCARNATING)
    ReincarnationService.complete_rebirth(soul=soul, new_identity="新生", rebirth_form="HUMAN",
                                          rebirth_continent="NANZHAN")
    soul.refresh_from_db()
    today = hall_today(cn)
    assert (soul.birth_year, soul.birth_month, soul.birth_day) == (today.year, today.month, today.day)
    assert soul.fated_death_year == today.year + 100  # 南瞻部洲人寿百岁(docs/07 §人道)


# ── 5. 回填 ────────────────────────────────────────────────────────────────


def test_the_backfill_reopens_rebirth_for_souls_parked_in_diyu_heaven(cn):
    import importlib

    from django.apps import apps as registry
    from django.db import connection

    from apps.realms.models import Realm

    heaven = Realm.all_objects.create(realm_code="DY_01_HEAVEN", civilization="CHINESE", name_local="天",
                                      realm_type="BLISS", is_eternal=True, tenant=cn)
    hell = Realm.all_objects.create(realm_code="DY_COURT_02_CHUJIANG", civilization="CHINESE", name_local="殿",
                                    realm_type="HELL", tenant=cn)

    def parked(name, realm):
        soul = Soul.objects.create(name=name, tenant=cn)
        Soul.all_objects.filter(pk=soul.pk).update(current_state=SoulState.SETTLED)
        d = Disposition.objects.create(soul=soul, tenant=cn, destination_realm=realm, is_eternal=True,
                                       is_executed=True, executed_at=timezone.now())
        p = SentencePlan.all_objects.create(soul=soul, tenant=cn, status="COMPLETED", completed_at=timezone.now())
        SentenceNode.all_objects.create(plan=p, order=1, tenant_code="CN_DIYU", is_home=True, status="ETERNAL",
                                        realm_code=realm.realm_code, is_eternal=True, disposition_id=d.pk)
        return soul, d

    acquitted, d1 = parked("善魂", heaven)
    damned, d2 = parked("永狱", hell)  # 永久的殿,不动
    eu = sp.tenant("EU_HEAVEN_HELL")
    european = Soul.objects.create(name="欧魂", tenant=eu)
    Soul.all_objects.filter(pk=european.pk).update(current_state=SoulState.SETTLED)
    planted = Disposition.objects.create(soul=european, tenant=eu, is_eternal=True,
                                         is_executed=True, executed_at=timezone.now())
    # A realm of another civilization's hall: save() refuses it (apps.core.sharding), so it is planted.
    Disposition.all_objects.filter(pk=planted.pk).update(destination_realm=heaven)

    migration = importlib.import_module("apps.souls.migrations.0051_backfill_diyu_acquitted_to_rebirth")

    class Editor:
        pass

    editor = Editor()
    editor.connection = connection
    migration.backfill(registry, editor)

    states = dict(Soul.all_objects.filter(pk__in=[acquitted.pk, damned.pk, european.pk])
                  .values_list("pk", "current_state"))
    assert states == {acquitted.pk: "REINCARNATING", damned.pk: "SETTLED", european.pk: "SETTLED"}
    assert Disposition.all_objects.get(pk=d1.pk).is_eternal is False
    assert Disposition.all_objects.get(pk=d2.pk).is_eternal is True
    node = SentenceNode.all_objects.get(disposition_id=d1.pk)
    assert (node.status, node.is_eternal) == ("COMPLETED", False)
    assert_may_be_reborn(Soul.objects.get(pk=acquitted.pk))  # 不再被当成永久刑期
    assert not SoulEvent.objects.filter(soul=acquitted, event_type="STATE_CHANGED").exists()  # 迁移不写事件


# ── 7. 没写刑期的按界域默认刑期(用户 2026-10-29,`disposition.default_terms`)──────────


def test_an_unwritten_term_takes_the_realms_default_and_a_written_one_wins(cn):
    from apps.disposition.default_terms import DEFAULT_TERM_YEARS

    sp.realm("DY_COURT_02_CHUJIANG", "CHINESE")
    _soul, case = sp.open_case(cn)
    case.conclude(Verdict.FAILED, "")  # 严重度 0 → 第二殿
    auto = Disposition.all_objects.get(judgment=case)
    assert auto.sentence_years == DEFAULT_TERM_YEARS["DY_COURT_02_CHUJIANG"] == 10
    assert SentenceNode.all_objects.get(disposition_id=auto.pk).sentence_years == 10

    _other, case2 = sp.open_case(cn, name="定了刑期")
    case2.conclude(Verdict.FAILED, "", term_years=3)
    assert Disposition.all_objects.get(judgment=case2).sentence_years == 3


def test_an_eternal_realm_and_a_realm_outside_the_table_get_no_default():
    from apps.disposition.default_terms import default_term_years

    assert default_term_years("DY_COURT_09_PINGDENG", is_eternal=True) is None
    assert default_term_years("EU_HELL_9TH") is None
    assert default_term_years("EG_AARU") is None
    assert default_term_years("GR_TARTARUS") == 1000


def test_the_desk_and_the_list_say_what_the_default_is(cn, admin_user):
    from apps.realms.models import Realm

    # 发落选单只列本案租户的界域(`destination._tenant_realms`):夹具建的 realm 没有租户,挂到本殿。
    Realm.all_objects.filter(pk=sp.realm("DY_COURT_02_CHUJIANG", "CHINESE").pk).update(tenant=cn)
    _soul, case = sp.open_case(cn)
    client = officer_client(admin_user)
    desk = client.get(f"/api/v1/judgment/{case.pk}/destinations/", {"candidate_verdict": "FAILED"}).data
    assert desk["default_term_years"] == 10
    case.conclude(Verdict.FAILED, "")
    d = Disposition.all_objects.get(judgment=case)
    row = client.get(f"/api/v1/disposition/{d.pk}/").data
    assert (row["sentence_years"], row["default_term_years"]) == (10, 10)


def test_the_default_term_backfill_touches_only_unexecuted_unwritten_rows(cn):
    import importlib

    from django.apps import apps as registry
    from django.db import connection

    hall = sp.realm("DY_COURT_03_SONGDI", "CHINESE")
    soul = Soul.objects.create(name="回填", tenant=cn)
    pending = Disposition.objects.create(soul=soul, tenant=cn, destination_realm=hall)
    written = Disposition.objects.create(soul=soul, tenant=cn, destination_realm=hall, sentence_years=5)
    executed = Disposition.objects.create(soul=soul, tenant=cn, destination_realm=hall, is_executed=True,
                                          executed_at=timezone.now())
    plan = SentencePlan.all_objects.create(soul=soul, tenant=cn, status="ACTIVE")
    node = SentenceNode.all_objects.create(plan=plan, order=1, tenant_code="CN_DIYU", is_home=True,
                                           status="ACTIVE", realm_code=hall.realm_code, disposition_id=pending.pk)

    migration = importlib.import_module("apps.disposition.migrations.0017_backfill_default_terms")

    class Editor:
        pass

    editor = Editor()
    editor.connection = connection
    migration.backfill(registry, editor)

    years = dict(Disposition.all_objects.filter(soul=soul).values_list("pk", "sentence_years"))
    assert years == {pending.pk: 20, written.pk: 5, executed.pk: None}
    node.refresh_from_db()
    assert node.sentence_years == 20


def test_a_hand_made_disposition_does_not_bypass_a_plan_in_progress(cn):
    """F-DISP-03(2026-11-12):手建的处置(无节点)此前在计划进行中照样执行,把灵魂推成 REINCARNATING / SETTLED,
    计划与站仍 ACTIVE,此后完成不了也撤不了。现在执行被拒,什么都不写;接口答 409 `plan_in_progress`。"""
    soul, plan, disposition = _termed(cn)
    assert disposition.is_executed is False and plan.status == "ACTIVE"
    stray = Disposition.objects.create(soul=Soul.all_objects.get(pk=soul.pk), tenant=cn)

    assert DispositionService.execute(stray) is False
    stray.refresh_from_db()
    assert not stray.is_executed
    assert Soul.all_objects.get(pk=soul.pk).current_state == SoulState.DISPOSED

    refused = officer_client(_moderator(cn)).post(f"/api/v1/disposition/{stray.pk}/execute/", {}, format="json")
    assert refused.status_code == 409 and refused.data["code"] == "plan_in_progress", refused.data


def test_a_plan_stops_term_is_not_patched_on_the_disposition(cn):
    """F-DISP-04(2026-11-12):挂在计划节点上的处置,PATCH 改刑期 / 永久 / 去处此前只改这一行 —— 改空刑期让站
    永远 ACTIVE,改成永久绕过「永久必须最后」。现在 400 `on_sentence_plan`;不碰这些列的编辑照旧。"""
    soul, plan, disposition = _termed(cn)
    client = officer_client(_moderator(cn))
    url = f"/api/v1/disposition/{disposition.pk}/"
    for body in ({"sentence_years": None}, {"is_eternal": True}, {"sentence_years": 9}):
        refused = client.patch(url, body, format="json")
        assert refused.status_code == 400, (body, refused.data)
        assert [(e.get("field"), e["code"]) for e in refused.data["errors"]] == [(next(iter(body)), "on_sentence_plan")]
    row = Disposition.all_objects.get(pk=disposition.pk)
    assert (row.sentence_years, row.is_eternal) == (3, False)
    assert client.patch(url, {"sentence_years": 3, "notes": "核对过"}, format="json").status_code == 200

