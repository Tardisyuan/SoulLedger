"""
Reincarnation service — executes rebirth cycles.
"""
import datetime

from django.utils import timezone
from rest_framework.exceptions import APIException

from apps.core.problems import Problem
from apps.core.shard_reads import with_fanout
from apps.disposition.models import Disposition, MemoryResetMechanism
from apps.events.services import EventService
from apps.ledger.services import LedgerService
from apps.notifications import messages
from apps.perm.checker import holders_or_hall_less_admins
from apps.souls.models import Continent, Soul, SoulState

#: 四大部洲人寿(docs/07 §人道「四大部洲」表,与《俱舍论》一致;南瞻部洲「寿不定,今百岁」)。
CONTINENT_LIFESPAN_YEARS = {
    Continent.DONGSHENG: 250,
    Continent.NANZHAN: 100,
    Continent.XINIU: 500,
    Continent.BEIJULU: 1000,
}


def continent_fated_death(continent: str, born: datetime.date):
    """生在 `continent` 的这一世默认阳寿 (year, month, day);没有部洲(不详 / 非人道)返回 None。
    2 月 29 日出生、到期那年不闰,落在 2 月 28 日 —— 宁早一天不晚一天,与 Soul.die 比较的是完整日期。"""
    years = CONTINENT_LIFESPAN_YEARS.get(continent)
    if years is None:
        return None
    try:
        end = born.replace(year=born.year + years)
    except ValueError:
        end = born.replace(year=born.year + years, day=28)
    return end.year, end.month, end.day


class RebirthQuotaFull(APIException):
    """This month's quota for the path is used up: the soul stays REINCARNATING (that is the waiting line) until
    next month or until a hall admin raises the quota. 409, with the numbers, so a client can say so."""

    status_code = 409
    default_code = "rebirth_quota_full"

    def __init__(self, form: str, limit: int, used: int):
        super().__init__({"code": "rebirth_quota_full", "rebirth_form": form, "limit": limit, "used": used,
                          "detail": f"This month's quota for {form} is full ({used}/{limit})"})


class RebirthTargetUnavailable(APIException):
    """初审定了跨文明、选了目标殿,而此刻那个殿已不能投生(停用,或文明不再可转世)(F-REB-11):409,什么都不写,
    灵魂留在候转世。不悄悄留在原文明 —— 那会违背判官的决定。"""

    status_code = 409
    default_code = "rebirth_target_unavailable"

    def __init__(self, code):
        super().__init__({"code": "rebirth_target_unavailable", "target_tenant": code,
                          "detail": f"The hall chosen for this cross-civilization rebirth ({code}) no longer "
                                    f"takes rebirths."})


class SoupNotTaken(APIException):
    """地府的灵魂还没饮孟婆汤(2026-10-25):转世拒绝,灵魂留在 REINCARNATING,饮过之后再转。"""

    status_code = 409
    default_code = "soup_not_taken"

    def __init__(self):
        super().__init__({"code": "soup_not_taken",
                          "detail": "A soul of Diyu must drink the soup of Meng Po before rebirth."})


class SoupRefused(APIException):
    """此刻不能记饮汤:不是地府的灵魂(`not_diyu`),或不在候转世(`not_reincarnating`),或本世已饮过(`soup_already_taken`)。"""

    status_code = 409
    default_code = "soup_refused"

    def __init__(self, code, detail):
        super().__init__({"code": code, "detail": detail})


class RebirthBlocked(Problem):
    """转世被业务挡住(2026-10-27 用户决定),灵魂原地不动:
    `plan_in_progress` —— 受刑计划还没走完(计划完成才是转世的正门,`SentencePlanService._complete`);
    `eternal_sentence` —— 本世有未赦免的永久刑期(永久 = 不转生);
    `rebirth_not_approved` —— 本世最近一份转生申请驳回了或还没决定。没有申请的灵魂官员照样可以办。
    `term_not_served` —— 本世有执行了而刑期未满的处置(用户 2026-10-29:执行即开始服刑,刑满才能转世);
    带 `term_end`,期满日那天(或之后)「期满释放」再办。
    `open_judgment` —— 还有未结案的审判(2026-11-01),带 `open_judgment_ids`。"""

    def __init__(self, code, detail, **extra):
        # `Problem` 原样保留扩展成员:`APIException` 会把每个叶子转成字符串,`term_end` 的 `{year, month, day}` 就成了 "2029"。
        super().__init__(409, code, detail, **extra)


