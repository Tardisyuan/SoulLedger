"""申诉(apps/judgment/appeals.py,用户 2026-10-24 决定):30 天、两次、另一位官员复核、维持 / 改判、
改判时未执行的部分改按新裁决、已执行的记补偿、租户隔离。"""
from datetime import timedelta

import pytest
from django.utils import timezone

from apps.core.problems import field_errors
from apps.dispatch.models import DispatchRecord
from apps.dispatch.services import DispatchService
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.events.models import SoulEvent
from apps.judgment.models import Judgment, JudgmentAppeal, Verdict
from apps.judgment.services import JudgmentConclusionService
from apps.notifications.models import UserNotification
from apps.sentence_plan.models import SentenceNode, SentencePlan
from apps.soul_accounts import services as svc
from apps.soul_accounts.models import AccountOrigin
from apps.souls.models import SoulState
from apps.souls.record_models import RecordCategory, SoulRecord
from tests import sentence_plan_support as sp
from tests.soul_account_support import officer_client, ready_soul, soul_client

pytestmark = pytest.mark.django_db

MINE = "/api/v1/me/judgment-appeals/"
HALL = "/api/v1/judgment/appeals/"


def _realm_for(soul, verdict):
    return sp.realm(DispositionService._route_to_realm(soul, verdict, "STANDARD"), "CHINESE")


@pytest.fixture
def case(cn_tenant):
    """一个灵魂(带 /me 客户端)、一件由 `decider` 结案 FAILED 的原审判,原审流程已走完(2026-10-29 起流程没走完
    不能申诉,审查 B)。两个裁决的 realm 都种好。"""
    made = make_case(cn_tenant)
    sp.walk_flow(made["judgment"])
    made["judgment"].refresh_from_db()
    return made


def make_case(cn_tenant):
    """Same as `case`, its origin flow still running."""
    account, client = ready_soul(cn_tenant)
    soul = account.soul
    for verdict in (Verdict.FAILED, Verdict.PASSED):
        _realm_for(soul, verdict)
    decider = sp.officer("decider", "JUDGE", cn_tenant)
    judgment = Judgment.objects.create(soul=soul, civilization=soul.civilization, court="第一殿", tenant=cn_tenant)
    JudgmentConclusionService.conclude_judgment(judgment, Verdict.FAILED, "原判", by=decider)
    judgment.refresh_from_db()
    return {"account": account, "client": client, "soul": soul, "judgment": judgment, "decider": decider,
            "reviewer": sp.officer("reviewer", "JUDGE", cn_tenant)}


def _file(case, **body):
    return case["client"].post(MINE, {"judgment": str(case["judgment"].pk), "reason": "冤", **body}, format="json")


def _claim_and_decide(case, outcome, verdict=None, who="reviewer"):
    client = officer_client(case[who])
    appeal_id = case["client"].get(MINE).data["results"][0]["id"]
    assert client.post(f"{HALL}{appeal_id}/claim/").status_code == 200
    body = {"outcome": outcome, "note": "复核意见", **({"verdict": verdict} if verdict else {})}
    return client.post(f"{HALL}{appeal_id}/decide/", body, format="json")


# ── 提出:30 天、两次、只对自己已结案的原审判 ─────────────────────────────


def test_a_soul_files_an_appeal_on_its_concluded_judgment(case):
    response = _file(case, evidence="新证人")
    assert response.status_code == 201, response.data
    assert response.data["round"] == 1 and response.data["status"] == "PENDING"
    assert response.data["original_verdict"] == "FAILED" and response.data["evidence"] == "新证人"
    assert "reviewer" not in response.data
    assert SoulEvent.objects.filter(soul=case["soul"], event_type="JUDGMENT_APPEAL_FILED").count() == 1
    listing = case["client"].get(MINE).data
    assert listing["judgments"][0]["can_appeal"] is False
    assert listing["judgments"][0]["refusal_code"] == "appeal_open"


def test_the_window_closes_thirty_days_after_the_conclusion(case):
    judgment = case["judgment"]
    Judgment.all_objects.filter(pk=judgment.pk).update(concluded_at=timezone.now() - timedelta(days=31))
    response = _file(case)
    assert response.status_code == 409 and response.data["code"] == "appeal_window_closed"
    Judgment.all_objects.filter(pk=judgment.pk).update(concluded_at=timezone.now() - timedelta(days=29))
    assert _file(case).status_code == 201


