"""Each role's main line, start to finish, through the HTTP API only and with only what that role holds.

Every rule on these roads has its own test; the flow walk of 2026-12-30 still found six roads nobody could finish
(no account could decide a final stop, no officer was offered a hall to dispatch to). So here nothing is built by
hand between two steps: what a step needs, the step before it left behind. A step that would need a row written
behind the API is a broken road.
"""
import re

import pytest
from django.core import mail
from django.db.models import F
from rest_framework.test import APIClient

from apps.core.dates import hall_today
from apps.disposition.models import Disposition
from apps.souls.models import Soul
from apps.tenants.models import Tenant
from tests import sentence_plan_support as plan
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db


class Officer:
    """An officer's session: `get` / `post` / `patch` that fail with the server's own words."""

    def __init__(self, role, hall, name=None):
        self.user = plan.officer(name or f"ml_{role.lower()}_{hall.code.lower() if hall else 'all'}", role, hall)
        self.client = officer_client(self.user)

    def __call__(self, method, path, body=None, expect=(200, 201)):
        res = getattr(self.client, method)(f"/api/v1/{path}", body, format=None if method == "get" else "json")
        assert res.status_code in expect, (method, path, res.status_code, getattr(res, "data", None))
        return res.data


def _hall(code):
    return Tenant.objects.get(code=code)


def _rows(data):
    return data["results"] if isinstance(data, dict) and "results" in data else data


def _registered_and_dead(admin, name, **fields):
    """Register a living soul, then its death; in Diyu the case goes past the city god first."""
    diyu = admin.user.tenant.code == "CN_DIYU"
    if diyu:
        admin("post", "judgment/city-gods/", {"name": "兜底城隍", "is_default": True})
    soul = admin("post", "souls/", {"name": name, "birth_date": "1900-03-01", **fields})
    admin("post", f"souls/{soul['id']}/die/", {"death_date": "1980-03-01"})
    if diyu:
        admin("post", f"judgment/city-god-cases/{_case_of(admin, soul['id'])}/send_on/", {"note": "查无冤情"})
    return soul["id"]


def _case_of(officer, soul_id):
    [case] = _rows(officer("get", f"judgment/?soul={soul_id}"))
    return case["id"]


def _walk_flow(judgment_id, *officers):
    [flow] = _rows(officers[0]("get", f"workflows/?judgment={judgment_id}"))
    _decide_every_stop(flow["id"], *officers)


def _decide_every_stop(flow_id, *officers):
    """Each stop by whichever of `officers` the server says may."""
    path = f"workflows/{flow_id}/"
    for _ in range(20):
        flow = officers[0]("get", path)
        if flow["status"] != "IN_PROGRESS":
            break
        may = [o for o in officers if o("get", path)["can_approve"]]
        assert may, f"nobody in the hall can decide this stop: {flow['current_node']}"
        may[0]("post", f"{path}approve_node/", {"verdict": "PASSED"})
    assert flow["status"] == "COMPLETED", flow["status"]


def _soul_signs_in(admin, soul_id):
    """Open the soul's account, hand over the first password, sign in with it and choose its own."""
    admin("post", "soul-accounts/accounts/provision/", {"soul_id": soul_id})
    [credential] = [c for c in _rows(admin("get", "soul-accounts/credentials/")) if str(c["soul"]) == soul_id]
    slip = admin("post", f"soul-accounts/credentials/{credential['id']}/reveal/")
    soul = APIClient()
    signed_in = soul.post("/api/v1/soul-auth/login/", {"soul_code": slip["soul_code"], "password": slip["password"]},
                          format="json")
    assert signed_in.status_code == 200, signed_in.data
    soul.credentials(HTTP_AUTHORIZATION=f"Bearer {signed_in.data['access']}")
    changed = soul.post("/api/v1/me/password/", {"old_password": slip["password"], "new_password": "Ferry-Coin-1980!"},
                        format="json")
    assert changed.status_code == 200, changed.data
    soul.credentials(HTTP_AUTHORIZATION=f"Bearer {changed.data['access']}")
    return soul


