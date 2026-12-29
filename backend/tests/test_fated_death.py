"""阳寿核对(2026-10-24 用户决定):地府灵魂死在生死簿所记阳寿之前 = 横死，先入枉死城，到应死日前审判不能认领。"""
from datetime import date, timedelta

import pytest

from apps.core.problems import field_errors
from apps.judgment import claims
from apps.judgment.claims import ClaimRefusedError
from apps.souls.models import Soul, SoulState
from tests.city_god_support import default_city_god, die_and_send_on, sent_on

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _hall_has_a_city_god(cn_tenant):
    """地府开案要有城隍收案(2026-10-29);这里测的是阳寿,案子收下就解送。"""
    default_city_god(cn_tenant)


def _soul(tenant, fated):
    soul = Soul.objects.create(name="张三", tenant=tenant, current_state=SoulState.ALIVE)
    if fated:
        soul.fated_death_year, soul.fated_death_month, soul.fated_death_day = fated.year, fated.month, fated.day
        soul.save()
    return soul


def test_dying_before_the_fated_date_holds_the_judgment(cn_tenant, judge_user):
    fated = date.today() + timedelta(days=400)
    judgment = die_and_send_on(_soul(cn_tenant, fated), death_date=date.today())
    assert judgment.untimely is True and judgment.held_until == fated
    with pytest.raises(ClaimRefusedError) as refused:
        claims.claim(judgment.pk, judge_user)
    assert refused.value.code == "held_until_fated_date"


def test_a_fated_date_the_death_check_cannot_compare_is_refused_on_entry(cn_tenant, admin_user):
    """Review #6 (2026-10-27): a BCE or year-only fated date was accepted and then silently ignored by `Soul.die`."""
    from tests.soul_account_support import officer_client

    soul = _soul(cn_tenant, None)
    client = officer_client(admin_user)
    url = f"/api/v1/souls/{soul.pk}/"
    for value in ({"year": -200, "month": 3, "day": 1}, {"year": 2030, "month": None, "day": None}):
        res = client.patch(url, {"fated_death_date": value}, format="json")
        assert res.status_code == 400 and "fated_death_date" in field_errors(res), res.data
    assert client.patch(url, {"fated_death_date": "2030-03-01"}, format="json").status_code == 200
    assert client.patch(url, {"fated_death_date": None}, format="json").status_code == 200


def test_a_case_opened_by_hand_for_a_living_soul_is_held_too(cn_tenant, admin_user, judge_user):
    """Review #7 (2026-10-27): `POST /judgment/` for an ALIVE soul skipped 枉死城. (A second open case stays allowed
    for ADMIN — user decision 2026-09-12, tests/test_admin_is_exempt_from_the_case_state_rules.py.)"""
    from tests.soul_account_support import officer_client

    fated = date.today() + timedelta(days=400)
    soul = _soul(cn_tenant, fated)
    client = officer_client(admin_user)
    res = client.post("/api/v1/judgment/", {"soul": str(soul.pk), "court": "第一殿"}, format="json")
    assert res.status_code == 201, res.data
    from apps.judgment.models import Judgment

    judgment = sent_on(Judgment.all_objects.get(pk=res.data["id"]))
    assert judgment.untimely is True and judgment.held_until == fated
    with pytest.raises(ClaimRefusedError) as refused:
        claims.claim(judgment.pk, judge_user)
    assert refused.value.code == "held_until_fated_date"


def test_no_fated_date_or_a_timely_death_is_judged_as_usual(cn_tenant, judge_user):
    plain = die_and_send_on(_soul(cn_tenant, None), death_date=date.today())
    assert plain.untimely is False and plain.held_until is None
    late = die_and_send_on(_soul(cn_tenant, date.today() - timedelta(days=1)), death_date=date.today())
    assert late.untimely is False
    claims.claim(late.pk, judge_user)


def test_a_held_judgment_cannot_be_concluded_by_any_path(cn_tenant):
    """2026-10-24: before, only claiming checked held_until; an in-process (workflow-driven, by=None) conclude
    went straight through."""
    from apps.judgment.services import JudgmentConclusionService

    judgment = die_and_send_on(_soul(cn_tenant, date.today() + timedelta(days=30)), death_date=date.today())
    with pytest.raises(ClaimRefusedError) as refused:
        JudgmentConclusionService.conclude_judgment(judgment, "PASSED")
    assert refused.value.code == "held_until_fated_date"


