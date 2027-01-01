"""受刑计划的写路径与推进(docs/ARCHITECTURE-sentence-plan.md §3.3、§8)。

**锁序:`Soul` → `SentencePlan` → `SentenceNode` → `DispatchRecord` / `Disposition` / `Judgment`。**
每一条写路径都先锁灵魂行(调用方已持有则可重入),再锁计划,再锁节点。所有锁语句写
`select_for_update(of=("self",))`,关联对象在锁外另取(`apps/core/lock_join_guard.py`)。

入口:
* `create_from_conclusion` —— 原属审判结案:计划 + 原属节点(ACTIVE)+ 联审参与方节点(PENDING,只抄 PASS,Q15)。
* `on_disposition_executed` —— 节点的处置执行:有刑期且没满 → 仍 ACTIVE(受刑中);否则 COMPLETED / WAITING / ETERNAL。
* `on_term_served` —— 受刑中的节点期满(每日检查 / 官员「期满释放」):COMPLETED / WAITING。
* `on_origin_flow_completed` —— 原审流程走完:没有节点的计划(地府判无罪)完成 → 候转世。
* `on_dispatch_executed` / `on_dispatch_refused` —— 搬运层(调拨记录)的两个结果。
* `on_residence_ended` —— 手动结束暂居:节点 ABORTED。
* `advance` —— 状态的纯函数:回原属地检查剩余节点,有则调往下一站,无则完成计划。
"""
import copy
import logging

from django.db import transaction
from django.utils import timezone

from apps.core.bare_ids import primary_alias
from apps.core.problems import Refusal
from apps.core.recycle_bin import system_void
from apps.dispatch import transfer
from apps.dispatch.models import (
    CrossTenantJudgment,
    CrossTenantJudgmentParticipant,
    DispatchRecord,
    DispatchStatus,
    JudgmentStatus,
    ParticipantRole,
)
from apps.disposition.expiry import serving
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.events.event_bus import event_bus
from apps.events.models import EventType, SoulEvent
from apps.events.services import EventService
from apps.judgment.models import OPEN_Q, Judgment, JudgmentKind
from apps.ledger.services import REBIRTH_CAPABLE_CIVILIZATIONS
from apps.notifications import messages
from apps.perm.checker import holders
from apps.reincarnation.services import ReincarnationService
from apps.sentence_plan.models import (
    IN_PROGRESS_PLAN_STATUSES,
    OCCUPYING_NODE_STATUSES,
    VACATED_NODE_STATUSES,
    SentenceNode,
    SentenceNodeStatus,
    SentencePlan,
    SentencePlanRequest,
    SentencePlanStatus,
    SentenceRequestStatus,
)
from apps.souls.models import Soul, SoulState
from apps.tenants import shard_saga
from apps.tenants.models import Tenant
from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus, judgment_deciding

logger = logging.getLogger(__name__)

#: 「判官」= 持有这个码名的在职用户(默认 ADMIN / JUDGE;MODERATOR 2026-11-07 起不持有),设计稿 §5.1。
JUDGE_PERMISSION = "judgment.execute"
#: 系统想调往下一站而调拨没能发起(`_dispatch` 里 `propose` 拒绝):记在 `SENTENCE_NODE_REFUSED` 的 `dispatch_status`。
NOT_STARTED = "NOT_STARTED"
#: `advance` 一次调用里最多走几步(每一步要么返回,要么把灵魂送回原属一次)。正常至多 2 步;
#: 上限只防一个未来的缺陷把它变成死循环。
MAX_ADVANCE_STEPS = 4


class CrossJudgmentOpenError(Refusal):
    """原审判挂着一场未结束的联审(Q17),或那场联审的节点内容不再通过校验。结案什么都不写。"""

    code = "cross_judgment_open"
    #: HTTP status the conclusion endpoint answers with. 400 for `workflow_required` (第四十三批: the request
    #: itself asked for no workflow while the bench is still open), 409 for every other refusal.
    status = 409


# ── 通知与事件 ───────────────────────────────────────────────────────────


def judges_of(tenant_ids):
    """这些租户里持有 `judgment.execute` 的在职用户。ADMIN 只算**这些租户的**(同 `return_blocked_recipients`)。"""
    return holders(tenant_ids, JUDGE_PERMISSION)


def notify_judges(tenant_ids, kind, params, related_id, related_resource="SentencePlan"):
    """站内通知:存 zh-Hans(推送与兜底),读时按请求语言重渲染(apps/notifications/messages.py)。
    文案只带灵魂名、文明代码、节点序号 —— 不带审判 id、裁决、理由。

    **提交之后才发。** 事件总线吞掉处理器的异常,但失败的 INSERT 已把事务标成回滚,
    于是最先退出的 `atomic()` 会静默回滚自己那一段、外层却照常提交(G4 守卫抓到的半成状态)。
    收件人在回调里才算(提交后的权限状态,比提交前的更准);`tenant_ids`/`params` 在此先拷贝,
    它们是调用方此刻的值,不随之后的改动变。
    """
    from django.db import transaction

    tenant_ids, params = set(tenant_ids), dict(params)

    def send():
        title, body = messages.render(messages.DEFAULT_LOCALE, messages.kind_for(kind.upper(), params) or kind, params)
        for user in judges_of(tenant_ids):
            EventService.notify_user(
                user, title=title, message=body, notification_type=kind.upper(),
                related_resource=related_resource, related_id=str(related_id), params=params,
            )

    transaction.on_commit(send)


def record_event(soul, event_type, payload, *, tenant_id=None):
    """受刑计划事件经事件总线(sentence_plan 域):SoulEvent 行、灵魂端推送、网页实时推送、租户 webhook
    (2026-10-30 收口;此前直接写 SoulEvent,后三者靠 soul_push 的 post_save 补接或根本收不到)。
    默认写在灵魂**此刻所在**的租户:推送只认「事件租户 = 灵魂租户」,原属租户经暂居只读例外也读得到。
    `tenant_id` 指定别的租户(计划的原属殿,灵魂暂居在外时);AuditHandler 只认灵魂的当前或原属租户。
    必须在它所描述的那笔业务的事务里调(CLAUDE.md「事件日志是业务记录的一部分」)。"""
    tenant = None
    if tenant_id is not None and tenant_id != soul.tenant_id:
        if tenant_id != soul.home_tenant_id:
            raise ValueError(f"{event_type}: tenant {tenant_id} is neither the soul's current nor its home tenant")
        tenant = soul.home_tenant
    event_bus.publish_soul_event(soul, event_type, payload, tenant=tenant, domain="sentence_plan",
                                 permission="judgment.read")


