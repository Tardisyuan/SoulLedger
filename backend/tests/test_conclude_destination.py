"""审判台「戊 · 发落」:结案时判官自选目的地与刑期,候选目的地,以及队列的「上一件」。

- `POST /judgment/{id}/conclude/` 多了可选的 `destination_realm_id` / `term_years` / `eternal`;
  三个都不给时行为与以前一字不差。
- `GET /judgment/{id}/destinations/?candidate_verdict=` 列出这个裁决可去的门。
- `GET /judgment/previous/?at=<id>` 是 `next/` 的对称:同一个队列、同样的排除。

「可去的门」来自自动分派的路由函数本身(apps/disposition/destination.py),
这里钉住它与路由常量完整一致,改了路由而这里扫不全时会红。
"""
import datetime
import uuid
from unittest.mock import patch

import pytest
from django.utils import timezone

from apps.core.problems import field_errors
from apps.disposition.destination import allowed_realm_codes
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.judgment.models import Judgment, JudgmentKind
from apps.realms.models import Realm, SoulPathEntry
from apps.sentence_plan.models import SentenceNode
from apps.souls.models import Soul, SoulState
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db

HELL_5 = "DY_COURT_05_YANLUO"
HELL_9 = "DY_COURT_09_PINGDENG"


def _grant_judge():
    from apps.perm.models import Permission, Role, RolePermission

    role, _ = Role.objects.get_or_create(name="JUDGE", defaults={"display_name": "Judge"})
    for codename in ("judgment.read", "judgment.execute"):
        permission, _ = Permission.objects.get_or_create(
            codename=codename, defaults={"name": codename, "category": "judgment"})
        RolePermission.objects.get_or_create(role=role, permission=permission)


def _judge_client(django_user_model, tenant, name):
    _grant_judge()
    user = django_user_model.objects.create_user(username=name, password="x", role="JUDGE", tenant=tenant)
    return officer_client(user)


@pytest.fixture
def cn_judge(django_user_model, cn_tenant):
    return _judge_client(django_user_model, cn_tenant, "cn_desk_judge")


@pytest.fixture
def eu_judge(django_user_model, eu_tenant):
    return _judge_client(django_user_model, eu_tenant, "eu_desk_judge")


def _realm(code, tenant, civilization="CHINESE", *, eternal=False, capacity=None):
    return Realm.objects.create(
        realm_code=code, civilization=civilization, name_local=code, name_zh=code, realm_type="HELL",
        is_eternal=eternal, capacity=capacity, tenant=tenant,
    )


@pytest.fixture
def cn_realms(cn_tenant):
    return {
        # eternal=True is this fixture's, not the seed's (the seeded heaven is
        # not eternal — 福尽仍入轮回): it lets the copy test below see a True.
        "heaven": _realm("DY_01_HEAVEN", cn_tenant, eternal=True),
        "purgatory": _realm("DY_00_PURGATORY", cn_tenant),
        "hell2": _realm("DY_COURT_02_CHUJIANG", cn_tenant),
        "hell5": _realm(HELL_5, cn_tenant, capacity=1),
        "hell9": _realm(HELL_9, cn_tenant, eternal=True),
    }


def _case(tenant, name="发落之魂", at=None):
    soul = Soul.objects.create(name=name, tenant=tenant, current_state=SoulState.JUDGING)
    case = Judgment.objects.create(soul=soul, civilization=soul.civilization, court="第五殿", tenant=tenant)
    if at is not None:
        Judgment.all_objects.filter(pk=case.pk).update(created_at=at)
        case.refresh_from_db()
    return case


def _occupy(realm, tenant, n=1):
    for i in range(n):
        soul = Soul.objects.create(name=f"占位{i}", tenant=tenant, current_state=SoulState.DISPOSED)
        SoulPathEntry.all_objects.create(
            soul=soul, realm=realm, sequence=1, entered_at=timezone.now(), tenant=tenant)