def test_the_window_opens_when_the_password_is_handed_over(case):
    """4-D1: a soul with no password cannot read the verdict, so its thirty days start when it gets one."""
    from apps.judgment.appeals import deadline
    from apps.soul_accounts.models import InitialCredential, SoulAccount

    judgment = case["judgment"]
    Judgment.all_objects.filter(pk=judgment.pk).update(concluded_at=timezone.now() - timedelta(days=60))
    judgment.refresh_from_db()
    assert deadline(judgment) == judgment.concluded_at + timedelta(days=30)  # it set its own password: it had one
    SoulAccount.objects.filter(pk=case["account"].pk).update(must_change_password=True)
    assert deadline(judgment) > timezone.now() + timedelta(days=29)  # still waiting: the days do not run
    handed = timezone.now() - timedelta(days=31)
    assert InitialCredential.objects.filter(account=case["account"]).update(delivered_at=handed)
    assert deadline(judgment) == handed + timedelta(days=30)
    InitialCredential.objects.filter(account=case["account"]).update(delivered_at=judgment.concluded_at - timedelta(1))
    assert deadline(judgment) == judgment.concluded_at + timedelta(days=30)  # had it before the verdict: unmoved


def test_withdrawing_does_not_move_the_window(case):
    """Walk 2026-12-30: a withdrawn appeal pushed the deadline out by the days it had been open."""
    from apps.judgment.appeals import deadline

    before = deadline(case["judgment"])
    filed = _file(case)
    assert case["client"].post(f"{MINE}{filed.data['id']}/withdraw/").status_code == 200
    assert deadline(Judgment.all_objects.get(pk=case["judgment"].pk)) == before


def test_the_second_window_runs_from_the_first_appeals_decision(case):
    """2026-10-24: the second appeal's 30 days start when the first one is decided, not at the conclusion."""
    assert _file(case).status_code == 201
    assert _claim_and_decide(case, "UPHELD").status_code == 200
    judgment = case["judgment"]
    Judgment.all_objects.filter(pk=judgment.pk).update(concluded_at=timezone.now() - timedelta(days=60))
    assert _file(case).status_code == 201


def test_at_most_two_rounds_and_one_withdrawn_after_it_was_claimed_counts(case):
    """User 2027-01-01: withdrawn before any officer claimed it, an appeal does not use a round up."""
    for _ in range(3):
        filed = _file(case)
        assert filed.status_code == 201 and filed.data["round"] == 1, filed.data
        assert case["client"].post(f"{MINE}{filed.data['id']}/withdraw/").status_code == 200
    assert case["client"].get(MINE).data["judgments"][0]["rounds_used"] == 0
    reviewer = officer_client(case["reviewer"])
    for expected_round in (1, 2):
        filed = _file(case)
        assert filed.status_code == 201 and filed.data["round"] == expected_round
        assert _file(case).data["code"] == "appeal_open"
        assert reviewer.post(f"{HALL}{filed.data['id']}/claim/").status_code == 200
        withdrawn = case["client"].post(f"{MINE}{filed.data['id']}/withdraw/")
        assert withdrawn.status_code == 200 and withdrawn.data["status"] == "WITHDRAWN"
    third = _file(case)
    assert third.status_code == 409 and third.data["code"] == "appeal_rounds_used"
    assert JudgmentAppeal.objects.filter(judgment=case["judgment"], claimed_at__isnull=False).count() == 2


def test_a_previous_lifes_appeal_cannot_be_withdrawn(case):
    """RBAC 严查 2026-10-29 L6:`withdraw` 此前只按 soul_id,前世判决上仍开着的申诉也能撤。
    现在与 `appeal_refusal` 同一条:前世只读,403 `past_life_read_only`。"""
    filed = _file(case)
    assert filed.status_code == 201
    account = case["account"]
    type(account).objects.filter(pk=account.pk).update(cycle=case["judgment"].cycle + 1)

    refused = case["client"].post(f"{MINE}{filed.data['id']}/withdraw/")
    assert refused.status_code == 403 and refused.data["code"] == "past_life_read_only", refused.data
    assert JudgmentAppeal.objects.get(pk=filed.data["id"]).status == "PENDING"

    type(account).objects.filter(pk=account.pk).update(cycle=case["judgment"].cycle)
    assert case["client"].post(f"{MINE}{filed.data['id']}/withdraw/").status_code == 200