CONCLUDE = {
    "CN_DIYU": {"verdict": "FAILED", "fail_reasons": ["OTHER"], "fail_reason_note": "杀生"},
    "EU_HEAVEN_HELL": {"verdict": "PASSED"},
    "EG_DUAT": {"verdict": "PASSED"},
    "GR_HADES": {"verdict": "PASSED", "greek_account": "GORGIAS"},
}


@pytest.mark.parametrize("code", list(CONCLUDE))
def test_a_judge_takes_a_soul_from_registration_to_an_executed_sentence(seeded, code):
    hall = _hall(code)
    judge, admin = Officer("JUDGE", hall), Officer("ADMIN", hall)
    soul_id = _registered_and_dead(admin, "主线魂")
    case_id = _case_of(judge, soul_id)

    judge("post", f"judgment/{case_id}/claim/")
    for denial in judge("get", f"judgment/{case_id}/negative-confessions/")["items"]:  # Egypt's 42, heard before the seal
        judge("put", f"judgment/{case_id}/negative-confessions/{denial['ordinal']}/", {"truthful": True})
    judge("post", f"judgment/{case_id}/conclude/", {"notes": "判词", "create_workflow": True, **CONCLUDE[code]})
    _walk_flow(case_id, admin, judge)

    case = judge("get", f"judgment/{case_id}/")
    assert case["is_final"] and case["court"], case
    assert judge("get", f"souls/{soul_id}/")["current_state"] != "JUDGING"


def _sentenced(admin, judge, name, verdict, **fields):
    """A European soul judged, its flow passed and its sentence executed. Returns its id."""
    soul_id = _registered_and_dead(admin, name, **fields)
    case_id = _case_of(judge, soul_id)
    judge("post", f"judgment/{case_id}/claim/")
    judge("post", f"judgment/{case_id}/conclude/", {"notes": "判词", "create_workflow": True, "verdict": verdict})
    _walk_flow(case_id, admin, judge)
    [sentence] = [d for d in _rows(admin("get", f"disposition/?soul={soul_id}")) if str(d["soul"]) == soul_id]
    if not sentence["is_executed"]:
        admin("post", f"disposition/{sentence['id']}/execute/")
    return soul_id


def _offered(admin, soul_id):
    return {row["value"] for row in admin("get", f"workflows/case-types/?soul={soul_id}")}


def _timeline(officer, soul_id, event_type):
    return [e["payload"] for e in _rows(officer("get", f"events/?soul={soul_id}&event_type={event_type}"))]


def test_a_purgatory_review_sends_a_serving_soul_up_to_heaven(seeded):
    eu = _hall("EU_HEAVEN_HELL")
    judge, admin = Officer("JUDGE", eu), Officer("ADMIN", eu)
    second = Officer("JUDGE", eu, "ml_second_judge")  # three stops, three people (2-R10): the last is the administrator's
    soul_id = _sentenced(admin, judge, "炼狱魂", "PURGATORY")
    ask = {"soul": soul_id, "case_type": "PURGATORY_REVIEW", "reason": "涤罪已毕"}
    # It died in 1980 and its hundred years count from then (user 2027-01-01): put the start at this year first.
    terms = Disposition.all_objects.filter(soul_id=soul_id)
    terms.update(term_start_year=hall_today(eu).year)
    assert not {"PURGATORY_REVIEW", "CANONIZATION"} & _offered(admin, soul_id)
    assert admin("post", "workflows/start/", ask, expect=(409,))["code"] == "purgatory_review_too_early"
    # Eleven of its hundred years later.
    terms.update(term_start_year=F("term_start_year") - 11)
    assert "PURGATORY_REVIEW" in _offered(admin, soul_id)

    flow = admin("post", "workflows/start/", ask)
    _decide_every_stop(flow["id"], admin, judge, second)
    [ascent] = _timeline(admin, soul_id, "PURGATORY_ASCENDED")
    assert (ascent["via"], ascent["realm"]) == ("PURGATORY_REVIEW", "EU_HEAVEN")
    # Up there it is no longer a subject for a review, and it is one for canonization.
    assert "PURGATORY_REVIEW" not in _offered(admin, soul_id) and "CANONIZATION" in _offered(admin, soul_id)


