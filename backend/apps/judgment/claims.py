"""认领、释放、改派、暂缓 —— 审判队列「谁在办」的唯一写入路径。

`Judgment.claimed_by` / `deferred_*` 只在这里写。视图负责两件事:这件案子在调用者的
租户里(`get_object()` 或批量时的范围查询),以及调用者持有哪些码名;这里负责剩下的
一切 —— 案子此刻的状态允许这个动作吗,以及两个人同时来时只有一个赢。

并发。每个动作都在 `transaction.atomic()` 里先 `select_for_update(of=("self",))`
锁住案子这一行,**锁到之后再读**认领人。两个官员同时认领同一件案子:第二个在行锁上
等,拿到锁时读到的已是第一个写下的 `claimed_by`,于是得到 409 `already_claimed`,
而不是覆盖它。`of=("self",)` 是 `apps/core/lock_join_guard.py` 要求的写法:锁案子,
不顺带锁住它的灵魂与租户。SQLite 没有行锁,真正的等待只在 PostgreSQL 上可测 ——
`tests/test_concurrency.py::TestJudgmentClaimConcurrency`。

拒绝是 `ClaimRefusedError`,带一个稳定的 `code`,视图原样转成响应体。409 是「请求
合法、调用者也有权,但案子此刻不接受」(与 `destroy` / `cite_statute` 同一区分);
403 是「这件案子不是你的,你又没有改派权」。

历史。写入一律 `save(update_fields=…)` 而不是 `QuerySet.update()`:前者经过审计
信号,每次认领 / 释放 / 改派 / 暂缓都留下一行带前后值的 AuditLog;后者不经信号,
历史就没了。结案不碰这几列,所以已结案的案子仍带着最后的认领人。
"""
from datetime import timedelta

from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework.exceptions import APIException

from apps.core.dates import hall_today, per_hall_q
from apps.core.problems import Refusal
from apps.judgment.models import AT_CITY_GOD, DUAT_BARRED, OPEN_Q, DuatStage, Judgment, JudgmentKind
from apps.souls import acheron
from apps.workflow.models import TERMINAL_WORKFLOW_STATUSES, ApprovalWorkflow, CaseType
from apps.workflow.templates import VALID_CASE_TYPES_BY_CIVILIZATION

#: 一次批量最多多少件。与需求一致;超过的请求在序列化器上 400,不截断。
BATCH_LIMIT = 100


class ClaimRefusedError(Refusal):
    """案子此刻不接受这个动作。`code` 是给客户端分支用的稳定键。"""

    status = 409


def _lock(pk) -> Judgment:
    return Judgment.all_objects.select_for_update(of=("self",)).get(pk=pk)


def _lock_many(pks) -> list[Judgment]:
    # 按主键排序加锁:两个批量请求以不同顺序锁同一组行,会互相等成死锁。
    return list(Judgment.all_objects.select_for_update(of=("self",)).filter(pk__in=pks).order_by("pk"))


def _assert_pending(judgment: Judgment) -> None:
    """已结案、已撤案的案子不再有「谁在办」(已归档的一定已结案,见 `OPEN_Q`)。

    与 `open_judgments` 同一组列。结案后认领信息保留,但不能再改。
    """
    if not judgment.is_open:
        raise ClaimRefusedError("This judgment is no longer pending.", "not_pending")
    _assert_sent_on(judgment)


def _assert_sent_on(judgment: Judgment) -> None:
    """还在城隍那里(初审未解送)的案子,十殿不能认领、改派、暂缓、结案(apps/judgment/city_gods.py)。"""
    if judgment.city_god_status in AT_CITY_GOD:
        raise ClaimRefusedError(
            "This case is still with the city god (城隍初审) and reaches the ten courts once sent on.",
            "at_city_god", city_god=str(judgment.city_god_id), city_god_status=judgment.city_god_status,
        )


