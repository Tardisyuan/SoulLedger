"""Judging, sealing, hearing again and appealing: the rules the user set on 2027-01-01 (2-R1 to 2-R11, 1-U2, 1-U3,
1-U11, 4-D12). The 42 denials, the wavering scale, heresy, embalming, the claim limit, early death, a corrected
settlement, and who hears of a flow that ended."""
import io
from datetime import date, timedelta

import pytest
from django.core.management import call_command

from apps.actors.models import Actor
from apps.core.dates import hall_today
from apps.core.problems import field_errors
from apps.disposition.destination import DestinationRefusedError, unmet_fact
from apps.disposition.models import Disposition
from apps.judgment import claims, weighing
from apps.judgment.claims import ClaimRefusedError
from apps.judgment.models import DuatStage, Judgment, JudgmentAppeal, JudgmentKind, JudgmentMethod, Verdict
from apps.judgment.services import COURT_OF_HALL, JudgmentConclusionService
from apps.judgment.weighing import WeighingRefusedError
from apps.notifications.models import UserNotification
from apps.sentence_plan.models import SentencePlan
from apps.sentence_plan.requests import PlanChangeRefusedError
from apps.soul_push.services import rule_for
from apps.souls.models import Soul, SoulState
from apps.workflow.models import ApprovalWorkflow, NodeStatus
from apps.workflow.services import WorkflowService
from tests import sentence_plan_support as sp
from tests import test_judgment_appeals as appeals_base
from tests.soul_account_support import officer_client
from tests.test_judgment_appeal_ladder import _escalate, _upheld_once

pytestmark = pytest.mark.django_db

case = appeals_base.case  # a soul with a judgment concluded FAILED by `decider`, its flow completed

conclude = JudgmentConclusionService.conclude_judgment


@pytest.fixture
def cn():
    return sp.tenant("CN_DIYU")


@pytest.fixture
def judge(cn):
    return sp.officer("w2_judge", "JUDGE", cn)


@pytest.fixture
def eg():
    """The Egyptian hall with its 42 articles and its realms."""
    call_command("seed_mythology", stdout=io.StringIO(), stderr=io.StringIO())
    return sp.tenant("EG_DUAT")


@pytest.fixture
def thoth(eg):
    return sp.officer("w2_thoth", "JUDGE", eg)


def _weighed(at, **fields):
    soul = Soul.objects.create(name="Ani", tenant=at, current_state=SoulState.JUDGING)
    return Judgment.objects.create(soul=soul, tenant=at, civilization="EGYPTIAN",
                                   judgment_method=JudgmentMethod.HEART_WEIGHING, **fields)


def _retrial(of):
    return Judgment.all_objects.get(retrial_of=of)


def _conclude(user, judgment, **body):
    return officer_client(user).post(f"/api/v1/judgment/{judgment.pk}/conclude/", {"notes": "判词", **body},
                                     format="json")


# ── 2-R3: all 42 denials before the seal ───────────────────────────────────


def test_no_seal_before_all_forty_two_denials_are_heard(eg, thoth):
    judgment = _weighed(eg)
    from apps.judgment import confessions

    for ordinal in range(1, 42):
        confessions.record(judgment, ordinal, True)
    refused = _conclude(thoth, judgment, verdict="PASSED")
    assert (refused.status_code, refused.data["code"]) == (409, "denials_unheard"), refused.data
    judgment.refresh_from_db()
    assert not judgment.is_concluded
    confessions.record(judgment, 42, True)
    assert _conclude(thoth, judgment, verdict="PASSED").status_code == 200


# ── 1-U2 + 2-R2: hearing a case again ──────────────────────────────────────


def test_the_scale_wavers_once_and_the_new_case_is_the_same_judges(eg, thoth):
    first = _weighed(eg)
    claims.claim(first.pk, thoth)
    conclude(first, Verdict.PURGATORY, "摇摆", by=thoth)
    second = _retrial(first)
    assert second.claimed_by_id == thoth.pk and second.notes == "摇摆"
    for verdict in (Verdict.PURGATORY, Verdict.RETRY):
        with pytest.raises(WeighingRefusedError) as refused:
            conclude(second, verdict, "再摇摆", by=thoth)
        assert (refused.value.code, refused.value.status) == ("wavering_used", 409)
    assert not Judgment.all_objects.filter(retrial_of=second).exists()


