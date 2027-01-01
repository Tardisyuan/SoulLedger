"""功过对着落印的案子(走查 2026-12-31:2-R4 + 3-U6、1-U1、中 3、中 23,`apps/judgment/late_records.py`)。

每条规则从两面钉住:被拒的那一下,和旁边仍然放行的那一下。
"""
import uuid
from datetime import timedelta

import pytest
from django.utils import timezone

from apps.events.models import SoulEvent
from apps.judgment import weighing
from apps.judgment.models import Judgment, Statute
from apps.notifications.messages import render
from apps.notifications.models import UserNotification
from apps.souls.models import Soul, SoulState
from apps.souls.record_models import Confirmation, SoulRecord
from apps.workflow.models import END_REASON_READING_CHANGED, ApprovalWorkflow, ApprovalWorkflowStatus
from tests import sentence_plan_support as plan
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db

SEAL = {"verdict": "FAILED", "notes": "判词", "fail_reasons": ["OTHER"], "fail_reason_note": "测"}
DEED = {"record_type": "MERIT", "category": "CHARITY", "description": "施粥", "weight": 10}
RITE = {"record_type": "MERIT", "category": "DEDICATION", "description": "家人诵经七日", "weight": 10}


@pytest.fixture
def cn():
    return plan.tenant("CN_DIYU")


@pytest.fixture
def judge(cn):
    return plan.officer("lr_judge", "JUDGE", cn)


@pytest.fixture
def lead(cn):
    return plan.officer("lr_lead", "ADMIN", cn)


def _records(soul):
    return f"/api/v1/souls/{soul.pk}/records/"


def _file(user, soul, body, **extra):
    return officer_client(user).post(f"/api/v1/souls/{soul.pk}/add_record/", {**body, **extra}, format="json")


def _merit(soul):
    return Soul.all_objects.get(pk=soul.pk).merit_score


def _sealed(cn, judge):
    soul, case = plan.open_case(cn, name="补记魂")
    response = officer_client(judge).post(f"/api/v1/judgment/{case.pk}/conclude/", SEAL, format="json")
    assert response.status_code == 200, response.data
    return soul, Judgment.all_objects.get(pk=case.pk), ApprovalWorkflow.all_objects.get(judgment=case)


def _notices(user, kind):
    return UserNotification.objects.filter(user=user, params__kind=kind)


# ── 1-U1 超度回向要第二个人确认 ─────────────────────────────────────────────


def test_a_dedication_scores_only_once_another_officer_confirms_it(cn, lead, judge, django_capture_on_commit_callbacks):
    soul, _case = plan.open_case(cn)
    with django_capture_on_commit_callbacks(execute=True):
        filed = _file(lead, soul, RITE)
    assert filed.status_code == 201 and filed.data["confirmation"] == "PENDING", filed.data
    assert _merit(soul) == 0
    summary = officer_client(lead).get(f"/api/v1/souls/{soul.pk}/karma/").data
    assert summary["merit_score"] == 0 and [r["confirmation"] for r in summary["records"]] == ["PENDING"]
    assert _notices(judge, "dedication_pending").count() == 1 and not _notices(lead, "dedication_pending").exists()

    url = f"{_records(soul)}{filed.data['id']}/confirm/"
    own = officer_client(lead).post(url, {"decision": "CONFIRM"}, format="json")
    assert (own.status_code, own.data["code"]) == (403, "own_request")
    assert _merit(soul) == 0

    done = officer_client(judge).post(url, {"decision": "CONFIRM"}, format="json")
    assert done.status_code == 200 and done.data["confirmation"] == "CONFIRMED", done.data
    assert _merit(soul) == 10
    again = officer_client(judge).post(url, {"decision": "REFUSE", "reason": "x"}, format="json")
    assert (again.status_code, again.data["code"]) == (409, "already_decided")
    assert SoulEvent.all_objects.filter(soul=soul, event_type="DEDICATION_DECIDED").count() == 1