def _tenant_id(code):
    return Tenant.objects.filter(code=code).values_list("pk", flat=True).first()


def hall_params(codes):
    """`{{tenant}}` in a notification is the hall's display name in each language, not its tenant code: the code
    (`EG_DUAT`) read in a Chinese sentence like a place, and is no realm's code either (wording review EG-3).
    `tenant` carries the zh-Hans names, `tenant_en` / `tenant_egy` travel beside it (`notifications.messages.render`).
    A code with no hall row stays as it is."""
    codes = sorted(set(codes))
    halls = {t.code: t.hall_names for t in Tenant.objects.filter(code__in=codes)}
    def names(locale):
        return ", ".join(halls[c][locale] if c in halls else c for c in codes) or "-"

    return {"tenant": names("zh-Hans"), "tenant_en": names("en"), "tenant_egy": names("egy")}


def soul_params(soul):
    """`{{soul}}`,加计划所属文明(`plan_civ`):地府的通知标题仍叫「受刑计划」(第十二批 1.2)。"""
    return {"soul": soul.name, "plan_civ": soul.home_civilization}


def node_params(soul, node):
    """`soul_params` plus the stop's order and hall: a stop's notice (the dispatch saga's target half uses it too)."""
    return {**soul_params(soul), "order": node.order, **hall_params([node.tenant_code])}


# ── 查询 ────────────────────────────────────────────────────────────────

def last_refusal(node):
    """节点上一次调拨为什么没成:`{status: REJECTED|CANCELLED|NOT_STARTED, reason, at}`;不是「被拒后退回 PENDING」则 None。
    NOT_STARTED = 系统没能发起调拨(`_dispatch_not_started`),没有调拨记录,`reason` 为 None。

    从现有记录推导,不加模型字段:`on_dispatch_refused` 写的 `SENTENCE_NODE_REFUSED` 事件带 `dispatch_id`,
    拒绝理由是那条调拨记录的 `decision_reason`(`DispatchService.reject` 写的;`reason` 是发起时的原文)。事件 payload 不带理由
    (灵魂时间线读得到它),所以理由只从调拨记录取。取消没有理由。
    """
    if node.status != SentenceNodeStatus.PENDING or node.is_home:
        return None
    event = (
        SoulEvent.objects.filter(
            soul_id=node.plan.soul_id, event_type=EventType.SENTENCE_NODE_REFUSED, payload__node_id=str(node.pk),
        ).order_by("-create_time").first()
    )
    if event is None:
        return None
    record = DispatchRecord.objects.filter(pk=event.payload.get("dispatch_id")).first()
    reason = None
    if record is not None and record.status == DispatchStatus.REJECTED:
        reason = record.decision_reason.strip() or None
    redispatched = SoulEvent.objects.filter(
        soul_id=node.plan.soul_id, event_type=EventType.SENTENCE_NODE_REDISPATCHED, payload__node_id=str(node.pk),
    ).count()
    return {"status": event.payload.get("dispatch_status"), "reason": reason, "at": event.create_time,
            "redispatched": redispatched}


def awaiting_redispatch_plan_ids(plans):
    """这些计划里,哪些正等着原属判官「重新发起调拨」:返回计划 id 的集合。

    口径 = `requests.retry_dispatch` 里与时间无关的前置条件:计划 ACTIVE / RETRIAL、下一站(第一个 PENDING)
    不是原属站、而且它被拒 / 取消过(有 `SENTENCE_NODE_REFUSED` 事件 —— 与 `last_refusal` 同一个来源)。
    没有查的是会随时间变的拦截(灵魂不在原属、有未结案审判、有待决请求):它们解除前,卡上的按钮会答 409
    与原因码,待办仍在 —— 事情确实还没办。两次查询,不逐站问 `last_refusal`。"""
    open_plans = plans.filter(status__in=(SentencePlanStatus.ACTIVE, SentencePlanStatus.RETRIAL)).values("pk")
    first = {}
    for node in SentenceNode.all_objects.filter(
        plan_id__in=open_plans, is_deleted=False, status=SentenceNodeStatus.PENDING,
    ).order_by("plan_id", "order"):
        first.setdefault(node.plan_id, node)
    candidates = {str(n.pk): plan_id for plan_id, n in first.items() if not n.is_home}
    if not candidates:
        return set()
    refused = SoulEvent.objects.filter(
        event_type=EventType.SENTENCE_NODE_REFUSED, payload__node_id__in=list(candidates),
    ).values_list("payload__node_id", flat=True)
    return {candidates[node_id] for node_id in set(refused) if node_id in candidates}



def in_progress_plan(soul, *, lock=False):
    qs = SentencePlan.all_objects.filter(soul_id=soul.pk, is_deleted=False, status__in=IN_PROGRESS_PLAN_STATUSES)
    if lock:
        qs = qs.select_for_update(of=("self",))
    return qs.first()