class RebirthFormNotApplicable(APIException):
    """六道只属于地府(2026-10-27 用户决定,G-2)。希腊的再生是饮忘川后回来(维吉尔 Aen. 6.703-751),
    没有六道可择:给希腊灵魂指定一道是 400,不写任何东西。"""

    status_code = 400
    default_code = "rebirth_form_not_applicable"

    def __init__(self, form):
        super().__init__({"code": "rebirth_form_not_applicable", "rebirth_form": form,
                          "detail": "Only a soul of Diyu is reborn into one of the six paths; omit rebirth_form."})


def rebirth_form_for(soul, requested=None) -> str:
    """这一世转进哪一道。按**原属**文明(同 `needs_soup`):地府走六道,没指定就是人道;
    别的能转世的文明(希腊)不走六道,存 OTHER(「六道之外」),指定了一道就拒绝。"""
    from apps.reincarnation.models import RebirthForm
    from apps.souls.models import Civilization

    if soul.home_civilization == Civilization.CHINESE:
        return requested or RebirthForm.HUMAN
    if requested and requested != RebirthForm.OTHER:
        raise RebirthFormNotApplicable(requested)
    return RebirthForm.OTHER


class RebirthFormReasonRequired(APIException):
    """官员办转世选的道与灵魂已批准申请里的意愿不同,却没写原因(用户 2026-10-29):400,什么都不写。
    写了原因就照官员选的办,原因与灵魂所愿一起记进 REINCARNATION_COMPLETED 的 payload(留痕)。"""

    status_code = 400
    default_code = "rebirth_form_reason_required"

    def __init__(self, desired, chosen):
        super().__init__({"code": "rebirth_form_reason_required", "desired_form": desired, "rebirth_form": chosen,
                          "detail": f"The soul's approved application asks for {desired}; give a reason for "
                                    f"{chosen} (rebirth_form_reason)."})


def approved_desired_form(soul):
    """本世已批准的转生申请里灵魂选的道;没有已批准的申请(或不是地府的灵魂)为 None。"""
    from apps.soul_accounts.models import RebirthApplicationStatus
    from apps.souls.models import Civilization

    if soul.home_civilization != Civilization.CHINESE:
        return None
    return (soul.rebirth_applications.filter(cycle=soul.life_index, status=RebirthApplicationStatus.APPROVED)
            .order_by("-created_at").values_list("desired_form", flat=True).first())


def resolve_rebirth_form(soul, requested=None, reason=""):
    """`(这一世转进哪一道, 灵魂所愿或 None, 改道原因)`(用户 2026-10-29)。

    灵魂有已批准的申请:没指定就按它的意愿;指定了别的道必须写原因,否则 `RebirthFormReasonRequired`。
    没有申请:照旧 `rebirth_form_for`(地府默认人道)。原因只在真的改了道时保留。"""
    desired = approved_desired_form(soul)
    form = rebirth_form_for(soul, requested or desired)
    if desired and form != desired:
        if not (reason or "").strip():
            raise RebirthFormReasonRequired(desired, form)
        return form, desired, reason.strip()
    return form, desired, ""


def _unserved_term(soul):
    """本世一份受刑中(执行了、刑期未满)的处置的期满日(`{year, month, day}`),没有则 None。
    排在计划检查之前:受刑中的灵魂计划自然也没走完,但「至某日」比「计划没走完」说得清楚。"""
    from apps.disposition.expiry import effective_term_start, serving, term_end
    from apps.souls.dates import to_representation

    rows = Disposition.all_objects.filter(
        soul_id=soul.pk, is_deleted=False, is_executed=True, is_eternal=False, expired_at__isnull=True,
        sentence_years__isnull=False,
    )
    last_rebirth = soul.reincarnations.order_by("-reincarnated_at").values_list("reincarnated_at", flat=True).first()
    if last_rebirth is not None:
        rows = rows.filter(create_time__gt=last_rebirth)
    for row in rows:
        if serving(row):
            end = term_end(effective_term_start((row.term_start_year, row.term_start_month, row.term_start_day),
                                                row.executed_at), row.sentence_years, row.lost_days)
            return to_representation(*end)
    return None


