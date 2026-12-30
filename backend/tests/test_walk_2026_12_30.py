"""What the flow walk of 2026-12-30 found severe (S1–S6), each held where it broke."""
import pytest

from apps.actors.models import Actor
from apps.authentication.models import User
from apps.judgment.models import CityGod, Judgment
from apps.judgment.services import JudgmentConclusionService, JudgmentService, _withdrawn_case_stations
from apps.sentence_plan.models import SentenceNode
from apps.souls.models import Soul
from apps.tenants.models import Tenant
from apps.workflow.models import WorkflowTemplate
from apps.workflow.services import WorkflowService
from tests import sentence_plan_support as plan
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db


def _hall(code):
    return Tenant.objects.get(code=code)


def _user(name, role, tenant, **extra):
    return User.objects.create_user(username=name, password="x", role=role, tenant=tenant, **extra)


def _flow(tenant, by=None):
    soul = Soul.objects.create(name="受审魂", tenant=tenant)
    case = Judgment.objects.create(soul=soul, civilization=tenant.civilization, verdict="PASSED", is_final=True,
                                   tenant=tenant, concluded_by=by)
    return WorkflowService.create_from_judgment(case)


def _approve(user, node):
    return officer_client(user).post(f"/api/v1/workflows/{node.workflow_id}/approve_node/",
                                     {"node_id": str(node.pk), "verdict": "PASSED"}, format="json")


# ── S1 a stop naming a deity nobody acts as ──────────────────────────────────


def test_a_flow_of_named_deities_can_be_finished_by_the_halls_administrator(seeded):
    """The whole ten-court flow, final stop included: before, its last stop could be decided by nobody."""
    cn = _hall("CN_DIYU")
    flow, admin = _flow(cn), _user("w_admin", "ADMIN", cn)
    while (node := flow.get_current_node()) is not None and flow.status == "IN_PROGRESS":
        assert _approve(admin, node).status_code == 200, node.node_name
        flow.refresh_from_db()
    flow.refresh_from_db()
    assert flow.status == "COMPLETED"


def test_only_an_administrator_of_that_hall_stands_in(seeded):
    cn, eu = _hall("CN_DIYU"), _hall("EU_HEAVEN_HELL")
    node = _flow(cn).get_current_node()
    assert node.can_approve(_user("w_judge", "JUDGE", cn)) is False
    assert node.can_approve(_user("w_eu_admin", "ADMIN", eu)) is False
    assert node.can_approve(_user("w_civ_eu", "ADMIN", None, civilization="EUROPEAN")) is False
    assert node.can_approve(_user("w_civ_cn", "ADMIN", None, civilization="CHINESE")) is True
    assert node.can_approve(_user("w_system", "SYSTEM_ADMIN", None)) is True


def test_whoever_concluded_the_case_does_not_stand_in_for_its_review(seeded):
    cn = _hall("CN_DIYU")
    admin = _user("w_admin", "ADMIN", cn)
    node = _flow(cn, by=admin).get_current_node()
    assert node.can_approve(admin) is False
    assert node.can_approve(_user("w_admin2", "ADMIN", cn)) is True


def test_a_held_deity_is_nobody_elses_and_a_holder_who_may_not_approve_holds_nothing(seeded):
    cn = _hall("CN_DIYU")
    node, admin = _flow(cn).get_current_node(), _user("w_admin", "ADMIN", cn)
    guard = _user("w_guard", "GUARDIAN", cn, actor=node.approver_actor)
    assert node.can_approve(admin) is True and _approve(guard, node).status_code == 403
    king = _user("w_king", "JUDGE", cn, actor=node.approver_actor)
    assert node.can_approve(admin) is False and node.can_approve(king) is True
    assert WorkflowService.designated_users(node, cn.pk) == [king]


def test_the_stop_is_in_the_administrators_to_do_and_they_are_told(seeded):
    cn = _hall("CN_DIYU")
    admin, judge = _user("w_admin", "ADMIN", cn), _user("w_judge", "JUDGE", cn)
    node = _flow(cn).get_current_node()
    assert WorkflowService.designated_users(node, cn.pk) == [admin]

    def waiting(user):
        return officer_client(user).get("/api/v1/officer-app/todo/?kind=approval&offset=0").data

    assert str(node.workflow_id) in str(waiting(admin)) and str(node.workflow_id) not in str(waiting(judge))


