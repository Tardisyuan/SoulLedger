"""转世名额(用户 2027-01-01,`apps/reincarnation/seats.py`):一半按等候先后,一半每月 1 日开抢;占到的名额不收回。"""
import datetime

import pytest
from django.db import connection
from django.utils import timezone

from apps.events.models import SoulEvent
from apps.notifications.models import UserNotification
from apps.reincarnation import seats, services
from apps.reincarnation.models import Reincarnation
from apps.reincarnation.services import ReincarnationService, quota_usage
from apps.reincarnation.tasks import announce_grab_for_tenant
from apps.soul_accounts.models import RebirthApplication, SoulAccount
from apps.soul_push.models import PushDelivery, PushDevice, PushPreference
from apps.souls.models import Soul, SoulState
from tests.soul_account_support import officer_client, rebirth_ready_soul

pytestmark = pytest.mark.django_db

SEAT = "/api/v1/me/rebirth-applications/seat/"
LIST = "/api/v1/me/rebirth-applications/"
OPEN = datetime.datetime(2027, 3, 1, 12, 0, tzinfo=datetime.UTC)


@pytest.fixture(autouse=True)
def soup_is_asked_for(settings):
    settings.MENGPO_SOUP_REQUIRED = True


@pytest.fixture
def at(monkeypatch):
    def go(moment):
        monkeypatch.setattr(timezone, "now", lambda: moment)
    go(OPEN)
    return go


def _limit(tenant, n):
    tenant.settings = {**(tenant.settings or {}), "rebirth_monthly_quota": {"HUMAN": n}}
    tenant.save(update_fields=["settings"])


def _approved(tenant, name, day, soup=True):
    """A soul whose application was approved on `day` February."""
    account, client = rebirth_ready_soul(tenant, name=name)
    res = client.post(LIST, {"desired_form": "HUMAN"}, format="json")
    assert res.status_code == 201, res.data
    decided = datetime.datetime(2027, 2, day, tzinfo=datetime.UTC)
    RebirthApplication.objects.filter(pk=res.data["id"]).update(status="APPROVED", decided_at=decided)
    type(account.soul).all_objects.filter(pk=account.soul_id).update(soup_taken_at=decided if soup else None)
    return account.soul, client


def test_half_goes_by_waiting_order_and_half_is_taken_first_come(cn_tenant, at):
    late, late_client = _approved(cn_tenant, "丙", 20)
    first, first_client = _approved(cn_tenant, "甲", 1)
    third, third_client = _approved(cn_tenant, "丁", 21)
    _limit(cn_tenant, 2)

    state = late_client.get(LIST).data["seat"]
    assert (state["position"], state["queue_left"], state["grab_left"], state["can_grab"]) == (2, 1, 1, True)

    assert seats.allot_for_tenant(cn_tenant) == 1 and seats.allot_for_tenant(cn_tenant) == 0
    held = first_client.get(LIST).data["seat"]
    assert held["held"] == "QUEUE" and held["position"] is None
    assert UserNotification.objects.filter(params__kind="rebirth_seat_given").count() in (0, 1)

    # Not the front of the line: the one open place is the third soul's because it asked first.
    got = third_client.post(SEAT)
    assert got.status_code == 200 and got.data["held"] == "GRAB", got.data
    refused = late_client.post(SEAT)
    assert (refused.status_code, refused.data["code"]) == (409, "rebirth_grab_full")
    assert SoulEvent.objects.filter(event_type="REBIRTH_SEAT_TAKEN").count() == 2
    assert quota_usage(cn_tenant)["HUMAN"] == {"limit": 2, "used": 2, "held": 2}


def test_the_open_half_opens_at_its_hour_and_one_soul_holds_one(cn_tenant, at):
    _, client = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 4)
    at(OPEN - datetime.timedelta(seconds=1))
    state = client.get(LIST).data["seat"]
    assert state["reason"] == "rebirth_grab_not_open" and state["opens_at"].startswith("2027-03-01T12:00")
    assert state["room_opens_at"].startswith("2027-03-01T11:50")
    at(OPEN - seats.PREQUEUE - datetime.timedelta(seconds=1))
    assert client.post(SEAT).data["code"] == "rebirth_grab_not_open"
    at(OPEN)
    assert client.post(SEAT).status_code == 200
    assert client.post(SEAT).data["code"] == "rebirth_seat_held"


