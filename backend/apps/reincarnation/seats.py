"""Places in a path's monthly rebirth quota (user 2027-01-01).

A limited path (`Tenant.settings["rebirth_monthly_quota"]`) splits its month in two: the larger half goes by waiting
order, the other half is opened to be taken on the 1st at `GRAB_OPENS_HOUR` (the hall's time; the month too). What nobody
has taken `GRAB_FOR` after the opening goes by waiting order as well, until the month ends: `left` counts it with the
queue's from then on, the daily allotment gives it out (source QUEUE), and the App offers nothing to take. A limit of 1
has no open half. Places already taken keep their source. A place is held for the officer for
`HOLD` and is **not** taken back when the officer is late: the hall is reminded instead. One soul holds one place.

A held place is three columns on the approved `RebirthApplication` (`seat_month` / `seat_source` / `seat_held_at`), not a
table: one application is one soul's one life. The rebirth moves it to the `Reincarnation` row (`quota_month` /
`quota_source`), so a place of January used in February still counts against January.

WHO GETS A PLACE is decided in PostgreSQL, under the hall's row lock. Redis only keeps the waiting room before it
(`_enter`), so that a crowd does not queue on that lock holding the connections everybody else needs. Without Redis the
crowd queues there, first come first served, and the count is as right.

THE ORDER IN THE ROOM (user 2027-01-01). It opens `PREQUEUE` before the places do. Whoever is in it at the opening gets
a random number, so neither a fast line nor an early alarm buys a place; whoever comes later queues after them in the
order they came. A number is kept `KEEP_SECONDS` after its soul last asked. The numbers go in a batch at a time, and
once no place is left everybody is told so.

LOCK ORDER: soul, then hall. Never lock another soul while holding a hall row, so the daily allotment takes one
transaction per soul.
"""
import datetime
import math
import secrets

from django.conf import settings
from django.db import transaction
from django.db.models import Count, Exists, OuterRef, Q
from django.db.models.functions import Coalesce
from django.utils import timezone

from apps.core.cache import data_cache
from apps.core.dates import hall_month_start
from apps.core.problems import Problem
from apps.events.services import EventService
from apps.notifications import messages
from apps.reincarnation import services  # seats and services import each other: use both as modules, at call time
from apps.reincarnation.models import RebirthForm, Reincarnation
from apps.soul_accounts.models import RebirthApplication, RebirthApplicationStatus, SeatSource
from apps.soul_push import services as push
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant

GRAB_OPENS_HOUR = 20
GRAB_FOR = datetime.timedelta(days=7)

SEAT_REFUSALS = {
    "rebirth_not_approved": "The soul has no approved rebirth application in this life.",
    "rebirth_seat_held": "The soul already holds a place.",
    "rebirth_path_unlimited": "This path has no limit this month; no place is needed.",
    "rebirth_grab_not_open": "This month's open places are not released yet.",
    "rebirth_grab_prequeue": "The soul is in the waiting room; numbers are drawn at `opens_at`, ask again in `retry_after` seconds.",
    "rebirth_grab_full": "This month's open places are all taken.",
    "rebirth_queue_only": "This path's places go by waiting order now; none is open to be taken.",
    "rebirth_grab_busy": "Places are left and others are before the soul; ask again in `retry_after` seconds.",
    "rebirth_seat_required": "Souls ahead in line come first; for seven days after the opening the other half is kept to be taken in the App.",
}
HOLD = datetime.timedelta(days=7)
#: The waiting room lets the next batch in this often, counting the places left anew each time.
BATCH_SECONDS = 5
#: Souls in one batch at most: about what the hall's lock serves in that time (measured 2027-01-01).
BATCH = 100
#: The waiting room opens this long before the places do.
PREQUEUE = datetime.timedelta(minutes=10)
#: A number lapses when its soul has not asked for this long.
KEEP_SECONDS = 300
#: The room itself outlives its numbers; an empty one starts again at 1.
ROOM_SECONDS = KEEP_SECONDS + 60
#: The longest a waiting soul is told to stay quiet.
MAX_WAIT = 20
#: A line longer than this is numbered once every `LINE_SECONDS` and read from Redis: counting those ahead costs more
#: the longer the line, and at the opening everybody in it looks.
LONG_LINE = 1000
LINE_SECONDS = 30