def test_after_the_one_wavering_an_untrue_denial_decides_a_light_heart(eg, thoth):
    """Otherwise no verdict is left: PASSED is barred by the denial, FAILED by the scale, wavering is used up."""
    first = _weighed(eg)
    sp.hear_denials(first, 12)
    assert weighing.weighed_verdict(first, weighing.scale(first)) == Verdict.PASSED  # its way on is still to waver
    conclude(first, Verdict.PURGATORY, "摇摆", by=thoth)
    second = _retrial(first)
    sp.hear_denials(second, 12)
    assert weighing.weighed_verdict(second, weighing.scale(second)) == Verdict.FAILED
    # The refusal names the denial, not the scale: a heart of 0 against a feather of 1 never "gave" FAILED (R2-新10).
    with pytest.raises(WeighingRefusedError) as refused:
        weighing.weigh(second, Verdict.PASSED)
    assert refused.value.code == "untruthful_confession" and "scale gives" not in str(refused.value)


def test_a_wavering_case_is_signed_like_any_other(eg, thoth):
    first = _weighed(eg)
    deity = Actor.objects.filter(tenant=eg).first()
    thoth.actor = deity
    thoth.save(update_fields=["actor"])
    conclude(first, Verdict.PURGATORY, "摇摆", by=thoth)
    first.refresh_from_db()
    assert (first.court, first.judge_id) == (COURT_OF_HALL["EGYPTIAN"], deity.pk)
    assert _retrial(first).judge_id is None


def test_the_third_rehearing_takes_the_hall_lead(cn, judge):
    at = sp.open_case(cn)[1]
    for _ in range(2):
        conclude(at, Verdict.RETRY, "再查", by=judge)
        at = _retrial(at)
        assert at.claimed_by_id == judge.pk
    assert weighing.rehearings_before(at) == 2
    with pytest.raises(WeighingRefusedError) as refused:
        conclude(at, Verdict.RETRY, "再查", by=judge)
    assert (refused.value.code, refused.value.status) == ("retry_needs_lead", 403)
    lead = sp.officer("w2_lead", "ADMIN", cn)
    assert conclude(at, Verdict.RETRY, "再查", by=lead)
    assert _retrial(at).claimed_by_id == judge.pk  # the case is still its judge's


def _third_hearing(hall, judge):
    at = sp.open_case(hall)[1]
    for _ in range(2):
        conclude(at, Verdict.RETRY, "再查", by=judge)
        at = _retrial(at)
    return at


def _kinds(user):
    return list(UserNotification.objects.filter(user=user, params__kind__startswith="judgment_rehearing")
                .order_by("pk").values_list("params__kind", flat=True))


def test_the_hall_lead_agrees_and_the_judge_seals_the_third_rehearing(
        cn, judge, django_capture_on_commit_callbacks):
    """The judge asks with a reason, is refused with one, asks again, is agreed to, and seals it alone."""
    at = _third_hearing(cn, judge)
    lead = sp.officer("w2_lead", "ADMIN", cn)
    base = f"/api/v1/judgment/{at.pk}/"

    def post(user, action, body):
        with django_capture_on_commit_callbacks(execute=True):
            return officer_client(user).post(f"{base}{action}/", body, format="json")

    assert post(judge, "request-rehearing", {"reason": " "}).status_code == 400
    asked = post(judge, "request-rehearing", {"reason": "证词前后不一"})
    assert asked.status_code == 200, asked.data
    assert _kinds(lead) == ["judgment_rehearing_requested"]
    assert post(judge, "request-rehearing", {"reason": "再催"}).data["code"] == "request_pending"
    assert post(judge, "decide-rehearing", {"approve": True}).status_code == 403  # not the judge's own to grant
    waiting = officer_client(lead).get(base).data["rehearing"]
    assert (waiting["state"], waiting["reason"]) == ("PENDING", "证词前后不一")
    listed = officer_client(lead).get("/api/v1/judgment/", {"reassign_requested": "true"}).data["results"]
    assert [row["id"] for row in listed] == [str(at.pk)]

    no_reason = post(lead, "decide-rehearing", {"approve": False})
    assert (no_reason.status_code, no_reason.data["code"]) == (400, "reason_required")
    assert post(lead, "decide-rehearing", {"approve": False, "reason": "证据已足"}).status_code == 200
    assert post(lead, "decide-rehearing", {"approve": True}).data["code"] == "request_closed"
    at.refresh_from_db()
    with pytest.raises(WeighingRefusedError) as refused:
        conclude(at, Verdict.RETRY, "再查", by=judge)
    assert refused.value.code == "retry_needs_lead"

    assert post(judge, "request-rehearing", {"reason": "新到一份证词"}).status_code == 200
    assert post(lead, "decide-rehearing", {"approve": True}).status_code == 200
    assert _kinds(judge) == ["judgment_rehearing_refused", "judgment_rehearing_approved"]
    at.refresh_from_db()
    assert conclude(at, Verdict.RETRY, "再查", by=judge)
    # The consent was for that case alone.
    with pytest.raises(WeighingRefusedError) as again:
        conclude(_retrial(at), Verdict.RETRY, "再查", by=judge)
    assert again.value.code == "retry_needs_lead"