def test_a_refused_dedication_says_why_and_never_scores(cn, lead, judge, django_capture_on_commit_callbacks):
    soul, _case = plan.open_case(cn)
    url = f"{_records(soul)}{_file(lead, soul, RITE).data['id']}/confirm/"
    bare = officer_client(judge).post(url, {"decision": "REFUSE", "reason": " "}, format="json")
    assert (bare.status_code, bare.data["code"]) == (400, "reason_required")
    with django_capture_on_commit_callbacks(execute=True):
        done = officer_client(judge).post(url, {"decision": "REFUSE", "reason": "没有法事凭据"}, format="json")
    assert done.status_code == 200 and done.data["confirmation_note"] == "没有法事凭据", done.data
    assert _merit(soul) == 0
    assert _notices(lead, "dedication_refused").count() == 1


@pytest.mark.parametrize("hall, title, title_en", [
    ("EU_HEAVEN_HELL", "代祷待确认", "Intercession awaiting confirmation"),
    ("CN_DIYU", "超度回向待确认", "Dedication awaiting confirmation"),
])
def test_a_european_hall_is_asked_to_confirm_an_intercession(hall, title, title_en, django_capture_on_commit_callbacks):
    tenant = plan.tenant(hall)
    clerk, judge = plan.officer("lr_eu_lead", "ADMIN", tenant), plan.officer("lr_eu_judge", "JUDGE", tenant)
    soul, _case = plan.open_case(tenant)
    with django_capture_on_commit_callbacks(execute=True):
        filed = _file(clerk, soul, RITE)
    assert filed.status_code == 201, filed.data
    notice = _notices(judge, "dedication_pending").get()
    assert render("zh-Hans", "dedication_pending", notice.params)[0] == title
    assert render("en", "dedication_pending", notice.params)[0] == title_en


def test_changing_a_confirmed_dedication_sends_it_back_for_confirmation(cn, lead, judge):
    soul, _case = plan.open_case(cn)
    row = _file(lead, soul, RITE).data["id"]
    officer_client(judge).post(f"{_records(soul)}{row}/confirm/", {"decision": "CONFIRM"}, format="json")
    client = officer_client(lead)
    assert client.patch(f"{_records(soul)}{row}/", {"description": "诵经九日"}, format="json").data[
        "confirmation"] == "CONFIRMED"
    changed = client.patch(f"{_records(soul)}{row}/", {"weight": 90}, format="json")
    assert changed.data["confirmation"] == "PENDING", changed.data
    assert _merit(soul) == 0


def test_a_dedication_written_before_the_rule_still_scores(cn):
    soul, _case = plan.open_case(cn)
    SoulRecord.objects.create(soul=soul, **RITE)
    assert _merit(soul) == 10


def test_someone_who_may_not_judge_may_not_confirm(cn, lead):
    soul, _case = plan.open_case(cn)
    row = _file(lead, soul, RITE).data["id"]
    guardian = plan.officer("lr_guardian", "GUARDIAN", cn)
    assert officer_client(guardian).post(f"{_records(soul)}{row}/confirm/", {"decision": "CONFIRM"},
                                         format="json").status_code == 403
    assert SoulRecord.all_objects.get(pk=row).confirmation == Confirmation.PENDING


def test_the_case_says_how_many_records_came_after_it_opened(cn, lead, judge):
    soul, case = plan.open_case(cn)
    url = f"/api/v1/judgment/{case.pk}/"
    before = SoulRecord.objects.create(soul=soul, **DEED)
    SoulRecord.all_objects.filter(pk=before.pk).update(recorded_at=case.created_at - timedelta(days=1))
    assert officer_client(judge).get(url).data["records_since_opening"] == 0
    _file(lead, soul, DEED)
    row = _file(lead, soul, RITE).data["id"]
    assert officer_client(judge).get(url).data["records_since_opening"] == 1  # the unconfirmed rite is not counted
    officer_client(judge).post(f"{_records(soul)}{row}/confirm/", {"decision": "CONFIRM"}, format="json")
    assert officer_client(judge).get(url).data["records_since_opening"] == 2


# ── 2-R4 + 3-U6 判后补记 ───────────────────────────────────────────────────