def assert_concludable(judgment: Judgment) -> None:
    """Every conclude path, an officer's or an in-process one (2026-10-24 user decision): a case still with the
    city god, or an untimely death still held in 枉死城, cannot be concluded. Before this only claiming checked
    `held_until`, and a workflow-driven conclude (by=None) checked neither."""
    _assert_sent_on(judgment)
    _assert_not_held(judgment)
    _assert_no_heresy_trial(judgment)


def _assert_no_heresy_trial(judgment: Judgment) -> None:
    """异端审判还没有结果(用户 2026-12-31):它定「否认灵魂不灭」这条登记,而登记决定第六圈能不能选,所以原审先不落印。
    只拦结案,不拦认领与暂缓:案子照样在办。"""
    if _may_wait_for_heresy_trial(judgment):
        if not hasattr(judgment, "heresy_trial_open"):
            attach_heresy_trials([judgment])
        if judgment.heresy_trial_open:
            raise ClaimRefusedError(
                "A heresy trial of this soul is still open; its ruling comes before this case is sealed.",
                "heresy_trial_open")


def _may_wait_for_heresy_trial(judgment: Judgment) -> bool:
    return (judgment.is_open and judgment.kind == JudgmentKind.ORIGINAL
            and CaseType.HERESY_TRIAL in VALID_CASE_TYPES_BY_CIVILIZATION.get(judgment.civilization, ()))


def attach_heresy_trials(judgments) -> None:
    """给一页案子设好 `heresy_trial_open`,一条查询(没有会等它的案子就不查);`_lock` 重取的行没有它,现查。"""
    waiting = [j for j in judgments if _may_wait_for_heresy_trial(j)]
    if not waiting:
        return
    on_trial = set(ApprovalWorkflow.objects.filter(
        case_type=CaseType.HERESY_TRIAL, soul_id__in={j.soul_id for j in waiting},
    ).exclude(status__in=TERMINAL_WORKFLOW_STATUSES).values_list("soul_id", flat=True))
    for judgment in waiting:
        judgment.heresy_trial_open = judgment.soul_id in on_trial


def ferry_barred(judgment) -> str:
    """希腊原审此刻过不了阿刻戎的原因(`Soul.FerryPassage`,UNBURIED / NO_FARE);能过河是空串。

    认领的拒绝与队列的 `ferry_barred` 列(审判队列据此不画「认领」,第五十七批 G-1)读同一条规则。
    """
    soul = judgment.soul
    if (judgment.civilization == "GREEK" and judgment.kind == JudgmentKind.ORIGINAL
            and acheron.waiting(soul, hall_today(judgment.tenant))):
        return soul.ferry_passage
    return ""


def held_q(queryset) -> Q:
    """`_assert_not_held` as a filter on Judgment: the cases nobody can claim yet — barred from the hall, held on
    the bank of Acheron (`ferry_barred`), or held until a day still ahead. 待认领的组头只数能认领的(第六十三批 二 f,
    `queue_counts_of` 的 `claimable_count` / `held_count`);`tests/test_queue_claimable_count.py` holds the two
    readers to the same answer."""
    return Q(duat_stage__in=DUAT_BARRED) | ferry_barred_q(queryset) | held_ahead_q()


def held_ahead_q() -> Q:
    """`held_until` is still ahead by the case's own hall's calendar."""
    return per_hall_q(lambda today: Q(held_until__gt=today))


def ferry_barred_q(queryset) -> Q:
    """`ferry_barred` as a filter on Judgment (`held_q`, and `deadline.overdue_q`: no deadline runs on the bank).

    `queryset`: the judgments the filter will run on. The souls on Acheron's bank are read by id -- the Greek
    originals' souls first, then those souls from every leg -- not `soul__ferry_passage`, a join through the
    crossing key Judgment.soul that a shard refuses (CrossShardJoin; the same read as `apps/tenants/overview.py`).
    ponytail: reads the soul ids of every open Greek original in `queryset`; a queue of hundreds of thousands wants
    the ferry state denormalized onto the judgment."""
    from apps.core.shard_reads import with_fanout
    from apps.souls.models import Soul

    greek_original = Q(civilization="GREEK", kind=JudgmentKind.ORIGINAL)
    souls = list(queryset.filter(greek_original).order_by().values_list("soul_id", flat=True))
    waiting = list(with_fanout(Soul._base_manager.filter(pk__in=souls).exclude(ferry_passage="")
                               .exclude(per_hall_q(acheron.crossed_q))).values_list("pk", flat=True))
    return greek_original & Q(soul_id__in=waiting)