def test_an_account_is_given_a_deity_of_its_own_hall_only(seeded):
    cn = _hall("CN_DIYU")
    admin, officer = _user("w_admin", "ADMIN", cn), _user("w_judge", "JUDGE", cn)
    king = Actor._base_manager.get(tenant=cn, name="转轮王")
    christ = Actor._base_manager.get(tenant=_hall("EU_HEAVEN_HELL"), name="Christ")
    client, url = officer_client(admin), f"/api/v1/users/{officer.pk}/"

    assert client.patch(url, {"actor": str(christ.pk)}, format="json").status_code == 400
    assert client.patch(url, {"actor": str(king.pk)}, format="json").status_code == 200
    assert client.get(url).data["actor"] == {"id": str(king.pk), "name": "转轮王", "name_en": king.name_en}
    assert client.patch(url, {"position": "判官"}, format="json").status_code == 200
    officer.refresh_from_db()
    assert officer.actor_id == king.pk  # a save that does not mention it leaves it
    assert client.patch(url, {"actor": None}, format="json").status_code == 200
    assert client.get(url).data["actor"] is None


# ── S2 the court and the deity a verdict is signed with ──────────────────────


@pytest.mark.parametrize("verdict,offence,court,king", [
    ("PASSED", "", "第十殿", "转轮王"), ("FAILED", "MURDER", "第九殿", "平等王"), ("FAILED", "TRADE_FRAUD", "第四殿", "五官王")])
def test_a_concluded_diyu_case_names_its_court_and_king(seeded, verdict, offence, court, king):
    cn = _hall("CN_DIYU")
    soul = Soul.objects.create(name="落印魂", tenant=cn, current_state="JUDGING")
    case = Judgment.objects.create(soul=soul, civilization="CHINESE", tenant=cn, offence=offence)
    JudgmentConclusionService.conclude_judgment(case, verdict, "判词", by=_user("w_judge", "JUDGE", cn))
    case.refresh_from_db()
    assert (case.court, case.judge.name) == (court, king)


def test_a_court_written_before_the_verdict_stays(seeded):
    cn = _hall("CN_DIYU")
    soul = Soul.objects.create(name="落印魂", tenant=cn, current_state="JUDGING")
    case = Judgment.objects.create(soul=soul, civilization="CHINESE", tenant=cn, court="第五殿")
    JudgmentConclusionService.conclude_judgment(case, "PASSED", "判词", by=_user("w_judge", "JUDGE", cn))
    case.refresh_from_db()
    assert case.court == "第五殿"


# ── S3 the halls a dispatch may name ─────────────────────────────────────────


def test_an_officer_is_offered_every_active_hall_as_a_target(seeded):
    cn, gr = _hall("CN_DIYU"), _hall("GR_HADES")
    Tenant.objects.filter(pk=gr.pk).update(is_active=False)
    Tenant.objects.filter(code="EG_DUAT").update(dispatch_enabled=False)
    rows = officer_client(_user("w_admin", "ADMIN", cn)).get("/api/v1/dispatch/records/target-halls/").data
    assert {r["tenant_code"]: r["dispatch_enabled"] for r in rows} == {
        "CN_DIYU": True, "EU_HEAVEN_HELL": True, "EG_DUAT": False}
    assert set(rows[0]) == {"tenant_id", "tenant_code", "tenant_name", "tenant_name_en", "dispatch_enabled"}
    refused = officer_client(_user("w_viewer", "VIEWER", cn)).get("/api/v1/dispatch/records/target-halls/")
    assert refused.status_code == 403


# ── S4 a case opened where the soul has moved to ─────────────────────────────