def assert_may_be_reborn(soul, disposition=None):
    """`reborn` / `complete` 在动灵魂状态之前问一次,`complete_rebirth` 在灵魂行锁下再问一次。"""
    from apps.sentence_plan.models import SentenceNode, SentenceNodeStatus
    from apps.sentence_plan.services import in_progress_plan
    from apps.soul_accounts.models import RebirthApplicationStatus

    unserved = _unserved_term(soul)
    if unserved is not None:
        raise RebirthBlocked("term_not_served", "The soul's sentence has not been served out yet.",
                             term_end=unserved)
    from apps.judgment.weighing import origin_flow_open

    if origin_flow_open(soul=soul):
        # 原审的审批流程还没走完(用户 2026-10-29,审查 R):结论还不算定,不能转世。
        raise RebirthBlocked("origin_flow_open", "An original judgment's approval workflow has not finished.")
    if in_progress_plan(soul) is not None:
        raise RebirthBlocked("plan_in_progress", "The soul's sentence plan is not finished.")
    # 赦免(撤销计划 / 手动结束)把永久节点改成 ABORTED / CANCELLED / REMOVED,那份永久处置就不再挡。
    pardoned = SentenceNode.all_objects.filter(
        plan__soul_id=soul.pk, status__in=[SentenceNodeStatus.ABORTED, SentenceNodeStatus.CANCELLED, SentenceNodeStatus.REMOVED],
        disposition_id__isnull=False,
    ).values("disposition_id")
    eternal = Disposition.all_objects.filter(soul_id=soul.pk, is_eternal=True).exclude(pk__in=pardoned)
    last_rebirth = soul.reincarnations.order_by("-reincarnated_at").values_list("reincarnated_at", flat=True).first()
    if last_rebirth is not None:
        eternal = eternal.filter(create_time__gt=last_rebirth)
    if (disposition is not None and disposition.is_eternal and not pardoned.filter(
            disposition_id=disposition.pk).exists()) or eternal.exists():
        raise RebirthBlocked("eternal_sentence", "An eternal sentence has no next life.")
    # A disposition of this life that was never executed (2026-10-29): a soul concluded before sentence plans, or
    # one whose plan is gone, has no plan to stop it, and a DISPOSED soul went to rebirth with its sentence unserved.
    # Not owed: a void one (withdrawn by the system) or a pardoned one (its node ABORTED / CANCELLED / REMOVED).
    # Read under the soul's row lock: an execution in flight holds it (`DispositionService.execute`), and this waits
    # for it instead of refusing a disposition that is being executed (tests/test_concurrency.py,
    # TestReincarnationTriggerHoldsTheDispositionLock). Inside `complete_rebirth` the lock is already held.
    from django.db import transaction

    with transaction.atomic():
        Soul.lock_many([soul.pk])
        unexecuted = Disposition.all_objects.filter(soul_id=soul.pk, cycle=soul.life_index, is_executed=False,
                                                    is_deleted=False).exclude(pk__in=pardoned).exists()
    if unexecuted:
        raise RebirthBlocked("disposition_not_executed",
                             "The soul has a disposition of this life that has not been executed.")
    from apps.judgment.models import open_judgments

    open_ids = [str(pk) for pk in open_judgments(soul).values_list("pk", flat=True)]
    if open_ids:
        # 还有未结案的审判(审查 11-01 P2 #10):它的结论还没出,转世就等于替它结了案。
        raise RebirthBlocked("open_judgment", "The soul has an open judgment; conclude or withdraw it first.",
                             open_judgment_ids=open_ids)
    latest = soul.rebirth_applications.filter(cycle=soul.life_index).order_by("-created_at").first()
    if latest is not None and latest.status != RebirthApplicationStatus.APPROVED:
        raise RebirthBlocked("rebirth_not_approved",
                             f"The soul's rebirth application is {latest.status}, not approved.")


class RebirthContinentNotApplicable(APIException):
    """四大部洲只在人道(docs/07 §人道「四大部洲」),也只在地府:别的道、别的文明指定部洲是 400,不写任何东西。"""

    status_code = 400
    default_code = "rebirth_continent_not_applicable"

    def __init__(self, continent):
        super().__init__({"code": "rebirth_continent_not_applicable", "rebirth_continent": continent,
                          "detail": "Only a soul of Diyu reborn into the human path is born in one of the four "
                                    "continents; omit rebirth_continent."})