def _assert_not_held(judgment: Judgment) -> None:
    """Held before the case can be heard: 枉死城 until the fated date (Diyu), or the Egyptian stages before the
    hall — 70 days of embalming, or for ever when the soul cannot reach it (docs/02 §1.1, 01 §4.2)."""
    if judgment.duat_stage in DUAT_BARRED:
        raise ClaimRefusedError(
            "This soul cannot complete the journey to the Hall of Two Truths.", "duat_unfinished",
            duat_stage=judgment.duat_stage,
        )
    # 希腊:未葬或无渡资的亡魂过不了阿刻戎,滞留岸边,到不了岔路草地受审(docs/01_希腊冥府整体架构.md §2.3;
    # `Soul.ferry_passage`)。读灵魂此刻的记录,不冻在案子上:官员补记「已葬」后即可认领。只拦原审 ——
    # 上诉、重开时灵魂早已过河。未葬者在岸边游荡满一百年后得渡(Aen. 6.325-330,`apps/souls/acheron.py`);
    # 无渡资同此(用户 2026-11-07),死亡日没登记照拦。
    if ferry := ferry_barred(judgment):
        raise ClaimRefusedError(
            "Charon ferries only the buried who can pay; this soul waits on the bank of Acheron.", "unferried",
            ferry_passage=ferry,
        )
    if judgment.held_until and judgment.held_until > hall_today(judgment.tenant):
        if judgment.duat_stage == DuatStage.EMBALMING:
            raise ClaimRefusedError(
                "This soul is being embalmed and sets out for the hall when it is done.", "embalming",
                held_until=judgment.held_until.isoformat(),
            )
        raise ClaimRefusedError(
            "This soul died before its fated date and waits in 枉死城 until then.", "held_until_fated_date",
            held_until=judgment.held_until.isoformat(),
        )


def _holder(judgment: Judgment) -> dict:
    return {"claimed_by": judgment.claimed_by_id}


def _save(judgment: Judgment, *fields: str) -> None:
    judgment.save(update_fields=fields)  # version / update_user / update_time: AuditUserFields.save


def _assert_may_act_on(judgment: Judgment, user, may_override: bool) -> None:
    """别人认领的案子,只有持改派权的人能替他释放或暂缓。"""
    if judgment.claimed_by_id not in (None, user.pk) and not may_override:
        raise ClaimRefusedError(
            "This judgment is claimed by another officer.", "not_claimant", status=403, **_holder(judgment)
        )


class NotClaimantError(APIException):
    """403 `not_claimant`:别人认领中的案子,不持 `judgment.assign` 的人不能改它(rbac-be1 第 17 条)。"""

    status_code = 403
    default_code = "not_claimant"

    def __init__(self, judgment: Judgment):
        holder = judgment.claimed_by
        super().__init__({
            "detail": "This judgment is claimed by another officer; only they, or an officer who may reassign, can change it.",
            "code": "not_claimant", "claimed_by": judgment.claimed_by_id,
            "claimed_by_name": (holder.display_name or holder.username) if holder else None,
        })


def overrides_claim(judgment: Judgment, user) -> bool:
    """这次编辑是不是在别人认领中的开着的案子上(`assert_may_edit` 要么拒、要么留痕的那一种)。"""
    return judgment.claimed_by_id not in (None, user.pk) and not judgment.is_concluded


def may_edit(judgment: Judgment, user) -> bool:
    """`assert_may_edit` 会不会放行(不留痕)。审判台据此(`JudgmentSerializer.can_edit`)藏起编辑控件。"""
    from apps.perm.checker import check_permission

    return not overrides_claim(judgment, user) or check_permission(user, CONCLUDE_OVERRIDE_CODENAME)


