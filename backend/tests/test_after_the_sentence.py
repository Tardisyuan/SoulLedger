"""From a served sentence to the next life: what the rebirth takes away, who is told, what each officer is shown
(walk 2026-12-30)."""
import pytest
from django.utils import timezone

from apps.disposition.models import Disposition
from apps.notifications.models import UserNotification
from apps.reincarnation.models import Reincarnation
from apps.sentence_plan.models import SentencePlan
from apps.soul_accounts import rebirth
from apps.soul_accounts.models import RebirthApplication
from apps.souls.models import Soul, SoulState
from tests import sentence_plan_support as plan
from tests.soul_account_support import officer_client, ready_soul, sentence_served

pytestmark = pytest.mark.django_db

REBORN = "/api/v1/reincarnation/reborn/"
AWAITING = "/api/v1/reincarnation/awaiting/"


@pytest.fixture
def cn(cn_tenant):
    return cn_tenant


@pytest.fixture
def cn_admin(cn):
    return plan.officer("ats_admin", "ADMIN", cn)


def _waiting(cn, *, name="愿转", reset=None, cycle=0, executed=True):
    """A soul of Diyu awaiting rebirth, with one disposition when `reset` is given."""
    account, _client = ready_soul(cn, name=name, description="含冤负屈")
    sentence_served(account)
    soul = Soul.objects.get(pk=account.soul_id)
    if reset is not None:
        Disposition.objects.create(
            soul=soul, tenant=cn, destination_realm=plan.realm("CN_TEST_LAST", "CHINESE"), memory_reset=reset,
            cycle=cycle, is_executed=executed, executed_at=timezone.now(), expired_at=timezone.now(), sentence_years=1)
    return soul


def _reborn(user, soul):
    response = officer_client(user).post(REBORN, {"soul_id": str(soul.pk)}, format="json")
    assert response.status_code == 201, response.data
    soul.refresh_from_db()
    return Reincarnation.objects.get(soul=soul, cycle_count=soul.life_index)


# ── what the rebirth takes away ──────────────────────────────────────────


def test_a_rebirth_reads_the_lifes_own_disposition_not_the_requests(cn, cn_admin):
    """Mutation: read `disposition` from the request only -> the description and the empty realm column stay."""
    soul = _waiting(cn, reset="MENGPO_SOUP")
    row = _reborn(cn_admin, soul)
    assert soul.description == ""
    assert (row.target_realm, row.previous_realm) == ("CN_TEST_LAST", "CN_TEST_LAST")
    assert row.disposition_id == Disposition.objects.get(soul=soul).pk


def test_the_soup_alone_takes_the_memory(cn, cn_admin):
    soul = _waiting(cn)
    Soul.objects.filter(pk=soul.pk).update(soup_taken_at=timezone.now())
    row = _reborn(cn_admin, soul)
    assert soul.description == "" and row.target_realm == ""


def test_a_life_without_soup_or_reset_keeps_its_description(cn, cn_admin):
    soul = _waiting(cn, reset="NONE")
    row = _reborn(cn_admin, soul)
    assert soul.description == "含冤负屈" and row.target_realm == "CN_TEST_LAST"


# ── who is told ──────────────────────────────────────────────────────────


def _approve_across(soul, target=""):
    account = soul.accounts.get(retired_at__isnull=True)
    application = rebirth.submit(account, desired_form="HUMAN")
    RebirthApplication.objects.filter(pk=application.pk).update(
        status="APPROVED", decided_at=timezone.now(), cross_civilization=bool(target), target_tenant_code=target)
    return application


def _told(kind):
    return {n.user_id for n in UserNotification.objects.filter(params__kind=kind)}


