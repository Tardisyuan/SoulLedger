"""勾魂(2026-10-28,只在地府):阳寿尽 → 发牒 → 拘到 → 交接。`CaptureWarrant` 只在这里写。

依据:docs/01 §二 第五层(黑白无常「听从城隍指示,来阳间勾魂」,牛头马面「押解人犯前去审判」)、
02「黑白无常」「牛头马面」、08 §4.1(城隍「缉拿鬼魂:派遣黑白无常等勾魂」)。

* 发牒(`issue`):地府、在世、阳寿(`Soul.fated_death_*`)已到、手上没有未了结的牒。发牒的城隍按出身地配
  (`city_gods.match`,与收案同一条规则)。鬼差不指定时按功过建议:过多于功(功过余额 < 0)
  派牛头马面,其余黑白无常(用户 2026-10-29 定,与界面文案 `souls.capture.escort_hint` 同一句话;
  此前用 05 §3.2「≤ -500 大恶」那条线,与文案对不上)。
* 拘到(`capture`):ISSUED → CAPTURED。拘到与交接都再看一次阳寿:发牒之后阳寿被改到以后的,409 `lifespan_not_ended`,
  先撤牒(用户 2027-01-01;改阳寿那一头 `SoulSerializer` 也先要求撤牒)。
* 交接(`hand_over`):CAPTURED → HANDED_OVER,并在同一事务里登记死亡(`Soul.die`,死亡日 = 拘到那天),
  案子交给发牒的城隍初审 —— 与死亡同步走的是同一个入口,不另开一套。`die()` 拒绝(灵魂已不在世)则整笔回滚。
* 撤销(`cancel`):ISSUED / CAPTURED → CANCELLED,理由必填。
* 别的路(死亡同步、土地公、官员手点)先登记了死亡:勾魂牒随死亡一并签发并记为已交接(`close_on_death`,由
  `Soul.transition_to` 调;用户 2026-10-30 定)。还开着的牒直接交接;没有牒的地府灵魂补一张。灵魂账号在死亡时才开,
  此前牒只在 ISSUED / CAPTURED 时给灵魂端看,所以那张卡在真实流程里从来出不来;现在灵魂端看到的是交接完的那张。

没有定时任务自动发牒:celery beat 还没部署。`due_souls` 列出阳寿已到而没有牒的灵魂,由官员发。
事件与那一笔同一事务(CAPTURE_WARRANT_ISSUED / SOUL_CAPTURED / CAPTURE_HANDED_OVER / CAPTURE_WARRANT_CANCELLED),
payload 不带经办官员与理由。
"""
from contextlib import contextmanager
from contextvars import ContextVar

from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework.exceptions import APIException

from apps.core.dates import hall_today, per_hall_q
from apps.dispatch.models import OPEN_CAPTURE, CaptureEscort, CaptureStatus, CaptureWarrant
from apps.perm.checker import check_permission, holders
from apps.souls.models import Civilization, DeathDateError, Soul, SoulState

#: `hand_over` 正在登记这一次死亡:那张牒已经写成 HANDED_OVER,`close_on_death` 不再补发。
_handing_over: ContextVar[bool] = ContextVar("capture_handing_over", default=False)
#: `Soul.die` 这次死亡报给了哪位城隍(土地公报给他的上级)。`transition_to` 的关键字参数都是灵魂的列,传不进去。
_reported_to: ContextVar = ContextVar("capture_reported_to", default=None)


@contextmanager
def death_reported_to(city_god):
    """在这段里登记的死亡,`close_on_death` 写牒和事件时用这位城隍 —— 就是案子要去的那位。"""
    token = _reported_to.set(city_god)
    try:
        yield
    finally:
        _reported_to.reset(token)


class CaptureRefused(APIException):
    status_code = 409
    default_code = "capture_refused"

    def __init__(self, code, detail, status=409):
        super().__init__({"code": code, "detail": detail})
        self.status_code = status