def _two_in_line(cn_tenant):
    """One open place, two souls after it."""
    clients = [_approved(cn_tenant, name, day)[1] for name, day in (("甲", 1), ("乙", 2))]
    _limit(cn_tenant, 2)
    return clients


def test_once_the_places_are_gone_nobody_waits_for_the_halls_lock(cn_tenant, at, monkeypatch):
    """Mutation: drop `_enter` -> the second soul reaches the lock."""
    first, second = _two_in_line(cn_tenant)
    assert first.post(SEAT).status_code == 200

    def reached(_soul):
        raise AssertionError("queued on the hall's row")

    with monkeypatch.context() as m:
        m.setattr(seats, "_lock_hall", reached)
        assert second.post(SEAT).data["code"] == "rebirth_grab_full"
    # A raised limit is open to all once the places are counted again.
    _limit(cn_tenant, 4)
    at(OPEN + datetime.timedelta(seconds=seats.BATCH_SECONDS))
    assert second.post(SEAT).status_code == 200


def test_a_soul_refused_inside_lets_the_next_one_in(cn_tenant, at, monkeypatch):
    first, second = _two_in_line(cn_tenant)

    def blocked(_soul):
        raise services.RebirthBlocked("open_judgment", "x")

    with monkeypatch.context() as m:
        m.setattr(services, "assert_may_be_reborn", blocked)
        assert first.post(SEAT).data["code"] == "open_judgment"
    assert second.post(SEAT).status_code == 200


def test_a_place_gone_under_the_lock_closes_the_room(cn_tenant, at, monkeypatch):
    """Let in, but the last place went while it waited for the hall's row: the next one is not sent after it."""
    first, second = _two_in_line(cn_tenant)
    lock = seats._lock_hall

    def gone(soul):
        m.setattr(seats, "left", lambda *_a: {"grab": 0})
        return lock(soul)

    def reached(_soul):
        raise AssertionError("queued on the hall's row")

    with monkeypatch.context() as m:
        m.setattr(seats, "_lock_hall", gone)
        assert first.post(SEAT).data["code"] == "rebirth_grab_full"
        m.setattr(seats, "_lock_hall", reached)
        assert second.post(SEAT).data["code"] == "rebirth_grab_full"


def _asks(client):
    data = client.post(SEAT).data
    return data.get("held") or (data["code"].removeprefix("rebirth_grab_"), data.get("ahead"))


def _after(seconds):
    return OPEN + datetime.timedelta(seconds=seconds)


def test_the_waiting_room_goes_in_by_number(cn_tenant, at, monkeypatch):
    """One goes in at a time: 乙, 丙 and 丁 wait in the order they asked; when the places are gone all hear it."""
    monkeypatch.setattr(seats, "BATCH", 1)
    first, second, third, fourth = (_approved(cn_tenant, n, d)[1] for d, n in enumerate("甲乙丙丁", 1))
    _limit(cn_tenant, 6)
    assert _asks(first) == "GRAB"
    told = [c.post(SEAT).data for c in (second, third, third, fourth)]
    assert [(d["code"], d["ahead"]) for d in told] == [("rebirth_grab_busy", n) for n in (1, 2, 2, 3)]
    assert [d["wait_seconds"] for d in told] == [5, 10, 10, 15] and told[0]["left"] == 3
    at(_after(5))
    assert _asks(third) == ("busy", 1)  # asks first, still after 乙
    assert _asks(second) == "GRAB"
    at(_after(10))
    assert _asks(third) == "GRAB"  # the last place: 丁 need not wait for the next count
    assert _asks(fourth) == ("full", None)


def test_who_came_before_the_opening_is_shuffled_and_who_came_after_queues_behind(cn_tenant, at, monkeypatch):
    """User 2027-01-01. Mutations: drop the shuffle -> always 1, 2, 3; draw it after the ticket is given -> 丁, who came
    at the opening, is shuffled in with the early ones."""
    monkeypatch.setattr(seats, "BATCH", 1)
    *early, late = (_approved(cn_tenant, n, d)[1] for d, n in enumerate("甲乙丙丁", 1))
    _limit(cn_tenant, 20)
    at(OPEN - seats.PREQUEUE)
    told = [c.post(SEAT).data for c in early]
    assert {d["code"] for d in told} == {"rebirth_grab_prequeue"} and "ahead" not in told[0]
    assert all(600 <= d["retry_after"] <= 600 + seats.BATCH_SECONDS for d in told)
    draws = iter([1, 1])  # shift 1, then step 2: tickets 1, 2, 3 become numbers 1, 3, 2
    monkeypatch.setattr(seats.secrets, "randbelow", lambda n: next(draws))
    at(OPEN)
    assert _asks(late) == ("busy", 3)  # first to ask at the opening, and the fourth number
    assert [_asks(c) for c in early] == ["GRAB", ("busy", 2), ("busy", 1)]