def test_the_target_hall_is_named_before_and_told_after(cn, cn_admin, django_capture_on_commit_callbacks):
    greece = plan.tenant("GR_HADES")
    gr_admin, gr_judge = plan.officer("ats_gr_admin", "ADMIN", greece), plan.officer("ats_gr_judge", "JUDGE", greece)
    soul = _waiting(cn)
    assert officer_client(cn_admin).get(f"/api/v1/souls/{soul.pk}/").data["rebirth_target_hall"] is None
    _approve_across(soul, "GR_HADES")
    shown = officer_client(cn_admin).get(f"/api/v1/souls/{soul.pk}/").data["rebirth_target_hall"]
    assert shown == {"code": "GR_HADES", "display_name": greece.display_name}
    with django_capture_on_commit_callbacks(execute=True):
        _reborn(cn_admin, soul)
    assert _told("soul_reborn_here") == {gr_admin.pk}
    note = UserNotification.objects.get(user=gr_admin, params__kind="soul_reborn_here")
    assert (note.related_resource, note.related_id) == ("soul", str(soul.pk)) and "愿转" in note.message
    assert gr_judge.pk not in _told("soul_reborn_here") and cn_admin.pk not in _told("soul_reborn_here")


def test_a_rebirth_at_home_tells_no_other_hall(cn, cn_admin, django_capture_on_commit_callbacks):
    soul = _waiting(cn)
    with django_capture_on_commit_callbacks(execute=True):
        _reborn(cn_admin, soul)
    assert _told("soul_reborn_here") == set()


@pytest.mark.parametrize("verdicts, told", [(("PASSED", "PASSED"), True), (("FAILED",), False)])
def test_an_approved_application_tells_whoever_does_the_rebirth(
        cn, cn_admin, django_capture_on_commit_callbacks, verdicts, told):
    judge, guardian = plan.officer("ats_judge", "JUDGE", cn), plan.officer("ats_guard", "GUARDIAN", cn)
    viewer = plan.officer("ats_viewer", "VIEWER", cn)
    soul = _waiting(cn)
    application = rebirth.submit(soul.accounts.get(retired_at__isnull=True), desired_form="HUMAN")
    with django_capture_on_commit_callbacks(execute=True):
        for verdict in verdicts:
            application.workflow.refresh_from_db()
            application.workflow.complete_node(application.workflow.current_node_id, verdict)
    application.refresh_from_db()
    assert (application.status == "APPROVED") is told
    assert _told("rebirth_ready") == ({cn_admin.pk, judge.pk, guardian.pk} if told else set())
    assert viewer.pk not in _told("rebirth_ready")


# ── approved, still to be done ───────────────────────────────────────────


def test_the_approved_wait_in_a_list_until_reborn(cn, cn_admin):
    soul, other = _waiting(cn), _waiting(cn, name="未批")
    _approve_across(soul, "GR_HADES")
    plan.tenant("GR_HADES")
    rebirth.submit(other.accounts.get(retired_at__isnull=True), desired_form="HUMAN")
    client = officer_client(plan.officer("ats_guard", "GUARDIAN", cn))
    [row] = client.get(AWAITING).data["results"]
    assert (str(row["soul"]), row["soul_name"], row["needs_soup"], row["soup_taken_at"]) == (
        str(soul.pk), "愿转", True, None)
    assert row["target_hall"]["code"] == "GR_HADES"
    Soul.objects.filter(pk=soul.pk).update(soup_taken_at=timezone.now())
    assert client.get(AWAITING).data["results"][0]["soup_taken_at"] is not None
    _reborn(cn_admin, soul)
    assert client.get(AWAITING).data["results"] == []


def test_another_halls_approved_souls_are_not_listed(cn, cn_admin):
    _approve_across(_waiting(cn))
    elsewhere = plan.officer("ats_gr_admin", "ADMIN", plan.tenant("GR_HADES"))
    assert officer_client(cn_admin).get(AWAITING).data["count"] == 1
    assert officer_client(elsewhere).get(AWAITING).data["count"] == 0


# ── the served section says what comes next ──────────────────────────────


def _after(user, soul):
    rows = officer_client(user).get("/api/v1/disposition/", {"section": "expired", "soul": str(soul.pk)}).data
    return [row["after_term"] for row in rows["results"]]


