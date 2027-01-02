"""城隍初审(apps/judgment/city_gods.py,用户 2026-10-24 决定):按出身地分给城隍、解送之前十殿认领不了、
只有名下官员与殿管理员能办、租户隔离、别的文明不经城隍、横死的解送后仍押在枉死城。"""
from datetime import date, timedelta

import pytest

from apps.core.problems import field_errors
from apps.death_sync.models import TudiGod
from apps.events.models import SoulEvent
from apps.judgment import city_gods, claims
from apps.judgment.claims import ClaimRefusedError
from apps.judgment.models import CityGod, Judgment
from apps.judgment.services import JudgmentService
from apps.notifications.models import UserNotification
from apps.souls.models import Soul, SoulState
from tests import sentence_plan_support as sp
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db

GODS = "/api/v1/judgment/city-gods/"
CASES = "/api/v1/judgment/city-god-cases/"


def _dead(tenant, location="", fated=None):
    soul = Soul.objects.create(name="张三", tenant=tenant, current_state=SoulState.ALIVE, origin_location=location)
    if fated:
        soul.fated_death_year, soul.fated_death_month, soul.fated_death_day = fated.year, fated.month, fated.day
        soul.save()
    return soul.die(death_date=date.today())


@pytest.fixture
def hall(cn_tenant):
    clerk = sp.officer("clerk", "JUDGE", cn_tenant)
    return {
        "clerk": clerk,
        "judge": sp.officer("court_judge", "JUDGE", cn_tenant),
        "lead": sp.officer("lead", "ADMIN", cn_tenant),
        "zhejiang": CityGod.objects.create(tenant=cn_tenant, name="浙江都城隍", regions=["浙江"]),
        "hangzhou": CityGod.objects.create(tenant=cn_tenant, name="杭州府城隍", regions=["杭州"]),
    }


@pytest.fixture
def assigned(hall):
    hall["hangzhou"].officers.add(hall["clerk"])
    return hall


# ── 收案:按出身地 ──────────────────────────────────────────────────────


def test_the_most_specific_region_named_last_wins(hall, cn_tenant):
    assert _dead(cn_tenant, "浙江省杭州市").city_god == hall["hangzhou"]
    assert _dead(cn_tenant, "浙江宁波").city_god == hall["zhejiang"]
    judgment = _dead(cn_tenant, "浙江省杭州市")
    assert judgment.city_god_status == "PENDING"
    event = SoulEvent.objects.get(soul=judgment.soul, event_type="CITY_GOD_RECEIVED")
    assert event.payload["city_god_name"] == "杭州府城隍"


def test_no_match_goes_to_the_default_city_god_and_without_one_no_case_is_opened(hall, cn_tenant):
    """用户 2026-10-29:没有匹配也没有兜底城隍时不许开案(409 `no_city_god`),整笔回滚 —— 此前直接进十殿。"""
    from apps.realms.models import SoulPathEntry
    from apps.soul_accounts.models import SoulAccount

    soul = Soul.objects.create(name="无城隍", tenant=cn_tenant, current_state=SoulState.ALIVE,
                               origin_location="四川成都")
    events_before = list(SoulEvent.objects.filter(soul=soul).values_list("pk", flat=True))  # SOUL_CREATED
    with pytest.raises(city_gods.NoCityGodError) as refused:
        soul.die(death_date=date.today())
    assert refused.value.code == "no_city_god" and refused.value.status_code == 409
    soul = Soul.objects.get(pk=soul.pk)
    assert soul.current_state == SoulState.ALIVE and soul.death_year is None
    assert not Judgment.all_objects.filter(soul=soul).exists()
    assert not SoulAccount.objects.filter(soul=soul).exists()
    assert not SoulPathEntry.all_objects.filter(soul=soul).exists()
    assert list(SoulEvent.objects.filter(soul=soul).values_list("pk", flat=True)) == events_before

    default = CityGod.objects.create(tenant=cn_tenant, name="酆都城隍", is_default=True)
    assert _dead(cn_tenant, "四川成都").city_god == default
    assert _dead(cn_tenant, "").city_god == default