def assert_continent_applies(soul, rebirth_form, continent) -> None:
    from apps.reincarnation.models import RebirthForm

    if continent and (rebirth_form != RebirthForm.HUMAN or not needs_soup(soul)):
        raise RebirthContinentNotApplicable(continent)


def needs_soup(soul) -> bool:
    """按**原属**文明(与转世资格 `assert_rebirth_capable` 同一个依据):暂居他乡的地府灵魂照样要饮。"""
    from apps.souls.models import Civilization

    return soul.home_civilization == Civilization.CHINESE


def drink_soup(soul):
    """记下本世饮孟婆汤(灵魂行锁下)。地府、REINCARNATING、本世未饮,三者都满足才写;事件同一事务。"""
    from django.db import transaction
    from django.utils import timezone

    from apps.events.services import EventService

    with transaction.atomic():
        soul = Soul.lock(soul.pk)
        if not needs_soup(soul):
            raise SoupRefused("not_diyu", "Only a soul of Diyu drinks the soup of Meng Po.")
        if soul.current_state != SoulState.REINCARNATING:
            raise SoupRefused("not_reincarnating", f"The soul is {soul.current_state}, not waiting for rebirth.")
        if soul.soup_taken_at is not None:
            raise SoupRefused("soup_already_taken", "The soul has already drunk the soup in this life.")
        soul.soup_taken_at = timezone.now()
        soul.save(update_fields=["soup_taken_at"])
        EventService.log(soul, "MENGPO_SOUP_TAKEN", {"taken_at": soul.soup_taken_at.isoformat()})
        # 十三站的末站:还魂崖,流程第一步就是喝孟婆汤(docs/06 §二 第十三站)。
        from apps.souls import stations

        stations.arrive(soul, Soul.DiyuStation.HUANHUN_CLIFF, via="soup")
    return soul


def month_start():
    from django.utils import timezone

    return timezone.localtime().replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def quota_of(tenant) -> dict:
    """{form: limit} for the forms that have a limit; a form missing here is unlimited."""
    from apps.tenants.models import REBIRTH_QUOTA_SETTING

    raw = (getattr(tenant, "settings", None) or {}).get(REBIRTH_QUOTA_SETTING) or {}
    return {k: v for k, v in raw.items() if isinstance(v, int) and v >= 0}


def quota_usage(tenant) -> dict:
    """{form: {"limit": int | None, "used": int}} for this calendar month, every form listed."""
    from django.db.models import Count

    from apps.reincarnation.models import RebirthForm, Reincarnation

    limits = quota_of(tenant)
    used = dict(Reincarnation.objects.filter(tenant=tenant, reincarnated_at__gte=month_start())
                .values_list("rebirth_form").annotate(n=Count("id")).values_list("rebirth_form", "n"))
    return {form: {"limit": limits.get(form), "used": used.get(form, 0)} for form in RebirthForm.values}


class RebirthRefusedError(Exception):
    """The soul could not make the move the rebirth depends on.

    Raised rather than returned, and raised **inside** `complete_rebirth`'s
    transaction, because by that point the row and the score rewrites are
    already staged: returning would commit them around a rebirth that did not
    happen.
    """


def _notify_target_hall(soul, origin, hall):
    """The target hall's administrators hear that a soul was born into their hall (user 2026-12-30): the hall's
    holders of `reincarnation.reborn`, or the hall-less administrators who answer for it. After commit; users and
    notifications are control's rows, so this is the same whichever database the hall is in."""
    from django.db import transaction

    from apps.sentence_plan.services import hall_params  # cycle: sentence_plan.services imports this module

    params = {"kind": "soul_reborn_here", "soul": soul.name, **hall_params([origin.code])}
    soul_id, hall_id = str(soul.pk), hall.pk

    def send():
        title, body = messages.render(messages.DEFAULT_LOCALE, params["kind"], params)
        for user in holders_or_hall_less_admins(hall_id, "reincarnation.reborn"):
            EventService.notify_user(user, title=title, message=body, notification_type="SYSTEM",
                                     related_resource="soul", related_id=soul_id, params=params)

    transaction.on_commit(send)