class SeatRefused(Problem):
    """409, nothing written: the soul stays REINCARNATING."""

    def __init__(self, code, **extra):
        super().__init__(409, code, SEAT_REFUSALS[code], **extra)


def _month(hall) -> datetime.date:
    return hall_month_start(hall).date()


def grab_opens_at(hall):
    """This month's opening, past or not, by the hall's clock."""
    return hall_month_start(hall).replace(hour=GRAB_OPENS_HOUR)


def next_opening(hall):
    first = grab_opens_at(hall)
    if timezone.now() < first:
        return first
    return (first + datetime.timedelta(days=32)).replace(day=1)


def room_opens_at(hall):
    """When this month's waiting room opens, past or not."""
    return grab_opens_at(hall) - PREQUEUE


def queue_only(hall, limit) -> bool:
    """No open half: the limit is too small to have one, or this month's has been open for `GRAB_FOR`."""
    return limit < 2 or timezone.now() >= grab_opens_at(hall) + GRAB_FOR


def usage_by_form(hall) -> dict:
    """{form: {"queue": n, "grab": n, "held": n}}: places of this month taken by either half; `held` = not reborn yet."""
    month = _month(hall)
    out = {form: {"queue": 0, "grab": 0, "held": 0} for form in RebirthForm.values}

    def add(rows, held):
        for form, source, n in rows:
            # A rebirth done with no held place (no application, or first in line) is the waiting half's.
            out[form]["grab" if source == SeatSource.GRAB else "queue"] += n
            out[form]["held"] += n if held else 0

    add(RebirthApplication.objects.filter(soul__tenant=hall, seat_month=month).order_by()
        .values_list("desired_form", "seat_source").annotate(n=Count("pk")), True)
    add(Reincarnation.objects.filter(Q(quota_month__isnull=True) | Q(quota_month=month), tenant=hall,
                                     reincarnated_at__gte=hall_month_start(hall)).order_by()
        .values_list("rebirth_form", "quota_source").annotate(n=Count("pk")), False)
    return out


def left(hall, form, limit) -> dict:
    """{"queue": n, "grab": n, "total": n} still free this month. An odd limit gives its odd place to the queue.
    Under `queue_only` everything left is the queue's."""
    taken = usage_by_form(hall)[form]
    grab_size = limit // 2
    total = max(0, limit - taken["queue"] - taken["grab"])
    if queue_only(hall, limit):
        return {"total": total, "queue": total, "grab": 0}
    return {"total": total, "queue": min(total, max(0, limit - grab_size - taken["queue"])),
            "grab": min(total, max(0, grab_size - taken["grab"]))}


def waiting(hall, form):
    """Approved applications of `hall` with no place yet, longest waiting first: soup drunk where it is asked for."""
    rows = RebirthApplication.objects.filter(
        soul__tenant=hall, desired_form=form, status=RebirthApplicationStatus.APPROVED,
        soul__current_state=SoulState.REINCARNATING, soul__is_deleted=False, seat_source="",
    ).exclude(Exists(Reincarnation.objects.filter(soul=OuterRef("soul"), cycle_count__gt=OuterRef("cycle"))))
    if services.soup_civilization(hall.civilization) and getattr(settings, "MENGPO_SOUP_REQUIRED", True):
        rows = rows.filter(soul__soup_taken_at__isnull=False)
    # An application approved before `decided_at` was kept waits from the day it was filed.
    return rows.annotate(since=Coalesce("decided_at", "created_at")).order_by("since", "pk")


def held_until(application):
    return application.seat_held_at + HOLD if application.seat_held_at else None


def ahead_of(application, line) -> int:
    since = application.decided_at or application.created_at
    return line.filter(Q(since__lt=since) | Q(since=since, pk__lt=application.pk)).count()