def after_terms(souls):
    """{soul id: `(code, hall code or None)`}: what comes for souls whose term is served (the disposition page's served
    section, user 2026-12-30), a page's worth at a time. REBIRTH: it awaits rebirth, the one case with something to
    arrange. SETTLED: its last state. While its plan is unfinished, what the plan waits for, in `_step`'s order:
    OPEN_JUDGMENT, REQUEST_PENDING, or NEXT_STOP with that stop's hall. Missing: none of these; its state says it."""
    ended = {SoulState.REINCARNATING: ("REBIRTH", None), SoulState.SETTLED: ("SETTLED", None)}
    out = {s.pk: ended[s.current_state] for s in souls if s.current_state in ended}
    plans = dict(SentencePlan.all_objects.filter(
        soul_id__in=[s.pk for s in souls if s.pk not in out], is_deleted=False, status__in=IN_PROGRESS_PLAN_STATUSES,
    ).values_list("pk", "soul_id"))
    if not plans:
        return out
    stops = SentenceNode.all_objects.filter(
        plan_id__in=plans, is_deleted=False, status__in=(SentenceNodeStatus.PENDING, *OCCUPYING_NODE_STATUSES),
    ).order_by("-order").values_list("plan_id", "tenant_code")
    # Weakest first: each later answer replaces the one before it.
    out.update({plans[plan_id]: ("NEXT_STOP", code) for plan_id, code in stops})
    out.update({plans[plan_id]: ("REQUEST_PENDING", None) for plan_id in SentencePlanRequest.all_objects.filter(
        plan_id__in=plans, is_deleted=False, status=SentenceRequestStatus.PENDING).values_list("plan_id", flat=True)})
    out.update({soul_id: ("OPEN_JUDGMENT", None) for soul_id in Judgment.objects.filter(
        OPEN_Q, soul_id__in=plans.values()).values_list("soul_id", flat=True)})
    return out


def lock_plan(plan_id):
    """The plan's row lock. Order: soul → plan → node (`requests.py` header); the dispatch saga's handlers too."""
    return SentencePlan.all_objects.select_for_update(of=("self",)).get(pk=plan_id)


def _lock_nodes(plan):
    return list(
        SentenceNode.all_objects.select_for_update(of=("self",))
        .filter(plan_id=plan.pk, is_deleted=False).order_by("order")
    )


def _save(obj, *fields):
    obj.save(update_fields=[*fields])


def _mark_active(node, disposition_id, at):
    node.move(SentenceNodeStatus.ACTIVE)
    node.disposition_id = disposition_id
    node.activated_at = at
    _save(node, "status", "disposition_id", "activated_at")


def activate_dispatched_node(node_id, *, disposition_id, at):
    """The plan's half of a stop reached across masters (`dispatch.transfer._arrive_at_plan_stop` built the
    disposition on the target's master): DISPATCHING → ACTIVE under the plan's lock, on the plan's master.
    A node no longer DISPATCHING is left alone (None)."""
    found = SentenceNode.all_objects.get(pk=node_id)
    lock_plan(found.plan_id)
    node = SentenceNode.all_objects.select_for_update(of=("self",)).get(pk=found.pk)
    if node.status != SentenceNodeStatus.DISPATCHING:
        return None
    _mark_active(node, disposition_id, at)
    return node


def _leave_waiting_station(soul, node):
    """原属地的 WAITING 节点放行:关上它的处置那一站,与执行时不暂留会做的一样。"""
    if node.disposition_id is None:
        return
    disposition = Disposition.all_objects.filter(pk=node.disposition_id).first()
    if disposition is not None:
        DispositionService._leave_served_realm(disposition, soul)


def rows_elsewhere(node):
    """The stop's disposition and station are rows of a master the code's transaction does not hold (D6: the home
    hall's transaction, the soul serving this stop in another civilization). They are not written here -- a write
    there would commit outside the business transaction -- but by the return's step on that master
    (`apps.dispatch.transfer._settle_plan_stops`), which reads the node's status this transaction leaves."""
    from django.conf import settings

    if node.is_home or not settings.SHARDED:
        return False

    hall = Tenant._base_manager.using("default").filter(code=node.tenant_code).first()
    return hall is not None and not shard_saga.joins(hall)


def stop_dispositions(nodes):
    """{pk: Disposition} of `nodes`' dispositions, locked. Sharding stage 4: each is its stop's hall's row, read on
    that hall's master -- a read in the home hall's context did not find a foreign stop's at all, so an appeal took
    an executed stop abroad for one not yet executed (no compensation, its disposition voided). Locked where the code's
    transaction holds that master; elsewhere only read (the return's step there settles it, `rows_elsewhere`)."""
    from django.conf import settings


    ids = [n.disposition_id for n in nodes if n.disposition_id]
    if not settings.SHARDED:
        return {d.pk: d for d in Disposition.all_objects.select_for_update(of=("self",)).filter(pk__in=ids)}
    by_code = {}
    for n in nodes:
        if n.disposition_id:
            by_code.setdefault(n.tenant_code, []).append(n.disposition_id)
    out = {}
    for code, pks in by_code.items():
        hall = Tenant._base_manager.using("default").filter(code=code).first()
        rows = Disposition.all_objects.using(shard_saga.master_of(hall) if hall else "default").filter(pk__in=pks)
        if hall is None or shard_saga.joins(hall):
            rows = rows.select_for_update(of=("self",))
        out.update({d.pk: d for d in rows})
    return out


def pardon_term(soul, node, now):
    """赦免这一站(撤销计划、手动结束暂居):节点刚记 ABORTED 之后调。受着的刑记期满(`expired_at`,
    `reincarnation._unserved_term` 才不再报 `term_not_served`),灵魂离开那一站的界域。永久刑期不记期满(不靠它),
    没执行的处置作废。调用方持有灵魂、节点的锁。"""
    if node.disposition_id is None or rows_elsewhere(node):
        return
    served = (Disposition.all_objects.select_for_update(of=("self",))
              .filter(pk=node.disposition_id, is_deleted=False).first())
    if served is not None:
        pardon_served(soul, served, node, now)


def pardon_served(soul, served, node, now):
    """`pardon_term` 的那一笔,也给没挂节点的处置用(手动结束无计划的暂居)。调用方持有灵魂与这份处置的锁。"""
    if not served.is_executed:
        # 赦免时还没执行的处置没有刑可记期满:随之作废,与撤下的站、手动结束的暂居同一笔。留着它,处置页就一直
        # 有一行「待执行」而执行永远 409(走查 2026-12-30)。
        system_void(Disposition.all_objects.using(primary_alias(served)).filter(pk=served.pk), "stop_pardoned")
    elif not served.is_eternal and served.expired_at is None:
        served.expired_at = now
        served.save(update_fields=["expired_at"])
    DispositionService._leave_served_realm(served, soul, node)