def test_every_way_of_opening_a_diyu_case_is_refused_without_a_city_god(hall, cn_tenant):
    """死亡登记(`/souls/{id}/die/`)、手开审判(`POST /judgment/` 给在世的灵魂)、土地公登记(与外部死亡同步同一条
    `DeathSyncService._process`)、勾魂交接:一律拒绝,什么都没写。手开那条走的是 `Soul.opening_fields`,不经
    `Soul.die` 的预检。"""
    from apps.death_sync.models import TudiGod
    from apps.death_sync.services import DeathSyncService
    from apps.dispatch import capture
    from apps.dispatch.models import CaptureWarrant

    lead = officer_client(hall["lead"])

    def alive(name):
        return Soul.objects.create(name=name, tenant=cn_tenant, current_state=SoulState.ALIVE,
                                   origin_location="四川成都", fated_death_year=2000, fated_death_month=1,
                                   fated_death_day=1)

    def untouched(soul):
        soul = Soul.objects.get(pk=soul.pk)
        return soul.current_state == SoulState.ALIVE and not Judgment.all_objects.filter(soul=soul).exists()

    died = alive("登记")
    res = lead.post(f"/api/v1/souls/{died.pk}/die/", {"death_date": "2026-09-01"}, format="json")
    assert (res.status_code, res.data["code"]) == (409, "no_city_god") and untouched(died)

    opened = alive("手开")
    res = lead.post("/api/v1/judgment/", {"soul": str(opened.pk), "court": "第一殿"}, format="json")
    assert (res.status_code, res.data["code"]) == (409, "no_city_god") and untouched(opened)

    tudi_soul = alive("土地")
    tudi = TudiGod.objects.create(tenant=cn_tenant, name="石桥村土地", regions=["石桥"])
    record = DeathSyncService.register_by_tudi(tudi, {"soul_lookup": {"soul_id": str(tudi_soul.pk)},
                                                      "death_date": "2026-10-01", "death_location": "石桥村",
                                                      "cause_of_death": "", "contact_email": ""})
    assert "{" not in record.error_message  # a sentence, not the repr of the problem body
    assert (record.status, record.error_code, record.judgment_id) == ("FAILED", "NO_CITY_GOD", None)
    assert untouched(tudi_soul)

    # 勾魂:发牒时就拒(2026-10-29),同一个 409 `no_city_god`;此前发牒、拘到都照走,到交接才拒。
    captured = alive("勾魂")
    with pytest.raises(city_gods.NoCityGodError):
        capture.issue(captured)
    assert untouched(captured)
    assert not CaptureWarrant.objects.filter(soul=captured).exists()

    # 设了兜底城隍,同一条土地公登记重试就过(NO_CITY_GOD 可重试,`RETRYABLE_ERRORS`)。
    CityGod.objects.create(tenant=cn_tenant, name="酆都城隍", is_default=True)
    retried = DeathSyncService.retry_failed(record.pk, cn_tenant)
    assert (retried.status, retried.error_code) == ("PROCESSED", "")
    assert Judgment.all_objects.get(soul=tudi_soul).city_god.name == "酆都城隍"