class ReincarnationService:
    """
    Handles reincarnation execution and rebirth completion.
    """

    @staticmethod
    def execute(disposition: Disposition) -> bool:
        """
        Trigger reincarnation from a disposition.
        Disposition must be executed first via DispositionService.execute().

        Returns False, and logs nothing, when the soul's cosmology has no next
        life for it to be waiting on.

        WHAT THIS USED TO DO. The transition's return value was dropped and the
        event was written **unconditionally**, before anything had been
        established about whether the move happened. Measured on an EG_DUAT
        soul, DISPOSED:

            DispositionService.execute   -> state SETTLED   (correct)
            ReincarnationService.execute -> True, state still SETTLED (refused)
            soul.events = ['REINCARNATION_TRIGGERED', 'STATE_CHANGED', ...]

        So every executed Egyptian or European disposition left
        `REINCARNATION_TRIGGERED` on the soul's timeline -- **exactly the lie
        `SoulState.SETTLED` exists to stop telling.** A soul admitted to the
        Field of Reeds had a record saying it had been sent to be reborn.

        Why nobody noticed: `apps/disposition/tests.py::_execute_for` calls
        `DispositionService.execute` and **never the
        `ReincarnationService.execute` that the view calls immediately after
        it** -- the fixture was one step shorter than the production path. And
        no test anywhere asserted that `REINCARNATION_TRIGGERED` must be
        *absent* for a terminal cosmology.

        THE TEST IS THE STATE, NOT THE TRANSITION. The first attempt at this
        fix gated the event on `transition_to`'s return value, and it was
        wrong in the other direction: for a rebirth-capable soul,
        `DispositionService.execute` has **already** moved it to REINCARNATING,
        so the call here is a same-state transition, which is refused, and the
        event that should be written was not. The question this event answers
        is "is this soul queued for rebirth", and the honest way to ask it is
        to look at where the soul is now.
        """
        from django.db import transaction

        # The state move and the event that records it are one unit (a failed event insert undoes the move).
        with transaction.atomic():
            soul = disposition.soul
            # 暂居租户写的处置(2026-09-17:调拨是暂居)。它执行完毕时灵魂已经回到原属
            # (DispositionService._execute_during_residence),下一世由原文明决定 ——
            # 这里若照常推 DISPOSED → REINCARNATING,就是暂居租户替原文明做了决定。
            # 实测:没有这一行时,埃及官员执行暂居处置的那一次请求把回归的中国灵魂推进了轮回。
            if soul.home_tenant_id is not None and disposition.tenant_id != soul.home_tenant_id:
                return False
            if soul.current_state != SoulState.REINCARNATING:
                soul.transition_to(
                    SoulState.REINCARNATING,
                    f"Reincarnation triggered from disposition {disposition.id}"
                )
                soul.refresh_from_db()
            if soul.current_state != SoulState.REINCARNATING:
                # A terminal cosmology, or a state this move is not available from.
                return False

            # Log domain event
            from apps.events.services import EventService
            # The reincarnation record is created in complete_rebirth, log with disposition info
            EventService.log(disposition.soul, "REINCARNATION_TRIGGERED", {
                "disposition_id": str(disposition.id),
                "destination_realm": disposition.destination_realm.realm_code if disposition.destination_realm else None,
            })
            return True

    @staticmethod
    def complete_rebirth(
        soul: Soul,
        disposition: Disposition = None,
        new_identity: str = "",
        rebirth_form: str | None = None,
        notes: str = "",
        rebirth_continent: str = "",
        rebirth_form_reason: str = "",
    ):
        """
        Complete a reincarnation cycle:
        1. Create Reincarnation record
        2. Apply ledger carryover to the soul
        3. If memory reset: clear name/description
        4. Transition soul back to ALIVE with new identity

        Raises LedgerService.RebirthNotApplicable (409) for a soul whose
        cosmology is terminal.
        """
        from django.db import transaction

        from apps.events.services import EventService
        from apps.reincarnation.models import Reincarnation

        # Gate the machinery, not only the reporting endpoint. An Egyptian
        # soul that /ledger/inheritance/ correctly refuses to answer for must
        # not still be reincarnatable through this door — Aaru and Ammit are
        # both ends of the road, and so are Heaven and Hell.
        LedgerService.assert_rebirth_capable(soul)

        with transaction.atomic():
            # THE LOCK COMES BEFORE THE COUNT. It used to be
            #
            #     cycle_count = soul.reincarnations.count() + 1
            #     with transaction.atomic():
            #         Reincarnation.objects.create(..., cycle_count=cycle_count, ...)
            #
            # -- counted outside the transaction, with no lock on the soul.
            # Measured on a PostgreSQL 16 clone of the shared box, barrier placed
            # between "both have counted" and "both have written":
            #
            #     P2 cycle_counts = {'a': 1, 'b': 1}   distinct = 1
            #
            # **Two concurrent rebirths got the same cycle number.** The
            # reincarnation history is then one cycle short and nothing in the
            # data says so. Same shape as the ledger recalculation (H11); at the
            # time `grep select_for_update apps/reincarnation apps/disposition`
            # matched nothing.
            #
            # `soul.save()` further down is a whole-row UPDATE, so it also
            # clobbers a concurrent writer's merit/demerit -- the lock covers
            # that too, which is why it wraps the whole block and not just the
            # count.
            soul = Soul.lock(soul.pk)
            assert_may_be_reborn(soul, disposition)
            # 灵魂已批准的申请里的意愿是默认;官员改了要写原因,记进下面的事件(用户 2026-10-29)。
            rebirth_form, desired_form, form_reason = resolve_rebirth_form(soul, rebirth_form, rebirth_form_reason)
            assert_continent_applies(soul, rebirth_form, rebirth_continent)

            # 孟婆汤(2026-10-25):地府的灵魂要先饮过。拒绝时灵魂留在 REINCARNATING(与配额满同一条等候线)。
            from django.conf import settings

            # MENGPO_SOUP_REQUIRED: no settings file defines it, so outside the tests it is always on (the default
            # below). Only the test suite turns it off (root conftest) so the many older rebirth tests need not drink
            # first, and the soup tests turn it back on.
            if getattr(settings, "MENGPO_SOUP_REQUIRED", True) and needs_soup(soul) and soul.soup_taken_at is None:
                raise SoupNotTaken()

            # 跨文明(F-REB-11,用户 2026-11-12):本世已批准的申请初审选了目标殿,转世即迁到那里。
            # 在任何写入之前核对,核不过 409、什么都不写。
            from apps.soul_accounts.rebirth import approved_rebirth_target

            target_hall = approved_rebirth_target(soul)
            if target_hall is not None:
                # 迁籍是一条跨文明 saga(`transfer.migrate`):切写 / 反向同步期间与调拨一起冻结,423、什么都不写。
                from apps.core.problems import Problem
                from apps.dispatch.services import DispatchFrozenError, refuse_if_frozen

                try:
                    refuse_if_frozen()
                except DispatchFrozenError as e:
                    raise Problem(e.http_status, e.code, str(e)) from None

            # Monthly quota per path (2026-10-24). The hall row is locked first so two rebirths in one hall cannot
            # both take the last place; a full path refuses and the soul stays REINCARNATING, waiting.
            if soul.tenant_id is not None:
                from apps.tenants.models import Tenant

                hall = Tenant.objects.select_for_update().get(pk=soul.tenant_id)
                limit = quota_of(hall).get(rebirth_form)
                if limit is not None:
                    used = Reincarnation.objects.filter(tenant=hall, rebirth_form=rebirth_form,
                                                        reincarnated_at__gte=month_start()).count()
                    if used >= limit:
                        raise RebirthQuotaFull(rebirth_form, limit, used)

            # Read the carry-over BEFORE the Reincarnation row exists. The
            # ledger reads `soul.current_life_records()`, keyed on
            # `life_index` = reincarnations.count(); once the row below is
            # written that index moves on to the new, empty life and the
            # inheritance would be 20% of nothing. (The reasons this goes
            # through get_reincarnation_inheritance rather than re-deriving
            # the arithmetic are below, where the value is applied.)
            inheritance = LedgerService.get_reincarnation_inheritance(soul)
            cycle_count = soul.life_index + 1

            # What this life was sentenced to is read here, not taken from the request (user 2026-12-30): the page sends
            # no `disposition`, so the memory reset never ran and the register's realm column stayed empty. Every
            # hall's executed dispositions count; the row links only to one of this hall's (the key is its shard's).
            served = list(with_fanout(Disposition.all_objects.filter(
                soul_id=soul.pk, cycle=soul.life_index, is_executed=True, is_deleted=False,
            ).select_related("destination_realm")))
            last = disposition or max(served, key=lambda d: d.executed_at or d.created_at, default=None)
            if disposition is None and last is not None and last.tenant_id == soul.tenant_id:
                disposition = last
            last_realm = last.destination_realm.realm_code if last is not None and last.destination_realm else ""

            # Create reincarnation record
            reincarnation = Reincarnation.objects.create(
                soul=soul,
                disposition=disposition,
                target_realm=last_realm,
                rebirth_form=rebirth_form,
                cycle_count=cycle_count,
                previous_realm=last_realm,
                new_identity=new_identity or soul.name,
                notes=notes,
                rebirth_continent=rebirth_continent,
                tenant=soul.tenant,
                # 来源殿 / 目标殿(be-domain 1.6):迁籍在下面才写,此刻 `soul.tenant` 仍是来源殿。
                from_tenant=soul.tenant,
                to_tenant=target_hall or soul.tenant,
            )

            # Memory reset: a disposition of this life says so, or the soul drank Meng Po's soup.
            if soul.soup_taken_at is not None or any(
                    d.memory_reset != MemoryResetMechanism.NONE for d in [*served, *([last] if last else [])]):
                # Partial reset: keep birth_name, clear description
                soul.description = ""

            # Apply ledger carryover. This used to multiply soul.merit_score /
            # soul.demerit_score directly — the *denormalised* fields that
            # only recalculate_soul_ledger writes, refreshed live on every new
            # SoulRecord but otherwise only by the nightly
            # ledger.recalculate_all task. GET /ledger/inheritance/<soul_id>/
            # (get_reincarnation_inheritance) never reads those fields at
            # all; it recomputes from the soul's records every time. The two
            # bases agreed only when the denormalised fields happened to be
            # fresh, so the endpoint could report one carryover number while
            # rebirth quietly applied another.
            #
            # Calling get_reincarnation_inheritance() (above, before the
            # Reincarnation row) instead of
            # re-deriving the same arithmetic makes this the same call the
            # endpoint makes — not just the same inputs, the same function —
            # so there is no way for the two to drift again, including
            # through get_ledger_summary's 5-minute Redis cache: whichever
            # value (fresh or cached) the endpoint would hand back right now
            # is exactly the value applied here. A soul with no records at
            # all inherits 0/0, same as the endpoint would report for it.
            soul.merit_score = inheritance["inherited_merit"]
            soul.demerit_score = inheritance["inherited_demerit"]
            # ...and the same numbers as the base the next recalculation
            # starts from, so the first deed of this life adds to them
            # instead of replacing them.
            soul.inherited_merit = inheritance["inherited_merit"]
            soul.inherited_demerit = inheritance["inherited_demerit"]

            # Reset soul to ALIVE with new identity
            soul.name = new_identity or soul.name
            soul.birth_name = soul.birth_name or new_identity
            soul.death_date = None
            soul.origin_location = ""
            soul.death_location = ""
            soul.soup_taken_at = None  # 每世一次:下一世转世前要再饮
            # 新的一世不在十三站上;生在哪一洲由这次转世定(人道才有,其余空 = 不详)。
            soul.diyu_station = ""
            soul.birth_continent = rebirth_continent
            # 一世一记的事实随上一世一起结束(2026-10-29 审查):阳寿、埃及的入殿情形、希腊的渡河情形、
            # 欧洲的受洗 / 否认灵魂不朽 / 中立者,以及审判归哪位判官的出身地区。留着它们,新一世一出生就进
            # 待发勾魂牒名单、下一世按旧阳寿判枉死、按旧 duat_passage 直入芦苇原、按旧 ferry_passage 拦在岸边。
            # baptism 等三项模型注释说是「关于这个人的事实」而不是「关于某件事」—— 那是相对于一世里的各条
            # 记录说的(一世之内不该两条记录各说一样);这三项都是「在世时」的事实(受洗、生前所信、生前所为),
            # 下一世是另一个人,另受洗、另有所信。不清的只有 soul_code、home 租户、功过承继这类跨世的东西。
            soul.fated_death_year = soul.fated_death_month = soul.fated_death_day = None
            soul.duat_passage = ""
            soul.ferry_passage = ""
            soul.origin_region = ""
            soul.baptism = Soul.Baptism.UNRECORDED
            soul.denied_immortality = None
            soul.neutral_in_life = None
            soul.canonized_at = None
            # 这一世生于转世完成这一天(用户 2026-10-29):birth_* 改成今天,不再留着上一世的出生日。
            # 四大部洲各有人寿(docs/07 §人道表):生在某洲,阳寿默认 = 这个出生日 + 该洲人寿,官员仍可改。
            born = timezone.localdate()
            soul.birth_year, soul.birth_month, soul.birth_day = born.year, born.month, born.day
            fated = continent_fated_death(rebirth_continent, born)
            if fated:
                soul.fated_death_year, soul.fated_death_month, soul.fated_death_day = fated
            soul.save()
            # The cached summary describes the life that just ended.
            LedgerService._invalidate_cache(soul)

            # The return value is checked, and the check is inside the
            # `atomic()` on purpose.
            #
            # Dropped, this was the worst of the three: by the time it runs the
            # `Reincarnation` row exists, `merit_score`/`demerit_score` have
            # been overwritten with the inherited values, and `name` /
            # `death_date` / `origin_location` have been rewritten — **all in
            # this same transaction**. A refused transition raised nothing, so
            # nothing rolled back, and every one of those side effects
            # committed around a soul that never became ALIVE.
            if not soul.transition_to(
                SoulState.ALIVE, f"Rebirth complete (cycle {cycle_count})"
            ):
                raise RebirthRefusedError(
                    f"Soul {soul.pk} is {soul.current_state}; it cannot be "
                    f"reborn from there. Nothing was written."
                )

            # 上一世的灵魂账号在这里停用,**与转世同一个事务**:转世回滚,停用也回滚;
            # 转世提交,前世账号就永不可再登录。下一世的账号等下一次死亡登记再开。
            from apps.soul_accounts.services import retire_account_for_rebirth

            retire_account_for_rebirth(soul, ended_cycle=cycle_count - 1)

            # 行程拓扑:转世即离开冥界。通常执行处置时已经关了那一站;这里兜住
            # 没有经过执行就转世的路径(例如没有处置的 `complete_rebirth`)。
            from apps.realms.path import SoulPathService
            SoulPathService.leave(soul)

            # 记在原文明(灵魂此刻还在那里):转世是原文明办的,配额与转世记录也在那里。
            origin = soul.tenant
            EventService.log(
                soul,
                "REINCARNATION_COMPLETED",
                {
                    "reincarnation_id": str(reincarnation.id),
                    "cycle_count": cycle_count,
                    "new_identity": new_identity or soul.name,
                    "rebirth_form": rebirth_form,
                    "desired_form": desired_form,
                    "rebirth_form_reason": form_reason,
                    "from_tenant": origin.code if target_hall is not None and origin is not None else None,
                    "to_tenant": target_hall.code if target_hall is not None else None,
                }
            )

            # 迁籍(F-REB-11):跨文明投生是转世,不是调拨的暂居 —— `tenant` 与 `home_tenant` 一起改到目标殿,
            # 下一世属于目标文明(转生资格、下一世的灵魂账号、审判都跟它走);归属机构取目标殿的根,
            # 与调拨执行同一条规则(`DispatchService.execute`)。上一世的记录、事件、转世记录留在原文明。
            # 灵魂此刻不在暂居(`assert_may_be_reborn` 要求 REINCARNATING,暂居的灵魂进不了那个状态)。
            if target_hall is not None:
                _notify_target_hall(soul, origin, target_hall)
                from apps.org.ownership import tenant_root
                from apps.tenants import shard_saga

                # 重读一次再写:`transition_to` 写的是它自己锁到的那一份,手上这份的状态与版本已旧(同一事务,锁已在手)。
                moved = Soul.lock(soul.pk)
                if shard_saga.crosses(moved.tenant, target_hall):
                    # 两个文明写在两个库(分库第 4 阶段):灵魂经 saga 迁到目标库(`apps/dispatch/transfer.py`)。
                    from apps.dispatch import transfer

                    transfer.migrate(moved, target_hall, str(reincarnation.id))
                    return reincarnation
                moved.tenant = target_hall
                moved.home_tenant = target_hall
                moved.owner_org = tenant_root(target_hall)
                moved.save(update_fields=["tenant", "home_tenant", "owner_org"])
                EventService.log_rebirth_arrived(moved, str(reincarnation.id), origin.code)
                soul = moved

        return reincarnation