def test_a_late_record_needs_a_reason_and_sends_a_running_case_back(cn, lead, judge,
                                                                    django_capture_on_commit_callbacks):
    soul, case, flow = _sealed(cn, judge)
    bare = _file(lead, soul, DEED)
    assert (bare.status_code, bare.data["code"]) == (400, "late_reason_required")
    assert not SoulRecord.all_objects.filter(soul=soul).exists()
    flow.refresh_from_db()
    assert flow.status != ApprovalWorkflowStatus.CANCELLED

    with django_capture_on_commit_callbacks(execute=True):
        filed = _file(lead, soul, DEED, late_reason="证人刚到")
    assert filed.status_code == 201 and filed.data["late_reason"] == "证人刚到", filed.data

    flow.refresh_from_db()
    assert (flow.status, flow.end_reason) == (ApprovalWorkflowStatus.CANCELLED, END_REASON_READING_CHANGED)
    soul.refresh_from_db()
    assert soul.current_state == SoulState.JUDGING
    retrial = Judgment.objects.get(retrial_of=case)
    assert retrial.claimed_by_id == judge.pk and retrial.verdict is None
    assert officer_client(judge).get(f"/api/v1/judgment/{case.pk}/").data["voided"]["ending"] == "READING_CHANGED"
    assert _notices(judge, "late_record_returned").count() == 1
    # The case is open again: the next record is an ordinary one.
    assert _file(lead, soul, DEED).data["late_reason"] == ""


def test_after_the_approval_passed_a_late_record_only_tells_the_judge(cn, lead, judge,
                                                                      django_capture_on_commit_callbacks):
    soul, case, flow = _sealed(cn, judge)
    plan.walk_flow(case)
    with django_capture_on_commit_callbacks(execute=True):
        assert _file(lead, soul, DEED, late_reason="证人刚到").status_code == 201
    flow.refresh_from_db()
    assert flow.status == ApprovalWorkflowStatus.COMPLETED
    assert not Judgment.objects.filter(retrial_of=case).exists()
    assert weighing.stands(Judgment.objects.get(pk=case.pk))
    assert _notices(judge, "late_record_filed").count() == 1


def test_a_late_dedication_moves_the_case_only_when_confirmed(cn, lead, judge):
    soul, case, flow = _sealed(cn, judge)
    filed = _file(lead, soul, RITE, late_reason="法事刚做完")
    assert filed.status_code == 201, filed.data
    assert not Judgment.objects.filter(retrial_of=case).exists()
    # The reason was given when it was filed; confirming does not ask for it twice.
    done = officer_client(judge).post(f"{_records(soul)}{filed.data['id']}/confirm/", {"decision": "CONFIRM"},
                                      format="json")
    assert done.status_code == 200, done.data
    assert Judgment.objects.filter(retrial_of=case).count() == 1


def test_a_dedication_filed_before_the_seal_needs_a_reason_to_be_confirmed_after_it(cn, lead, judge):
    soul, case = plan.open_case(cn)
    row = _file(lead, soul, RITE).data["id"]
    officer_client(judge).post(f"/api/v1/judgment/{case.pk}/conclude/", SEAL, format="json")
    url = f"{_records(soul)}{row}/confirm/"
    bare = officer_client(judge).post(url, {"decision": "CONFIRM"}, format="json")
    assert (bare.status_code, bare.data["code"]) == (400, "late_reason_required")
    assert _merit(soul) == 0
    assert officer_client(judge).post(url, {"decision": "CONFIRM", "reason": "落印前漏看"},
                                      format="json").status_code == 200


def test_once_the_heart_was_weighed_nothing_more_is_written(judge):
    eg = plan.tenant("EG_DUAT")
    soul, case = plan.open_case(eg)
    lead = plan.officer("lr_eg", "ADMIN", eg)
    assert _file(lead, soul, DEED).status_code == 201
    Judgment.all_objects.filter(pk=case.pk).update(verdict="PASSED", is_final=True, concluded_at=timezone.now(),
                                                   judgment_method="HEART_WEIGHING")
    late = _file(lead, soul, DEED, late_reason="证人刚到")
    assert (late.status_code, late.data["code"]) == (409, "heart_already_weighed")
    assert SoulRecord.all_objects.filter(soul=soul).count() == 1


# ── 中 3 已作废的案子不锁记录 ────────────────────────────────────────────────


