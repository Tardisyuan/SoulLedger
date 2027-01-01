"""What an officer may write onto a soul once its case, its warrant or its ledger says otherwise (walk 2026-12-30)."""
from datetime import date, timedelta

import pytest

from apps.authentication.models import User
from apps.core.problems import field_errors
from apps.dispatch import capture
from apps.dispatch.models import CaptureStatus, CaptureWarrant
from apps.events.models import SoulEvent
from apps.judgment import claims
from apps.souls.models import Soul, SoulState
from apps.souls.names import NAME_MAX
from apps.souls.record_models import SoulRecord
from tests.city_god_support import default_city_god
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db

TODAY = date.today()


@pytest.fixture
def cn_admin(cn_tenant):
    default_city_god(cn_tenant)
    return officer_client(User.objects.create_user(username="cn_admin", role="ADMIN", tenant=cn_tenant))


@pytest.fixture
def gr_tenant(db):
    from apps.tenants.models import Tenant

    return Tenant.objects.get_or_create(code="GR_HADES", defaults={"display_name": "Hades"})[0]


@pytest.fixture
def gr_admin(gr_tenant):
    return officer_client(User.objects.create_user(username="gr_admin", role="ADMIN", tenant=gr_tenant))


def _patch(client, soul, **body):
    return client.patch(f"/api/v1/souls/{soul.pk}/", body, format="json")


# ── the state is not a field ─────────────────────────────────────────────


def test_a_state_sent_with_an_edit_changes_nothing(cn_tenant, cn_admin):
    """Ignored like `civilization`, so a client may PUT back what it read; the edit form no longer offers it."""
    soul = Soul.objects.create(name="甲", tenant=cn_tenant)
    assert _patch(cn_admin, soul, current_state="DISPOSED", name="乙").status_code == 200
    soul.refresh_from_db()
    assert (soul.name, soul.current_state) == ("乙", SoulState.ALIVE)


# ── a warrant for a soul in the recycle bin ──────────────────────────────


@pytest.mark.parametrize(("act", "status", "body"), [
    ("capture", "ISSUED", {}), ("cancel", "ISSUED", {"reason": "误发"}), ("hand-over", "CAPTURED", {})])
def test_a_warrant_waits_while_its_soul_is_in_the_recycle_bin(cn_tenant, cn_admin, act, status, body):
    """Mutation: drop the deleted check from `capture._lock` -> SoulEventTargetError, a 500."""
    fated = TODAY - timedelta(days=1)
    soul = Soul.objects.create(name="牒", tenant=cn_tenant, fated_death_year=fated.year,
                               fated_death_month=fated.month, fated_death_day=fated.day)
    warrant = capture.issue(soul)
    if status == "CAPTURED":
        capture.capture(warrant.pk)
    soul.delete_with_cascade()
    url = f"/api/v1/dispatch/capture-warrants/{warrant.pk}/{act}/"
    res = cn_admin.post(url, body, format="json")
    assert (res.status_code, res.data["code"]) == (409, "soul_deleted")
    assert CaptureWarrant.all_objects.get(pk=warrant.pk).status == CaptureStatus(status)
    Soul.all_objects.filter(pk=soul.pk).update(is_deleted=False)
    assert cn_admin.post(url, body, format="json").status_code == 200


# ── an archived soul can still be read ───────────────────────────────────


def test_an_archived_soul_is_readable_and_nothing_else(cn_tenant, cn_admin):
    soul = Soul.objects.create(name="董卓", tenant=cn_tenant, current_state=SoulState.DISPOSED)
    Soul.all_objects.filter(pk=soul.pk).update(is_archived=True)
    for read in ("karma", "records", "path"):
        assert cn_admin.get(f"/api/v1/souls/{soul.pk}/{read}/").status_code == 200, read
    res = _patch(cn_admin, soul, name="改")
    assert (res.status_code, res.data["code"]) == (409, "soul_archived"), res.data
    record = {"record_type": "MERIT", "category": "CHARITY", "description": "d", "weight": 1}
    res = cn_admin.post(f"/api/v1/souls/{soul.pk}/add_record/", record, format="json")
    assert (res.status_code, res.data["code"]) == (409, "soul_archived"), res.data
    # A soul that does not exist, or is another hall's, is still simply not found.
    assert cn_admin.post("/api/v1/souls/00000000-0000-0000-0000-000000000000/add_record/", record,
                         format="json").status_code == 404
    listed = cn_admin.get("/api/v1/souls/").data["results"]
    assert str(soul.pk) not in {str(row["id"]) for row in listed}