def test_every_early_soul_gets_a_number_of_its_own():
    from apps.core.cache import data_cache

    firsts = set()
    for n in (1, 2, 3, 7, 12):
        for turn in range(20):
            room = f"test-draw-{n}-{turn}"
            data_cache.delete(f"{room}:draw")
            data_cache.set(f"{room}:given", n, 60)
            early, step, shift = seats._draw(room)
            numbers = [(step * ticket + shift) % early + 1 for ticket in range(1, n + 1)]
            assert sorted(numbers) == list(range(1, n + 1))
            if n == 7:
                firsts.add(numbers[0])
    assert len(firsts) > 2  # 20 draws of 7 landing on one or two values: about once in 10^9


def test_a_number_is_kept_for_five_minutes(cn_tenant, at, monkeypatch):
    """The cache runs on the real clock, so what is read here is how long it is asked to keep the number."""
    from apps.core.cache import data_cache

    soul, client = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 4)
    kept = []

    class Spy:
        def __getattr__(self, name):
            return getattr(data_cache, name)

        def set(self, key, value, seconds):
            if key.endswith(str(soul.pk)):
                kept.append(seconds)
            return data_cache.set(key, value, seconds)

    monkeypatch.setattr(seats, "data_cache", Spy())
    at(OPEN - datetime.timedelta(minutes=4))
    assert _asks(client) == ("prequeue", None)
    monkeypatch.setattr(seats, "_open_door", lambda *a: None)
    at(OPEN)
    assert _asks(client) == ("busy", 1)
    assert kept == [240 + 300, 300] and seats.ROOM_SECONDS > 300


def test_one_soul_waiting_alone_moves_on_at_the_pace_it_was_told(cn_tenant, at, monkeypatch):
    """Mutation: let one batch in however long nobody asked -> after 20 seconds three are still before it."""
    monkeypatch.setattr(seats, "BATCH", 1)
    clients = [_approved(cn_tenant, n, d)[1] for d, n in enumerate("甲乙丙丁戊", 1)]
    _limit(cn_tenant, 20)
    for client in clients:
        answer = client.post(SEAT)
    assert (answer.data["ahead"], answer.data["retry_after"]) == (4, 20)
    at(_after(20))
    assert _asks(clients[-1]) == "GRAB"


def test_a_soul_that_left_the_waiting_room_holds_nobody_up(cn_tenant, at, monkeypatch):
    monkeypatch.setattr(seats, "BATCH", 1)
    first, second, third = (_approved(cn_tenant, n, d)[1] for d, n in enumerate("甲乙丙", 1))
    _limit(cn_tenant, 6)
    first.post(SEAT), second.post(SEAT), third.post(SEAT)
    for step in (1, 2):  # 乙 never comes back
        at(OPEN + datetime.timedelta(seconds=step * seats.BATCH_SECONDS))
        answer = third.post(SEAT)
    assert answer.status_code == 200


def test_quiet_minutes_do_not_add_up_to_one_big_batch(cn_tenant, at, monkeypatch):
    """Mutation: drop the `min` with the numbers given -> the door has drifted open and 丁 walks in."""
    monkeypatch.setattr(seats, "BATCH", 2)
    clients = [_approved(cn_tenant, n, d)[1] for d, n in enumerate("甲乙丙丁", 1)]
    _limit(cn_tenant, 20)
    assert clients[0].post(SEAT).status_code == 200
    for step in (1, 2):  # one soul asks where two may go in
        at(OPEN + datetime.timedelta(seconds=step * seats.BATCH_SECONDS))
        seats._enter(cn_tenant, "HUMAN", 20, Soul(tenant=cn_tenant))
    at(OPEN + datetime.timedelta(seconds=3 * seats.BATCH_SECONDS))
    assert [c.post(SEAT).status_code for c in clients[1:]] == [200, 200, 409]