def test_a_soul_in_heaven_is_canonized_once(seeded):
    eu = _hall("EU_HEAVEN_HELL")
    judge, admin = Officer("JUDGE", eu), Officer("ADMIN", eu)
    second = Officer("JUDGE", eu, "ml_second_judge")
    soul_id = _sentenced(admin, judge, "天国魂", "PASSED")
    assert judge("get", f"souls/{soul_id}/")["canonized_at"] is None

    ask = {"soul": soul_id, "case_type": "CANONIZATION", "reason": "德行昭著"}
    flow = admin("post", "workflows/start/", ask)
    _decide_every_stop(flow["id"], admin, judge, second)
    assert judge("get", f"souls/{soul_id}/")["canonized_at"]
    assert len(_timeline(judge, soul_id, "SOUL_CANONIZED")) == 1
    assert admin("post", "workflows/start/", ask, expect=(409,))["code"] == "already_canonized"


def test_a_heresy_trial_holds_the_seal_and_its_ruling_opens_the_sixth_circle(seeded):
    eu = _hall("EU_HEAVEN_HELL")
    judge, admin = Officer("JUDGE", eu), Officer("ADMIN", eu)
    soul_id = _registered_and_dead(admin, "异端魂")
    case_id = _case_of(judge, soul_id)
    judge("post", f"judgment/{case_id}/claim/")
    flow = admin("post", "workflows/start/", {"soul": soul_id, "case_type": "HERESY_TRIAL", "reason": "生前言灵魂随身而灭"})

    seal = {"notes": "判词", "create_workflow": True, "verdict": "FAILED", "fail_reasons": ["DENIED_IMMORTALITY"]}
    assert judge("get", f"judgment/{case_id}/")["conclude_refusal"] == "heresy_trial_open"
    assert judge("post", f"judgment/{case_id}/conclude/", seal, expect=(409,))["code"] == "heresy_trial_open"
    _decide_every_stop(flow["id"], admin, judge)

    assert judge("get", f"souls/{soul_id}/")["denied_immortality"] is True
    [ruling] = _timeline(judge, soul_id, "HERESY_TRIAL_DECIDED")
    assert (ruling["denied_immortality"], ruling["applied"]) == (True, True)
    assert judge("get", f"judgment/{case_id}/")["conclude_refusal"] == ""
    judge("post", f"judgment/{case_id}/conclude/", seal)
    [sentence] = _rows(admin("get", f"disposition/?soul={soul_id}"))
    assert "6" in str(sentence["realm_code"]), sentence


def test_a_dispatch_clerk_sends_a_soul_to_another_hall_which_takes_it_and_sends_it_home(seeded):
    cn, eg = _hall("CN_DIYU"), _hall("EG_DUAT")
    home, away = Officer("ADMIN", cn), Officer("ADMIN", eg)
    soul_id = _registered_and_dead(home, "调拨魂")

    halls = {h["tenant_code"]: h["tenant_id"] for h in home("get", "dispatch/records/target-halls/")}
    record = home("post", "dispatch/records/", {
        "soul": soul_id, "source_tenant": halls["CN_DIYU"], "target_tenant": halls["EG_DUAT"],
        "reason": "生前久居埃及，家人皆葬于彼处，请移交埃及冥界审理其生平功过。"})
    [waiting] = [r for r in _rows(away("get", "dispatch/records/proposed/")) if r["id"] == record["id"]]
    away("post", f"dispatch/records/{waiting['id']}/approve/")
    away("post", f"dispatch/records/{waiting['id']}/execute/")
    assert Soul.all_objects.get(pk=soul_id).tenant_id == eg.pk

    home("post", f"dispatch/records/{record['id']}/return-home/", {"reason": "提前回籍"})
    assert Soul.all_objects.get(pk=soul_id).tenant_id == cn.pk


def test_a_warrant_brings_in_a_soul_that_is_due(seeded):
    cn = _hall("CN_DIYU")
    admin = Officer("ADMIN", cn)
    admin("post", "judgment/city-gods/", {"name": "兜底城隍", "is_default": True})
    soul = admin("post", "souls/", {"name": "阳寿已尽", "birth_date": "1900-03-01", "fated_death_date": "1980-03-01"})
    warrant = admin("post", "dispatch/capture-warrants/", {"soul": soul["id"]})
    admin("post", f"dispatch/capture-warrants/{warrant['id']}/capture/")
    admin("post", f"dispatch/capture-warrants/{warrant['id']}/hand-over/")
    assert _case_of(Officer("JUDGE", cn), soul["id"])