def test_the_city_gods_officers_are_told_after_commit(assigned, cn_tenant, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        _dead(cn_tenant, "杭州")
    note = UserNotification.objects.get(user=assigned["clerk"])
    assert note.notification_type == "CITY_GOD_CASE_RECEIVED" and "杭州府城隍" in note.message
    assert not UserNotification.objects.filter(user=assigned["judge"]).exists()


def test_other_civilizations_never_reach_a_city_god(hall, eu_tenant, cn_tenant):
    judgment = _dead(eu_tenant, "杭州")
    assert judgment.city_god is None and judgment.city_god_status == ""
    claims.claim(judgment.pk, sp.officer("eu_judge", "JUDGE", eu_tenant))


# ── 解送之前十殿认领不了 ────────────────────────────────────────────────


def test_the_courts_cannot_claim_reassign_or_conclude_before_it_is_sent_on(assigned, cn_tenant):
    judgment = _dead(cn_tenant, "杭州")
    judge = assigned["judge"]
    for attempt in (lambda: claims.claim(judgment.pk, judge),
                    lambda: claims.reassign(judgment.pk, judge, actor=assigned["lead"]),
                    lambda: claims.lock_for_conclude(judgment.pk, judge)):
        with pytest.raises(ClaimRefusedError) as refused:
            attempt()
        assert refused.value.code == "at_city_god"
    client = officer_client(judge)
    response = client.post(f"/api/v1/judgment/{judgment.pk}/claim/")
    assert response.status_code == 409 and response.data["code"] == "at_city_god"
    assert client.get("/api/v1/judgment/queue-counts/").data["total"] == 0
    assert client.get("/api/v1/judgment/", {"group": "unclaimed"}).data["count"] == 0

    sent = officer_client(assigned["clerk"]).post(f"{CASES}{judgment.pk}/send_on/", {"note": "查无冤情"}, format="json")
    assert sent.status_code == 200, sent.data
    assert sent.data["city_god_status"] == "SENT_ON" and sent.data["can_act"] is False
    assert client.get("/api/v1/judgment/queue-counts/").data["total"] == 1
    assert client.post(f"/api/v1/judgment/{judgment.pk}/claim/").status_code == 200
    assert SoulEvent.objects.filter(soul=judgment.soul, event_type="CITY_GOD_SENT_ON").count() == 1


def test_an_untimely_death_is_still_held_after_it_is_sent_on(assigned, cn_tenant):
    judgment = _dead(cn_tenant, "杭州", fated=date.today() + timedelta(days=400))
    city_gods.send_on(judgment.pk, assigned["clerk"])
    with pytest.raises(ClaimRefusedError) as refused:
        claims.claim(judgment.pk, assigned["judge"])
    assert refused.value.code == "held_until_fated_date"


# ── 谁能办 ──────────────────────────────────────────────────────────────


def test_only_the_city_gods_officers_or_a_hall_admin_act(assigned, cn_tenant):
    judgment = _dead(cn_tenant, "杭州")
    outsider = officer_client(assigned["judge"])
    listed = outsider.get(CASES).data["results"]
    assert [row["id"] for row in listed] == [str(judgment.pk)] and listed[0]["can_act"] is False
    refused = outsider.post(f"{CASES}{judgment.pk}/send_on/", {}, format="json")
    assert refused.status_code == 403 and refused.data["code"] == "not_city_god_officer"
    # 浙江都城隍名下的官员也不能办杭州府城隍的案子
    assigned["zhejiang"].officers.add(assigned["judge"])
    assert outsider.post(f"{CASES}{judgment.pk}/send_on/", {}, format="json").status_code == 403
    assert officer_client(assigned["clerk"]).get(CASES, {"mine": "true"}).data["count"] == 1
    assert officer_client(assigned["lead"]).post(f"{CASES}{judgment.pk}/send_on/", {}, format="json").status_code == 200
    again = officer_client(assigned["lead"]).post(f"{CASES}{judgment.pk}/send_on/", {}, format="json")
    assert again.status_code == 409 and again.data["code"] == "not_at_city_god"


def test_a_named_officer_without_judgment_execute_cannot_act(assigned, cn_tenant):
    """rbac-web L-4:解送 / 退回的接口要 judgment.execute;`may_act`(即 `can_act`)此前不看它,
    名下官员不持 execute 时按钮可点、接口 403。"""
    judgment = _dead(cn_tenant, "杭州")
    keeper = sp.officer("keeper", "GUARDIAN", cn_tenant)  # GUARDIAN 默认不持 judgment.execute
    assigned["hangzhou"].officers.add(keeper)
    assert city_gods.may_act(keeper, judgment) is False
    assert city_gods.may_act(assigned["clerk"], judgment) is True
    assert city_gods.may_act(assigned["lead"], judgment) is True


def test_return_needs_a_note_tells_the_admins_and_waits_for_the_correction(assigned, cn_tenant,
                                                                          django_capture_on_commit_callbacks):
    judgment = _dead(cn_tenant, "杭州")
    clerk = officer_client(assigned["clerk"])
    assert clerk.post(f"{CASES}{judgment.pk}/return/", {}, format="json").status_code == 400
    with django_capture_on_commit_callbacks(execute=True):
        returned = clerk.post(f"{CASES}{judgment.pk}/return/", {"note": "生辰不详"}, format="json")
    assert returned.status_code == 200 and returned.data["city_god_status"] == "RETURNED"
    assert UserNotification.objects.get(user=assigned["lead"]).notification_type == "CITY_GOD_CASE_RETURNED"
    assert SoulEvent.objects.filter(soul=judgment.soul, event_type="CITY_GOD_RETURNED").count() == 1
    assert clerk.post(f"{CASES}{judgment.pk}/return/", {"note": "再退"}, format="json").status_code == 409
    with pytest.raises(ClaimRefusedError):
        claims.claim(judgment.pk, assigned["judge"])
    # 没补好送回之前不能解送(走查 2 第 1 组小 17);送回之后可以,管理员那条「需要补正」也不再是未读。
    early = clerk.post(f"{CASES}{judgment.pk}/send_on/", {}, format="json")
    assert early.status_code == 409 and early.data["code"] == "correction_pending"
    with django_capture_on_commit_callbacks(execute=True):
        assert officer_client(assigned["lead"]).post(f"{CASES}{judgment.pk}/resubmit/").status_code == 200
    assert UserNotification.objects.get(user=assigned["lead"], notification_type="CITY_GOD_CASE_RETURNED").is_read
    assert clerk.post(f"{CASES}{judgment.pk}/send_on/", {}, format="json").status_code == 200


def test_a_return_put_right_before_its_notice_is_written_tells_nobody(assigned, cn_tenant, monkeypatch,
                                                                     django_capture_on_commit_callbacks):
    """The notice waits in the job table (worker behind, or down); the case is corrected meanwhile. Written later, it
    would stay unread: nothing marks it again."""
    from apps.scheduler import jobs
    from apps.scheduler.models import JobState, QueuedJob

    monkeypatch.setattr(jobs, "_send", lambda *a, **k: False)
    judgment, other = _dead(cn_tenant, "杭州"), _dead(cn_tenant, "杭州")
    clerk = officer_client(assigned["clerk"])
    with django_capture_on_commit_callbacks(execute=True):
        for case in (judgment, other):
            assert clerk.post(f"{CASES}{case.pk}/return/", {"note": "生辰不详"}, format="json").status_code == 200
    with django_capture_on_commit_callbacks(execute=True):
        assert officer_client(assigned["lead"]).post(f"{CASES}{judgment.pk}/resubmit/").status_code == 200
    for job_id in QueuedJob.objects.filter(state=JobState.QUEUED).values_list("pk", flat=True):
        jobs.run(job_id)
    told = UserNotification.objects.filter(notification_type="CITY_GOD_CASE_RETURNED")
    assert {n.related_id for n in told} == {str(other.pk)}  # the other case still waits for its correction


def test_transfer_is_for_hall_admins_and_stays_in_the_hall(assigned, cn_tenant, eu_tenant):
    judgment = _dead(cn_tenant, "杭州")
    body = {"city_god": str(assigned["zhejiang"].pk)}
    assert officer_client(assigned["clerk"]).post(f"{CASES}{judgment.pk}/transfer/", body,
                                                  format="json").status_code == 403
    moved = officer_client(assigned["lead"]).post(f"{CASES}{judgment.pk}/transfer/", body, format="json")
    assert moved.status_code == 200 and moved.data["city_god"] == assigned["zhejiang"].pk
    assert SoulEvent.objects.filter(soul=judgment.soul, event_type="CITY_GOD_RECEIVED").count() == 2
    foreign = CityGod.objects.create(tenant=eu_tenant, name="外殿")
    refused = officer_client(assigned["lead"]).post(f"{CASES}{judgment.pk}/transfer/",
                                                    {"city_god": str(foreign.pk)}, format="json")
    assert refused.status_code == 400 and refused.data["code"] == "invalid_city_god"


# ── 管理城隍 ────────────────────────────────────────────────────────────


def test_a_hall_admin_manages_city_gods_and_assigns_officers(hall, cn_tenant):
    lead = officer_client(hall["lead"])
    created = lead.post(GODS, {"name": "临安县城隍", "regions": ["临安", " ", "临安"],
                               "officer_ids": [hall["clerk"].pk]}, format="json")
    assert created.status_code == 201, created.data
    assert created.data["regions"] == ["临安"] and created.data["officers"][0]["id"] == hall["clerk"].pk
    taken = lead.post(GODS, {"name": "别的", "regions": ["杭州"]}, format="json")
    refusal = next(e for e in taken.data["errors"] if e.get("field") == "regions")
    assert taken.status_code == 400 and refusal["code"] == "region_taken"
    assert (refusal["region"], refusal["city_god"]) == ("杭州", "杭州府城隍")
    assert officer_client(hall["judge"]).post(GODS, {"name": "x"}, format="json").status_code == 403
    assert officer_client(hall["judge"]).get(GODS).data["count"] == 3
    judgment = _dead(cn_tenant, "杭州")
    busy = lead.delete(f"{GODS}{hall['hangzhou'].pk}/")
    assert busy.status_code == 409 and busy.data["code"] == "city_god_has_open_cases"
    city_gods.send_on(judgment.pk, hall["lead"])
    silent = lead.delete(f"{GODS}{hall['hangzhou'].pk}/")
    assert (silent.status_code, silent.data["code"]) == (400, "reason_required")
    assert lead.delete(f"{GODS}{hall['hangzhou'].pk}/", {"reason": "录重了"}, format="json").status_code == 204


def test_city_gods_are_per_hall_and_only_in_diyu(hall, cn_tenant, eu_tenant):
    eu_lead = officer_client(sp.officer("eu_lead", "ADMIN", eu_tenant))
    refused = eu_lead.post(GODS, {"name": "城隍"}, format="json")
    assert refused.status_code == 400 and refused.data["code"] == "city_gods_diyu_only"
    assert eu_lead.get(GODS).data["count"] == 0
    judgment = _dead(cn_tenant, "杭州")
    assert eu_lead.get(f"{CASES}{judgment.pk}/").status_code == 404
    assert eu_lead.post(f"{CASES}{judgment.pk}/send_on/", {}, format="json").status_code == 404
    outsider = sp.officer("eu_judge", "JUDGE", eu_tenant)
    bad = officer_client(hall["lead"]).patch(f"{GODS}{hall['hangzhou'].pk}/", {"officer_ids": [outsider.pk]},
                                             format="json")
    assert bad.status_code == 400 and "officer_ids" in field_errors(bad)
    assert not Judgment.objects.filter(city_god__tenant=eu_tenant).exists()


# ── 第五十三批:Design 要的几处 ────────────────────────────────────────


def test_a_case_names_the_region_that_decided_it_and_how_it_was_registered(assigned, cn_tenant):
    clerk = officer_client(assigned["clerk"])
    judgment = _dead(cn_tenant, "浙江省杭州市")
    row = clerk.get(f"{CASES}{judgment.pk}/").data
    assert (row["matched_region"], row["registered_via"]) == ("杭州", "OFFICER")
    CityGod.objects.create(tenant=cn_tenant, name="酆都城隍", is_default=True)
    assert clerk.get(f"{CASES}{_dead(cn_tenant, '四川').pk}/").data["matched_region"] is None


def test_the_editor_offers_the_halls_case_officers_to_admins_only(hall, cn_tenant, eu_tenant):
    sp.officer("eu_judge", "JUDGE", eu_tenant)
    choices = officer_client(hall["lead"]).get(f"{GODS}officer-choices/")
    assert choices.status_code == 200
    ids = {o["id"] for o in choices.data}
    assert {hall["clerk"].pk, hall["judge"].pk} <= ids and all(claims.is_assignable(sp_user, cn_tenant.pk)
                                                               for sp_user in _users(ids))
    assert officer_client(hall["judge"]).get(f"{GODS}officer-choices/").status_code == 403


def _users(ids):
    from apps.authentication.models import User

    return User.objects.filter(pk__in=ids)


def test_a_returned_case_is_listed_first_and_cannot_be_returned_again(assigned, cn_tenant):
    first, second = _dead(cn_tenant, "杭州"), _dead(cn_tenant, "杭州")
    city_gods.return_case(second.pk, assigned["clerk"], "生辰不详")
    ids = [r["id"] for r in officer_client(assigned["clerk"]).get(CASES).data["results"]]
    assert ids == [str(second.pk), str(first.pk)]
    detail = officer_client(assigned["clerk"]).get(f"{CASES}{second.pk}/").data
    assert detail["returned_at"] and detail["city_god_note"] == "生辰不详"
    assert officer_client(assigned["clerk"]).get(f"{CASES}{first.pk}/").data["returned_at"] is None
    with pytest.raises(city_gods.CityGodRefusedError):
        city_gods.return_case(second.pk, assigned["clerk"], "再退")


def test_a_city_god_without_officers_tells_the_hall_admins(hall, cn_tenant, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        _dead(cn_tenant, "杭州")
    note = UserNotification.objects.get(user=hall["lead"])
    assert note.notification_type == "CITY_GOD_CASE_RECEIVED"
    assert not UserNotification.objects.filter(user=hall["clerk"]).exists()


def test_city_god_notices_can_be_switched_off(assigned, cn_tenant, django_capture_on_commit_callbacks):
    assigned["clerk"].preferences = {"notifications": {"city_god": {"site": False}}}
    assigned["clerk"].save(update_fields=["preferences"])
    with django_capture_on_commit_callbacks(execute=True):
        _dead(cn_tenant, "杭州")
    assert not UserNotification.objects.filter(user=assigned["clerk"]).exists()


def test_the_officer_todo_has_a_city_god_group_for_its_officers_only(assigned, cn_tenant):
    from apps.officer_app import todo

    first, second = _dead(cn_tenant, "杭州"), _dead(cn_tenant, "杭州")
    city_gods.return_case(second.pk, assigned["clerk"], "生辰不详")
    group = todo.build(assigned["clerk"])["city_god"]
    assert group["count"] == 2 and [i["id"] for i in group["items"]] == [str(second.pk), str(first.pk)]
    assert group["items"][0]["city_god_status"] == "RETURNED"
    assert todo.build(assigned["lead"])["city_god"]["count"] == 0
    city_gods.send_on(first.pk, assigned["clerk"])
    assert todo.build(assigned["clerk"])["city_god"]["count"] == 1


# ── 已补正:退回的案子送回待初审 ─────────────────────────────────────────


def test_a_returned_case_corrected_goes_back_to_first_review_and_tells_its_officers(
        assigned, cn_tenant, django_capture_on_commit_callbacks):
    case = _dead(cn_tenant, "浙江省杭州市")
    lead = officer_client(assigned["lead"])
    early = lead.post(f"{CASES}{case.pk}/resubmit/")
    assert early.status_code == 409 and early.data["code"] == "not_at_city_god"  # 没退回过
    city_gods.return_case(case.pk, assigned["clerk"], "缺籍贯")
    UserNotification.objects.all().delete()
    # 名下官员自己不能替管理员说「已补正」:要 city_god.manage。
    assert officer_client(assigned["clerk"]).post(f"{CASES}{case.pk}/resubmit/").status_code == 403

    with django_capture_on_commit_callbacks(execute=True):
        response = lead.post(f"{CASES}{case.pk}/resubmit/")
    assert response.status_code == 200, response.data
    case.refresh_from_db()
    assert (case.city_god_status, case.city_god_note) == ("PENDING", "缺籍贯")
    [note] = UserNotification.objects.all()  # 只有名下官员,补正的管理员自己不收
    assert note.user_id == assigned["clerk"].pk and note.params["kind"] == "city_god_case_corrected"
    assert (note.related_resource, note.related_id) == ("judgment", str(case.pk)) and "{{" not in note.message
    events = SoulEvent.objects.filter(soul=case.soul, event_type="CITY_GOD_RECEIVED")
    assert sorted(bool(e.payload.get("corrected")) for e in events) == [False, True]
    # 仍在城隍处:十殿照旧认领不了。
    with pytest.raises(ClaimRefusedError) as refused:
        claims.claim(case.pk, assigned["judge"])
    assert refused.value.code == "at_city_god"


# ── 兜底只能换人;删掉的进回收站(走查 2 第 1 组 M3 / M6)────────────────────

BIN = "/api/v1/recycle-bin/"


def _restore(client, row):
    row.refresh_from_db()
    return client.post(f"{BIN}restore/", {"cascade_id": str(row.delete_cascade_id)}, format="json")


def _binned(client):
    return {(e["entity_type"], str(e["id"])) for e in client.get(BIN).data["results"]}


def test_the_default_city_god_is_replaced_never_just_switched_off_or_deleted(hall, cn_tenant):
    lead = officer_client(hall["lead"])
    default = CityGod.objects.create(tenant=cn_tenant, name="兜底城隍", is_default=True)
    off = lead.patch(f"{GODS}{default.pk}/", {"is_default": False}, format="json")
    assert off.status_code == 400
    assert next(e for e in off.data["errors"] if e["field"] == "is_default")["code"] == "default_required"
    gone = lead.delete(f"{GODS}{default.pk}/")
    assert gone.status_code == 409 and gone.data["code"] == "city_god_is_default"
    # Another one takes it over in one save.
    taken = lead.patch(f"{GODS}{hall['zhejiang'].pk}/", {"is_default": True}, format="json")
    assert taken.status_code == 200, taken.data
    assert list(CityGod.objects.filter(tenant=cn_tenant, is_default=True)) == [hall["zhejiang"]]
    assert lead.delete(f"{GODS}{default.pk}/", {"reason": "录重了"}, format="json").status_code == 204


def test_a_city_god_with_earth_gods_is_not_deleted_and_both_come_back_from_the_bin(hall, cn_tenant):
    lead, god = officer_client(hall["lead"]), hall["zhejiang"]
    tudi = TudiGod.objects.create(tenant=cn_tenant, name="青山土地", city_god=god)
    refused = lead.delete(f"{GODS}{god.pk}/")
    assert refused.status_code == 409 and refused.data["code"] == "city_god_has_tudi_gods"
    assert lead.delete(f"/api/v1/death-sync/tudi-gods/{tudi.pk}/", {"reason": "录重了"}, format="json").status_code == 204
    assert lead.delete(f"{GODS}{god.pk}/", {"reason": "录重了"}, format="json").status_code == 204
    assert {("tudi_god", str(tudi.pk)), ("city_god", str(god.pk))} <= _binned(lead)
    early = _restore(lead, tudi)
    assert early.status_code == 400 and early.data["code"] == "restore_city_god_deleted"
    # Its place was given to another meanwhile: refused, then restored once that place is free again.
    CityGod.objects.filter(pk=hall["hangzhou"].pk).update(regions=["杭州", "浙江"])
    assert _restore(lead, god).data["code"] == "region_taken"
    CityGod.objects.filter(pk=hall["hangzhou"].pk).update(regions=["杭州"])
    assert _restore(lead, god).status_code == 200
    assert _restore(lead, tudi).status_code == 200
    assert TudiGod.objects.get(pk=tudi.pk).city_god == god


def test_a_withdrawn_case_comes_back_from_the_bin_while_it_could_still_be_heard(hall, cn_tenant):
    lead = officer_client(hall["lead"])
    case = _dead(cn_tenant, "杭州")
    case.delete_or_raise(user=hall["lead"], reason="误开")
    assert ("judgment", str(case.pk)) in _binned(lead)
    assert _restore(lead, case).status_code == 200
    case.refresh_from_db()
    assert case.is_open
    # Another case of the soul is open now: one open case per soul.
    case.delete_or_raise(user=hall["lead"])
    second = JudgmentService.open_case(case.soul)
    assert _restore(lead, case).data["code"] == "open_case"
    second.delete_or_raise(user=hall["lead"])
    Soul.objects.filter(pk=case.soul_id).update(current_state=SoulState.LOST)
    assert _restore(lead, case).data["code"] == "restore_case_over"


def test_a_case_deleted_with_its_soul_is_not_a_bin_entry_of_its_own(hall, cn_tenant):
    lead = officer_client(hall["lead"])
    case = _dead(cn_tenant, "杭州")
    case.soul.delete_with_cascade(user=hall["lead"])
    assert ("soul", str(case.soul_id)) in _binned(lead) and ("judgment", str(case.pk)) not in _binned(lead)
    assert _restore(lead, case).status_code == 200
    case.refresh_from_db()
    assert case.is_open and Soul.objects.filter(pk=case.soul_id).exists()


def test_deleting_a_case_or_a_god_says_why_and_the_bin_shows_it(hall, cn_tenant):
    lead = officer_client(hall["lead"])
    tudi = TudiGod.objects.create(tenant=cn_tenant, name="钱塘土地")
    case = _dead(cn_tenant, "杭州")
    for url in (f"/api/v1/judgment/{case.pk}/", f"/api/v1/death-sync/tudi-gods/{tudi.pk}/"):
        silent = lead.delete(url)
        assert (silent.status_code, silent.data["code"]) == (400, "reason_required")
        assert lead.delete(url, {"reason": "录重了"}, format="json").status_code == 204
    shown = {(str(e["id"]), e["delete_reason"]) for e in lead.get(BIN).data["results"]}
    assert shown >= {(str(case.pk), "录重了"), (str(tudi.pk), "录重了")}