def assert_may_edit(judgment: Judgment, request, what: str) -> None:
    """改 / 删案子、写草稿、采信证据、引条文、写否认告白、上传附件之前(用户 2026-10-29 第 17 条)。

    无人认领、或认领人就是自己:照旧。别人认领中(案子还开着):持 `judgment.assign`(默认 ADMIN,
    与释放 / 暂缓 / 改派的 `_may_override` 同一口径)的人可以越过,并留一行审计说他越过了谁;
    其余 403 `not_claimant`。已结案的案子不在此列 —— 那里由「结案冻结」管(第 18 条)。
    不在行锁下读认领人:与改派并发时最坏是按旧认领人放行一次编辑,不会落判(结案另有 `lock_for_conclude`)。"""
    user = request.user
    if not overrides_claim(judgment, user):
        return
    if not may_edit(judgment, user):
        raise NotClaimantError(judgment)
    from apps.audit.models import AuditAction
    from apps.audit.signals import write_audit_row
    from apps.core.client_ip import get_client_ip

    write_audit_row(
        tenant_id=judgment.tenant_id, user=user, action=AuditAction.UPDATE, resource="judgment.claim_override",
        resource_id=str(judgment.pk),
        description=f"越过认领人编辑:{judgment.case_number} {what}"[:500],
        changes={"claimed_by": judgment.claimed_by_id, "action": what},
        ip_address=get_client_ip(request), user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
    )


#: 结案越过认领的码:`judgment.assign`(默认只 ADMIN 持有;2026-11-07 起朋友圈审核员不再持有,perm/0035),与释放 / 暂缓 / 改派的 `_may_override`
#: 同一口径。按码判、认兼任角色(rbac-be1 第 21 条,2026-10-29;此前按主角色名 ADMIN / MODERATOR 判,
#: 兼任殿主的判官越不过、矩阵收不回)。
CONCLUDE_OVERRIDE_CODENAME = "judgment.assign"


def lock_for_conclude(pk, user) -> Judgment:
    """结案前锁住案子这一行,并确认调用者可以结它。**必须在结案事务里调用。**

    别人认领的案子只有认领人本人能结;持 `judgment.assign` 的人不受此限。无人认领的案子,持
    `judgment.execute` 的人都能结(码名由视图查)。行锁一直持有到结案事务结束,所以
    与「改派」并发时,要么改派先落、结案读到新认领人而被拒,要么结案先落、改派读到
    已结案而得 `not_pending` —— 不会有「按旧认领人放行、按新认领人落判」。
    """
    from apps.perm.checker import check_permission

    judgment = _lock(pk)
    _assert_may_conclude(judgment, user, check_permission(user, CONCLUDE_OVERRIDE_CODENAME))
    return judgment


def _assert_may_conclude(judgment: Judgment, user, may_override: bool) -> None:
    assert_concludable(judgment)
    if judgment.claimed_by_id not in (None, user.pk) and not may_override:
        holder = judgment.claimed_by
        raise ClaimRefusedError(
            "This judgment is claimed by another officer; only they can conclude it.",
            "claimed_by_other",
            claimed_by=judgment.claimed_by_id,
            claimed_by_name=holder.display_name or holder.username,
        )


def allowed_actions(judgment: Judgment, user) -> dict:
    """卷宗的 `actions`:调用者此刻能不能认领 / 释放 / 结案,不能时给拒绝码 —— 与那三个动作同一组断言
    (`_assert_claimable` / `_assert_releasable` / `_assert_may_conclude`),只是不加锁、不写。
    码名不够是 `permission_denied`(视图那一层的 403)。自己已认领的再认领是幂等的,这里记作 `already_yours`。"""
    from apps.perm.checker import check_permission

    execute = check_permission(user, "judgment.execute")
    override = execute and check_permission(user, CONCLUDE_OVERRIDE_CODENAME)

    def claim():
        _assert_claimable(judgment, user)
        if judgment.claimed_by_id == user.pk:
            raise ClaimRefusedError("Already claimed by you.", "already_yours")

    def conclude():
        _assert_pending(judgment)
        _assert_may_conclude(judgment, user, override)

    checks = {"claim": claim, "release": lambda: _assert_releasable(judgment, user, override), "conclude": conclude}
    allowed, refusals = {}, {}
    for name, check in checks.items():
        try:
            if not execute:
                raise ClaimRefusedError("", "permission_denied")
            check()
        except ClaimRefusedError as exc:
            refusals[name] = exc.code
        allowed[name] = name not in refusals
    return {**allowed, "refusals": refusals}