def test_a_soul_signs_in_reads_its_verdict_and_has_it_heard_again(seeded):
    eu = _hall("EU_HEAVEN_HELL")
    judge, reviewer, admin = Officer("JUDGE", eu), Officer("JUDGE", eu, "ml_reviewer"), Officer("ADMIN", eu)
    soul_id = _registered_and_dead(admin, "申诉魂")
    case_id = _case_of(judge, soul_id)
    judge("post", f"judgment/{case_id}/claim/")
    judge("post", f"judgment/{case_id}/conclude/", {"notes": "判词", "create_workflow": True, "verdict": "PURGATORY"})
    _walk_flow(case_id, admin, judge)

    soul = _soul_signs_in(admin, soul_id)
    filed = soul.post("/api/v1/me/judgment-appeals/", {"judgment": case_id, "reason": "判词有误"}, format="json")
    assert filed.status_code == 201, filed.data

    reviewer("post", f"judgment/appeals/{filed.data['id']}/claim/")
    reviewer("post", f"judgment/appeals/{filed.data['id']}/decide/", {"outcome": "UPHELD", "note": "复核意见"})
    [mine] = _rows(soul.get("/api/v1/me/judgment-appeals/").data)
    assert mine["status"] != "PENDING", mine


def test_a_soul_found_innocent_applies_for_rebirth_and_is_born_again(seeded):
    cn = _hall("CN_DIYU")
    judge, admin = Officer("JUDGE", cn), Officer("ADMIN", cn)
    soul_id = _registered_and_dead(admin, "转世魂")
    case_id = _case_of(judge, soul_id)
    judge("post", f"judgment/{case_id}/claim/")
    judge("post", f"judgment/{case_id}/conclude/", {"notes": "判词", "create_workflow": True, "verdict": "PASSED"})
    _walk_flow(case_id, admin, judge)

    soul = _soul_signs_in(admin, soul_id)
    applied = soul.post("/api/v1/me/rebirth-applications/", {"desired_form": "HUMAN", "statement": "愿为人"},
                        format="json")
    assert applied.status_code == 201, applied.data
    row = admin("get", f"soul-accounts/rebirth-applications/{applied.data['id']}/")
    _decide_every_stop(row["workflow"], admin, judge)

    [waiting] = _rows(admin("get", "reincarnation/awaiting/"))
    assert soul_id in str(waiting)
    admin("post", "reincarnation/drink-soup/", {"soul_id": soul_id})
    admin("post", "reincarnation/reborn/", {"soul_id": soul_id})
    assert admin("get", f"souls/{soul_id}/")["current_state"] == "ALIVE"
    assert not _rows(admin("get", "reincarnation/awaiting/"))


def test_an_administrator_opens_a_hall_and_seats_an_officer_who_then_signs_in(
        seeded, client, django_capture_on_commit_callbacks):
    system = Officer("SYSTEM_ADMIN", None)
    system("post", "tenants/", {"code": "EU_SECOND", "display_name": "Second", "civilization": "EUROPEAN"})
    second = _hall("EU_SECOND")
    with django_capture_on_commit_callbacks(execute=True):
        made = system("post", "users/invite/", {"email": "judge@example.com", "role": "JUDGE", "tenant": "EU_SECOND"})
    [link] = re.findall(r"accept-invite\S*", mail.outbox[-1].body)
    uid, token = re.search(r"uid=([^&\s]+)", link)[1], re.search(r"token=([^&\s]+)", link)[1]
    accepted = client.post("/api/v1/auth/officer-invite/accept/",
                           {"uid": uid, "token": token, "new_password": "Ferry-Coin-1980!"}, "application/json")
    assert accepted.status_code == 200, accepted.data
    signed_in = client.post("/api/v1/auth/login/", {"username": made["username"], "password": "Ferry-Coin-1980!"},
                            "application/json")
    assert signed_in.status_code == 200, signed_in.data
    template = system("post", "workflow/templates/", {"name": "二殿流程", "civilization": "EUROPEAN",
                                                      "case_type": "ROUTINE", "tenant": second.pk})
    assert template["tenant"] == second.pk