def test_correcting_the_fated_date_after_death_moves_the_hold(cn_tenant, admin_user):
    """F-DEATH-07 (2026-11-12): the hold was set once, at death. A 阳寿 entered or corrected afterwards left the
    case unheld (or held) while the soul page said otherwise."""
    from tests.soul_account_support import officer_client

    judgment = die_and_send_on(_soul(cn_tenant, None), death_date=date.today())
    assert (judgment.untimely, judgment.held_until) == (False, None)
    client = officer_client(admin_user)
    url = f"/api/v1/souls/{judgment.soul_id}/"
    fated = date.today() + timedelta(days=400)
    assert client.patch(url, {"fated_death_date": fated.isoformat()}, format="json").status_code == 200
    judgment.refresh_from_db()
    assert (judgment.untimely, judgment.held_until) == (True, fated)
    assert client.patch(url, {"fated_death_date": None}, format="json").status_code == 200
    judgment.refresh_from_db()
    assert (judgment.untimely, judgment.held_until) == (False, None)


def test_an_upheld_grievance_is_not_undone_by_a_date_edit(cn_tenant, admin_user):
    from apps.judgment.models import GrievanceStatus
    from tests.soul_account_support import officer_client

    judgment = die_and_send_on(_soul(cn_tenant, date.today() + timedelta(days=400)), death_date=date.today())
    judgment.grievance_status, judgment.held_until = GrievanceStatus.UPHELD, None
    judgment.save(update_fields=["grievance_status", "held_until"])
    later = date.today() + timedelta(days=800)
    res = officer_client(admin_user).patch(
        f"/api/v1/souls/{judgment.soul_id}/", {"fated_death_date": later.isoformat()}, format="json")
    assert res.status_code == 200, res.data
    judgment.refresh_from_db()
    assert judgment.held_until is None


def test_a_date_edit_does_not_newly_hold_a_claimed_case(cn_tenant, admin_user, judge_user):
    from tests.soul_account_support import officer_client

    judgment = die_and_send_on(_soul(cn_tenant, None), death_date=date.today())
    claims.claim(judgment.pk, judge_user)
    fated = date.today() + timedelta(days=400)
    res = officer_client(admin_user).patch(
        f"/api/v1/souls/{judgment.soul_id}/", {"fated_death_date": fated.isoformat()}, format="json")
    assert res.status_code == 400 and "death_date" in field_errors(res), res.data
    judgment.refresh_from_db()
    assert judgment.held_until is None
    assert Soul.objects.get(pk=judgment.soul_id).fated_death_year is None


def test_only_a_soul_of_diyu_records_a_fated_date(eu_tenant, admin_user):
    """2026-12-16: the serializer refused the Duat passage and the birth continent outside their civilization but
    stored a 阳寿 on any soul, where nothing reads it (枉死城 and the 勾魂牒 are Diyu's)."""
    from tests.soul_account_support import officer_client

    soul = Soul.objects.create(name="Dante", tenant=eu_tenant, current_state=SoulState.ALIVE)
    client = officer_client(admin_user)
    url = f"/api/v1/souls/{soul.pk}/"
    res = client.patch(url, {"fated_death_date": "2030-03-01"}, format="json")
    assert res.status_code == 400 and "fated_death_date" in field_errors(res), res.data
    soul.refresh_from_db()
    assert soul.fated_death_year is None
    assert client.patch(url, {"fated_death_date": None}, format="json").status_code == 200  # clearing stays allowed


def test_a_fated_date_before_the_birth_is_refused(cn_tenant, admin_user):
    """Walk 2026-12-30: it was stored, and the living soul stood on the 勾魂牒 list at once."""
    from tests.soul_account_support import officer_client

    soul = _soul(cn_tenant, None)
    url = f"/api/v1/souls/{soul.pk}/"
    client = officer_client(admin_user)
    assert client.patch(url, {"birth_date": "1960-05-01"}, format="json").status_code == 200
    res = client.patch(url, {"fated_death_date": "1900-01-01"}, format="json")
    assert res.status_code == 400 and "fated_death_date" in field_errors(res), res.data
    assert client.patch(url, {"fated_death_date": "2040-01-01"}, format="json").status_code == 200