def position_in_line(hall, form, application) -> int | None:
    """1 = next; None = not in line. In a long line up to `LINE_SECONDS` old."""
    base = f"rebirth-line:{hall.pk}:{form}"
    known = data_cache.get(f"{base}:{application.pk}")
    if known is not None:
        return known
    line = waiting(hall, form)
    if data_cache.add(base, 1, LINE_SECONDS):  # whoever comes first numbers the line for the others
        order = list(line.values_list("pk", flat=True))
        if len(order) > LONG_LINE:
            data_cache.set_many({f"{base}:{pk}": n for n, pk in enumerate(order, 1)}, LINE_SECONDS)
        return order.index(application.pk) + 1 if application.pk in order else None
    return ahead_of(application, line) + 1 if line.filter(pk=application.pk).exists() else None


def application_of(soul):
    """This life's approved application, or None."""
    return (RebirthApplication.objects.filter(soul=soul, cycle=soul.life_index, status=RebirthApplicationStatus.APPROVED)
            .order_by("-created_at").first())


#: An open question to the soul (`rebirth.propose_path`) goes with the wait it was about.
_PROPOSAL = {"proposed_form": "", "proposed_reason": "", "proposed_at": None}


def _set(application, **values):
    for field, value in values.items():
        setattr(application, field, value)
    application.save(update_fields=[*values, "updated_at"])


def _hold(application, soul, source):
    """Under the soul's and the hall's locks."""
    _set(application, seat_month=_month(soul.tenant), seat_source=source, seat_held_at=timezone.now(), **_PROPOSAL)
    EventService.log(soul, "REBIRTH_SEAT_TAKEN", {
        "application_id": str(application.pk), "rebirth_form": application.desired_form,
        "source": source, "month": application.seat_month.isoformat()[:7],
    })


def _lock_hall(soul):
    # NO KEY: an insert that points at the hall (every soul, case and event) need not wait for a grab.
    return Tenant.objects.select_for_update(no_key=True).get(pk=soul.tenant_id)


def _soup_missing(soul) -> bool:
    return bool(getattr(settings, "MENGPO_SOUP_REQUIRED", True) and services.needs_soup(soul) and soul.soup_taken_at is None)


def state_of(soul, application=None) -> dict | None:
    """What the soul sees once its application is approved: its held place, or its number in line and what is left to
    take (`grab_left` null = `queue_only`), or on a path without a limit (`limit` null) what it still waits for. None =
    no approved application this life. `application`: this life's, when the caller has it."""
    if soul.current_state != SoulState.REINCARNATING or soul.tenant_id is None:
        return None
    application = application or application_of(soul)
    if application is None:
        return None
    form, limit = application.desired_form, services.quota_of(soul.tenant).get(application.desired_form)
    nothing = {"rebirth_form": form, "held": None, "held_until": None, "limit": limit, "position": None,
               "queue_left": None, "grab_left": None, "opens_at": None, "room_opens_at": None, "can_grab": False, "reason": None}
    if application.seat_month is not None:
        return {**nothing, "held": application.seat_source, "held_until": held_until(application)}
    no_soup = _soup_missing(soul)
    if limit is None:
        return {**nothing, "reason": "soup_not_taken" if no_soup else "waiting_for_hall"}
    free, by_queue = left(soul.tenant, form, limit), queue_only(soul.tenant, limit)
    position = None if no_soup else position_in_line(soul.tenant, form, application)
    reason = None
    if no_soup:
        reason = "soup_not_taken"
    elif position is None:
        reason = "not_in_line"
    elif by_queue:
        reason = "rebirth_queue_only"
    elif timezone.now() < grab_opens_at(soul.tenant):
        reason = "rebirth_grab_not_open"
    elif free["grab"] <= 0:
        reason = "rebirth_grab_full"
    opens = next_opening(soul.tenant) if limit > 1 else None
    return {**nothing, "position": position, "queue_left": free["queue"], "grab_left": None if by_queue else free["grab"],
            "opens_at": opens, "room_opens_at": opens and opens - PREQUEUE, "can_grab": reason is None, "reason": reason}