def _conclude(client, case, **body):
    body = {"verdict": "FAILED", "notes": "判词", **body}
    if body["verdict"] == "FAILED":  # v4 D6:经接口结原审 FAILED 要理由;OTHER 不改罪目,路由不变
        body = {"fail_reasons": ["OTHER"], "fail_reason_note": "测", **body}
    return client.post(f"/api/v1/judgment/{case.id}/conclude/", body, format="json")


def _nothing_written(case):
    case.refresh_from_db()
    assert case.verdict is None and not case.is_final
    assert not Disposition.all_objects.filter(judgment=case).exists()
    assert case.soul.current_state == SoulState.JUDGING


# ── 允许集合就是路由函数的像 ─────────────────────────────────────────────────


def test_the_allowed_sets_are_the_whole_routing_image():
    D = DispositionService
    assert allowed_realm_codes("CHINESE", "FAILED") == frozenset(D.CHINESE_HELL_TIERS.values())
    # 地府判无罪不发落(用户 2026-10-29);「再审」的裁决(RETRY,地府、埃及的 PURGATORY)也不发落:没有门可选。
    assert allowed_realm_codes("CHINESE", "PASSED") == frozenset()
    assert allowed_realm_codes("CHINESE", "PURGATORY") == frozenset()
    assert allowed_realm_codes("GREEK", "PURGATORY") == {D.GR_ASPHODEL}  # 普通亡灵,2026-11-11
    assert allowed_realm_codes("GREEK", "RETRY") == frozenset()
    assert allowed_realm_codes("EUROPEAN", "PURGATORY") >= {D.EU_PURGATORY}  # 欧洲的炼狱是真正的去处
    assert allowed_realm_codes("EUROPEAN", "FAILED") == frozenset(D.EU_HELL_CIRCLES.values()) | {D.EU_ANTINFERNO}
    assert allowed_realm_codes("EGYPTIAN", "RETRY", "HEART_WEIGHING") == frozenset()
    assert allowed_realm_codes("EGYPTIAN", "PASSED", "HEART_WEIGHING") == {D.EG_AARU}
    assert allowed_realm_codes("GREEK", "FAILED") == {D.GR_TARTARUS}
    assert allowed_realm_codes("UNKNOWN", "FAILED") == frozenset()


# ── 不给 = 与以前一样 ────────────────────────────────────────────────────────


def test_omitted_is_the_automatic_routing_untouched(cn_judge, cn_realms):
    """不给三个字段:不进 resolve_placement,满员也照旧(自动分派从来不看容量)。"""
    _occupy(cn_realms["hell2"], cn_realms["hell2"].tenant)
    cn_realms["hell2"].capacity = 1
    cn_realms["hell2"].save()
    case = _case(cn_realms["hell2"].tenant)
    with patch("apps.disposition.destination.resolve_placement", side_effect=AssertionError("called")):
        response = _conclude(cn_judge, case)
    assert response.status_code == 200, response.data
    d = Disposition.all_objects.get(judgment=case)
    assert d.destination_realm_id == cn_realms["hell2"].pk  # 严重度 0 → 第二殿
    # 没写刑期 → 第二殿的默认刑期(2026-10-29,`disposition.default_terms`,工程设定 10 年)。
    assert (d.sentence_years, d.is_eternal) == (10, False)


def test_omitted_copies_eternal_off_the_routed_realm(cn_judge, cn_realms, cn_tenant):
    # 原来读 PASSED → 天道(夹具里标成永久);地府 PASSED 不再发落(2026-10-29),改让自动分派到的第二殿是永久的。
    Realm.objects.filter(pk=cn_realms["hell2"].pk).update(is_eternal=True)
    case = _case(cn_tenant)
    assert _conclude(cn_judge, case).status_code == 200
    d = Disposition.all_objects.get(judgment=case)
    assert (d.destination_realm_id, d.is_eternal, d.sentence_years) == (cn_realms["hell2"].pk, True, None)