def test_an_open_judgment_or_another_souls_judgment_is_refused(case, cn_tenant):
    other_account, other_client = ready_soul(cn_tenant, name="旁人")
    response = other_client.post(MINE, {"judgment": str(case["judgment"].pk), "reason": "x"}, format="json")
    assert response.status_code == 404 and response.data["code"] == "not_found"
    _, open_case = sp.open_case(cn_tenant)
    open_case.soul = other_account.soul
    open_case.save()
    response = other_client.post(MINE, {"judgment": str(open_case.pk), "reason": "x"}, format="json")
    assert response.status_code == 409 and response.data["code"] == "not_concluded"
    assert not JudgmentAppeal.objects.exists()


@pytest.mark.parametrize(("fields", "code"), [
    ({"civilization": "GREEK"}, "no_appeal_above_minos"),
    ({"civilization": "EGYPTIAN"}, "no_appeal_in_two_truths"),
    ({"verdict": "PASSED"}, "passed_not_appealable"),
])
def test_a_judgment_that_cannot_be_appealed(case, fields, code):
    # Minos's judgment is final (docs/02 希腊 §5.2; user 2026-10-27), so is the scale's, and a PASSED case has
    # nothing lighter to ask for (both user 2027-01-01): no appeal entry, and filing is refused.
    Judgment.objects.filter(pk=case["judgment"].pk).update(**fields)
    row = case["client"].get(MINE).data["judgments"][0]
    assert (row["can_appeal"], row["refusal_code"]) == (False, code)
    response = _file(case)
    assert response.status_code == 409 and response.data["code"] == code
    assert not JudgmentAppeal.objects.exists()


# ── 复核:另一位官员 ──────────────────────────────────────────────────────


def test_the_officer_who_decided_cannot_review_and_only_the_reviewer_decides(case, cn_tenant):
    appeal_id = _file(case).data["id"]
    refused = officer_client(case["decider"]).post(f"{HALL}{appeal_id}/claim/")
    assert refused.status_code == 403 and refused.data["code"] == "original_judge"
    third = sp.officer("third", "JUDGE", cn_tenant)
    early = officer_client(third).post(f"{HALL}{appeal_id}/decide/", {"outcome": "UPHELD", "note": "x"},
                                       format="json")
    assert early.status_code == 403 and early.data["code"] == "not_reviewer"
    claimed = officer_client(case["reviewer"]).post(f"{HALL}{appeal_id}/claim/")
    assert claimed.status_code == 200 and claimed.data["status"] == "IN_REVIEW"
    taken = officer_client(third).post(f"{HALL}{appeal_id}/claim/")
    assert taken.status_code == 409 and taken.data["code"] == "already_claimed"


def test_a_claimed_appeal_can_be_put_back_by_its_reviewer_or_the_hall_lead(case, cn_tenant):
    """流程走查 2026-11-12 F-JUDG-06:认领后没有放回的接口,误认领或复核人长期不在,申诉就停在 IN_REVIEW,
    只有整人交接才动得了。"""
    appeal_id = _file(case).data["id"]
    third = sp.officer("third_rel", "JUDGE", cn_tenant)
    assert officer_client(case["reviewer"]).post(f"{HALL}{appeal_id}/claim/").status_code == 200

    stranger = officer_client(third).post(f"{HALL}{appeal_id}/release/")
    assert stranger.status_code == 403 and stranger.data["code"] == "not_reviewer", stranger.data
    released = officer_client(case["reviewer"]).post(f"{HALL}{appeal_id}/release/")
    assert released.status_code == 200 and released.data["status"] == "PENDING", released.data
    assert JudgmentAppeal.all_objects.get(pk=appeal_id).reviewer_id is None
    assert officer_client(third).post(f"{HALL}{appeal_id}/release/").data["code"] == "not_claimed"

    # Someone else takes it, and the hall lead (judgment.assign) can put it back too.
    assert officer_client(third).post(f"{HALL}{appeal_id}/claim/").status_code == 200
    lead = sp.officer("lead_rel", "ADMIN", cn_tenant)
    assert officer_client(lead).post(f"{HALL}{appeal_id}/release/").status_code == 200
    assert JudgmentAppeal.all_objects.get(pk=appeal_id).status == "PENDING"