def test_a_served_term_says_what_the_soul_waits_for(cn, cn_admin):
    """Only a soul awaiting rebirth has a rebirth to arrange."""
    egypt = plan.tenant("EG_DUAT")
    soul, p = plan.planned(cn, [(egypt, plan.stop_realm(egypt), 5)])
    assert _after(cn_admin, soul) == []
    plan.serve(soul, p, 1)
    Disposition.objects.filter(soul=soul).update(expired_at=timezone.now())
    assert _after(cn_admin, soul) == [{"code": "NEXT_STOP", "tenant_code": "EG_DUAT"}]
    plan.arrive(soul, p, 2)
    filed = officer_client(plan.officer("ats_cn_judge", "JUDGE", cn)).post(
        f"/api/v1/sentence-plans/{p.pk}/requests/", {"kind": "REOPEN", "reason": "新证据"}, format="json")
    assert filed.status_code == 201, filed.data
    assert _after(cn_admin, soul) == [{"code": "REQUEST_PENDING", "tenant_code": None}]
    for state, code in ((SoulState.REINCARNATING, "REBIRTH"), (SoulState.SETTLED, "SETTLED")):
        Soul.all_objects.filter(pk=soul.pk).update(current_state=state)
        assert _after(cn_admin, soul) == [{"code": code, "tenant_code": None}]


# ── who may decide a plan request ────────────────────────────────────────


def _shown(user, p):
    [req] = officer_client(user).get(f"/api/v1/sentence-plans/{p.pk}/").data["requests"]
    return req["can_decide"], req["awaiting"]


def _requested(cn, filer_hall, *, original, filer=None, kind="AMEND"):
    egypt = plan.tenant("EG_DUAT")
    europe = plan.tenant("EU_HEAVEN_HELL")
    soul, p = plan.planned(cn, [(egypt, plan.stop_realm(egypt), 5)])
    plan.judged_by(p, original)
    plan.serve(soul, p, 1)
    plan.arrive(soul, p, 2)
    filer = filer or plan.officer("ats_filer", "JUDGE", europe if filer_hall is None else filer_hall)
    body = {"kind": kind, "reason": "r"}
    if kind == "AMEND":
        body["changes"] = {"add": [{"realm_code": plan.stop_realm(cn), "sentence_years": 3}]}
    filed = officer_client(filer).post(f"/api/v1/sentence-plans/{p.pk}/requests/", body, format="json")
    assert filed.status_code == 201, filed.data
    return SentencePlan.all_objects.get(pk=p.pk), filed.data


@pytest.mark.parametrize("kind", ["AMEND", "REOPEN"])
def test_only_the_original_judge_is_shown_the_decision(cn, cn_admin, kind):
    original, colleague = plan.officer("ats_original", "JUDGE", cn), plan.officer("ats_colleague", "JUDGE", cn)
    p, filed = _requested(cn, cn, original=original, kind=kind)
    assert (filed["can_decide"], filed["awaiting"]) == (False, "ORIGINAL_JUDGE")
    assert _shown(original, p) == (True, "ORIGINAL_JUDGE")
    for someone in (colleague, cn_admin):
        assert _shown(someone, p) == (False, "ORIGINAL_JUDGE")


def test_the_judge_who_filed_it_does_not_decide_it(cn, cn_admin):
    original = plan.officer("ats_original", "JUDGE", cn)
    p, _filed = _requested(cn, cn, original=original, filer=original)
    assert _shown(original, p) == (False, "HALL_ADMIN")
    assert _shown(cn_admin, p) == (True, "HALL_ADMIN")


def test_a_judge_off_duty_leaves_it_to_the_hall_administrator(cn, cn_admin):
    original = plan.officer("ats_original", "JUDGE", cn)
    p, _filed = _requested(cn, cn, original=original)
    original.is_active = False
    original.save(update_fields=["is_active"])
    assert _shown(cn_admin, p) == (True, "HALL_ADMIN")
    # The hall serving a stop reads the plan; the decision is the home hall's.
    assert _shown(plan.officer("ats_eg_admin", "ADMIN", plan.tenant("EG_DUAT")), p) == (False, "HALL_ADMIN")
    officer_client(cn_admin).post(f"/api/v1/sentence-plans/{p.pk}/requests/{_filed['id']}/decide/",
                                  {"decision": "REJECT", "reason": "否"}, format="json")
    assert _shown(cn_admin, p) == (False, None)