def test_a_rehearing_that_needs_no_consent_is_not_asked_for(cn, judge):
    first = sp.open_case(cn)[1]
    url = f"/api/v1/judgment/{first.pk}/request-rehearing/"
    unclaimed = officer_client(judge).post(url, {"reason": "再查"}, format="json")
    assert (unclaimed.status_code, unclaimed.data["code"]) == (409, "not_claimed")
    claims.claim(first.pk, judge)
    early = officer_client(judge).post(url, {"reason": "再查"}, format="json")
    assert (early.status_code, early.data["code"]) == (409, "rehearing_needs_no_consent")


def test_a_judge_who_acts_as_no_deity_is_named_as_the_judge(cn, judge):
    """R2-小17: `judge_name` stayed null, and the export's Judge column empty. A seal set on the hall's behalf by an
    administrator without one is not its judge's."""
    case, on_behalf = (sp.open_case(cn)[1] for _ in range(2))
    for each in (case, on_behalf):
        conclude(each, Verdict.FAILED, "判", by=judge)
    Judgment.all_objects.filter(pk=on_behalf.pk).update(sealed_on_behalf=True)
    client = officer_client(judge)
    name = judge.display_name or judge.username

    def named(pk):
        return client.get(f"/api/v1/judgment/{pk}/").data.get("judge_name")

    assert named(case.pk) == name
    assert not named(on_behalf.pk)
    rows = b"".join(client.get("/api/v1/judgment/export/")).decode()
    assert name in rows


def test_the_claimant_hears_that_someone_else_sealed_the_case(cn, judge, django_capture_on_commit_callbacks):
    """R2-新13. Sealing one's own case tells nobody."""
    def sealed_for(user):
        return UserNotification.objects.filter(user=user, params__kind="judgment_sealed_for_you").count()

    case, own = (sp.open_case(cn)[1] for _ in range(2))
    for each in (case, own):
        claims.claim(each.pk, judge)
        each.refresh_from_db()
    with django_capture_on_commit_callbacks(execute=True):
        conclude(own, Verdict.FAILED, "判", by=judge)
    assert sealed_for(judge) == 0
    with django_capture_on_commit_callbacks(execute=True):
        conclude(case, Verdict.FAILED, "判", by=sp.officer("w2_lead", "ADMIN", cn))
    assert sealed_for(judge) == 1


@pytest.mark.parametrize("ending", ["WITHDRAWN", "REJECTED", "READING_CHANGED"])
def test_only_a_rehearing_the_judge_chose_counts(cn, judge, ending):
    first = sp.open_case(cn)[1]
    conclude(first, Verdict.FAILED, "原判", by=judge)
    if ending == "WITHDRAWN":
        again = weighing.withdraw_conclusion(first, judge, "引错了律条")
    else:
        first.refresh_from_db()
        again = weighing.reweigh_after_rejection(ApprovalWorkflow.all_objects.get(judgment=first), because=ending)
    assert again.retrial_of_id == first.pk and again.claimed_by_id == judge.pk and again.notes == "原判"
    assert weighing.rehearings_before(again) == 0
    conclude(again, Verdict.RETRY, "再查", by=judge)
    assert weighing.rehearings_before(_retrial(again)) == 1


def test_a_rehearing_and_a_withdrawal_are_pushed_in_their_own_words(cn, judge):
    first = sp.open_case(cn)[1]
    conclude(first, Verdict.RETRY, "再查", by=judge)
    kinds = [rule_for("JUDGMENT_CONCLUDED", {"judgment_id": str(first.pk)}, None)[1]]
    second = _retrial(first)
    conclude(second, Verdict.FAILED, "原判", by=judge)
    kinds.append(rule_for("JUDGMENT_CONCLUDED", {"judgment_id": str(second.pk)}, None)[1])
    third = weighing.withdraw_conclusion(second, judge, "引错了律条")
    _category, kind, _key, data = rule_for(
        "JUDGMENT_CONCLUSION_WITHDRAWN", {"judgment_id": str(second.pk), "retrial_id": str(third.pk)}, None)
    assert [*kinds, kind] == ["judgment_rehearing", "judgment_result", "judgment_withdrawn"]
    assert data["judgment_id"] == str(third.pk)