def test_the_claimant_of_the_original_case_is_also_excluded(case, cn_tenant):
    claimant = sp.officer("claimant", "JUDGE", cn_tenant)
    Judgment.all_objects.filter(pk=case["judgment"].pk).update(claimed_by=claimant)
    appeal_id = _file(case).data["id"]
    refused = officer_client(claimant).post(f"{HALL}{appeal_id}/claim/")
    assert refused.status_code == 403 and refused.data["code"] == "original_judge"


def test_uphold_leaves_the_verdict_and_tells_the_soul(case):
    _file(case)
    response = _claim_and_decide(case, "UPHELD")
    assert response.status_code == 200, response.data
    assert response.data["status"] == "UPHELD" and response.data["new_verdict"] is None
    case["judgment"].refresh_from_db()
    assert case["judgment"].verdict == "FAILED"
    decided = SoulEvent.objects.get(soul=case["soul"], event_type="JUDGMENT_APPEAL_DECIDED")
    assert decided.payload["status"] == "UPHELD" and "reason" not in decided.payload
    from apps.soul_push.services import rule_for
    assert rule_for("JUDGMENT_APPEAL_DECIDED", decided.payload, None)[1] == "appeal_upheld"


# ── 改判 ────────────────────────────────────────────────────────────────


def test_amend_to_a_diyu_acquittal_withdraws_the_unexecuted_stop_and_compensates_nothing(case):
    """改判成地府无罪(用户 2026-10-29,`acquitted_to_rebirth`):不发落、不建刑期站 —— 未执行的原属站撤下
    (节点 REMOVED、处置由系统作废),计划随之完成,灵魂候转世。此前就地改道到 PASSED 的 realm。"""
    judgment, soul = case["judgment"], case["soul"]
    sp.walk_flow(judgment)  # 原审的审批流程走完(2026-10-29),计划才能完成
    disposition = Disposition.all_objects.get(judgment=judgment)
    assert not disposition.is_executed
    _file(case)
    response = _claim_and_decide(case, "AMENDED", "PASSED")
    assert response.status_code == 200, response.data
    assert response.data["status"] == "AMENDED" and response.data["compensations"] == []
    judgment.refresh_from_db()
    assert judgment.verdict == "PASSED"
    disposition = Disposition.all_objects.get(pk=disposition.pk)
    assert disposition.is_deleted and disposition.delete_reason.endswith(f"appeal_acquitted:{judgment.pk}")
    home = SentenceNode.all_objects.get(plan__origin_judgment_id=judgment.pk, order=1)
    assert home.status == "REMOVED"
    assert SentencePlan.all_objects.get(pk=home.plan_id).status == "COMPLETED"
    soul.refresh_from_db()
    assert soul.current_state == SoulState.REINCARNATING
    assert not SoulRecord.objects.filter(soul=soul, category=RecordCategory.COMPENSATION).exists()
    assert JudgmentAppeal.objects.get().original_verdict == "FAILED"