def test_a_long_line_is_numbered_once(cn_tenant, at, monkeypatch):
    monkeypatch.setattr(seats, "LONG_LINE", 1)
    first, second = _two_in_line(cn_tenant)
    assert first.get(LIST).data["seat"]["position"] == 1  # numbers the line
    with monkeypatch.context() as m:
        m.setattr(seats, "ahead_of", lambda *_: pytest.fail("counted again"))
        assert second.get(LIST).data["seat"]["position"] == 2


def test_without_redis_the_count_is_as_right(cn_tenant, at, monkeypatch):
    class Down:  # what `FailOpenRedisCache` answers during an outage
        get = set = add = incr = staticmethod(lambda *a, **k: None)

    monkeypatch.setattr(seats, "data_cache", Down)
    first, second = _two_in_line(cn_tenant)
    assert first.post(SEAT).status_code == 200
    assert second.post(SEAT).data["code"] == "rebirth_grab_full"


def test_no_soup_no_place(cn_tenant, at):
    _, client = _approved(cn_tenant, "甲", 1, soup=False)
    _limit(cn_tenant, 4)
    state = client.get(LIST).data["seat"]
    assert (state["position"], state["can_grab"], state["reason"]) == (None, False, "soup_not_taken")
    assert client.post(SEAT).data["code"] == "soup_not_taken"
    assert seats.allot_for_tenant(cn_tenant) == 0


@pytest.mark.parametrize("soup, reason", [(True, "waiting_for_hall"), (False, "soup_not_taken")])
def test_a_path_without_a_limit_says_what_is_still_needed(cn_tenant, at, soup, reason):
    _, client = _approved(cn_tenant, "甲", 1, soup=soup)
    state = client.get(LIST).data["seat"]
    assert (state["limit"], state["reason"], state["can_grab"]) == (None, reason, False)
    assert {state[k] for k in ("position", "queue_left", "grab_left", "opens_at", "held")} == {None}
    if soup:
        assert client.post(SEAT).data["code"] == "rebirth_path_unlimited"


def test_what_nobody_took_goes_by_waiting_order_a_week_after_the_opening(cn_tenant, admin_user, at):
    """User 2027-01-01. Limit 4: one taken in the App, two by order; a week on the one left is the line's."""
    souls = [_approved(cn_tenant, name, day) for name, day in (("甲", 1), ("乙", 2), ("丙", 3), ("丁", 4), ("戊", 5))]
    _limit(cn_tenant, 4)
    assert souls[4][1].post(SEAT).data["held"] == "GRAB"
    assert seats.allot_for_tenant(cn_tenant) == 2
    at(OPEN + datetime.timedelta(days=7) - datetime.timedelta(seconds=1))
    assert seats.allot_for_tenant(cn_tenant) == 0
    assert souls[2][1].get(LIST).data["seat"]["grab_left"] == 1

    at(OPEN + datetime.timedelta(days=7))
    state = souls[2][1].get(LIST).data["seat"]
    assert (state["position"], state["queue_left"], state["grab_left"], state["can_grab"], state["reason"]) == (
        1, 1, None, False, "rebirth_queue_only")
    refused = souls[3][1].post(SEAT)
    assert (refused.status_code, refused.data["code"]) == (409, "rebirth_queue_only")
    assert seats.allot_for_tenant(cn_tenant) == 1
    by_source = dict.fromkeys(("QUEUE", "GRAB"), 0)
    for source in RebirthApplication.objects.filter(seat_month__isnull=False).values_list("seat_source", flat=True):
        by_source[source] += 1
    assert by_source == {"QUEUE": 3, "GRAB": 1}
    assert RebirthApplication.objects.get(soul=souls[2][0]).seat_source == "QUEUE"
    assert quota_usage(cn_tenant)["HUMAN"] == {"limit": 4, "used": 4, "held": 4}
    assert seats.allot_for_tenant(cn_tenant) == 0


def test_the_hall_may_give_the_leftovers_to_the_front_of_the_line(cn_tenant, at):
    """The open half is the App's for a week; after it the officer need not wait for the daily allotment."""
    _, second, _ = (_approved(cn_tenant, name, day)[0] for name, day in (("甲", 1), ("乙", 2), ("丙", 3)))
    _limit(cn_tenant, 2)
    assert seats.allot_for_tenant(cn_tenant) == 1
    with pytest.raises(seats.SeatRefused):
        ReincarnationService.complete_rebirth(second)
    second.refresh_from_db()
    at(OPEN + datetime.timedelta(days=7))
    ReincarnationService.complete_rebirth(second)
    assert quota_usage(cn_tenant)["HUMAN"] == {"limit": 2, "used": 2, "held": 1}