def suggested_escort(soul) -> str:
    return CaptureEscort.NIUTOU_MAMIAN if soul.karmic_balance < 0 else CaptureEscort.WUCHANG


def lifespan_ended_q(today) -> Q:
    """阳寿(完整的公元日期)已到:≤ `today`(殿的今天)。没登记阳寿的不算。"""
    y, m, d = today.year, today.month, today.day
    return (Q(fated_death_year__isnull=False, fated_death_month__isnull=False, fated_death_day__isnull=False)
            & (Q(fated_death_year__lt=y) | Q(fated_death_year=y, fated_death_month__lt=m)
               | Q(fated_death_year=y, fated_death_month=m, fated_death_day__lte=d)))


def due_souls(souls):
    """`souls`(调用方已按租户过滤)里阳寿已到、还在世、没有未了结勾魂牒的地府灵魂。"""
    open_ids = CaptureWarrant.objects.filter(status__in=OPEN_CAPTURE).values("soul_id")
    return (souls.filter(per_hall_q(lifespan_ended_q), _diyu_q(), current_state=SoulState.ALIVE).exclude(pk__in=open_ids)
            .order_by("fated_death_year", "fated_death_month", "fated_death_day", "name"))


def _diyu_q() -> Q:
    """灵魂此刻归地府管辖:与 `Tenant.civilization` 同一个读法(先认种子表,再认新殿登记的文明)。"""
    from apps.souls.models import TENANT_CIVILIZATION

    seeded = [code for code, civ in TENANT_CIVILIZATION.items() if civ == Civilization.CHINESE]
    return Q(tenant__code__in=seeded) | (Q(tenant__declared_civilization=Civilization.CHINESE)
                                         & ~Q(tenant__code__in=list(TENANT_CIVILIZATION)))


def issue(soul, escort=None) -> CaptureWarrant:
    from apps.judgment import city_gods, claims

    if escort is not None and escort not in CaptureEscort.values:
        raise CaptureRefused("invalid_escort", f"{escort!r} is not an escort.", status=400)
    with transaction.atomic():
        locked = Soul.lock(soul.pk)
        if locked.civilization != Civilization.CHINESE:
            raise CaptureRefused("not_diyu", "Only a soul of Diyu is fetched by the ghost escorts.")
        if locked.current_state != SoulState.ALIVE:
            raise CaptureRefused("not_alive", f"The soul is {locked.current_state}, not alive.")
        _assert_lifespan_ended(locked)
        if CaptureWarrant.objects.filter(soul=locked, status__in=OPEN_CAPTURE).exists():
            raise CaptureRefused("warrant_open", "This soul already has an open capture warrant.")
        # The hand-over opens the case at the city god (`Soul.die` → `city_gods.initial_fields`), which refuses a
        # hall with no city god to take it. Refused here, at issue, with the same 409 `no_city_god` (2026-10-29):
        # it used to be issued, served, and refused only at the hand-over.
        city_god = city_gods.match(locked.tenant_id, locked.origin_location)
        if city_god is None:
            raise city_gods.NoCityGodError()
        warrant = CaptureWarrant.objects.create(
            tenant_id=locked.tenant_id, soul=locked, city_god=city_god,
            escort=escort or suggested_escort(locked))
        _event(warrant, "CAPTURE_WARRANT_ISSUED")
        # 告诉去拘的人(守卫):本殿能拘到、自己不能发牒的官员。判官与管理员自己就是发牒的人,不打扰。
        runners = [u.pk for u in holders([locked.tenant_id], "capture.execute")
                   if not check_permission(u, "capture.issue")]
        claims.notify_after_commit(runners, "CITY_GOD_CASE_RECEIVED", "capture_warrant_issued", locked.pk,
                                   {"soul": locked.name, "city_god": city_god.name},
                                   related_resource="soul", visible=locked)
    return warrant