# ---------------------------------------------------------------------------
# 单件动作的规则(锁已由调用方拿到)
# ---------------------------------------------------------------------------


def _clear_reassign_request(judgment: Judgment) -> list[str]:
    """认领人变了(认领 / 释放 / 改派),先前的「请管理员改派」就作废。返回要一并存的列。"""
    judgment.reassign_requested_at = None
    judgment.reassign_requested_by = None
    judgment.reassign_reason = ""
    return ["reassign_requested_at", "reassign_requested_by", "reassign_reason"]


def _assert_claimable(judgment: Judgment, user) -> None:
    _assert_pending(judgment)
    _assert_not_held(judgment)
    if judgment.claimed_by_id not in (None, user.pk):
        raise ClaimRefusedError(
            "This judgment is already claimed by another officer.", "already_claimed", **_holder(judgment)
        )
    _assert_room_in_hand(judgment, user)


def _assert_room_in_hand(judgment: Judgment, user) -> None:
    """每人在手最多几件(用户 2027-01-01;默认 5,殿可调:`Tenant.claim_limit`),与改派弹层的 `in_hand` 同一个数法:
    本殿未结案、自己认领着的,待定的也算。只拦自己认领;管理员改派、撤回或再审自动归还的不拦。
    ponytail: 数在案子的行锁下、不在人的锁下,同一人同时认领两件会多出一件;要严格就锁这个人。"""
    if judgment.claimed_by_id == user.pk or judgment.tenant_id is None:
        return
    limit = judgment.tenant.claim_limit
    if Judgment.all_objects.filter(OPEN_Q, tenant_id=judgment.tenant_id, claimed_by=user).count() >= limit:
        raise ClaimRefusedError(f"You already hold {limit} open cases; conclude or put one back first.",
                                "claim_limit", limit=limit)


def _apply_claim(judgment: Judgment, user) -> None:
    _assert_claimable(judgment, user)
    if judgment.claimed_by_id == user.pk:
        return  # 幂等:重复认领自己的案子不写、不改 claimed_at
    judgment.claimed_by = user
    judgment.claimed_at = timezone.now()
    _save(judgment, "claimed_by", "claimed_at", *_clear_reassign_request(judgment))


def _assert_releasable(judgment: Judgment, user, may_override: bool) -> None:
    _assert_pending(judgment)
    if judgment.claimed_by_id is None:
        raise ClaimRefusedError("This judgment is not claimed.", "not_claimed")
    _assert_may_act_on(judgment, user, may_override)


def _apply_release(judgment: Judgment, user, may_override: bool) -> None:
    _assert_releasable(judgment, user, may_override)
    judgment.claimed_by = None
    judgment.claimed_at = None
    _save(judgment, "claimed_by", "claimed_at", *_clear_reassign_request(judgment))


def _apply_reassign(judgment: Judgment, target) -> None:
    _assert_pending(judgment)
    if judgment.claimed_by_id == target.pk:
        return
    judgment.claimed_by = target
    judgment.claimed_at = timezone.now()
    _save(judgment, "claimed_by", "claimed_at", *_clear_reassign_request(judgment))


def _apply_defer(judgment: Judgment, user, reason: str, may_override: bool) -> None:
    _assert_pending(judgment)
    _assert_not_held(judgment)  # 押着的案子本来就没人能办,放进待定只会在队列里写两遍
    if judgment.deferred_at is not None:
        raise ClaimRefusedError("This judgment is already deferred.", "already_deferred")
    _assert_may_act_on(judgment, user, may_override)
    judgment.deferred_at = timezone.now()
    judgment.deferred_by = user
    judgment.defer_reason = reason
    _save(judgment, "deferred_at", "deferred_by", "defer_reason")