def test_a_single_place_has_no_opening(cn_tenant, at):
    _, client = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 1)
    state = client.get(LIST).data["seat"]
    assert (state["queue_left"], state["grab_left"], state["opens_at"], state["reason"]) == (
        1, None, None, "rebirth_queue_only")


def test_the_officer_cannot_pass_over_the_line(cn_tenant, admin_user, at):
    _approved(cn_tenant, "甲", 1)
    behind, _ = _approved(cn_tenant, "乙", 2)
    _limit(cn_tenant, 2)
    officer = officer_client(admin_user)
    res = officer.post("/api/v1/reincarnation/reborn/", {"soul_id": str(behind.pk)}, format="json")
    assert (res.status_code, res.data["code"]) == (409, "rebirth_seat_required")
    behind.refresh_from_db()
    assert behind.current_state == SoulState.REINCARNATING
    # A soul with no application waits behind everyone in line.
    bare = Soul.objects.create(name="无申请", tenant=cn_tenant, current_state=SoulState.REINCARNATING,
                               soup_taken_at=timezone.now())
    with pytest.raises(seats.SeatRefused):
        ReincarnationService.complete_rebirth(bare, rebirth_form="HUMAN")


def test_a_place_kept_into_the_next_month_still_counts_against_its_own(
        cn_tenant, admin_user, at, django_capture_on_commit_callbacks):
    soul, client = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 2)
    assert client.post(SEAT).status_code == 200
    # Seven days on, the hall is told once; the place stays.
    at(OPEN + datetime.timedelta(days=7))
    with django_capture_on_commit_callbacks(execute=True):
        assert seats.remind_overdue(cn_tenant) == 1 and seats.remind_overdue(cn_tenant) == 0
    assert UserNotification.objects.filter(user=admin_user, params__kind="rebirth_seat_overdue").exists()
    assert client.get(LIST).data["seat"]["held"] == "GRAB"

    at(datetime.datetime(2027, 4, 2, tzinfo=datetime.UTC))
    row = officer_client(admin_user).get("/api/v1/reincarnation/awaiting/").data["results"][0]
    assert row["seat_source"] == "GRAB" and row["seat_held_until"].date() == datetime.date(2027, 3, 8)
    ReincarnationService.complete_rebirth(soul)
    done = Reincarnation.objects.get(soul=soul)
    assert (done.quota_month, done.quota_source) == (datetime.date(2027, 3, 1), "GRAB")
    assert quota_usage(cn_tenant)["HUMAN"] == {"limit": 2, "used": 0, "held": 0}
    assert RebirthApplication.objects.get(soul=soul).seat_month is None


def test_a_rebirth_on_another_path_gives_the_place_back(cn_tenant, at):
    soul, client = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 2)
    assert client.post(SEAT).status_code == 200
    ReincarnationService.complete_rebirth(soul, rebirth_form="ANIMAL", rebirth_form_reason="改道")
    assert quota_usage(cn_tenant)["HUMAN"]["used"] == 0


def test_the_opening_is_pushed_once_to_the_souls_in_line(cn_tenant, at):
    """Mutation: drop `waiting` or the month from the dedupe key -> a holder is told, or April tells nobody."""
    for name, day in (("甲", 1), ("乙", 2), ("丙", 3)):
        _approved(cn_tenant, name, day)
    _approved(cn_tenant, "丁", 4, soup=False)
    off, _ = _approved(cn_tenant, "戊", 5)
    PushPreference.objects.create(account=SoulAccount.objects.get(soul=off), soul=off, rebirth=False)
    for account in SoulAccount.objects.all():
        PushDevice.objects.create(account=account, soul=account.soul, token=f"ExponentPushToken[{account.pk}]",
                                  platform="ios", last_seen_at=timezone.now())
    _limit(cn_tenant, 2)
    assert seats.allot_for_tenant(cn_tenant) == 1  # 甲 holds the waiting half's place, and its phone says so
    given = PushDelivery.objects.get(kind="rebirth_seat_given")
    assert (given.soul.name, given.data["screen"]) == ("甲", "Applications")

    sent = PushDelivery.objects.filter(kind="rebirth_grab_open")
    at(OPEN - seats.PREQUEUE - datetime.timedelta(seconds=1))
    assert seats.announce_opening(cn_tenant) == 0 and not sent.exists()
    at(OPEN - seats.PREQUEUE)
    assert announce_grab_for_tenant(str(cn_tenant.pk)) == {"told": 2}
    assert announce_grab_for_tenant(str(cn_tenant.pk)) == {"told": 0}
    assert sorted(row.soul.name for row in sent) == ["丙", "乙"]
    assert {row.data["screen"] for row in sent} == {"Applications"}
    april = datetime.datetime(2027, 4, 1, 12, 0, tzinfo=datetime.UTC)
    at(april)
    PushDevice.objects.update(last_seen_at=april)  # a phone unused for a month is signed out
    assert seats.announce_opening(cn_tenant) == 2