def test_an_acquittal_in_diyu_writes_no_disposition(cn_judge, cn_realms, cn_tenant):
    """地府判无罪不发落(用户 2026-10-29):不建处置;给了发落就 400 `passed_has_no_destination`。"""
    case = _case(cn_tenant)
    refused = _conclude(cn_judge, case, verdict="PASSED", destination_realm_id=str(cn_realms["heaven"].pk))
    assert (refused.status_code, refused.data["code"]) == (400, "passed_has_no_destination")
    _nothing_written(case)
    assert _conclude(cn_judge, case, verdict="PASSED").status_code == 200
    assert not Disposition.all_objects.filter(judgment=case).exists()


# ── 选中的门 ────────────────────────────────────────────────────────────────


def test_a_chosen_destination_and_term_land_on_disposition_path_and_plan(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    realm = cn_realms["hell5"]
    response = _conclude(cn_judge, case, destination_realm_id=str(realm.pk), term_years=3)
    assert response.status_code == 200, response.data

    d = Disposition.all_objects.get(judgment=case)
    assert (d.destination_realm_id, d.sentence_years, d.is_eternal) == (realm.pk, 3, False)
    [open_stop] = SoulPathEntry.all_objects.filter(soul=case.soul, left_at__isnull=True)
    assert open_stop.realm_id == realm.pk
    assert open_stop.realm_id != cn_realms["hell2"].pk  # 不是自动分派的第二殿
    node = SentenceNode.objects.get(disposition_id=d.pk)
    assert (node.realm_code, node.sentence_years, node.is_eternal) == (HELL_5, 3, False)


def test_eternal_in_an_eternal_capable_realm(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, destination_realm_id=str(cn_realms["hell9"].pk), eternal=True)
    assert response.status_code == 200, response.data
    d = Disposition.all_objects.get(judgment=case)
    assert (d.destination_realm_id, d.is_eternal, d.sentence_years) == (cn_realms["hell9"].pk, True, None)


def test_a_term_without_a_destination_goes_to_the_routed_realm(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    assert _conclude(cn_judge, case, term_years=7).status_code == 200
    d = Disposition.all_objects.get(judgment=case)
    assert (d.destination_realm_id, d.sentence_years) == (cn_realms["hell2"].pk, 7)


def test_a_term_over_ten_times_the_default_needs_a_written_reason(cn_judge, cn_realms, cn_tenant):
    """用户 2027-01-01(1-U4):第二殿默认 10 年,100 年以内照收,再长要写理由。"""
    from apps.events.models import SoulEvent

    case = _case(cn_tenant)
    refused = _conclude(cn_judge, case, term_years=101, term_reason="  ")
    assert (refused.status_code, refused.data["code"]) == (400, "long_term_reason_required")
    _nothing_written(case)
    assert _conclude(cn_judge, case, term_years=101, term_reason="屡犯不改").status_code == 200
    created = SoulEvent.objects.get(soul=case.soul, event_type="DISPOSITION_CREATED")
    assert created.payload["term_reason"] == "屡犯不改"
    assert Disposition.all_objects.get(judgment=case).term_reason == "屡犯不改"  # 页面读的是这一列


def test_the_long_term_is_measured_where_the_picked_offence_sends_the_soul(cn_judge, cn_realms, cn_tenant):
    """复查 N1:年数按本次罪目的去处校验,不按选理由之前的。第二殿默认 10 年、第五殿 40 年。"""
    within = _case(cn_tenant)
    assert _conclude(cn_judge, within, term_years=400, fail_reasons=["ENVY"], fail_reason_note="").status_code == 200
    d = Disposition.all_objects.get(judgment=within)
    assert (d.destination_realm_id, d.sentence_years, d.term_reason) == (cn_realms["hell5"].pk, 400, "")

    over = _case(cn_tenant, "先登记妒忌")
    Judgment.all_objects.filter(pk=over.pk).update(offence="ENVY")
    refused = _conclude(cn_judge, over, term_years=101, fail_reasons=["MAIMING"], fail_reason_note="")
    assert (refused.status_code, refused.data["code"]) == (400, "long_term_reason_required")


def test_the_approval_page_reads_the_term_and_its_reason(cn_judge, cn_realms, cn_tenant, django_user_model):
    """复查 3 小1:批的人看得到刑期、默认年数与理由。"""
    from apps.workflow.models import ApprovalWorkflow
    from apps.workflow.serializers import ApprovalWorkflowSerializer

    case = _case(cn_tenant)
    assert _conclude(cn_judge, case, term_years=101, term_reason="屡犯不改").status_code == 200
    case.refresh_from_db()
    flow = ApprovalWorkflow.all_objects.create(soul=case.soul, judgment=case, workflow_name="复核", tenant=cn_tenant)
    assert ApprovalWorkflowSerializer().get_sentence(flow) == {
        "sentence_years": 101, "default_term_years": 10, "is_eternal": False, "term_reason": "屡犯不改"}


def test_ten_times_the_default_exactly_needs_none(cn_judge, cn_realms, cn_tenant):
    assert _conclude(cn_judge, _case(cn_tenant), term_years=100).status_code == 200


# ── 拒绝 ────────────────────────────────────────────────────────────────────


def test_a_realm_of_another_tenant_is_refused_as_not_found(cn_judge, cn_realms, cn_tenant, eu_tenant):
    """同文明、裁决也允许的门,只因不在本案租户里就被拒 —— 这一条守的是租户检查。"""
    foreign = _realm("DY_COURT_03_SONGDI", eu_tenant)
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, destination_realm_id=str(foreign.pk))
    assert (response.status_code, response.data["code"]) == (400, "realm_not_found")
    _nothing_written(case)


def test_a_realm_of_another_civilization_is_refused(cn_judge, cn_realms, cn_tenant):
    eu_hell = _realm("EU_HELL_9TH", cn_tenant, civilization="EUROPEAN")
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, destination_realm_id=str(eu_hell.pk))
    assert (response.status_code, response.data["code"]) == (400, "realm_not_found")
    _nothing_written(case)