def _holds_home_stop(nodes):
    """A home stop still to serve or being served (PENDING / ACTIVE): its disposition is what waits for the origin
    flow (`weighing.unfinished_flow`). A plan without one — 地府判无罪, or an appeal / reopening that acquitted and
    took the home stop off (REMOVED) — has nothing else to hold it, so it waits on the flow itself (2026-10-29:
    a REMOVED home stop used to count, and the acquitted soul went to rebirth with the flow still open)."""
    return any(n.is_home and n.status in (SentenceNodeStatus.PENDING, SentenceNodeStatus.ACTIVE) for n in nodes)


def _origin_flow_open(plan):
    """生成这份计划的原审判挂着一个还没走完(不是 COMPLETED)的审批流程。"""
    if plan.origin_judgment_id is None:
        return False
    return judgment_deciding(ApprovalWorkflow._base_manager.filter(
        judgment_id=plan.origin_judgment_id, is_deleted=False,
    )).exclude(status=ApprovalWorkflowStatus.COMPLETED).exists()


def _route_home_realm(soul, verdict, judgment_method, judgment=None):
    """按**原属**文明路由的 realm。`DispositionService._route_to_realm` 读 `soul.civilization`(管辖),
    重开审判结案时灵魂可能还在外地,所以给它一份管辖 = 原属的副本(只读,不保存)。"""
    home_view = copy.copy(soul)
    if soul.home_tenant_id is not None:
        home_view.tenant_id = soul.home_tenant_id
        home_view.tenant = soul.home_tenant
    return DispositionService._route_to_realm(home_view, verdict, judgment_method, judgment=judgment)