def _apply_undefer(judgment: Judgment, user, may_override: bool) -> None:
    _assert_pending(judgment)
    if judgment.deferred_at is None:
        raise ClaimRefusedError("This judgment is not deferred.", "not_deferred")
    _assert_may_act_on(judgment, user, may_override)
    # 待定期间不计期限(v4 D10,`apps/judgment/deadline.py`):这一段加进已结束的待定时长。
    judgment.deferred_total += max(timezone.now() - judgment.deferred_at, timedelta(0))
    judgment.deferred_at = None
    judgment.deferred_by = None
    judgment.defer_reason = ""
    _save(judgment, "deferred_at", "deferred_by", "defer_reason", "deferred_total")


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def claim(pk, user) -> Judgment:
    with transaction.atomic():
        judgment = _lock(pk)
        _apply_claim(judgment, user)
    return judgment


def release(pk, user, *, may_override: bool, reason: str = "") -> Judgment:
    with transaction.atomic():
        judgment = _lock(pk)
        holder = judgment.claimed_by_id
        _apply_release(judgment, user, may_override)
        tell_holder(judgment, holder, user, "judgment_released_for_you", reason)
    return judgment


def reassign(pk, target, *, actor=None, reason: str = "") -> Judgment:
    with transaction.atomic():
        judgment = _lock(pk)
        assert_assignable(target, judgment.tenant_id, judgment)
        holder = judgment.claimed_by_id
        _apply_reassign(judgment, target)
        if holder != target.pk:
            tell_holder(judgment, holder, actor, "judgment_reassigned_away", reason,
                         to=target.display_name or target.username)
            tell_holder(judgment, target.pk, actor, "judgment_reassigned_to_you", reason)
    return judgment


def defer(pk, user, reason: str, *, may_override: bool) -> Judgment:
    with transaction.atomic():
        judgment = _lock(pk)
        _apply_defer(judgment, user, reason, may_override)
        tell_holder(judgment, judgment.claimed_by_id, user, "judgment_deferred_for_you", reason)
    return judgment


def undefer(pk, user, *, may_override: bool, reason: str = "") -> Judgment:
    with transaction.atomic():
        judgment = _lock(pk)
        _apply_undefer(judgment, user, may_override)
        tell_holder(judgment, judgment.claimed_by_id, user, "judgment_undeferred_for_you", reason)
    return judgment


def tell_holder(judgment: Judgment, holder_id, actor, kind: str, reason: str = "", **extra) -> None:
    """替别人放回 / 改派 / 暂缓 / 取消暂缓(Design 第四十批 O-a):原经办人收到一条站内通知,带理由。
    改派 / 派案时接手人也收一条(`judgment_reassigned_to_you`)。自己对自己手上的案子做的不发;没有经办人的也不发。**提交之后才发**(通知失败不回滚动作)。
    理由手机端必填;网页的改派 / 放回不带理由,通知里写「—」。"""
    if holder_id is None or actor is None or holder_id == actor.pk:
        return
    notify_after_commit([holder_id], "JUDGMENT_CLAIM_CHANGED", kind, judgment.pk, {
        "by": actor.display_name or actor.username, "soul": judgment.soul.name, "reason": reason.strip() or "—", **extra})


def notify_after_commit(user_ids, notification_type: str, kind: str, resource_id, params: dict, *,
                        related_resource: str = "judgment", visible=None) -> None:
    """提交之后给 `user_ids` 里在职的各发一条站内通知,文案是 `kind`(`messages.VARIANTS` 里登记过的)。
    `visible`:给了就只发给数据范围看得到这一行的人(按码名选出来的一群人;点了名的那一位不用问)。"""
    params = {**params, "kind": kind}
    resource_id = str(resource_id)

    def send():
        from apps.authentication.models import User
        from apps.events.services import EventService
        from apps.notifications import messages
        from apps.perm.data_scope import visible_to  # cycle: data_scope reads this app's models

        title, body = messages.render(messages.DEFAULT_LOCALE, kind, params)
        cache = {}
        for user in User.objects.filter(pk__in=user_ids, is_active=True):
            if visible is not None and not visible_to(user, visible, cache):
                continue
            EventService.notify_user(user, title=title, message=body, notification_type=notification_type,
                                     related_resource=related_resource, related_id=resource_id, params=params)

    transaction.on_commit(send)