def test_amend_compensates_an_executed_stop_and_replaces_the_pending_ones(cn_tenant):
    """原属已执行(→ 补偿)、外地站调拨被拒退回 PENDING(→ 减项)。新裁决是地府无罪(2026-10-29,
    `acquitted_to_rebirth`):不追加原属站,计划完成,灵魂候转世。"""
    away = sp.tenant("EG_DUAT")
    soul, plan = sp.planned(cn_tenant, [(away, sp.stop_realm(away), 5)], verdict=Verdict.FAILED)
    sp.serve(soul, plan, 1)
    record = DispatchRecord.all_objects.get(pk=sp.node(plan, 2).dispatch_record_id)
    DispatchService.reject(record, sp.officer("eg", "ADMIN", away), "不收")
    assert sp.node(plan, 2).status == "PENDING"
    account, _ = svc.provision_account(soul, AccountOrigin.OFFICER)
    account.must_change_password = False
    account.save()
    client = soul_client(account)
    judgment = Judgment.all_objects.get(pk=plan.origin_judgment_id)
    filed = client.post(MINE, {"judgment": str(judgment.pk), "reason": "冤"}, format="json")
    assert filed.status_code == 201, filed.data
    reviewer = officer_client(sp.officer("reviewer", "JUDGE", cn_tenant))
    assert reviewer.post(f"{HALL}{filed.data['id']}/claim/").status_code == 200
    # A not-yet-started foreign stop: the reviewing judge must say whether it stays (2026-10-24).
    asked = reviewer.post(f"{HALL}{filed.data['id']}/decide/",
                          {"outcome": "AMENDED", "verdict": "PASSED", "note": "改"}, format="json")
    assert asked.status_code == 400 and asked.data["code"] == "foreign_stops_choice_required", asked.data
    response = reviewer.post(f"{HALL}{filed.data['id']}/decide/",
                             {"outcome": "AMENDED", "verdict": "PASSED", "note": "改", "keep_foreign_stops": False},
                             format="json")
    assert response.status_code == 200, response.data
    assert len(response.data["compensations"]) == 1
    assert response.data["compensations"][0]["order"] == 1 and response.data["deadline"]
    closed = reviewer.get(HALL, {"status__in": "UPHELD,AMENDED"}).data
    assert [a["id"] for a in closed["results"]] == [filed.data["id"]]
    assert reviewer.get(HALL, {"status__in": "PENDING,WITHDRAWN"}).data["count"] == 0
    compensation = SoulRecord.objects.get(soul=soul, category=RecordCategory.COMPENSATION)
    assert compensation.record_type == "MERIT"
    assert compensation.evidence_json["appeal_id"] == filed.data["id"]
    nodes = list(SentenceNode.all_objects.filter(plan=plan).order_by("create_time"))
    assert [(n.order, n.tenant_code, n.status) for n in nodes] == [
        (1, "CN_DIYU", "COMPLETED"),   # 已执行的不动
        (2, "EG_DUAT", "REMOVED"),     # 按原判排的未执行站;不再占序号
    ]                                  # 地府无罪:不加刑期站
    assert SentencePlan.all_objects.get(pk=plan.pk).status == "COMPLETED"
    soul.refresh_from_db()
    assert soul.current_state == SoulState.REINCARNATING


def _in_transit(cn_tenant):
    away = sp.tenant("EG_DUAT")
    soul, plan = sp.planned(cn_tenant, [(away, sp.stop_realm(away), 5)], verdict=Verdict.FAILED)
    _realm_for(soul, Verdict.PASSED)
    sp.serve(soul, plan, 1)
    assert sp.node(plan, 2).status == "DISPATCHING"
    judgment = Judgment.all_objects.get(pk=plan.origin_judgment_id)
    reviewer = sp.officer("reviewer", "JUDGE", cn_tenant)
    appeal = JudgmentAppeal.objects.create(judgment=judgment, soul=soul, tenant=cn_tenant, round=1, reason="x",
                                           original_verdict="FAILED", status="IN_REVIEW", reviewer=reviewer)
    return soul, plan, judgment, appeal, officer_client(reviewer)


def test_amend_with_a_foreign_stop_in_transit_asks_whether_it_stays_and_writes_nothing(cn_tenant):
    """F-DISP-14(用户 2026-11-12):在途 / 已到未执行的外地站也按 `keep_foreign_stops` 走,不再答 409 `plan_in_transit`。"""
    soul, plan, judgment, appeal, reviewer = _in_transit(cn_tenant)
    response = reviewer.post(f"{HALL}{appeal.pk}/decide/",
                             {"outcome": "AMENDED", "verdict": "PASSED", "note": "改"}, format="json")
    assert response.status_code == 400 and response.data["code"] == "foreign_stops_choice_required", response.data
    assert response.data["foreign_orders"] == [2]
    judgment.refresh_from_db()
    appeal.refresh_from_db()
    assert judgment.verdict == "FAILED" and appeal.status == "IN_REVIEW"
    assert sp.node(plan, 2).status == "DISPATCHING"