def test_the_opening_is_told_a_batch_of_phones_at_a_time(cn_tenant, at, monkeypatch):
    for n, name in enumerate(("甲", "乙", "丙", "丁")):
        soul, _ = _approved(cn_tenant, name, n + 1)
        PushDevice.objects.create(account=SoulAccount.objects.get(soul=soul), soul=soul,
                                  token=f"ExponentPushToken[{n}]", platform="ios", last_seen_at=timezone.now())
    _limit(cn_tenant, 8)
    at(OPEN - seats.PREQUEUE)
    sent = []
    monkeypatch.setattr(seats.push, "SEND_BATCH", 3)
    monkeypatch.setattr(seats.push, "enqueue_on_commit", lambda ids: sent.append(len(ids)))
    told = seats.announce_opening(cn_tenant)
    assert sum(sent) == told == 4 and sent == [3, 1]


def test_no_open_place_no_push(cn_tenant, at):
    _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 1)  # the one place is the waiting half's
    assert seats.announce_opening(cn_tenant) == 0


def test_a_place_the_soul_took_itself_is_not_pushed(cn_tenant, at):
    _, client = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 2)
    assert client.post(SEAT).status_code == 200
    assert not PushDelivery.objects.filter(kind="rebirth_seat_given").exists()


PROPOSE = "/api/v1/reincarnation/propose-path/"
REBORN = "/api/v1/reincarnation/reborn/"


def _behind(cn_tenant):
    """乙 waits behind 甲 on a path with one queue place: there is none for it."""
    _approved(cn_tenant, "甲", 1)
    soul, client = _approved(cn_tenant, "乙", 2)
    _limit(cn_tenant, 2)
    return soul, client, RebirthApplication.objects.get(soul=soul)


def test_a_change_of_path_for_want_of_a_place_needs_the_souls_consent(
        cn_tenant, admin_user, at, django_capture_on_commit_callbacks):
    """用户 2027-01-01。Mutation: drop `assert_redirect_allowed` -> the first request is a 201."""
    soul, client, application = _behind(cn_tenant)
    officer = officer_client(admin_user)
    redirect = {"soul_id": str(soul.pk), "rebirth_form": "ANIMAL", "rebirth_form_reason": "人道名额已满"}
    refused = officer.post(REBORN, redirect, format="json")
    assert (refused.status_code, refused.data["code"]) == (409, "rebirth_path_consent_required"), refused.data
    assert (refused.data["desired_form"], refused.data["proposed_form"]) == ("HUMAN", None)

    with django_capture_on_commit_callbacks(execute=True):
        asked = officer.post(PROPOSE, {"soul_id": str(soul.pk), "rebirth_form": "ANIMAL", "reason": "人道名额已满"},
                             format="json")
    assert asked.status_code == 200, asked.data
    assert UserNotification.objects.filter(params__kind="rebirth_path_proposed").count() == 1
    shown = client.get(f"{LIST}{application.pk}/").data["path_change"]
    assert (shown["rebirth_form"], shown["reason"]) == ("ANIMAL", "人道名额已满")
    # Asked and not answered is still no.
    assert officer.post(REBORN, redirect, format="json").data["proposed_form"] == "ANIMAL"

    with django_capture_on_commit_callbacks(execute=True):
        answered = client.post(f"{LIST}{application.pk}/path-change/", {"accept": True}, format="json")
    assert answered.status_code == 200, answered.data
    assert (answered.data["desired_form"], answered.data["path_change"]) == ("ANIMAL", None)
    assert UserNotification.objects.filter(user=admin_user, params__kind="rebirth_path_accepted").exists()
    assert officer.post(REBORN, {"soul_id": str(soul.pk)}, format="json").status_code == 201
    assert Reincarnation.objects.get(soul=soul).rebirth_form == "ANIMAL"