def test_an_unknown_realm_is_refused(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, destination_realm_id=str(uuid.uuid4()))
    assert (response.status_code, response.data["code"]) == (400, "realm_not_found")


def test_a_realm_the_verdict_cannot_route_to_is_refused(cn_judge, cn_realms, cn_tenant):
    """FAILED 只能下殿;送上天被拒。这一条守的是裁决过滤。(原来用 PASSED → 第五殿;地府 PASSED 不再发落,2026-10-29。)"""
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, verdict="FAILED", destination_realm_id=str(cn_realms["heaven"].pk))
    assert (response.status_code, response.data["code"]) == (400, "realm_not_allowed")
    _nothing_written(case)


def test_a_full_realm_takes_a_chosen_soul_as_it_takes_a_routed_one(cn_judge, cn_realms, cn_tenant):
    """容量只是读数(2026-12-30):此前手选满了的门 409 `realm_full`,自动分派却照样往里送。"""
    _occupy(cn_realms["hell5"], cn_tenant)  # capacity 1
    case = _case(cn_tenant)
    assert _conclude(cn_judge, case, destination_realm_id=str(cn_realms["hell5"].pk)).status_code == 200
    assert Disposition.all_objects.get(judgment=case).destination_realm_id == cn_realms["hell5"].pk


def test_the_head_count_is_read_each_time(cn_realms, cn_tenant):
    """Mutation: put `@cache` back on `realm_held` (it sat there by accident) -> the second read is still 0."""
    from apps.disposition.destination import realm_held

    assert realm_held(cn_realms["hell5"].pk) == 0
    _occupy(cn_realms["hell5"], cn_tenant)
    assert realm_held(cn_realms["hell5"].pk) == 1
    SoulPathEntry.all_objects.filter(realm=cn_realms["hell5"]).update(left_at=timezone.now())
    assert realm_held(cn_realms["hell5"].pk) == 0


@pytest.mark.parametrize("body", [{"term_years": 3}, {"eternal": False}])
@pytest.mark.parametrize("picked", [True, False])
def test_an_eternal_realm_takes_no_term(cn_judge, cn_realms, cn_tenant, body, picked):
    """接口曾能把永恒的界域写成 3 年(走查 EU-2026-0028);自动分派到的永恒界域同样。"""
    Realm.objects.filter(pk=cn_realms["hell2"].pk).update(is_eternal=True)  # 自动分派到的那一殿
    door = {"destination_realm_id": str(cn_realms["hell9"].pk)} if picked else {}
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, **door, **body)
    assert (response.status_code, response.data["code"]) == (400, "term_not_applicable")
    _nothing_written(case)