def test_amend_without_keeping_foreign_stops_withdraws_the_one_in_transit(cn_tenant):
    soul, plan, judgment, appeal, reviewer = _in_transit(cn_tenant)
    record_id = sp.node(plan, 2).dispatch_record_id
    response = reviewer.post(f"{HALL}{appeal.pk}/decide/", {"outcome": "AMENDED", "verdict": "PASSED", "note": "改",
                                                            "keep_foreign_stops": False}, format="json")
    assert response.status_code == 200, response.data
    assert SentenceNode.all_objects.get(plan=plan, order=2).status == "REMOVED"
    assert DispatchRecord.all_objects.get(pk=record_id).status == "CANCELLED"
    assert SentencePlan.all_objects.get(pk=plan.pk).status == "COMPLETED"
    soul.refresh_from_db()
    assert soul.current_state == SoulState.REINCARNATING


def test_amend_keeping_foreign_stops_lets_the_one_in_transit_go_on(cn_tenant):
    soul, plan, judgment, appeal, reviewer = _in_transit(cn_tenant)
    response = reviewer.post(f"{HALL}{appeal.pk}/decide/", {"outcome": "AMENDED", "verdict": "PASSED", "note": "改",
                                                            "keep_foreign_stops": True}, format="json")
    assert response.status_code == 200, response.data
    assert sp.node(plan, 2).status == "DISPATCHING"
    assert SentencePlan.all_objects.get(pk=plan.pk).status == "ACTIVE"


def _home_and_a_pending_foreign_stop(cn_tenant):
    away = sp.tenant("EG_DUAT")
    soul, plan = sp.planned(cn_tenant, [(away, sp.stop_realm(away), 5)], verdict=Verdict.FAILED)
    return soul, plan, Judgment.all_objects.get(pk=plan.origin_judgment_id), away


def test_amend_in_place_to_an_eternal_sentence_before_a_kept_foreign_stop_is_refused(cn_tenant, monkeypatch):
    """F-DISP-05(2026-11-12):申诉改判此前不问 Q5,原属站就地改成永久而保留外地站,永久刑之后仍被调往外地。"""
    from django.db import transaction

    from apps.sentence_plan import requests as plan_requests
    from apps.souls.models import Soul

    soul, plan, judgment, _ = _home_and_a_pending_foreign_stop(cn_tenant)
    assert sp.node(plan, 1).status == "ACTIVE" and sp.node(plan, 2).status == "PENDING"
    eternal = sp.realm("CN_DIYU_TEST_ETERNAL", "CHINESE", eternal=True).realm_code
    monkeypatch.setattr(plan_requests, "_route_home_realm", lambda *a, **k: eternal)
    with pytest.raises(plan_requests.PlanChangeRefusedError) as refused, transaction.atomic():
        locked = Soul.lock(soul.pk)
        plan_requests.amend_for_appeal(locked, judgment, "FAILED", keep_foreign=True)
    assert refused.value.code == "eternal_not_last"


def test_amend_after_the_home_stop_puts_the_new_home_stop_before_the_kept_foreign_one(cn_tenant):
    """F-DISP-05:与重开审判结案同一个锚点 —— 已开始的站之后、保留的外地站之前。此前排在外地站之后。"""
    from django.db import transaction

    from apps.sentence_plan import requests as plan_requests
    from apps.souls.models import Soul

    soul, plan, judgment, away = _home_and_a_pending_foreign_stop(cn_tenant)
    sp.serve(soul, plan, 1)
    DispatchService.reject(DispatchRecord.all_objects.get(pk=sp.node(plan, 2).dispatch_record_id),
                           sp.officer("eg", "ADMIN", away), "不收")
    assert sp.node(plan, 2).status == "PENDING"
    with transaction.atomic():
        locked = Soul.lock(soul.pk)
        plan_requests.amend_for_appeal(locked, judgment, "FAILED", keep_foreign=True)
    live = [(n.order, n.tenant_code, n.is_home) for n in SentenceNode.all_objects.filter(plan=plan).order_by("order")]
    assert live == [(1, "CN_DIYU", True), (2, "CN_DIYU", True), (3, "EG_DUAT", False)]