def _may_grab(soul):
    """The soul's application, or the refusal that is its own affair."""
    application = application_of(soul)
    if application is None or soul.current_state != SoulState.REINCARNATING:
        raise SeatRefused("rebirth_not_approved")
    if application.seat_month is not None:
        raise SeatRefused("rebirth_seat_held")
    if _soup_missing(soul):
        raise services.SoupNotTaken()
    return application


def _open_limit(hall, form) -> int:
    limit = services.quota_of(hall).get(form)
    if limit is None:
        raise SeatRefused("rebirth_path_unlimited")
    if queue_only(hall, limit):
        raise SeatRefused("rebirth_queue_only")
    if timezone.now() < room_opens_at(hall):
        raise SeatRefused("rebirth_grab_not_open")
    return limit


def _ticket(room, soul, seconds) -> int | None:
    """The soul's place in the order of coming, kept `seconds` from now. None = no Redis."""
    mine = f"{room}:{soul.pk}"
    ticket = data_cache.get(mine)
    if ticket is None:
        data_cache.add(f"{room}:given", 0, seconds + 60)
        try:
            ticket = data_cache.incr(f"{room}:given")
        except ValueError:  # evicted between the two calls
            return None
    if ticket is not None:
        data_cache.set(mine, ticket, seconds)
        data_cache.touch(f"{room}:given", seconds + 60)
    return ticket


def _draw(room) -> tuple[int, int, int]:
    """(early, step, shift): how many came before the opening, and the shuffle that turns their tickets into numbers.
    Drawn by the first to ask after it, before any later ticket is given out."""
    draw = data_cache.get(f"{room}:draw")
    if draw is None:
        early = data_cache.get(f"{room}:given") or 0
        step, shift = 1, 0
        if early:
            shift = secrets.randbelow(early)
            while math.gcd(step := secrets.randbelow(early) + 1, early) != 1:
                pass
        draw = (early, step, shift)
        if not data_cache.add(f"{room}:draw", draw, ROOM_SECONDS):
            draw = data_cache.get(f"{room}:draw") or draw
    return draw