class SentencePlanService:
    # ── 结案 ────────────────────────────────────────────────────────────

    @staticmethod
    def check_cross_judgment(judgment):
        """原审判结案前(Q17、§2.3):挂着的联审必须已结束;PASS 的再跑一遍节点校验。

        返回要抄节点的那场联审(PASS),或 None(没挂、已取消、FAIL —— Q15:FAIL 不抄)。
        """
        from apps.dispatch.services import CrossTenantJudgmentService  # cycle: apps.dispatch.services leads back here

        cross = CrossTenantJudgment._base_manager.filter(judgment_id=judgment.pk, is_deleted=False).first()
        if cross is None or cross.status == JudgmentStatus.CANCELLED:
            return None
        if cross.status != JudgmentStatus.CONCLUDED:
            raise CrossJudgmentOpenError(
                f"The cross-tenant judgment attached to this judgment is {cross.status}; "
                "conclude or cancel it before concluding the judgment"
            )
        if cross.conclusion_type != "PASS":
            return None
        errors = CrossTenantJudgmentService.check_bench_sentences(cross)
        if errors:
            raise CrossJudgmentOpenError("; ".join(errors), code="cross_judgment_invalid")
        return cross

    @staticmethod
    def open_cross_judgment(judgment):
        """挂着的、还没结束的联审(PROPOSED / ACTIVE),或 None。第四十三批起它不再挡原审判结案:结案强制生成
        审批流程,联审并入流程,由流程走完 / 驳回来结束它(`apps/workflow/segments.py`)。"""
        return CrossTenantJudgment._base_manager.filter(
            judgment_id=judgment.pk, is_deleted=False, status__in=(JudgmentStatus.PROPOSED, JudgmentStatus.ACTIVE),
        ).first()

    @staticmethod
    def create_from_conclusion(judgment, disposition, cross=None, open_cross=None):
        """原属审判(ORIGINAL)结案 → 一份计划 + 原属节点(ACTIVE,挂着刚建的处置)
        + 联审参与方的节点(PENDING,内容抄自参与方;只有 PASS 的联审,Q15)。

        `judgment.kind != ORIGINAL` 不建(加减项 / 重开审判改计划,不建计划)。
        灵魂已有进行中的计划则**不建、记 warning、返回 None**(阶段 1 的约定,见 git 历史)。

        `disposition=None`:地府判无罪(`acquitted_to_rebirth`,用户 2026-10-29)—— 没有刑期,计划不带原属节点
        (联审 PASS 抄来的外地站照抄)。没有节点的计划由 `advance` 在审批流程走完后直接完成 → 候转世。
        """
        if judgment.kind != JudgmentKind.ORIGINAL:
            return None
        soul = judgment.soul
        home = soul.home_tenant if soul.home_tenant_id is not None else soul.tenant
        if home is None or judgment.tenant_id != home.pk:
            return None
        bench = cross if cross is not None else open_cross
        if bench is not None and disposition is not None and disposition.is_eternal:
            # Q5 同一条校验,原属节点也跑(2026-09-19 用户决定):原属处置是永久刑期,后面却还有联审
            # 抄来的节点 —— 那些节点永远执行不到。结案整体回滚。错误码沿用 Q5 在请求路径上的
            # `eternal_not_last`(同一条规则,一个码)。

            seats = CrossTenantJudgmentParticipant.all_objects.filter(
                judgment_id=bench.pk, is_deleted=False,
            ).exclude(role=ParticipantRole.ADVISOR).count()
            if seats:
                raise CrossJudgmentOpenError(
                    f"The home sentence ({disposition.destination_realm.realm_code if disposition.destination_realm_id else '?'}) "
                    f"is eternal, but the joint judgment adds {seats} node(s) after it; an eternal sentence must be the last node",
                    code="eternal_not_last",
                )
        existing = in_progress_plan(soul)
        if existing is not None:
            logger.warning(
                "sentence_plan: soul %s already has in-progress plan %s; judgment %s creates none",
                soul.pk, existing.pk, judgment.pk,
            )
            return None

        # 挂着的联审一律记下(FAIL 的也记,阶段 1 起如此);节点只从 PASS 的那场抄(`cross`)。
        cross_id = CrossTenantJudgment._base_manager.filter(
            judgment_id=judgment.pk, is_deleted=False,
        ).values_list("pk", flat=True).first()
        plan = SentencePlan.objects.create(
            soul=soul, tenant=home, cycle=judgment.cycle, status=SentencePlanStatus.ACTIVE,
            origin_judgment_id=judgment.pk, cross_judgment_id=cross_id,
        )
        if disposition is not None:
            home_node = SentenceNode.objects.create(
                plan=plan, order=1, tenant_code=home.code, is_home=True, status=SentenceNodeStatus.ACTIVE,
                realm_code=disposition.destination_realm.realm_code if disposition.destination_realm_id else "",
                sentence_years=disposition.sentence_years, is_eternal=disposition.is_eternal,
                memory_reset=disposition.memory_reset, disposition_id=disposition.pk,
                added_by_judgment_id=judgment.pk, activated_at=timezone.now(),
            )
            disposition.sentence_node_id = home_node.pk
            disposition.save(update_fields=["sentence_node_id"])
        if cross is not None:
            seats = (
                CrossTenantJudgmentParticipant.all_objects.filter(judgment_id=cross.pk, is_deleted=False)
                .exclude(role=ParticipantRole.ADVISOR).select_related("participant_tenant").order_by("node_order")
            )
            for seat in seats:
                SentenceNode.objects.create(
                    plan=plan, order=seat.node_order, tenant_code=seat.participant_tenant.code,
                    status=SentenceNodeStatus.PENDING, realm_code=seat.sentence_realm_code,
                    sentence_years=seat.sentence_years, is_eternal=seat.sentence_is_eternal,
                    memory_reset=seat.sentence_memory_reset or "NONE", added_by_judgment_id=judgment.pk,
                    reason=seat.sentence_notes,
                )
        record_event(soul, EventType.SENTENCE_PLAN_CREATED, {
            "sentence_plan_id": str(plan.pk), "judgment_id": str(judgment.pk),
            "nodes": plan.nodes.count(),
        })
        return plan

    # ── 处置执行 ────────────────────────────────────────────────────────

    @staticmethod
    def node_for_disposition(disposition):
        return SentenceNode.all_objects.filter(disposition_id=disposition.pk, is_deleted=False).first()

    @staticmethod
    def on_disposition_executed(soul, disposition):
        """挂着这份处置的 ACTIVE 节点:`is_eternal` → ETERNAL(计划 HELD);**刑期没满 → 仍是 ACTIVE(受刑中)**;
        没有刑期或刑期已满 → `_end_served`。**不推进**:调用方随后 `advance`。

        执行 = 开始服刑,刑期满了才能往下走(用户 2026-10-29)。此前执行即 COMPLETED → `advance` → 计划完成 →
        灵魂当场 REINCARNATING,刑期只是一行 `expired_at`。现在受刑中的节点占着计划(`advance` 遇到 ACTIVE 就等),
        期满由每日检查或官员「期满释放」调 `on_term_served`。没记刑期(`sentence_years` 为空)的处置
        没有期满日可等,执行即服完,照旧。

        调用方已持有灵魂行锁。这里 计划 → 节点(§8;阶段 1 是 节点 → 计划,已改回)。
        """
        found = SentencePlanService.node_for_disposition(disposition)
        if found is None:
            return None
        plan = lock_plan(found.plan_id)
        node = SentenceNode.all_objects.select_for_update(of=("self",)).get(pk=found.pk)
        if node.status != SentenceNodeStatus.ACTIVE:
            return None
        now = timezone.now()
        if disposition.is_eternal:
            node.move(SentenceNodeStatus.ETERNAL)
            node.completed_at = now
            _save(node, "status", "completed_at")
            # 外地的永久刑期:灵魂留在那里,计划 HELD(今天「永久刑期不自动回归」)。
            # 原属地的永久刑期:后面不会有节点 —— 原审判结案(`create_from_conclusion`)与重开审判结案
            # (`requests._assert_eternal_last`)都按 Q5 拒绝「永久之后还有节点」(2026-09-19 用户决定),
            # 所以灵魂本来就在家,计划照常完成 → SETTLED(永久 = 不转生,任何文明;见 `_complete`)。
            if not node.is_home and plan.status in (SentencePlanStatus.ACTIVE, SentencePlanStatus.RETRIAL):
                plan.status = SentencePlanStatus.HELD
                _save(plan, "status")
            SentencePlanService._node_finished(soul, plan, node)
        elif not serving(disposition):
            SentencePlanService._end_served(soul, plan, node)
        return node

    @staticmethod
    def on_term_served(soul, disposition):
        """受刑中的节点刑期满了(每日期满检查、官员「期满释放」、炼狱复核通过):`_end_served`。**不推进**。
        节点不是 ACTIVE、或处置还没执行,什么都不写,返回 None。调用方已持有灵魂行锁。"""
        found = SentencePlanService.node_for_disposition(disposition)
        if found is None or not disposition.is_executed or disposition.is_eternal:
            return None
        plan = lock_plan(found.plan_id)
        node = SentenceNode.all_objects.select_for_update(of=("self",)).get(pk=found.pk)
        if node.status != SentenceNodeStatus.ACTIVE:
            return None
        SentencePlanService._end_served(soul, plan, node)
        return node

    @staticmethod
    def _end_served(soul, plan, node):
        """刑满:有未结案审判 → WAITING(刑满暂留,Q7),没有 → COMPLETED。"""
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        now = timezone.now()
        if open_judgments(soul).exists():
            node.move(SentenceNodeStatus.WAITING)
            _save(node, "status")
            record_event(soul, EventType.SENTENCE_NODE_WAITING, {
                "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
                "tenant_code": node.tenant_code,
            })
            notify_judges({_tenant_id(node.tenant_code), plan.tenant_id}, "sentence_node_waiting",
                          node_params(soul, node), plan.pk)
        else:
            node.move(SentenceNodeStatus.COMPLETED)
            node.completed_at = now
            _save(node, "status", "completed_at")
            SentencePlanService._node_finished(soul, plan, node)

    @staticmethod
    def _node_finished(soul, plan, node):
        """COMPLETED / ETERNAL / ABORTED:一条事件、通知原属判官。"""
        record_event(soul, EventType.SENTENCE_NODE_COMPLETED, {
            "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
            "tenant_code": node.tenant_code, "status": node.status,
        })
        # An eternal stop does not end: heaven and the Field of Reeds are kept, the devoured are no more.
        settled = {"kind": "sentence_node_settled"} if node.status == SentenceNodeStatus.ETERNAL else {}
        notify_judges({plan.tenant_id}, "sentence_node_done", {**node_params(soul, node), **settled}, plan.pk)

    # ── 搬运层 ─────────────────────────────────────────────────────────

    @staticmethod
    def on_dispatch_executed(soul, record):
        """灵魂到达执行地(调拨 EXECUTED):节点 DISPATCHING → ACTIVE,同一事务按节点内容建处置。

        处置**不走** `_route_to_realm`:内容在联审(或请求)时由执行地的判官定了(Q1)。
        调用方(`DispatchService.execute`)已持有灵魂行锁。
        """
        found = SentenceNode.all_objects.filter(dispatch_record_id=record.pk, is_deleted=False).first()
        if found is None:
            return None
        plan = lock_plan(found.plan_id)
        node = SentenceNode.all_objects.select_for_update(of=("self",)).get(pk=found.pk)
        if node.status != SentenceNodeStatus.DISPATCHING:
            return None
        disposition = DispositionService.open_for_node(soul, node, tenant_id=record.target_tenant_id)
        _mark_active(node, disposition.pk, timezone.now())
        record_event(soul, EventType.SENTENCE_NODE_ACTIVATED, {
            "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
            "tenant_code": node.tenant_code, "disposition_id": str(disposition.pk),
        }, tenant_id=record.target_tenant_id)
        notify_judges({record.target_tenant_id}, "sentence_node_active", node_params(soul, node), plan.pk)
        return node

    @staticmethod
    def on_dispatch_refused(soul, record):
        """系统发起的调拨被拒绝 / 取消(Q4):节点退回 PENDING,通知原属判官。**不自动重试。**"""
        found = SentenceNode.all_objects.filter(dispatch_record_id=record.pk, is_deleted=False).first()
        if found is None:
            return None
        plan = lock_plan(found.plan_id)
        node = SentenceNode.all_objects.select_for_update(of=("self",)).get(pk=found.pk)
        if node.status != SentenceNodeStatus.DISPATCHING:
            return None
        node.move(SentenceNodeStatus.PENDING)
        node.dispatch_record_id = None
        _save(node, "status", "dispatch_record_id")
        record_event(soul, EventType.SENTENCE_NODE_REFUSED, {
            "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
            "tenant_code": node.tenant_code, "dispatch_id": str(record.pk), "dispatch_status": record.status,
        })
        notify_judges({plan.tenant_id}, "sentence_node_refused", node_params(soul, node), plan.pk)
        return node

    @staticmethod
    def on_residence_ended_by_hand(soul, record):
        """手动结束暂居(return-home):挂在这次调拨上的节点 → ABORTED;永久节点结束时计划 HELD → ACTIVE。
        调用方(`end_residence`)已持有灵魂行锁;随后它 `advance`。"""
        if record is None:
            return None
        found = SentenceNode.all_objects.filter(dispatch_record_id=record.pk, is_deleted=False).first()
        if found is None:
            return None
        plan = lock_plan(found.plan_id)
        node = SentenceNode.all_objects.select_for_update(of=("self",)).get(pk=found.pk)
        if node.status not in (SentenceNodeStatus.ACTIVE, SentenceNodeStatus.WAITING, SentenceNodeStatus.ETERNAL):
            return None
        was_eternal = node.status == SentenceNodeStatus.ETERNAL
        node.move(SentenceNodeStatus.ABORTED)
        node.completed_at = timezone.now()
        _save(node, "status", "completed_at")
        pardon_term(soul, node, node.completed_at)
        if was_eternal and plan.status == SentencePlanStatus.HELD:
            plan.status = SentencePlanStatus.ACTIVE
            _save(plan, "status")
        SentencePlanService._node_finished(soul, plan, node)
        return node

    # ── 推进 ───────────────────────────────────────────────────────────

    @staticmethod
    def advance(soul):
        """设计稿 §3.3。状态的纯函数:同样的状态再调一次什么都不写。

        在灵魂行锁下(可重入)。回原属地之后再看一遍(循环,不递归),所以一次调用可能
        「送回原属」再「调往下一站」。

        计划是原属殿的行。调用方在另一个库的殿里(暂居地撤案 / 结案,分库第 4 阶段两边都切写)时这里锁不到它,
        改发一条消息,由计划所在的库推进(`transfer.advance_elsewhere`,VERIFY-stage4-r3 后续,与 H-2 同形)。
        """
        if transfer.advance_elsewhere(soul):
            return
        with transaction.atomic():
            for _ in range(MAX_ADVANCE_STEPS):
                if not SentencePlanService._step(soul):
                    return

    @staticmethod
    def _step(soul):
        """走一步。返回 True = 灵魂刚被送回原属,要再看一遍。"""
        from apps.dispatch.services import DispatchService  # cycle: apps.dispatch.services leads back here
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        locked = Soul.lock(soul.pk)
        found = in_progress_plan(locked)
        if found is None:
            return False
        plan = lock_plan(found.pk)
        if plan.status not in (SentencePlanStatus.ACTIVE, SentencePlanStatus.RETRIAL):
            return False
        has_open = open_judgments(locked).exists()
        if plan.status == SentencePlanStatus.RETRIAL and not has_open:
            # 重开审判结案或撤案:重审结束。
            plan.status = SentencePlanStatus.ACTIVE
            _save(plan, "status")
        nodes = _lock_nodes(plan)
        has_pending_request = SentencePlanRequest.all_objects.filter(
            plan_id=plan.pk, is_deleted=False, status=SentenceRequestStatus.PENDING,
        ).exists()

        if locked.is_residing:
            record = (
                DispatchRecord._base_manager
                .filter(soul_id=locked.pk, status=DispatchStatus.EXECUTED, target_tenant_id=locked.tenant_id,
                        is_deleted=False)
                .order_by("-executed_at").values_list("pk", flat=True).first()
            )
            here = next((n for n in nodes if record is not None and n.dispatch_record_id == record), None)
            if here is None:
                return False
            released = False
            if here.status == SentenceNodeStatus.WAITING and not has_open:
                here.move(SentenceNodeStatus.COMPLETED)
                here.completed_at = timezone.now()
                _save(here, "status", "completed_at")
                SentencePlanService._node_finished(locked, plan, here)
                released = True
            # ACTIVE 在执行、WAITING 在等、ETERNAL 永久:都等。PENDING 请求:灵魂留在 X 直到原属决定(§4.2)。
            if here.status != SentenceNodeStatus.COMPLETED or has_open or has_pending_request:
                return False
            # Across masters the soul is home only once the relay has run: the plan moves on there, then
            # (`then_advance`), not in this loop -- the next look here would still find it residing.
            away = shard_saga.crosses(locked.tenant, locked.home_tenant)
            DispatchService.end_residence(
                locked, actor="system",
                trigger=DispatchService.RETURN_ON_CASE_CLOSED if released else DispatchService.RETURN_ON_DISPOSITION,
                reason=f"sentence plan {plan.pk} node {here.order} served", then_advance=away,
            )
            if away:
                return False
            soul.tenant_id = locked.home_tenant_id
            soul.owner_org_id = locked.owner_org_id  # 与 end_residence 同步回来的归属机构一致(B3b)
            return True

        # 在原属地:① 无未结案审判 ② 无待决请求 ③ 有无未执行节点(图 1 下的三项检查)。
        if has_open or has_pending_request:
            return False
        if not _holds_home_stop(nodes) and _origin_flow_open(plan):
            # 地府判无罪的计划没有原属节点(`acquitted_to_rebirth`):没有处置要执行来挡住它,就等结案的审批
            # 流程走完(原审要流程走完才算数),由 `on_origin_flow_completed` 接着走 —— 完成,或调往联审的外地站。
            return False
        occupying = [n for n in nodes if n.status in OCCUPYING_NODE_STATUSES]
        if occupying:
            node = occupying[0]
            if not (node.status == SentenceNodeStatus.WAITING and node.is_home):
                return False  # DISPATCHING 等执行地执行;ACTIVE 在受刑
            node.move(SentenceNodeStatus.COMPLETED)
            node.completed_at = timezone.now()
            _save(node, "status", "completed_at")
            SentencePlanService._node_finished(locked, plan, node)
            # 刑满暂留时灵魂留在那一站(`_leave_served_realm` 跳过了 WAITING),放行才离开。
            _leave_waiting_station(locked, node)
        nxt = next((n for n in nodes if n.status == SentenceNodeStatus.PENDING), None)
        if nxt is None:
            # A plan cancelled while its soul resided in another civilization completes here once the soul is home
            # (`requests.cancel`): as the cancellation it was.
            SentencePlanService._complete(locked, plan, nodes, pardoned=bool(plan.cancel_reason))
            return False
        if nxt.is_home:
            SentencePlanService._activate_home_node(locked, plan, nxt)
            return False
        SentencePlanService._dispatch(locked, plan, nxt)
        return False

    @staticmethod
    def on_origin_flow_completed(judgment_id):
        """原审判的审批流程走完(`ApprovalWorkflow._finish` COMPLETED,同一事务):没有原属节点的计划(地府判无罪)
        此刻往下走 —— 没有站就完成 → 灵魂候转世;有联审抄来的外地站就调往第一站。别的计划不在这里动,它们等
        处置执行与期满。流程行的新状态此时还没保存,所以不走 `advance` 的流程检查,直接在锁下做。"""
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        found = SentencePlan.all_objects.filter(
            origin_judgment_id=judgment_id, is_deleted=False, status=SentencePlanStatus.ACTIVE,
        ).values_list("pk", "soul_id").first()
        if found is None:
            return False
        soul = Soul.lock(found[1])
        plan = lock_plan(found[0])
        nodes = _lock_nodes(plan)
        if (plan.status != SentencePlanStatus.ACTIVE or _holds_home_stop(nodes) or soul.is_residing
                or open_judgments(soul).exists()):
            return False
        nxt = next((n for n in nodes if n.status == SentenceNodeStatus.PENDING), None)
        if nxt is not None:
            SentencePlanService._dispatch(soul, plan, nxt)
            return True
        if any(n.status in OCCUPYING_NODE_STATUSES for n in nodes):
            return False
        return SentencePlanService._complete(soul, plan, nodes)

    @staticmethod
    def _complete(soul, plan, nodes, *, pardoned=False):
        """计划完成:今天原属处置执行做的那次转移(`DispositionService.execute` 原属分支),挪到这里。
        可转世且没有永久刑期 → REINCARNATING(并记 REINCARNATION_TRIGGERED,原来在 `disposition/views.py`);
        否则 → SETTLED。

        `pardoned=True`:撤销计划(2026-09-19 用户决定:撤销 = 赦免剩余刑期,视为完成)走**同一条路径**,
        只是终态记 CANCELLED、事件 SENTENCE_PLAN_CANCELLED、通知 / 推送用「撤销」的文案。
        返回灵魂是否移动了;没移动时什么都不写(调用方决定是否当作拒绝)。"""
        home_disposition_id = next(
            (n.disposition_id for n in reversed(nodes) if n.is_home and n.disposition_id is not None), None,
        )
        # 被系统作废的处置(申诉改判无罪撤下的那一站)不算。
        home_disposition = (
            Disposition.all_objects.filter(pk=home_disposition_id, is_deleted=False).first()
            if home_disposition_id else None
        )
        # 永久刑期 = 不转生,原属地的永久刑期同样(2026-09-29 用户决定):还挂着 ETERNAL 节点的计划
        # 只可能是原属地永久收尾(外地永久 HELD 不到这里;撤销把 ETERNAL 改成 ABORTED = 赦免)→ SETTLED。
        eternal = any(n.status == SentenceNodeStatus.ETERNAL for n in nodes)
        rebirth = soul.home_civilization in REBIRTH_CAPABLE_CIVILIZATIONS and not eternal
        if rebirth and home_disposition is not None:
            moved = ReincarnationService.execute(home_disposition)
        elif rebirth:
            moved = soul.transition_to(SoulState.REINCARNATING, f"Sentence plan {plan.pk} completed")
            if moved:
                # No disposition to execute (地府判无罪, or an acquittal took the home stop off): the timeline still
                # records that the soul now awaits rebirth, as `ReincarnationService.execute` does (2026-10-29), and in
                # its domain: the webhook hears this event by type, a second domain would deliver it twice.
                EventService.log(soul, EventType.REINCARNATION_TRIGGERED, {"disposition_id": None, "destination_realm": None})
        else:
            moved = soul.transition_to(
                SoulState.SETTLED, f"Sentence plan {plan.pk} completed; this cosmology has no next life",
            )
        if not moved:
            # 灵魂不在 DISPOSED(例如 ADMIN 修过数据):计划照样不能说自己完成了。什么都不写。
            logger.warning("sentence_plan: plan %s cannot complete; soul %s is %s",
                           plan.pk, soul.pk, soul.current_state)
            return False
        plan.status = SentencePlanStatus.CANCELLED if pardoned else SentencePlanStatus.COMPLETED
        plan.completed_at = timezone.now()
        _save(plan, "status", "completed_at")
        record_event(soul, EventType.SENTENCE_PLAN_CANCELLED if pardoned else EventType.SENTENCE_PLAN_COMPLETED, {
            "sentence_plan_id": str(plan.pk), "rebirth_open": rebirth,
            # Stops that were served: an acquitted or delivered soul has none, and its push must not say it served one.
            "stops": sum(n.status not in (*VACATED_NODE_STATUSES, SentenceNodeStatus.ABORTED) for n in nodes),
        })
        if nodes:  # an acquitted or delivered soul had no stop to serve: nothing was completed (walk 2026-12-30, 2-3)
            settled = {} if pardoned or rebirth else {"kind": "sentence_plan_settled"}
            notify_judges({plan.tenant_id}, "sentence_plan_cancelled" if pardoned else "sentence_plan_completed",
                          {**soul_params(soul), **settled}, plan.pk)
        return True

    @staticmethod
    def _activate_home_node(soul, plan, node):
        """原属地的 PENDING 节点(重开审判加的,N1=(a)):按节点内容建原属处置,节点 ACTIVE。"""
        judgment = None
        if node.added_by_judgment_id is not None:
            candidate = Judgment.all_objects.filter(pk=node.added_by_judgment_id, tenant_id=plan.tenant_id).first()
            if candidate is not None and not Disposition.all_objects.filter(judgment=candidate).exists():
                judgment = candidate
        disposition = DispositionService.open_for_node(soul, node, tenant_id=plan.tenant_id, judgment=judgment)
        _mark_active(node, disposition.pk, timezone.now())
        record_event(soul, EventType.SENTENCE_NODE_ACTIVATED, {
            "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
            "tenant_code": node.tenant_code, "disposition_id": str(disposition.pk),
        })
        notify_judges({plan.tenant_id}, "sentence_node_active", node_params(soul, node), plan.pk)

    @staticmethod
    def _dispatch(soul, plan, node):
        """下一站在外地:系统发起调拨(`dispatched_by=None`),节点 DISPATCHING。"""
        from apps.dispatch.services import DispatchService  # cycle: apps.dispatch.services leads back here

        target = Tenant.objects.filter(code=node.tenant_code).first()
        if target is None:
            logger.warning("sentence_plan: node %s names unknown tenant %s", node.pk, node.tenant_code)
            SentencePlanService._dispatch_not_started(soul, plan, node)
            return
        try:
            record = DispatchService.propose(
                soul.tenant, target, soul, None, f"受刑计划 {plan.pk} 节点 {node.order}",
            )
        except ValueError as exc:
            # 例如一条存量的手动调拨还在 PROPOSED,或执行地闭殿:不抢它。此前只记 warning,节点停在 PENDING、
            # 没有事件也没有待办,`retry_dispatch` 又因「从没被拒过」答 409(审查 11-01 P1 #6)。现在记成一次
            # 「没发出去」的拒绝(`dispatch_status=NOT_STARTED`),`last_refusal` / 待办 / 重新发起都认它。
            # 同一站连着失败只记一次(`advance` 会反复走到这里)。
            logger.warning("sentence_plan: plan %s node %s not dispatched: %s", plan.pk, node.pk, exc)
            SentencePlanService._dispatch_not_started(soul, plan, node)
            return
        node.move(SentenceNodeStatus.DISPATCHING)
        node.dispatch_record_id = record.pk
        _save(node, "status", "dispatch_record_id")

    @staticmethod
    def _dispatch_not_started(soul, plan, node):
        """`_dispatch` 没能发起调拨:一条 `SENTENCE_NODE_REFUSED`(没有调拨记录)、通知原属判官。原因只进日志 ——
        事件 payload 会出现在时间线上,`propose` 的英文报错不给那里看。"""
        latest = (SoulEvent.objects.filter(
            soul_id=soul.pk, payload__node_id=str(node.pk),
            event_type__in=(EventType.SENTENCE_NODE_REFUSED, EventType.SENTENCE_NODE_REDISPATCHED),
        ).order_by("-create_time").values_list("event_type", "payload__dispatch_status").first())
        if latest == (EventType.SENTENCE_NODE_REFUSED, NOT_STARTED):
            return
        record_event(soul, EventType.SENTENCE_NODE_REFUSED, {
            "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
            "tenant_code": node.tenant_code, "dispatch_id": None, "dispatch_status": NOT_STARTED,
        })
        notify_judges({plan.tenant_id}, "sentence_node_refused",
                      {**node_params(soul, node), "kind": "sentence_node_not_dispatched"}, plan.pk)