def _assert_lifespan_ended(soul):
    if not Soul.all_objects.filter(lifespan_ended_q(hall_today(soul.tenant)), pk=soul.pk).exists():
        raise CaptureRefused("lifespan_not_ended", "The soul's fated date has not come (or is not recorded).")


def _lock(pk) -> CaptureWarrant:
    """The warrant, locked. A soul in the recycle bin takes no further step (409 `soul_deleted`): its events are
    refused, so the step used to end in a 500; restoring the soul lets the warrant go on."""
    warrant = CaptureWarrant.all_objects.select_for_update(of=("self",)).get(pk=pk)
    if Soul.all_objects.filter(pk=warrant.soul_id, is_deleted=True).exists():
        raise CaptureRefused("soul_deleted", "The soul is in the recycle bin; restore it first.")
    return warrant


def _assert_status(warrant, *statuses):
    if warrant.status not in statuses:
        raise CaptureRefused("wrong_status", f"The warrant is {warrant.status}.")


def capture(pk) -> CaptureWarrant:
    with transaction.atomic():
        warrant = _lock(pk)
        _assert_status(warrant, CaptureStatus.ISSUED)
        _assert_lifespan_ended(warrant.soul)
        warrant.status = CaptureStatus.CAPTURED
        warrant.captured_at = timezone.now()
        warrant.save(update_fields=["status", "captured_at"])
        _event(warrant, "SOUL_CAPTURED")
    return warrant


def hand_over(pk, location: str = "") -> CaptureWarrant:
    with transaction.atomic():
        # 锁序 灵魂 → 牒,与死亡登记同一个方向(`transition_to` 锁灵魂,再由 `close_on_death` 锁牒)。
        # 此前这里先锁牒、`die()` 里才锁灵魂:同一个灵魂的交接与死亡同步同时到,两边各握一把等另一把 —— 死锁。
        soul_id = CaptureWarrant.all_objects.filter(pk=pk).values_list("soul_id", flat=True).first()
        if soul_id is not None:
            Soul.lock(soul_id)
        warrant = _lock(pk)
        _assert_status(warrant, CaptureStatus.CAPTURED)
        _assert_lifespan_ended(warrant.soul)
        # 先写成 HANDED_OVER,并告诉 `die()` 里的 `close_on_death` 这一张就是本次死亡的牒,不要再补发。
        warrant.status = CaptureStatus.HANDED_OVER
        warrant.handed_over_at = timezone.now()
        warrant.save(update_fields=["status", "handed_over_at"])
        soul = Soul.all_objects.get(pk=warrant.soul_id)
        token = _handing_over.set(True)
        try:
            judgment = soul.die(death_date=hall_today(soul.tenant, warrant.captured_at), location=location,
                                account_origin="OFFICER", city_god=warrant.city_god)
        except DeathDateError as exc:  # 拘到那天与生年对不上(F-DEATH-05):答 400,不是 500
            raise CaptureRefused("invalid_death_date", str(exc), status=400) from exc
        finally:
            _handing_over.reset(token)
        if judgment is None:
            raise CaptureRefused("not_alive", f"The soul is {soul.current_state}, not alive.")
        warrant.judgment = judgment
        warrant.save(update_fields=["judgment"])
        _event(warrant, "CAPTURE_HANDED_OVER", judgment_id=str(judgment.pk))
    return warrant


def cancel(pk, reason: str) -> CaptureWarrant:
    if not (reason or "").strip():
        raise CaptureRefused("reason_required", "A reason is required to cancel a warrant.", status=400)
    with transaction.atomic():
        warrant = _lock(pk)
        _assert_status(warrant, *OPEN_CAPTURE)
        warrant.status = CaptureStatus.CANCELLED
        warrant.cancel_reason = reason.strip()
        warrant.save(update_fields=["status", "cancel_reason"])
        _event(warrant, "CAPTURE_WARRANT_CANCELLED", via="officer")
    return warrant