def test_a_withdrawn_seal_no_longer_locks_the_records_it_weighed(cn, lead, judge):
    soul, case = plan.open_case(cn)
    row = SoulRecord.objects.create(soul=soul, **DEED)
    client = officer_client(lead)
    officer_client(judge).post(f"/api/v1/judgment/{case.pk}/conclude/", SEAL, format="json")
    held = client.patch(f"{_records(soul)}{row.pk}/", {"weight": 3}, format="json")
    assert (held.status_code, held.data["code"]) == (409, "admitted_in_concluded_case")
    weighing.withdraw_conclusion(Judgment.all_objects.get(pk=case.pk), judge)
    freed = client.patch(f"{_records(soul)}{row.pk}/", {"weight": 3}, format="json")
    assert freed.status_code == 200 and freed.data["weight"] == 3, freed.data


# ── 中 23 守护者读得到律例 ──────────────────────────────────────────────────


def test_a_guardian_reads_the_statutes_and_nothing_else_of_judgment(cn):
    Statute.objects.create(tenant=cn, code="LR-1", civilization="CHINESE", corpus="HELL_LAW", ordinal=1,
                           title_zh="律", text_zh="文", source="测")
    guardian = officer_client(plan.officer("lr_reader", "GUARDIAN", cn))
    listed = guardian.get("/api/v1/judgment/statutes/", {"code": "LR-1", "ordering": "citation_count"})
    assert listed.status_code == 200, listed.data
    assert [(s["code"], s["citation_count"]) for s in listed.data["results"]] == [("LR-1", 0)]
    assert guardian.get("/api/v1/judgment/").status_code == 403
    assert officer_client(plan.officer("lr_viewer", "VIEWER", cn)).get(
        "/api/v1/judgment/statutes/").status_code == 403


# ── 小项 ────────────────────────────────────────────────────────────────────


def test_only_merit_and_demerit_are_entered_by_hand(cn, lead):
    soul, _case = plan.open_case(cn)
    for kind in ("JUDGMENT", "DISPOSITION"):
        assert _file(lead, soul, DEED, record_type=kind, category="OTHER").status_code == 400
    assert not SoulRecord.all_objects.filter(soul=soul).exists()


def test_a_repeated_submit_files_one_record(cn, lead):
    soul, _case = plan.open_case(cn)
    client, key = officer_client(lead), str(uuid.uuid4())
    url = f"/api/v1/souls/{soul.pk}/add_record/"
    first, second = (client.post(url, DEED, format="json", HTTP_IDEMPOTENCY_KEY=key) for _ in range(2))
    assert (first.status_code, second.status_code) == (201, 201)
    assert first.data["id"] == second.data["id"]
    assert SoulRecord.all_objects.filter(soul=soul).count() == 1
    assert SoulEvent.all_objects.filter(soul=soul, event_type="RECORD_ADDED").count() == 1


def test_a_soul_goes_to_the_bin_only_with_a_reason(cn, lead):
    soul = Soul.objects.create(name="重录", tenant=cn)
    client, url = officer_client(lead), f"/api/v1/souls/{soul.pk}/"
    for body in (None, {"reason": "  "}):
        refused = client.delete(url, body, format="json")
        assert (refused.status_code, refused.data["code"]) == (400, "reason_required")
    assert not Soul.all_objects.get(pk=soul.pk).is_deleted
    assert client.delete(url, {"reason": "重复录入"}, format="json").status_code == 204
    assert Soul.all_objects.get(pk=soul.pk).delete_reason == "重复录入"


def test_restoring_a_soul_registered_again_since_asks_first(cn, lead):
    soul = Soul.objects.create(name="两录", tenant=cn, birth_year=1900)
    client = officer_client(lead)
    client.delete(f"/api/v1/souls/{soul.pk}/", {"reason": "录错"}, format="json")
    twin = Soul.objects.create(name="两录", tenant=cn, birth_year=1900)
    body = {"cascade_id": str(Soul.all_objects.get(pk=soul.pk).delete_cascade_id)}
    asked = client.post("/api/v1/recycle-bin/restore/", body, format="json")
    assert (asked.status_code, asked.data["code"]) == (400, "duplicate_soul"), asked.data
    assert [s["id"] for s in asked.data["existing"]] == [str(twin.pk)]
    assert Soul.all_objects.get(pk=soul.pk).is_deleted
    done = client.post("/api/v1/recycle-bin/restore/", {**body, "allow_duplicate": True}, format="json")
    assert done.status_code == 200, done.data
    assert not Soul.all_objects.get(pk=soul.pk).is_deleted