# ── the death date after death ───────────────────────────────────────────


def test_the_death_date_stands_once_the_case_is_open(cn_tenant, cn_admin):
    soul = Soul.objects.create(name="乙", tenant=cn_tenant, birth_year=1950, birth_month=1, birth_day=1)
    # Alive: a date on file may be put right or taken off again.
    assert _patch(cn_admin, soul, death_date="2020-01-01").status_code == 200
    assert _patch(cn_admin, soul, death_date=None).status_code == 200
    soul.refresh_from_db()
    # Dead with no case yet (an import): still correctable, and the form is told so.
    Soul.objects.filter(pk=soul.pk).update(current_state=SoulState.JUDGING, death_year=2020, death_month=4, death_day=4)
    soul.refresh_from_db()
    assert _patch(cn_admin, soul, death_date="2020-04-05").data["death_date_locked"] is False
    Soul.objects.filter(pk=soul.pk).update(current_state=SoulState.ALIVE, death_year=None, death_month=None, death_day=None)
    soul.refresh_from_db()
    case = soul.die(death_date=date(2020, 5, 5))
    assert cn_admin.get(f"/api/v1/souls/{soul.pk}/").data["death_date_locked"] is True
    for value, code in ((None, "death_date_required"), ("2001-01-01", "death_date_fixed")):
        res = _patch(cn_admin, soul, death_date=value)
        assert res.status_code == 400 and [e["code"] for e in res.data["errors"]] == [code], res.data
        assert "death_date" in field_errors(res)
    # The form sends every field back; the same date is not a change. The fated date still moves the hold.
    fated = TODAY + timedelta(days=30)
    assert _patch(cn_admin, soul, name="乙二", death_date="2020-05-05",
                  fated_death_date=fated.isoformat()).status_code == 200
    soul.refresh_from_db()
    case.refresh_from_db()
    assert (soul.name, soul.death_date) == ("乙二", date(2020, 5, 5))
    assert (case.untimely, case.held_until) == (True, fated)


def test_a_dead_soul_without_a_case_may_have_its_date_corrected_but_not_cleared(cn_tenant, cn_admin):
    soul = Soul.objects.create(name="丙", tenant=cn_tenant, current_state=SoulState.DISPOSED, death_year=1900)
    assert _patch(cn_admin, soul, death_date=None).status_code == 400
    assert _patch(cn_admin, soul, death_date={"year": 1901}).status_code == 200


# ── one soul at a time, the import's natural key ─────────────────────────


def _create(client, **body):
    return client.post("/api/v1/souls/", {"name": "走查甲", "birth_date": "1950-01-01", **body}, format="json")


def test_a_namesake_with_the_same_birth_date_is_confirmed_first(cn_tenant, eu_tenant, cn_admin):
    Soul.objects.create(name="走查甲", tenant=eu_tenant, birth_year=1950, birth_month=1, birth_day=1)
    first = _create(cn_admin)
    assert first.status_code == 201, first.data  # another hall's namesake does not count
    again = _create(cn_admin)
    assert (again.status_code, again.data["code"]) == (409, "duplicate_soul")
    assert [row["id"] for row in again.data["existing"]] == [str(first.data["id"])]
    assert Soul.objects.filter(name="走查甲", tenant=cn_tenant).count() == 1
    assert _create(cn_admin, birth_date="1950-01-02").status_code == 201
    confirmed = _create(cn_admin, allow_duplicate=True)
    assert confirmed.status_code == 201 and "allow_duplicate" not in confirmed.data
    assert Soul.objects.filter(name="走查甲", tenant=cn_tenant).count() == 3


# ── a deed is on one side of the ledger ──────────────────────────────────


@pytest.mark.parametrize(("kind", "category", "status"), [
    ("MERIT", "MURDER", 400), ("DEMERIT", "CHARITY", 400),
    ("MERIT", "CHARITY", 201), ("DEMERIT", "MURDER", 201), ("MERIT", "OTHER", 201), ("DEMERIT", "OTHER", 201)])