def batch(pks, operation: str, user, *, target=None, reason: str = "", may_override: bool = False) -> list[Judgment]:
    """一次对最多 `BATCH_LIMIT` 件案子做同一个动作。**全有或全无。**

    任何一件被拒,`ClaimRefusedError` 带着那件的 `id` 抛出,整个事务回滚 —— 前面已经
    写下的几件也一起撤回。调用方(视图)已确认每个 id 都在调用者的租户里。
    """
    with transaction.atomic():
        judgments = _lock_many(pks)
        if len(judgments) != len(set(pks)):
            # 视图查过范围之后、加锁之前被硬删的行。软删的仍在,由 `_assert_pending` 拒。
            found = {j.pk for j in judgments}
            raise ClaimRefusedError(
                "Some judgments were not found.", "not_found", status=404,
                missing=[str(pk) for pk in pks if pk not in found],
            )
        handed = [j for j in judgments if operation == "reassign" and j.claimed_by_id != target.pk]
        taken: dict[int, list[Judgment]] = {}  # 原经办人 → 被改派走的案子
        for judgment in handed:
            if judgment.claimed_by_id is not None:
                taken.setdefault(judgment.claimed_by_id, []).append(judgment)
        for judgment in judgments:
            try:
                if operation == "claim":
                    _apply_claim(judgment, user)
                elif operation == "reassign":
                    assert_assignable(target, judgment.tenant_id, judgment)
                    _apply_reassign(judgment, target)
                elif operation == "defer":
                    _apply_defer(judgment, user, reason, may_override)
                else:  # pragma: no cover — the serializer's ChoiceField is the gate
                    raise ValueError(operation)
            except ClaimRefusedError as exc:
                exc.extra["id"] = str(judgment.pk)
                raise
        if len(handed) == 1:
            tell_holder(handed[0], target.pk, user, "judgment_reassigned_to_you", reason)
        elif handed:  # 一次派多件只发一条汇总,不是每件一条
            tell_holder(handed[0], target.pk, user, "judgment_batch_assigned_to_you", reason, count=len(handed))
        for holder, cases in taken.items():  # 原经办人也各收一条(用户 2026-12-30)
            many = len(cases) > 1
            tell_holder(cases[0], holder, user, "judgment_batch_reassigned_away" if many else "judgment_reassigned_away",
                         reason, to=target.display_name or target.username, **({"count": len(cases)} if many else {}))
    return judgments


def is_assignable(target, tenant_id, codename: str = "judgment.execute") -> bool:
    """改派的对象必须是这件案子所在租户里、能办案的在职官员。**这一条是唯一的规则**:
    改派时由 `assert_assignable` 执行,改派弹层的名单由 `assignable_officers` 按它筛。
    两处问的是同一个函数,名单里有谁,改派就收谁 ——
    `tests/test_judgment_assignable_officers.py` 断言两个集合相等。

    「能办案」= 持有 `judgment.execute`,问的是与视图同一个 `check_permission`,
    所以数据库里撤掉了某人的授权,他就不再能被改派到。灵魂账号(role=SOUL)在
    checker 里一律无权,自然被挡住。

    `codename` 让同一条规则服务别的「交给同僚」:殿司收件箱的经办人问的是
    `soul_inbox.reply`(`apps/chat/inbox.py::assign`)。默认值是审判,调用方不变。
    """
    from apps.perm.checker import check_permission

    return (
        target is not None
        and target.is_active
        and not getattr(target, "is_deleted", False)
        and target.tenant_id == tenant_id
        and check_permission(target, codename)
    )