def test_amend_after_the_plan_finished_only_compensates(case):
    judgment, soul = case["judgment"], case["soul"]
    sp.walk_flow(judgment)  # 原审的处置等审批流程走完才执行(2026-10-29)
    disposition = Disposition.all_objects.get(judgment=judgment)
    DispositionService.execute(disposition)
    # 执行 = 开始服刑(2026-10-29);服满(与每日检查、「期满释放」同一个写入)计划才走完。
    from apps.disposition.expiry import expire_one, serving
    disposition = Disposition.all_objects.get(pk=disposition.pk)
    if serving(disposition):
        expire_one(disposition, timezone.now())
    plan = SentencePlan.all_objects.get(origin_judgment_id=judgment.pk)
    assert plan.status == "COMPLETED"
    soul.refresh_from_db()
    state = soul.current_state
    _file(case)
    response = _claim_and_decide(case, "AMENDED", "PASSED")
    assert response.status_code == 200, response.data
    assert SoulRecord.objects.filter(soul=soul, category=RecordCategory.COMPENSATION).count() == 1
    assert SentenceNode.all_objects.filter(plan=plan).count() == 1
    soul.refresh_from_db()
    assert soul.current_state == state != SoulState.DISPOSED


def test_an_officer_cannot_write_a_compensation_record_by_hand(case, admin_user):
    response = officer_client(admin_user).post(
        f"/api/v1/souls/{case['soul'].pk}/add_record/",
        {"record_type": "MERIT", "category": "COMPENSATION", "description": "x", "weight": 5}, format="json")
    assert response.status_code == 400 and "category" in field_errors(response)


# ── 租户隔离 ─────────────────────────────────────────────────────────────


def test_another_hall_neither_sees_nor_claims_the_appeal(case, eu_tenant):
    appeal_id = _file(case).data["id"]
    eu_judge = officer_client(sp.officer("eu_judge", "JUDGE", eu_tenant))
    assert eu_judge.get(HALL).data["count"] == 0
    assert eu_judge.post(f"{HALL}{appeal_id}/claim/").status_code == 404
    hall = officer_client(case["reviewer"]).get(HALL, {"status": "PENDING"}).data
    assert [row["id"] for row in hall["results"]] == [appeal_id]


# ── 通知(走查 2026-12-31 报告 4 小 7)──────────────────────────────────────


def _appeal_notices(kind):
    return list(UserNotification.objects.filter(notification_type="APPEAL_REQUIRED", params__kind=kind)
                .values_list("user__username", flat=True))


def test_a_new_appeal_is_told_to_the_officers_who_may_claim_it(case, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        assert _file(case).status_code == 201
    told = _appeal_notices("appeal_filed")
    assert case["reviewer"].username in told and case["decider"].username not in told


def test_refiling_a_withdrawn_appeal_does_not_tell_the_hall_again(case, django_capture_on_commit_callbacks):
    """复查 2 新6:没人认领时提交、撤回、再提交,全殿只收一条;过了一天再提交照常通知。"""
    with django_capture_on_commit_callbacks(execute=True):
        for _ in range(2):
            filed = _file(case)
            assert filed.status_code == 201, filed.data
            assert case["client"].post(f"{MINE}{filed.data['id']}/withdraw/").status_code == 200
    assert _appeal_notices("appeal_filed").count(case["reviewer"].username) == 1
    JudgmentAppeal.all_objects.update(create_time=timezone.now() - timedelta(days=2))
    with django_capture_on_commit_callbacks(execute=True):
        assert _file(case).status_code == 201
    assert _appeal_notices("appeal_filed").count(case["reviewer"].username) == 2


def test_withdrawing_an_appeal_tells_only_the_officer_who_claimed_it(case, django_capture_on_commit_callbacks):
    appeal_id = _file(case).data["id"]
    assert officer_client(case["reviewer"]).post(f"{HALL}{appeal_id}/claim/").status_code == 200
    with django_capture_on_commit_callbacks(execute=True):
        assert case["client"].post(f"{MINE}{appeal_id}/withdraw/").status_code == 200
    assert _appeal_notices("appeal_withdrawn") == [case["reviewer"].username]


def test_withdrawing_an_unclaimed_appeal_tells_nobody(case, django_capture_on_commit_callbacks):
    appeal_id = _file(case).data["id"]
    with django_capture_on_commit_callbacks(execute=True):
        assert case["client"].post(f"{MINE}{appeal_id}/withdraw/").status_code == 200
    assert _appeal_notices("appeal_withdrawn") == []