def test_a_category_belongs_to_its_side(cn_tenant, cn_admin, kind, category, status):
    soul = Soul.objects.create(name="账", tenant=cn_tenant)
    res = cn_admin.post(f"/api/v1/souls/{soul.pk}/add_record/", {
        "record_type": kind, "category": category, "description": "d", "weight": 5}, format="json")
    assert res.status_code == status, res.data
    if status == 400:
        assert [(e["field"], e["code"]) for e in res.data["errors"]] == [("category", "category_side")]
        assert not SoulRecord.objects.filter(soul=soul).exists()


def test_an_old_mismatched_row_can_still_be_edited(cn_tenant, cn_admin):
    soul = Soul.objects.create(name="旧账", tenant=cn_tenant)
    row = SoulRecord.objects.create(soul=soul, record_type="MERIT", category="MURDER", description="旧", weight=1)
    url = f"/api/v1/souls/{soul.pk}/records/{row.pk}/"
    same = {"record_type": "MERIT", "category": "MURDER", "description": "改字"}
    assert cn_admin.patch(url, same, format="json").status_code == 200
    assert cn_admin.patch(url, {"category": "GREED"}, format="json").status_code == 400
    assert cn_admin.patch(url, {"record_type": "DEMERIT"}, format="json").status_code == 200


# ── the bank of Acheron: the rules of the Duat passage ───────────────────


def _ferry_events(soul):
    return [(e.payload["from"], e.payload["to"], e.payload["judgments"])
            for e in SoulEvent.objects.filter(soul=soul, event_type="FERRY_PASSAGE_CHANGED")]


def test_recording_the_fare_needs_assign_and_is_on_the_timeline(gr_tenant, gr_admin):
    guardian = officer_client(User.objects.create_user(username="aeacus", role="GUARDIAN", tenant=gr_tenant))
    soul = Soul.objects.create(name="NoFare", tenant=gr_tenant, ferry_passage="NO_FARE")
    case = soul.die(death_date=TODAY)
    assert _patch(guardian, soul, ferry_passage="").status_code == 403
    assert not _ferry_events(soul)
    assert _patch(guardian, soul, name="Nofare", ferry_passage="NO_FARE").status_code == 200  # unchanged: a plain edit
    assert _patch(gr_admin, soul, ferry_passage="").status_code == 200
    assert _ferry_events(soul) == [("NO_FARE", "", [str(case.pk)])]


def test_a_claimed_or_concluded_case_does_not_go_back_to_the_bank(gr_tenant, gr_admin):
    judge = User.objects.create_user(username="minos", role="JUDGE", tenant=gr_tenant)
    soul = Soul.objects.create(name="Asia", tenant=gr_tenant)
    case = soul.die(death_date=TODAY)
    assert _patch(gr_admin, soul, ferry_passage="UNBURIED").status_code == 200  # nobody has the case yet
    assert _patch(gr_admin, soul, ferry_passage="").status_code == 200
    before = _ferry_events(soul)
    claims.claim(case.pk, judge)
    res = _patch(gr_admin, soul, ferry_passage="UNBURIED")
    assert res.status_code == 400 and "ferry_passage" in field_errors(res), res.data
    case.refresh_from_db()
    case.conclude("PASSED")
    res = _patch(gr_admin, soul, ferry_passage="NO_FARE")
    assert res.status_code == 400 and "ferry_passage" in field_errors(res), res.data
    soul.refresh_from_db()
    assert soul.ferry_passage == "" and _ferry_events(soul) == before


def test_a_living_souls_burial_logs_nothing(gr_tenant, gr_admin):
    soul = Soul.objects.create(name="Alive", tenant=gr_tenant)
    assert _patch(gr_admin, soul, ferry_passage="UNBURIED").status_code == 200
    assert not _ferry_events(soul)


# ── 阳寿 behind an open warrant (user 2027-01-01) ────────────────────────


def _warranted(cn_tenant):
    fated = TODAY - timedelta(days=1)
    soul = Soul.objects.create(name="寿", tenant=cn_tenant, fated_death_year=fated.year,
                               fated_death_month=fated.month, fated_death_day=fated.day)
    return soul, capture.issue(soul)