def test_a_diyu_purgatory_verdict_takes_no_destination(cn_judge, cn_realms, cn_tenant):
    """地府的 PURGATORY 是再审(`hears_again`,2026-10-29):给了发落就 400 `retry_has_no_destination`。"""
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, verdict="PURGATORY", destination_realm_id=str(cn_realms["purgatory"].pk))
    assert (response.status_code, response.data["code"]) == (400, "retry_has_no_destination")
    _nothing_written(case)


@pytest.mark.parametrize("body, code", [
    ({"term_years": 3, "eternal": True}, "term_conflict"),
    ({"eternal": True}, "eternal_not_allowed"),  # 第五殿不是永恒之所
])
def test_term_and_eternal_combinations_refused(cn_judge, cn_realms, cn_tenant, body, code):
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, destination_realm_id=str(cn_realms["hell5"].pk), **body)
    assert (response.status_code, response.data["code"]) == (400, code)
    _nothing_written(case)


def test_eternal_with_the_routed_realm_not_eternal_is_refused(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, eternal=True)  # 自动分派到第二殿,非永恒
    assert (response.status_code, response.data["code"]) == (400, "eternal_not_allowed")


@pytest.mark.parametrize("term", [0, -1, 1.5, "三", True, 2**31, 100_001])
def test_a_term_that_is_not_a_positive_integer_is_refused(cn_judge, cn_realms, cn_tenant, term):
    case = _case(cn_tenant)
    response = _conclude(cn_judge, case, term_years=term)
    assert response.status_code == 400
    assert "term_years" in field_errors(response)
    _nothing_written(case)