def _open_door(room, hall, form, limit, now):
    """Once every `BATCH_SECONDS`, by whoever asks first: count the places again and let the next batch in."""
    bucket = int(now // BATCH_SECONDS)
    if not data_cache.add(f"{room}:{bucket}", 1, BATCH_SECONDS * 2):
        return
    places = left(hall, form, limit)["grab"]
    given = data_cache.get(f"{room}:given") or 0
    gone_in = given  # no place left: nobody waits any more, and one that comes back goes to whoever asks next
    if places:
        missed = min(bucket - (data_cache.get(f"{room}:at") or bucket - 1), MAX_WAIT // BATCH_SECONDS)
        # Never ahead of the numbers given out: quiet minutes do not add up to one big batch.
        gone_in = min(data_cache.get(f"{room}:in") or 0, given) + missed * min(places, BATCH)
    data_cache.set_many({f"{room}:in": gone_in, f"{room}:left": places, f"{room}:at": bucket}, ROOM_SECONDS)
    data_cache.touch(f"{room}:given", ROOM_SECONDS)
    data_cache.touch(f"{room}:draw", ROOM_SECONDS)


def _enter(hall, form, limit, soul) -> str:
    """Past the waiting room, or the refusal that says what to wait for: the opening (`rebirth_grab_prequeue`), its turn
    (`rebirth_grab_busy`: how many are `ahead`, the places `left`, `wait_seconds` by now's pace), or nothing any more
    (`rebirth_grab_full`). Being let in is no place, only leave to ask for one. A soul that was let in and never came
    leaves its place to the next batch.

    ponytail: every ask comes through Django, and nginx lets 20 a second through (`grab_limit`). Beyond some thousands at
    one opening many keep hearing "busy" from nginx without a number; then publish the number being served as a cached
    file the App reads, and let only those whose turn it is ask here."""
    room = f"rebirth-room:{hall.pk}:{form}"
    opens = grab_opens_at(hall)
    now = timezone.now().timestamp()
    early = opens.timestamp() - now
    if early > 0:
        _ticket(room, soul, math.ceil(early) + KEEP_SECONDS)
        # The order is drawn, so nobody gains by being back first: spread them over one batch.
        raise SeatRefused("rebirth_grab_prequeue", opens_at=opens,
                          retry_after=math.ceil(early) + secrets.randbelow(BATCH_SECONDS + 1))
    came_early, step, shift = _draw(room)
    _open_door(room, hall, form, limit, now)
    places = data_cache.get(f"{room}:left")  # None: the first batch is being counted this moment, or no Redis
    if places == 0:
        data_cache.delete(f"{room}:{soul.pk}")
        raise SeatRefused("rebirth_grab_full")
    number = _ticket(room, soul, KEEP_SECONDS)
    if number is None:  # no Redis, no waiting room
        return room
    if number <= came_early:
        number = (step * number + shift) % came_early + 1
    ahead = number - (data_cache.get(f"{room}:in") or 0)
    if ahead <= 0:
        data_cache.delete(f"{room}:{soul.pk}")
        return room
    wait = 1
    if places is not None:
        wait = math.ceil(BATCH_SECONDS - now % BATCH_SECONDS) + (ahead - 1) // min(places, BATCH) * BATCH_SECONDS
    raise SeatRefused("rebirth_grab_busy", ahead=ahead, left=places, wait_seconds=wait, retry_after=min(wait, MAX_WAIT))


def grab(soul_id) -> dict:
    """The soul takes one of this month's open places. First come, first served under the hall's row lock. Everything
    that can be refused without a lock is, first; the locked half asks it all again."""
    soul = Soul.all_objects.select_related("tenant").get(pk=soul_id)
    form = _may_grab(soul).desired_form
    room = _enter(soul.tenant, form, _open_limit(soul.tenant, form), soul)
    try:
        with transaction.atomic():
            soul = Soul.lock(soul_id)
            application = _may_grab(soul)
            services.assert_may_be_reborn(soul)
            hall = soul.tenant = _lock_hall(soul)
            limit = _open_limit(hall, application.desired_form)
            free = left(hall, application.desired_form, limit)["grab"]
            if free <= 0:
                raise SeatRefused("rebirth_grab_full")
            _hold(application, soul, SeatSource.GRAB)
    except Exception as refused:
        if getattr(refused, "problem_code", None) == "rebirth_grab_full":
            _sold_out(room)
        else:
            _let_one_more_in(room)
        raise
    if free == 1:
        _sold_out(room)
    return state_of(soul, application)


def _sold_out(room):
    """Those waiting hear it now, not when the places are counted again."""
    data_cache.set(f"{room}:left", 0, ROOM_SECONDS)


def _let_one_more_in(room):
    try:
        data_cache.incr(f"{room}:in")
    except ValueError:
        pass  # the room has emptied since


def _why_not(soul, hall, application, form):
    """The refusal a rebirth of `soul` into `form` meets for want of a place, or None. Under the hall's lock."""
    limit = services.quota_of(hall).get(form)
    if limit is None:
        return None
    free = left(hall, form, limit)
    if free["total"] <= 0:
        return services.RebirthQuotaFull(form, limit, limit - free["total"])
    line = waiting(hall, form)
    others = line.exclude(soul_id=soul.pk).count()
    mine = application if application is not None and application.desired_form == form else None
    ahead = ahead_of(mine, line) if mine is not None else others
    if others and ahead >= free["queue"]:
        return SeatRefused("rebirth_seat_required")
    return None


def assert_redirect_allowed(soul, form):
    """An officer sends the soul to a path it did not ask for. While the path it asked for has no place for it, that
    needs the soul's own consent (user 2027-01-01, `rebirth.propose_path`); otherwise the written reason is enough."""
    hall = _lock_hall(soul)
    application = application_of(soul)
    if application is None or application.seat_month is not None:
        return
    if _why_not(soul, hall, application, application.desired_form) is not None:
        raise services.RebirthPathConsentRequired(application.desired_form, form, application.proposed_form)


def spend(soul, form):
    """The rebirth takes its place, under the soul's lock: `(quota_month, quota_source)` for the Reincarnation row.

    A held place for this path is used as it is. Without one: the path must have a place left, and the soul must be
    near enough to the front of the line for the waiting half (or nobody else may be waiting at all). A place held for
    another path goes back to its month."""
    hall = _lock_hall(soul)
    application = application_of(soul)
    month, source = _month(hall), ""
    if application is not None and application.seat_month is not None and application.desired_form == form:
        month, source = application.seat_month, application.seat_source
    else:
        refusal = _why_not(soul, hall, application, form)
        if refusal is not None:
            raise refusal
    if application is not None:
        _set(application, seat_month=None, seat_source=SeatSource.SPENT, seat_held_at=None, **_PROPOSAL)
    return month, source


def allot_for_tenant(hall) -> int:
    """The waiting half (all that is left, under `queue_only`), in order: each soul at the front gets a held place while one is free. Idempotent."""
    given = 0
    for form, limit in services.quota_of(hall).items():
        for application_id, soul_id in list(waiting(hall, form).values_list("pk", "soul_id")):
            if left(hall, form, limit)["queue"] <= 0:
                break
            try:
                with transaction.atomic():
                    soul = Soul.lock(soul_id)
                    services.assert_may_be_reborn(soul)
                    fresh = _lock_hall(soul)
                    application = waiting(fresh, form).filter(pk=application_id).first()
                    now = services.quota_of(fresh).get(form)
                    if application is None or now is None or left(fresh, form, now)["queue"] <= 0:
                        continue
                    _hold(application, soul, SeatSource.QUEUE)
                    transaction.on_commit(lambda a=application: _tell_soul(a))
                    given += 1
            except Problem:
                continue  # something else holds this soul back (an open judgment …): the next in line goes first
    return given


def announce_opening(hall) -> int:
    """Tell every soul in line for a path with open places that the waiting room is open (user 2027-01-01). Once a month
    for an application, so a second run tells nobody. A phone that turned rebirth notices off gets none."""
    if timezone.now() < room_opens_at(hall):
        return 0
    month, told = _month(hall), 0
    for form, limit in services.quota_of(hall).items():
        if left(hall, form, limit)["grab"] <= 0:
            continue
        ready = []  # one message per SEND_BATCH phones, not one per soul; the front of the line goes first
        for application in waiting(hall, form).select_related("account").iterator(chunk_size=500):
            ids = push.record_rebirth_grab_open(application, month)
            ready += ids
            told += bool(ids)
            if len(ready) >= push.SEND_BATCH:
                push.enqueue_on_commit(ready)
                ready = []
        push.enqueue_on_commit(ready)
    return told


def remind_overdue(hall) -> int:
    """Places held longer than `HOLD`: the hall is told, once every `HOLD`. The place stays the soul's."""
    due = timezone.now() - HOLD
    told = 0
    rows = RebirthApplication.objects.filter(soul__tenant=hall, seat_month__isnull=False, seat_held_at__lte=due)
    unreminded = Q(seat_reminded_at__isnull=True) | Q(seat_reminded_at__lte=due)
    for application in rows.filter(unreminded).select_related("soul"):
        # The condition is in the UPDATE, so two runs at once tell the hall once.
        if RebirthApplication.objects.filter(unreminded, pk=application.pk, seat_month__isnull=False).update(
                seat_reminded_at=timezone.now()):
            from apps.soul_accounts.rebirth import tell_rebirth_officers  # cycle: rebirth -> services -> seats

            tell_rebirth_officers(application, "rebirth_seat_overdue")
            told += 1
    return told


def _tell_soul(application):
    params = {"kind": "rebirth_seat_given"}
    title, body = messages.render(messages.DEFAULT_LOCALE, params["kind"], params)
    EventService.notify_user(user=application.account.user, title=title, message=body, params=params,
                             notification_type="SYSTEM", related_resource="rebirth_application",
                             related_id=str(application.pk))