@pytest.mark.parametrize("fated", ["2999-01-01", None])
def test_a_lifespan_is_not_moved_on_while_a_warrant_is_out(cn_tenant, cn_admin, fated):
    soul, warrant = _warranted(cn_tenant)
    res = _patch(cn_admin, soul, fated_death_date=fated)
    assert res.status_code == 400 and res.data["errors"][0]["code"] == "warrant_open", res.data
    assert _patch(cn_admin, soul, fated_death_date=str(TODAY - timedelta(days=9))).status_code == 200  # still ended
    capture.cancel(warrant.pk, "阳寿记错")
    assert _patch(cn_admin, soul, fated_death_date=fated).status_code == 200


@pytest.mark.parametrize("status", ["ISSUED", "CAPTURED"])
def test_a_warrant_is_not_served_on_a_soul_whose_lifespan_goes_on(cn_tenant, cn_admin, status):
    """Whatever moved it (an import, a race with the edit): the step itself looks again."""
    soul, warrant = _warranted(cn_tenant)
    if status == "CAPTURED":
        capture.capture(warrant.pk)
    Soul.all_objects.filter(pk=soul.pk).update(fated_death_year=2999)
    act = "capture" if status == "ISSUED" else "hand-over"
    res = cn_admin.post(f"/api/v1/dispatch/capture-warrants/{warrant.pk}/{act}/", {}, format="json")
    assert (res.status_code, res.data["code"]) == (409, "lifespan_not_ended")
    assert Soul.objects.get(pk=soul.pk).current_state == SoulState.ALIVE


def test_the_warrant_list_leaves_out_souls_in_the_recycle_bin(cn_tenant, cn_admin):
    soul, warrant = _warranted(cn_tenant)
    url = "/api/v1/dispatch/capture-warrants/"
    assert [w["id"] for w in cn_admin.get(url).data["results"]] == [str(warrant.pk)]
    soul.delete_with_cascade()
    assert cn_admin.get(url).data["results"] == []


def test_a_guardian_serves_a_warrant_but_neither_issues_nor_revokes_it(cn_tenant, cn_admin):
    soul, warrant = _warranted(cn_tenant)
    guardian = officer_client(User.objects.create_user(username="cap_guard", role="GUARDIAN", tenant=cn_tenant))
    url = "/api/v1/dispatch/capture-warrants/"
    assert guardian.post(url, {"soul": str(soul.pk)}, format="json").status_code == 403
    assert guardian.post(f"{url}{warrant.pk}/cancel/", {"reason": "x"}, format="json").status_code == 403
    assert guardian.post(f"{url}{warrant.pk}/capture/", {}, format="json").status_code == 200
    assert guardian.post(f"{url}{warrant.pk}/hand-over/", {}, format="json").status_code == 200
    assert Soul.objects.get(pk=soul.pk).current_state == SoulState.JUDGING


@pytest.mark.parametrize("given, kept", [
    ("\u202e甲\u200b魂\u2069", "甲魂"),
    ("甲\n魂\t", "甲 魂"),
    ("\U00013000\U00013430\U00013001", "\U00013000\U00013430\U00013001"),  # 圣书体的排版控制符是名字的一部分
    ("نه\u200cنگ", "نه\u200cنگ"),
])
def test_a_name_keeps_no_invisible_control_characters(cn_admin, given, kept):
    res = cn_admin.post("/api/v1/souls/", {"name": given, "civilization": "CHINESE"}, format="json")
    assert res.status_code == 201, res.data
    soul = Soul.objects.get(pk=res.data["id"])
    assert soul.name == kept
    assert _patch(cn_admin, soul, name="\u202e\u200b").status_code == 400  # nothing left of it


def test_a_name_has_a_length_a_list_can_show_and_an_old_long_one_keeps_working(cn_tenant, cn_admin):
    """R2-新8. The column holds 255; what is written now is capped at `NAME_MAX`."""
    url = "/api/v1/souls/"
    assert cn_admin.post(url, {"name": "甲" * NAME_MAX, "civilization": "CHINESE"}, format="json").status_code == 201
    res = cn_admin.post(url, {"name": "甲" * (NAME_MAX + 1), "civilization": "CHINESE"}, format="json")
    assert res.status_code == 400 and "name" in field_errors(res.data), res.data

    old = Soul.objects.create(name="乙" * 255, tenant=cn_tenant)
    assert _patch(cn_admin, old, name=old.name, description="改别的栏").status_code == 200
    assert _patch(cn_admin, old, name="丙" * 200).status_code == 400