def assert_assignable(target, tenant_id, row=None) -> None:
    """`row` 给了时还要对方的数据范围看得到它(数据范围 B3a):改派给一个看不到这件案子的人,
    案子会从他的队列里消失。判的是改派之前的样子 —— 改派之后他是认领人,任何范围下都看得到。"""
    if is_assignable(target, tenant_id):
        if row is not None:
            assert_sees(target, row)
        return
    # 「没有这个人」与「这个人在别的租户」答同一句话:不同的答复就是一个跨租户的
    # 用户枚举口子。同租户里「在,但不能办案」才另说一句。
    if target is not None and target.tenant_id == tenant_id and target.is_active \
            and not getattr(target, "is_deleted", False):
        raise ClaimRefusedError("That officer cannot work judgments.", "invalid_assignee", status=400)
    raise ClaimRefusedError("No such officer in this judgment's tenant.", "invalid_assignee", status=400)


def assert_sees(target, row) -> None:
    """交给 `target` 之前:他的数据范围要看得到 `row`,否则 400 `assignee_out_of_scope`。
    改派、交接、选审批人共用。"""
    from apps.perm.data_scope import visible_to

    if not visible_to(target, row):
        raise ClaimRefusedError("That officer's data scope cannot see this record.", "assignee_out_of_scope",
                                status=400, id=str(row.pk))


def assignable_officers(users, tenant_id, codename: str = "judgment.execute") -> list:
    """`users` 里能被改派到 `tenant_id` 的案子上的人。`users` 由视图先按租户收窄。

    先在库里去掉灵魂与停用的人只是省事 —— 决定权在 `is_assignable`,它对这两类本来
    就答否。`check_permission` 按角色缓存,逐人问不是逐人查库。
    """
    candidates = users.filter(tenant_id=tenant_id, is_active=True).exclude(role="SOUL").order_by("username")
    return [u for u in candidates if is_assignable(u, tenant_id, codename)]


#: 「请管理员改派」:同一人对同一件案子多久能再请一次。
REASSIGN_REQUEST_WINDOW_SECONDS = 600


def request_reassign(judgment: Judgment, actor, reason: str = "") -> list:
    """改派名单空了时,请 ADMIN 来改派:通知案子所在租户的在职 ADMIN;该租户没有就通知
    全局 ADMIN(tenant 为空,`scope_to_tenant` 唯一放行跨租户的角色)—— 与「忘记密码」
    求助同一条收件人退路(`apps/authentication/tasks.py::notify_password_help`)。
    求助者自己不在收件人里。返回被通知的人。

    存 zh-Hans(推送与兜底),读时按请求语言重渲染(`apps/notifications/messages.py`)。
    """
    from apps.authentication.models import User
    from apps.core.tenant import hall_less_admins_q
    from apps.events.services import EventService
    from apps.notifications import messages

    active = User.objects.filter(is_active=True).exclude(pk=actor.pk).order_by("pk")
    recipients = (list(active.filter(role="ADMIN", tenant_id=judgment.tenant_id))
                  or list(active.filter(hall_less_admins_q(judgment.tenant_id))))
    params = {"by": actor.display_name or actor.username, "soul": judgment.soul.name}
    # 有理由时用 `_with_reason` 那句(审批人读);没有理由(网页路径)与旧通知仍是原来的句子。
    if reason:
        params["reason"] = reason
        params["kind"] = "judgment_reassign_requested_with_reason"
    kind = params.get("kind", "judgment_reassign_requested")
    # 持久标记:官员端重开也知道「已请求」;改派 / 释放 / 认领时清。
    judgment.reassign_requested_at = timezone.now()
    judgment.reassign_requested_by = actor
    judgment.reassign_reason = reason[:500]
    _save(judgment, "reassign_requested_at", "reassign_requested_by", "reassign_reason")
    title, body = messages.render(messages.DEFAULT_LOCALE, kind, params)
    for admin in recipients:
        EventService.notify_user(
            admin, title=title, message=body, notification_type="JUDGMENT_REASSIGN_REQUESTED",
            related_resource="judgment", related_id=str(judgment.pk), params=params,
        )
    return recipients