# ── 1-U3, 1-U11, 2-小5, 1-小13: claiming, sealing on behalf, deferring, the draft ───


def test_an_officer_holds_at_most_the_halls_limit(cn, judge):
    cases = [sp.open_case(cn, name=f"魂{n}")[1] for n in range(6)]
    for judgment in cases[:5]:
        claims.claim(judgment.pk, judge)
    claims.claim(cases[0].pk, judge)  # one's own again: still nothing to refuse
    with pytest.raises(ClaimRefusedError) as refused:
        claims.claim(cases[5].pk, judge)
    assert refused.value.code == "claim_limit" and refused.value.extra == {"limit": 5}
    claims.release(cases[0].pk, judge, may_override=False)
    claims.claim(cases[5].pk, judge)
    cn.settings = {**(cn.settings or {}), "judgment_claim_limit": 6}
    cn.save()
    claims.claim(cases[0].pk, judge)


def test_a_seal_by_an_administrator_without_a_hall_says_on_behalf(cn, judge, admin_user):
    for user, on_behalf in ((admin_user, True), (judge, False)):
        judgment = sp.open_case(cn)[1]
        conclude(judgment, Verdict.FAILED, "判", by=user)
        judgment.refresh_from_db()
        assert judgment.sealed_on_behalf is on_behalf, user.username
        row = officer_client(judge).get(f"/api/v1/judgment/{judgment.pk}/").data
        assert row["sealed_on_behalf"] is on_behalf


def test_a_held_case_cannot_be_deferred(cn, judge):
    judgment = sp.open_case(cn)[1]
    Judgment.all_objects.filter(pk=judgment.pk).update(untimely=True, held_until=hall_today(cn) + timedelta(days=9))
    with pytest.raises(ClaimRefusedError) as refused:
        claims.defer(judgment.pk, judge, "缺证", may_override=False)
    assert refused.value.code == "held_until_fated_date"
    judgment.refresh_from_db()
    assert judgment.deferred_at is None


def test_a_draft_verdict_has_a_length_limit(cn, judge):
    judgment = sp.open_case(cn)[1]
    claims.claim(judgment.pk, judge)
    url, client = f"/api/v1/judgment/{judgment.pk}/draft/", officer_client(judge)
    over = client.patch(url, {"version": 0, "notes": "判" * 10001}, format="json")
    assert over.status_code == 400 and "notes" in field_errors(over)
    assert client.patch(url, {"version": 0, "notes": "判" * 10000}, format="json").status_code == 200


# ── 2-R1: early death ──────────────────────────────────────────────────────


def _alive(at, **fields):
    return Soul.objects.create(name="Ka", tenant=at, current_state=SoulState.ALIVE, **fields)


def test_only_the_hall_lead_marks_an_early_death_and_only_under_fourteen(eg):
    year = hall_today(eg).year
    child, grown = _alive(eg, birth_year=year - 5), _alive(eg, birth_year=year - 20)
    guardian = officer_client(sp.officer("w2_guardian", "GUARDIAN", eg))
    lead = officer_client(sp.officer("w2_eg_lead", "ADMIN", eg))
    mark = {"duat_passage": "EARLY_DEATH"}

    assert guardian.patch(f"/api/v1/souls/{child.pk}/", {"name": "Ba"}, format="json").status_code == 200
    refused = guardian.patch(f"/api/v1/souls/{child.pk}/", mark, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "permission_denied"), refused.data
    refused = lead.patch(f"/api/v1/souls/{grown.pk}/", mark, format="json")
    assert refused.status_code == 400 and "duat_passage" in field_errors(refused), refused.data
    assert Soul.objects.filter(duat_passage="EARLY_DEATH").count() == 0
    assert lead.patch(f"/api/v1/souls/{child.pk}/", mark, format="json").status_code == 200