def test_a_soul_that_declines_keeps_its_path_and_its_turn(cn_tenant, admin_user, at):
    soul, client, application = _behind(cn_tenant)
    officer = officer_client(admin_user)
    assert officer.post(PROPOSE, {"soul_id": str(soul.pk), "rebirth_form": "ANIMAL", "reason": "满"},
                        format="json").status_code == 200
    url = f"{LIST}{application.pk}/path-change/"
    answered = client.post(url, {"accept": False}, format="json")
    assert (answered.data["desired_form"], answered.data["path_change"]) == ("HUMAN", None)
    assert client.get(LIST).data["seat"]["position"] == 2
    assert client.post(url, {"accept": True}, format="json").data["code"] == "rebirth_path_not_proposed"
    refused = officer.post(REBORN, {"soul_id": str(soul.pk), "rebirth_form": "ANIMAL", "rebirth_form_reason": "满"},
                           format="json")
    assert refused.data["code"] == "rebirth_path_consent_required"


def test_what_may_be_proposed(cn_tenant, admin_user, at):
    soul, client, _application = _behind(cn_tenant)
    officer = officer_client(admin_user)

    def ask(**body):
        res = officer.post(PROPOSE, {"soul_id": str(soul.pk), "rebirth_form": "ANIMAL", "reason": "满", **body},
                           format="json")
        return res.status_code, res.data.get("code")

    assert ask(rebirth_form="HUMAN") == (400, "rebirth_path_same")
    assert ask(reason=" ")[0] == 400 and ask(rebirth_form="OTHER")[0] == 400
    assert client.post(SEAT).status_code == 200
    assert ask() == (409, "rebirth_seat_held")
    bare = Soul.objects.create(name="无申请", tenant=cn_tenant, current_state=SoulState.REINCARNATING)
    assert ask(soul_id=str(bare.pk)) == (409, "rebirth_not_approved")


def test_with_a_place_on_its_own_path_a_written_reason_is_enough(cn_tenant, admin_user, at):
    soul, _ = _approved(cn_tenant, "甲", 1)
    _limit(cn_tenant, 2)
    body = {"soul_id": str(soul.pk), "rebirth_form": "ANIMAL"}
    officer = officer_client(admin_user)
    assert officer.post(REBORN, body, format="json").data["code"] == "rebirth_form_reason_required"
    assert officer.post(REBORN, {**body, "rebirth_form_reason": "改道"}, format="json").status_code == 201


def test_who_arrives_while_the_door_is_being_opened_still_gets_the_place(cn_tenant, at):
    """Red on real PostgreSQL once (2027-01-01): of two at the same moment one was told "busy", the other "full"."""
    from apps.core.cache import data_cache

    first, second = _two_in_line(cn_tenant)
    door = f"rebirth-room:{cn_tenant.pk}:HUMAN:{int(OPEN.timestamp() // seats.BATCH_SECONDS)}"
    data_cache.set(door, 1, 10)  # somebody else is counting the places
    told = first.post(SEAT).data
    assert (told["code"], told["left"], told["retry_after"]) == ("rebirth_grab_busy", None, 1)
    data_cache.delete(door)
    assert _asks(second) == ("busy", 1)
    assert _asks(first) == "GRAB" and _asks(second) == ("full", None)


@pytest.mark.skipif(connection.vendor == "sqlite", reason="Requires real row-level locking (select_for_update)")
@pytest.mark.django_db(transaction=True)
def test_two_souls_at_once_cannot_both_take_the_last_place(cn_tenant, at):
    from tests.test_sentence_plan_concurrency import _race

    clients = {name: _approved(cn_tenant, name, day)[1] for name, day in (("甲", 1), ("乙", 2))}
    _limit(cn_tenant, 2)

    def press(client):
        """Like the App: told others are before it, the soul asks again."""
        for _ in range(10):
            res = client.post(SEAT)
            if res.data.get("code") != "rebirth_grab_busy":
                break
        return res.status_code

    results = _race({name: (lambda c=c: press(c)) for name, c in clients.items()})
    assert sorted(results.values()) == [200, 409], results
    assert RebirthApplication.objects.filter(seat_source="GRAB").count() == 1