def close_on_death(soul) -> None:
    """死亡已经由别的路登记(在调用方 `Soul.transition_to` 的事务里):勾魂牒随之签发并交接。
    还开着的牒补上拘到 / 交接时刻;地府灵魂没有牒就补一张。别的文明不发牒。
    牒和事件里的城隍是案子要去的那位(`_case_city_god`):事件写下就不再改,此时案子还没开,不能等 `attach_judgment`。"""
    if _handing_over.get():
        return
    now = timezone.now()
    open_rows = list(CaptureWarrant.all_objects.select_for_update(of=("self",)).filter(
        soul_id=soul.pk, status__in=OPEN_CAPTURE, is_deleted=False))
    if not open_rows and soul.civilization != Civilization.CHINESE:
        return
    city_god = _case_city_god(soul)
    if not open_rows:
        warrant = CaptureWarrant.objects.create(
            tenant_id=soul.tenant_id, soul=soul, city_god=city_god, escort=suggested_escort(soul))
        _event(warrant, "CAPTURE_WARRANT_ISSUED", via="death")
        open_rows = [warrant]
    for warrant in open_rows:
        warrant.status = CaptureStatus.HANDED_OVER
        warrant.captured_at = warrant.captured_at or now
        warrant.handed_over_at = now
        warrant.city_god = city_god or warrant.city_god
        warrant.save(update_fields=["status", "captured_at", "handed_over_at", "city_god"])
        _event(warrant, "CAPTURE_HANDED_OVER", via="death")


def _case_city_god(soul):
    """这次死亡的案子要去哪位城隍,与 `Soul.opening_fields` 同一条规则:报给了本殿的城隍就是他,否则按地名配。"""
    from apps.judgment import city_gods

    reported = _reported_to.get()
    if reported is not None and reported.tenant_id == soul.tenant_id and not reported.is_deleted:
        return reported
    return city_gods.match(soul.tenant_id, soul.origin_location)


def attach_judgment(soul, judgment) -> None:
    """The case this death opened, onto the warrant `close_on_death` closed for it (review 2026-11-01 P3).

    `close_on_death` runs inside the ALIVE → JUDGING transition, before `Soul.die` has created the case, so the
    warrant was left with no `judgment`; and it matched its city god by birthplace while the case went to the
    city god the death was reported to (a 土地公's own, apps/death_sync/tudi.py). Called by the two openers of a
    death's case (`Soul.die`, `JudgmentService.open_case`) once the case exists: the warrant takes the case and
    the case's city god. `hand_over` sets the same case on its own warrant right after.

    Only this death's warrant: the newest one handed over since the last rebirth. A warrant of an earlier life with
    no case (closed before this method existed, or by a bare `souls/{id}/transition`) keeps having none — "handed
    over, no case" alone also matches those, and hung them on this life's case (review 2026-11-01)."""
    rows = CaptureWarrant.all_objects.filter(
        soul_id=soul.pk, status=CaptureStatus.HANDED_OVER, judgment__isnull=True, is_deleted=False)
    last_rebirth = soul.reincarnations.order_by("-reincarnated_at").values_list("reincarnated_at", flat=True).first()
    if last_rebirth is not None:
        rows = rows.filter(handed_over_at__gt=last_rebirth)
    warrant = rows.order_by("-handed_over_at").first()
    if warrant is None:
        return
    warrant.judgment = judgment
    warrant.city_god_id = judgment.city_god_id
    warrant.save(update_fields=["judgment", "city_god"])


def _event(warrant, event_type, **extra) -> None:
    from apps.events.services import EventService

    EventService.log(warrant.soul, event_type, {
        "warrant_id": str(warrant.pk), "escort": warrant.escort, "status": warrant.status,
        "city_god_name": warrant.city_god.name if warrant.city_god_id else None, **extra,
    })