def test_a_marked_soul_that_lived_to_fourteen_is_judged(eg):
    """The mark is asked again at death: the years go on after it is made."""
    died = hall_today(eg)
    grown = _alive(eg, duat_passage="EARLY_DEATH", birth_year=died.year - 15).die(death_date=died)
    assert grown.duat_stage == DuatStage.EMBALMING and not grown.is_concluded
    child = _alive(eg, duat_passage="EARLY_DEATH", birth_year=died.year - 5).die(death_date=died)
    child.refresh_from_db()
    assert child.duat_stage == DuatStage.EARLY_DEATH and child.verdict == Verdict.PASSED


def test_the_hall_lead_takes_back_an_early_death_marked_in_error(eg, thoth):
    died = hall_today(eg)
    soul = _alive(eg, duat_passage="EARLY_DEATH", birth_year=died.year - 5)
    judgment = soul.die(death_date=died)
    url = f"/api/v1/judgment/{judgment.pk}/withdraw-conclusion/"
    assert officer_client(thoth).post(url, {"reason": "误标"}, format="json").data["code"] == "not_your_seal"

    response = officer_client(sp.officer("w2_eg_lead", "ADMIN", eg)).post(url, {"reason": "误标"}, format="json")

    assert response.status_code == 201, response.data
    again, soul = _retrial(judgment), Soul.objects.get(pk=soul.pk)
    assert soul.duat_passage == "" and soul.current_state == SoulState.JUDGING
    assert (again.duat_stage, again.held_until) == (DuatStage.EMBALMING, died + timedelta(days=70))
    assert again.claimed_by_id is None
    assert not Disposition.all_objects.filter(judgment=judgment, is_deleted=False).exists()


# ── 2-R11: embalming counted from a date known to the year or the month ────


@pytest.mark.parametrize(("died", "until"), [
    ((1900, None, None), date(1900, 12, 31) + timedelta(days=70)),
    ((1900, 2, None), date(1900, 2, 28) + timedelta(days=70)),
    ((1900, 2, 3), date(1900, 2, 3) + timedelta(days=70)),
    ((-1250, None, None), None),
    ((None, None, None), None),
])
def test_embalming_runs_from_the_last_day_the_recorded_date_allows(died, until):
    year, month, day = died
    assert Soul(death_year=year, death_month=month, death_day=day).embalmed_until() == until


# ── 2-R8: Europe ───────────────────────────────────────────────────────────


@pytest.fixture
def eu():
    call_command("seed_mythology", stdout=io.StringIO(), stderr=io.StringIO())
    return sp.tenant("EU_HEAVEN_HELL")


def _european(eu, **fields):
    soul = Soul.objects.create(name="Farinata", tenant=eu, current_state=SoulState.JUDGING, death_year=1264, **fields)
    return Judgment.objects.create(soul=soul, tenant=eu, civilization="EUROPEAN", court="—")


def test_a_heretic_goes_to_the_sixth_circle_and_nowhere_else(eu):
    from apps.realms.models import Realm

    minos = sp.officer("w2_minos", "JUDGE", eu)
    fifth, sixth = (Realm.objects.get(tenant=eu, realm_code__startswith=f"EU_HELL_{n}") for n in (5, 6))
    judgment = _european(eu, denied_immortality=True)
    with pytest.raises(PlanChangeRefusedError) as barred:
        conclude(judgment, Verdict.PASSED, "判", by=minos)
    assert barred.value.code == "heresy_cannot_pass"
    with pytest.raises(DestinationRefusedError) as other_door:
        conclude(judgment, Verdict.FAILED, "判", by=minos, fail_reasons=["DENIED_IMMORTALITY"],
                 destination_realm_id=fifth.pk)
    assert other_door.value.code == "heresy_goes_to_sixth_circle"
    conclude(judgment, Verdict.FAILED, "判", by=minos, fail_reasons=["DENIED_IMMORTALITY"])
    assert Disposition.objects.get(judgment=judgment).destination_realm_id == sixth.pk


def test_heaven_takes_no_unbaptised_soul():
    assert unmet_fact(Soul(baptism=Soul.Baptism.UNBAPTISED), "EU_HEAVEN") == "needs_baptised"
    assert unmet_fact(Soul(baptism=Soul.Baptism.BEFORE_CHRIST), "EU_HEAVEN") == "needs_baptised"
    for baptism in (Soul.Baptism.BAPTISED, Soul.Baptism.UNRECORDED):
        assert unmet_fact(Soul(baptism=baptism), "EU_HEAVEN") == ""


# ── SUMMARY 严重 4: a corrected settlement ───────────────────────────────────