def test_an_amendment_takes_no_destination(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    Judgment.all_objects.filter(pk=case.pk).update(kind=JudgmentKind.AMENDMENT)
    response = _conclude(cn_judge, case, destination_realm_id=str(cn_realms["hell5"].pk))
    assert (response.status_code, response.data["code"]) == (400, "destination_not_applicable")


def test_another_tenants_judgment_cannot_be_concluded_with_a_destination(eu_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    response = _conclude(eu_judge, case, destination_realm_id=str(cn_realms["hell5"].pk))
    assert response.status_code == 404
    _nothing_written(case)


# ── 候选目的地 ──────────────────────────────────────────────────────────────


def _options(client, case, verdict, **params):
    return client.get(f"/api/v1/judgment/{case.id}/destinations/", {"candidate_verdict": verdict, **params})


def test_the_picked_offence_decides_the_default_realm_and_its_default_term(cn_judge, cn_realms, cn_tenant):
    """复查 N1:理由在落印层里才选,去处与默认年数跟着它变。Mutation: 不读 `fail_reason` → 仍是第二殿、10 年。"""
    case = _case(cn_tenant)
    plain = _options(cn_judge, case, "FAILED").data
    assert (plain["default_realm_id"], plain["default_term_years"]) == (str(cn_realms["hell2"].pk), 10)
    picked = _options(cn_judge, case, "FAILED", fail_reason="ENVY").data
    assert (picked["default_realm_id"], picked["default_term_years"]) == (str(cn_realms["hell5"].pk), 40)
    case.refresh_from_db()
    assert not case.offence  # 只是问一问,不写


def test_options_are_filtered_by_verdict(cn_judge, cn_realms, cn_tenant, eu_tenant):
    _realm("DY_COURT_03_SONGDI", eu_tenant)  # 允许的码,但别的租户的:不列
    _occupy(cn_realms["hell5"], cn_tenant)
    case = _case(cn_tenant)

    failed = _options(cn_judge, case, "FAILED")
    assert failed.status_code == 200, failed.data
    codes = [o["realm_code"] for o in failed.data["options"]]
    assert set(codes) == {"DY_COURT_02_CHUJIANG", HELL_5, HELL_9}
    assert "DY_01_HEAVEN" not in codes and "DY_COURT_03_SONGDI" not in codes
    hell5 = next(o for o in failed.data["options"] if o["realm_code"] == HELL_5)
    assert (hell5["capacity"], hell5["occupancy"], hell5["is_eternal"]) == (1, 1, False)
    assert set(hell5) == {"id", "name", "realm_code", "kind", "capacity", "occupancy", "is_eternal",
                          "default_term_years", "blocked_reason"}
    assert hell5["default_term_years"] == 40
    assert str(failed.data["default_realm_id"]) == str(cn_realms["hell2"].pk)
    assert failed.data["default_term_years"] == 10  # 第二殿的默认刑期(工程设定)

    # 地府判无罪不发落(2026-10-29):没有可选的门,也没有默认。
    passed = _options(cn_judge, case, "PASSED")
    assert passed.data["options"] == [] and passed.data["default_realm_id"] is None


def test_not_applicable_is_the_rest_of_the_tenants_realms_and_conclude_refuses_them(
    cn_judge, cn_realms, cn_tenant, eu_tenant
):
    """The picker lists what the verdict cannot reach, disabled with the reason
    (第三类 F 组 2.5). Options and not_applicable are disjoint and together are
    every realm of this tenant and civilization — never another tenant's."""
    _realm("DY_COURT_03_SONGDI", eu_tenant)
    case = _case(cn_tenant)
    failed = _options(cn_judge, case, "FAILED").data
    allowed = {o["realm_code"] for o in failed["options"]}
    rest = {o["realm_code"] for o in failed["not_applicable"]}
    assert allowed.isdisjoint(rest)
    # DY_01_HEAVEN is no longer used (2026-10-29, review L): in neither list, not even greyed.
    assert "DY_01_HEAVEN" not in rest and "DY_01_HEAVEN" not in allowed
    assert "DY_COURT_03_SONGDI" not in rest  # another tenant's
    everything = set(Realm.all_objects.filter(
        tenant=cn_tenant, civilization=case.soul.civilization, is_deleted=False,
    ).exclude(realm_code="DY_01_HEAVEN").values_list("realm_code", flat=True))
    assert allowed | rest == everything and everything
    refused = cn_judge.post(
        f"/api/v1/judgment/{case.id}/conclude/",
        {"verdict": "FAILED", "notes": "判词", "fail_reasons": ["OTHER"], "fail_reason_note": "测",
         "destination_realm_id": str(cn_realms["heaven"].pk)}, format="json",
    )
    assert refused.data["code"] == "realm_not_allowed", refused.data


def test_options_need_a_real_verdict(cn_judge, cn_realms, cn_tenant):
    response = _options(cn_judge, _case(cn_tenant), "MAYBE")
    assert (response.status_code, response.data["code"]) == (400, "invalid_verdict")


def test_options_are_tenant_isolated(eu_judge, cn_realms, cn_tenant):
    assert _options(eu_judge, _case(cn_tenant), "FAILED").status_code == 404


def test_an_amendment_has_no_options(cn_judge, cn_realms, cn_tenant):
    case = _case(cn_tenant)
    Judgment.all_objects.filter(pk=case.pk).update(kind=JudgmentKind.AMENDMENT)
    response = _options(cn_judge, case, "FAILED")
    assert (response.data["options"], response.data["default_realm_id"]) == ([], None)
    assert response.data["not_applicable"] == []


# ── 欧洲三扇门认灵魂的登记 ──────────────────────────────────────────────────


@pytest.mark.parametrize("code, fact, reason", [
    ("EU_HELL_1ST", {"baptism": "UNBAPTISED"}, "needs_unbaptised"),
    ("EU_HELL_6TH", {"denied_immortality": True}, "needs_denied_immortality"),
    ("EU_ANTINFERNO", {"neutral_in_life": True}, "needs_neutral_life"),
])
def test_a_european_gate_needs_the_fact_on_the_souls_record(eu_judge, eu_tenant, code, fact, reason):
    gate = _realm(code, eu_tenant, civilization="EUROPEAN", eternal=True)
    fifth = _realm("EU_HELL_5TH", eu_tenant, civilization="EUROPEAN", eternal=True)
    case = _case(eu_tenant)
    # A baptised soul: recorded, and still not the fact any of the three needs.
    Soul.objects.filter(pk=case.soul_id).update(baptism="BAPTISED", denied_immortality=False, neutral_in_life=False)
    listed = _options(eu_judge, case, "FAILED").data
    assert [o["realm_code"] for o in listed["options"]] == [fifth.realm_code]
    assert {o["realm_code"]: o["blocked_reason"] for o in listed["not_applicable"]}[code] == reason
    refused = _conclude(eu_judge, case, destination_realm_id=str(gate.pk))
    assert (refused.status_code, refused.data["code"], refused.data["blocked_reason"]) == (
        400, "realm_not_allowed", reason)
    _nothing_written(case)

    Soul.objects.filter(pk=case.soul_id).update(**fact)
    listed = _options(eu_judge, case, "FAILED").data
    assert code in {o["realm_code"] for o in listed["options"]}
    assert code not in {o["realm_code"] for o in listed["not_applicable"]}
    done = _conclude(eu_judge, case, destination_realm_id=str(gate.pk))
    assert done.status_code == 200, done.data


# ── 上一件 ─────────────────────────────────────────────────────────────────


@pytest.fixture
def three(cn_tenant):
    t0 = timezone.now() - datetime.timedelta(days=3)
    return [_case(cn_tenant, name=f"第{i}件", at=t0 + datetime.timedelta(hours=i)) for i in range(3)]


def _prev(client, at, **params):
    return client.get("/api/v1/judgment/previous/", {"at": str(at), **params})


def _next(client, **params):
    return client.get("/api/v1/judgment/next/", params)


def _id(response):
    assert response.status_code == 200, response.data
    return response.data["judgment"] and response.data["judgment"]["id"]


def test_previous_walks_back_and_mirrors_next(cn_judge, three):
    a, b, c = three
    assert _id(_prev(cn_judge, c.id)) == str(b.id)
    assert _id(_prev(cn_judge, b.id)) == str(a.id)
    assert _id(_prev(cn_judge, a.id)) is None
    # 对称:从 x 往前一步得到 w,则从 w 往后一步(next 跳过 w 之前的与 w)得到 x。
    for w, x in ((a, b), (b, c)):
        back = _prev(cn_judge, x.id)
        assert _id(back) == str(w.id)
        assert back.data["position"] == _next(cn_judge, at=str(w.id)).data["position"]
        skips = [str(j.id) for j in three if j.created_at <= w.created_at]
        assert _id(_next(cn_judge, skip=",".join(skips))) == str(x.id)


def test_previous_carries_the_whole_decision_surface(cn_judge, three):
    response = _prev(cn_judge, three[1].id)
    assert response.data["soul"]["id"] == str(three[0].soul_id)
    assert (response.data["total"], response.data["position"]) == (3, 1)


def test_previous_excludes_deferred_unless_asked(cn_judge, three):
    a, b, c = three
    Judgment.all_objects.filter(pk=b.pk).update(deferred_at=timezone.now())
    assert _id(_prev(cn_judge, c.id)) == str(a.id)
    assert _id(_prev(cn_judge, c.id, include_deferred="true")) == str(b.id)


def test_previous_honours_skips_and_excludes_concluded(cn_judge, three, cn_realms):
    a, b, c = three
    assert _id(_prev(cn_judge, c.id, skip=str(b.id))) == str(a.id)
    assert _conclude(cn_judge, b).status_code == 200
    assert _id(_prev(cn_judge, c.id)) == str(a.id)


def test_previous_works_from_a_case_just_concluded(cn_judge, three, cn_realms):
    a, b, c = three
    assert _conclude(cn_judge, c).status_code == 200
    assert _id(_prev(cn_judge, c.id)) == str(b.id)


@pytest.mark.parametrize("at", ["", "not-a-uuid", str(uuid.uuid4())], ids=["empty", "not-a-uuid", "unknown-uuid"])
def test_previous_without_a_usable_anchor_is_an_empty_200(cn_judge, three, at):
    response = cn_judge.get("/api/v1/judgment/previous/", {"at": at})
    assert response.status_code == 200
    assert (response.data["judgment"], response.data["position"], response.data["total"]) == (None, None, 3)


def test_previous_is_tenant_isolated(cn_judge, eu_judge, three, eu_tenant):
    a, b, c = three
    # 别的租户看不见锚点,也就没有「之前」。
    assert _id(_prev(eu_judge, c.id)) is None
    # 别的租户更早的案子不会出现在这里。
    _case(eu_tenant, name="欧洲的案子", at=timezone.now() - datetime.timedelta(days=30))
    assert _id(_prev(cn_judge, a.id)) is None
    assert _prev(cn_judge, a.id).data["total"] == 3


# ── 下一件(next/?after=)────────────────────────────────────────────────────


def test_after_is_the_mirror_of_previous(cn_judge, three):
    a, b, c = three
    assert _id(_next(cn_judge, after=str(a.id))) == str(b.id)
    assert _id(_next(cn_judge, after=str(b.id))) == str(c.id)
    assert _id(_next(cn_judge, after=str(c.id))) is None
    # 不是 `skip=` 的队首:从 b 往后是 c,而 `skip=b` 给的是 a。
    assert _id(_next(cn_judge, skip=str(b.id))) == str(a.id)


def test_after_works_from_a_case_just_concluded(cn_judge, three, cn_realms):
    a, b, c = three
    assert _conclude(cn_judge, a).status_code == 200
    assert _id(_next(cn_judge, after=str(a.id))) == str(b.id)


def test_after_excludes_deferred_unless_asked(cn_judge, three):
    a, b, c = three
    Judgment.all_objects.filter(pk=b.pk).update(deferred_at=timezone.now())
    assert _id(_next(cn_judge, after=str(a.id))) == str(c.id)
    assert _id(_next(cn_judge, after=str(a.id), include_deferred="true")) == str(b.id)


@pytest.mark.parametrize("after", ["", "not-a-uuid", str(uuid.uuid4())], ids=["empty", "not-a-uuid", "unknown-uuid"])
def test_after_without_a_usable_anchor_is_an_empty_200(cn_judge, three, after):
    response = _next(cn_judge, after=after)
    assert response.status_code == 200
    assert (response.data["judgment"], response.data["position"], response.data["total"]) == (None, None, 3)


def test_after_is_tenant_isolated(cn_judge, eu_judge, three, eu_tenant):
    a, b, c = three
    # 别的租户看不见锚点,也就没有「之后」—— 哪怕它自己的队列里有排在锚点之后的案子;
    # 别的租户更晚的案子也不会出现在这里。
    _case(eu_tenant, name="欧洲的案子", at=timezone.now())
    assert _id(_next(eu_judge)) is not None
    assert _id(_next(eu_judge, after=str(a.id))) is None
    assert _id(_next(cn_judge, after=str(c.id))) is None


# ── 审计:自动值与所选值并排 ────────────────────────────────────────────────


def test_an_override_is_audited_with_the_automatic_realm_beside_it(cn_judge, cn_realms, cn_tenant):
    from apps.events.models import SoulEvent

    case = _case(cn_tenant)
    realm = cn_realms["hell5"]
    assert _conclude(cn_judge, case, destination_realm_id=str(realm.pk), term_years=3).status_code == 200
    payload = SoulEvent.objects.filter(soul=case.soul, event_type="DISPOSITION_CREATED").get().payload
    assert payload["overridden"] is True
    assert (payload["realm"], payload["auto_realm"], payload["sentence_years"]) == (HELL_5, "DY_COURT_02_CHUJIANG", 3)


def test_an_automatic_conclusion_carries_no_override_marker(cn_judge, cn_realms, cn_tenant):
    from apps.events.models import SoulEvent

    case = _case(cn_tenant)
    assert _conclude(cn_judge, case).status_code == 200
    payload = SoulEvent.objects.filter(soul=case.soul, event_type="DISPOSITION_CREATED").get().payload
    assert "overridden" not in payload and "auto_realm" not in payload