def test_a_case_opened_in_another_hall_leaves_the_first_halls_city_god_behind(seeded):
    cn, gr = _hall("CN_DIYU"), _hall("GR_HADES")
    god = CityGod.objects.create(tenant=cn, name="兜底城隍", is_default=True)
    soul = Soul.objects.create(name="调走的魂", tenant=cn, current_state="JUDGING")
    first = Judgment.objects.create(soul=soul, civilization="CHINESE", tenant=cn, city_god=god, city_god_status="SENT_ON")
    first.delete()
    assert _withdrawn_case_stations(soul)["city_god_status"] == "SENT_ON"  # same hall: it stands where it stood
    Soul.objects.filter(pk=soul.pk).update(tenant=gr)
    soul = Soul.all_objects.get(pk=soul.pk)
    case = JudgmentService.open_case(soul, actor=_user("w_minos", "JUDGE", gr), in_tenant=gr)
    assert (case.tenant_id, case.city_god_id, case.city_god_status) == (gr.pk, None, "")


# ── S5 a template belongs to a hall ──────────────────────────────────────────


def test_a_template_made_by_the_system_administrator_is_filed_under_a_hall(seeded):
    cn = _hall("CN_DIYU")
    client = officer_client(_user("w_system", "SYSTEM_ADMIN", None))
    body = {"name": "走查流程", "civilization": "CHINESE", "case_type": "SPECIAL"}
    made = client.post("/api/v1/workflow/templates/", body, format="json")
    assert made.status_code == 201 and made.data["tenant"] == cn.pk  # the only hall of that civilization
    second = Tenant.objects.create(code="CN_SECOND", display_name="二殿", declared_civilization="CHINESE")
    refused = client.post("/api/v1/workflow/templates/", {**body, "name": "乙"}, format="json")
    assert refused.status_code == 400 and "hall_required" in str(refused.data)
    wrong = client.post("/api/v1/workflow/templates/", {**body, "name": "乙", "tenant": _hall("GR_HADES").pk}, format="json")
    assert wrong.status_code == 400
    named = client.post("/api/v1/workflow/templates/", {**body, "name": "乙", "tenant": second.pk}, format="json")
    assert named.status_code == 201 and named.data["tenant"] == second.pk
    assert not WorkflowTemplate._base_manager.filter(tenant=None, name__in=["走查流程", "乙"]).exists()


# ── S6 who decides an AMEND request ──────────────────────────────────────────


def _amend(client, p, realm_code):
    return client.post(f"/api/v1/sentence-plans/{p.pk}/requests/",
                       {"kind": "AMEND", "changes": {"add": [{"realm_code": realm_code}]}}, format="json")


def test_the_officer_who_files_an_amendment_never_decides_it_and_only_the_original_judge_does(cn_tenant, eu_tenant):
    """A soul serving abroad: a home judge filed an extra stop and accepted it alone, twice over in the walk."""
    eg = Tenant.objects.create(code="EG_DUAT", display_name="Duat")
    soul, p = plan.planned(cn_tenant, [(eg, plan.stop_realm(eg), 5), (eu_tenant, plan.stop_realm(eu_tenant), 7)])
    plan.serve(soul, p, 1)
    plan.arrive(soul, p, 2)
    original, colleague = plan.officer("w_original", "JUDGE", cn_tenant), plan.officer("w_colleague", "JUDGE", cn_tenant)
    admin = plan.officer("w_admin", "ADMIN", cn_tenant)
    plan.judged_by(p, original)

    def decide(user, filed):
        return officer_client(user).post(f"/api/v1/sentence-plans/{p.pk}/requests/{filed.data['id']}/decide/",
                                         {"decision": "ACCEPT"}, format="json")

    stops = SentenceNode.all_objects.filter(plan=p)
    before = stops.count()
    filed = _amend(officer_client(colleague), p, plan.stop_realm(cn_tenant))
    assert filed.status_code == 201, filed.data
    assert decide(colleague, filed).data["code"] == "own_request"
    assert decide(admin, filed).data["code"] == "not_original_judge" and stops.count() == before
    assert decide(original, filed).status_code == 200 and stops.count() == before + 1

    # filed by the original judge: an officer who may reassign cases decides it, nobody else
    own = _amend(officer_client(original), p, plan.stop_realm(cn_tenant))
    assert decide(original, own).data["code"] == "own_request"
    assert decide(colleague, own).data["code"] == "not_original_judge"
    assert decide(admin, own).status_code == 200