def test_a_corrected_settlement_leaves_a_case_to_hear(cn):
    soul, plan = sp.planned(cn)
    sp.serve(soul, plan, 1)
    assert SentencePlan.all_objects.get(pk=plan.pk).status == "COMPLETED"
    Soul.all_objects.filter(pk=soul.pk).update(current_state=SoulState.SETTLED)
    lead = sp.officer("w2_lead", "ADMIN", cn)

    response = officer_client(lead).post(f"/api/v1/souls/{soul.pk}/correct_settlement/", {"reason": "录错了"},
                                         format="json")

    assert response.status_code == 200, response.data
    reopened = Judgment.objects.get(soul=soul, kind=JudgmentKind.REOPEN)
    plan.refresh_from_db()
    assert reopened.is_open and reopened.claimed_by_id == lead.pk and reopened.amends_plan_id == plan.pk
    assert plan.status == "RETRIAL"
    conclude(reopened, Verdict.FAILED, "重判", by=lead)  # the way forward really is one
    assert plan.nodes.filter(is_deleted=False).count() == 2


# ── 2-R5: an appeal's flow recuses the officers of the original judgment ───


def test_neither_the_original_judge_nor_who_upheld_it_decides_a_station_of_the_appeal(case):
    _upheld_once(case)
    flow = JudgmentAppeal.all_objects.get(pk=_escalate(case).data["id"]).workflow
    node = flow.nodes.get(pk=flow.current_node_id)
    deity = Actor.objects.create(name="魏征", civilization="CHINESE", role="JUDGE", tenant=flow.tenant)
    type(node).all_objects.filter(pk=node.pk).update(approver_type="ACTOR", approver_actor=deity,
                                                     status=NodeStatus.PENDING)
    node = type(node).all_objects.get(pk=node.pk)
    lead = sp.officer("w2_lead", "ADMIN", flow.tenant)
    decider, reviewer = case["decider"], case["reviewer"]
    decider.actor = deity
    decider.save(update_fields=["actor"])
    assert node.can_approve(decider) is False
    assert node.can_approve(lead) is True  # nobody else acts as the deity: an administrator stands in
    reviewer.actor = deity
    reviewer.save(update_fields=["actor"])
    assert node.can_approve(reviewer) is False and node.can_approve(lead) is True
    refused = officer_client(reviewer).post(f"/api/v1/workflows/{flow.pk}/approve_node/",
                                            {"node_id": str(node.pk), "verdict": "PASSED"}, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "upheld_on_review")
    # Nor do they push it past the stop they may not decide.
    pushed = officer_client(reviewer).post(f"/api/v1/workflows/{flow.pk}/advance/", {"reason": "催"}, format="json")
    assert (pushed.status_code, pushed.data["code"]) == (403, "own_sealed_case")
    assert officer_client(reviewer).get(f"/api/v1/workflows/{flow.pk}/").data["sealed_by_me"] is True
    third = sp.officer("w2_third", "JUDGE", flow.tenant)
    third.actor = deity
    third.save(update_fields=["actor"])
    assert node.can_approve(third) is True and node.can_approve(lead) is False
    # Only an appeal: the same officer still decides an ordinary flow's stop that names the deity they act as.
    type(flow).all_objects.filter(pk=flow.pk).update(case_type="ROUTINE")
    for officer in (decider, reviewer):
        assert type(node).all_objects.get(pk=node.pk).can_approve(officer) is True


# ── 2-小4: the sealer hears that the flow was ended, and that the case was reopened ───


def test_the_sealer_is_told_when_somebody_else_ends_the_flow_or_reopens_the_case(
        cn, judge, django_capture_on_commit_callbacks):
    judgment = sp.open_case(cn)[1]
    conclude(judgment, Verdict.FAILED, "判", by=judge)
    lead = sp.officer("w2_lead", "ADMIN", cn)
    told = UserNotification.objects.filter(user=judge)
    with django_capture_on_commit_callbacks(execute=True):
        assert WorkflowService.terminate(ApprovalWorkflow.all_objects.get(judgment=judgment), lead, "流程选错")
    ended = [n.params for n in told if n.params.get("kind") == "judgment_flow_ended_for_you"]
    assert [p["reason"] for p in ended] == ["流程选错"]
    with django_capture_on_commit_callbacks(execute=True):
        response = officer_client(lead).post(f"/api/v1/judgment/{judgment.pk}/reopen-cancelled/")
    assert response.status_code == 201, response.data
    assert sum(n.params.get("kind") == "judgment_case_reopened_for_you" for n in told.all()) == 1
