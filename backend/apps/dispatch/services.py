"""
Dispatch service — handles cross-tenant soul dispatching logic.
"""
from django.db import transaction
from django.utils import timezone

from apps.actors.models import Actor, ActorRole
from apps.audit.models import AuditAction
from apps.audit.signals import write_audit_row
from apps.authentication.models import User
from apps.core.recycle_bin import system_void
from apps.core.tenant import reaches_hall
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
from apps.events.event_bus import event_bus
from apps.events.models import EventType, SoulEvent  # SoulEvent: read only (record_blocked_return)
from apps.events.services import EventService
from apps.judgment.deadline import past_term_even_if_deferred
from apps.judgment.models import Judgment
from apps.notifications import messages
from apps.org.models import Organization
from apps.org.ownership import tenant_root
from apps.perm.checker import check_permission, holders, holders_or_hall_less_admins
from apps.realms.models import REALM_TYPE_DISPLAY_ORDER, RETIRED_REALM_CODES, Realm, realm_by_code
from apps.realms.path import SoulPathService
from apps.sentence_plan.models import SentenceNode
from apps.sentence_plan.requests import PlanChangeRefusedError, append_cross_stops
from apps.sentence_plan.services import (
    SentencePlanService,
    hall_params,
    in_progress_plan,
    judges_of,
    notify_judges,
    pardon_served,
    soul_params,
)
from apps.souls.models import UNKNOWN_CIVILIZATION, Soul
from apps.tenants import shard_saga
from apps.workflow import segments
from apps.workflow.models import TERMINAL_WORKFLOW_STATUSES, ApprovalWorkflow, ApprovalWorkflowStatus


def _holders(tenants, codename):
    """这些殿里持 `codename` 的在职官员(`apps.perm.checker.holders`)。调拨 / 联审通知只发给他们(RBAC 严查
    2026-10-29 M1):此前发给殿里全部 is_active User —— 含每个灵魂账号(`tenant=原属殿`)和不持 `dispatch.read`
    的 JUDGE / VIEWER(调拨视图对他们 403,通知却带着灵魂名与理由)。与 `return_blocked_recipients` 同一口径。"""
    return holders(tenants, codename)


def _notify_localized(users, notification_type, params, record_id):
    """一条分语言的调度通知给这些人:库里存 zh-Hans 渲染的标题 / 正文(WebSocket 推送与未知语言的兜底)
    和 `params`,读的时候按请求语言重渲染(`apps/notifications/messages.py`)。`related_*` 指向这次移交。"""
    kind = messages.kind_for(notification_type, params)
    title, body = messages.render(messages.DEFAULT_LOCALE, kind, params)
    for user in users:
        EventService.notify_user(
            user, title=title, message=body, notification_type=notification_type,
            related_resource="DispatchRecord", related_id=record_id, params=params,
        )


def tell_other_halls(halls, actor, kind, *, soul, hall, record_id):
    """调拨执行 / 暂居结束之后告诉另一殿持 `dispatch.read` 的人:`halls` 里除了动手的人自己那一殿。系统动的手、没有殿的
    管理员动的手:两殿都告诉。`{{tenant}}` 是灵魂去(或离开)的那一殿。走 `DISPATCH_APPROVED` 的变体,不另立通知类型。"""
    others = [h for h in halls if h.pk != getattr(actor, "tenant_id", None)]
    params = {"soul": soul.name, "kind": kind, **hall_params([hall.code])}
    _after_commit(lambda: _notify_localized(_holders(others, "dispatch.read"), "DISPATCH_APPROVED", params, record_id))


def tell_receiving_judges(soul, hall):
    """灵魂移交到了、还在待审:告诉那一殿能审案的人来开案。移交不替接收殿开案,此前只有持 `dispatch.read` 的人收到
    「已执行」,判官什么都不知道。已处置的灵魂(受刑计划的站)不发:那边没有要审的案。"""
    if soul.current_state != "JUDGING":
        return
    params = {"soul": soul.name, "kind": "dispatch_arrived_for_judgment"}
    title, body = messages.render(messages.DEFAULT_LOCALE, "dispatch_arrived_for_judgment", params)
    soul_pk = str(soul.pk)

    def send():
        for user in judges_of({hall.pk}):
            # 指向灵魂,不指向调拨记录:判官没有 `dispatch.read`,点进去是 403。
            EventService.notify_user(user, title=title, message=body, notification_type="DISPATCH_APPROVED",
                                     related_resource="soul", related_id=soul_pk, params=params)

    _after_commit(send)


def _tell_reopened(case, soul_name, holder_id):
    """Whoever held the withdrawn case, if still an officer of the hall; else everyone there who can judge."""
    judges = judges_of({case.tenant_id})
    params = {"soul": soul_name, "kind": "judgment_reopened_on_return"}
    title, body = messages.render(messages.DEFAULT_LOCALE, "judgment_reopened_on_return", params)
    for user in [u for u in judges if u.pk == holder_id] or judges:
        EventService.notify_user(
            user, title=title, message=body, notification_type="JUDGMENT_CLAIM_CHANGED",
            related_resource="judgment", related_id=str(case.pk), params=params)


def _tell_recalled(holder_id, params):
    """超期的案子随强制召回作废:告诉手里拿着它的那位官员。案子已删、灵魂已走,没有可点开的页。"""
    params = {**params, "kind": "judgment_voided_by_recall"}
    title, body = messages.render(messages.DEFAULT_LOCALE, "judgment_voided_by_recall", params)

    def send():
        holder = User.objects.filter(pk=holder_id, is_active=True).first()
        if holder is not None:
            EventService.notify_user(holder, title=title, message=body, notification_type="JUDGMENT_CLAIM_CHANGED",
                                     params=params)

    _after_commit(send)


def _decider(actor):
    """`decided_by` takes a User row. The services also accept a plain label for the actor (the event log
    keeps `str(actor)`); a label has no row to point at, so it leaves `decided_by` empty."""
    return actor if isinstance(actor, User) else None


class DispatchNotCancellableError(ValueError):
    """发起方取消移交时,这条记录已不在 PROPOSED(对方批准了、驳回了、已取消…)。

    对方批准之后发起方不能单方面撤回(2026-10-11 用户决定);状态机仍允许 APPROVED → CANCELLED
    (受刑计划撤销整份计划要用),所以「只能取消 PROPOSED」是这里在行锁下查的,不是状态机的事。
    """

    code = "not_cancellable"

    def __init__(self, status):
        self.status = status
        super().__init__(f"Only a proposed dispatch can be cancelled by its sender; this one is {status}")


class DispatchFrozenError(ValueError):
    """`settings.DISPATCH_FROZEN`: dispatches and joint benches are frozen while an operator cuts writes over or back
    (sharding PLAN 4.0 and the stage-4 rollback: no new cross-civilization saga may start during a reverse sync).
    A ValueError like the other refusals, so the views answer it through `_refused` (423, `code`) and a sentence
    plan's next stop is recorded as not started (`SentencePlanService._dispatch`), sent again by `retry-dispatch`."""

    code = "dispatch_frozen"
    http_status = 423

    def __init__(self):
        super().__init__("Dispatches and joint judgments are frozen for maintenance; try again once they are resumed")


def refuse_if_frozen():
    from django.conf import settings

    if settings.DISPATCH_FROZEN:
        raise DispatchFrozenError()


class ResidenceReturnBlockedError(Exception):
    """灵魂还有未结案的审判,暂居不能结束(2026-09-18 用户决定)。

    不是 ValueError:`return_home` 把 ValueError 一律答 409 且不带 `code`,
    这一条要带 `code` 与未结案审判的 id,让官员知道该去结哪一案。
    """

    code = "open_judgment"

    def __init__(self, judgment_ids, can_force=False):
        self.judgment_ids = [str(pk) for pk in judgment_ids]
        self.can_force = can_force  # 那边的案子都过了审判期限:原属殿可以强制召回(`check_returnable`)
        super().__init__(
            "Soul has an open judgment; conclude or withdraw it before the residence can end"
        )


class SeatRefusedError(ValueError):
    """入席被拒的两种人能改的原因,带码(视图照 `code` 答 400);话里不写殿代码。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class OrderLockedError(ValueError):
    """跨域审判的各域顺序在审批流程生成之后锁定(第四十三批):流程按这个顺序建了各域的段。
    入席例外(2026-10-18 用户决定):流程还在走时可以入席,新域接在最后一段之后(`add_participant`);
    流程结束了(或还没开始走)就不能。"""

    code = "order_locked"

    def __init__(self):
        super().__init__("The approval flow has been generated; the realm order is fixed")


class WorkflowRunningError(ValueError):
    """审批流程还在走时召集人不能手动结束跨域审判(2026-10-18 用户决定):流程走完 / 被驳回时审判随之结束
    (`segments.on_workflow_finished`)。取消照旧可以。"""

    code = "workflow_running"

    def __init__(self):
        super().__init__("The approval flow is still running; the cross-realm judgment ends when it does. "
                         "Cancel it to stop early.")


def _assert_order_open(cross):
    if cross.judgment_id is not None and ApprovalWorkflow.objects.filter(judgment_id=cross.judgment_id).exists():
        raise OrderLockedError()


class TargetHallClosedError(ValueError):
    """目标殿关了调拨(`Tenant.dispatch_enabled=False`)。

    是 ValueError 的子类:每条发起 / 审批 / 执行路径都已经把 ValueError 答成 400,
    受刑计划的 `_dispatch` 也只接 ValueError 并记一条 warning。带 `code` 让视图能把它
    一并写进响应,前端照 `code` 翻译,不靠这句英文。
    """

    code = "target_dispatch_disabled"

    def __init__(self, target_tenant):
        super().__init__(f"Hall {target_tenant.code} is not receiving transfers")


#: 「人在冥府」的状态才能调拨(用户 2026-11-01 拍板):审判中、已处置(含受刑中、刑满暂留 —— 那些是计划节点
#: 的状态,灵魂本身仍是 DISPOSED)。在世 ALIVE(含已转生回到人间的)、轮回中 REINCARNATING、终局 SETTLED、
#: 失踪 LOST 都拒绝。
DISPATCHABLE_SOUL_STATES = ("JUDGING", "DISPOSED")


class SoulNotDispatchableError(ValueError):
    """灵魂不在冥府(`DISPATCHABLE_SOUL_STATES` 之外):不能调拨。ValueError 的子类,视图照常答 400 并带 `code`。"""

    code = "soul_not_in_underworld"

    def __init__(self, state):
        super().__init__(f"The soul is {state}, not in the underworld; it cannot be dispatched")


class SentencePlanActiveError(ValueError):
    """Q3:受刑计划进行中的灵魂只能走计划(系统按节点发起调拨);手动调拨拒绝。"""

    code = "sentence_plan_active"

    def __init__(self):
        super().__init__("This soul has a sentence plan in progress; dispatches follow the plan")


#: 原属殿强制召回时,暂居殿超期未结的审判写在回收站里的原因(后接召回理由)。
RECALLED_OVERDUE = "原属殿召回灵魂:审判超过期限仍未结案,作废"

#: 随手动移交撤掉的空审判写在回收站里的原因。
WITHDRAWN_FOR_DISPATCH = "移交他殿:尚未有人办理的审判随移交撤案"


class SoulHasPendingJudgmentError(ValueError):
    """源殿这个灵魂未结案的审判已经有人在办(已认领、已援引律条、已定证据或已记告白):手动移交拒绝(用户 2026-11-11)。
    还没人动过的那件(登记死亡时自动开的)在执行时随移交撤案,不拒(同日用户改定)。视图答 409(`http_status`)并带 `code`。"""

    code = "soul_has_pending_judgment"
    http_status = 409

    def __init__(self):
        super().__init__("The soul's judgment in this hall is already being handled (claimed, citing statutes, with evidence decided or denials heard); conclude or withdraw it before dispatching")


def _untouched(case):
    """还没人动过:未认领、未援引律条、未定证据、未记否定告白。"""
    return (case.claimed_by_id is None and not case.citations.exists() and not case.evidence_admissions.exists()
            and not case.negative_confessions.exists())


def _after_commit(send):
    """站内通知提交之后才发(与 `sentence_plan.services.notify_judges` 同一处理,`eff2a32c`)。

    事件总线吞掉处理器的异常,但失败的通知 INSERT 已把事务标成回滚:最先退出的 `atomic()`
    静默回滚自己那一段、调用方却拿到「成功」的返回值。回调里失败只丢这一条通知。
    收件人在回调里才查(提交后的状态)。不在事务里时 `on_commit` 立刻执行,行为不变。"""
    transaction.on_commit(send)


def _on_source_master(source):
    """A proposal and the decisions on it (approve / reject / cancel / withdraw) write only source-side rows: the soul
    (still the source hall's: a residing soul is never proposed) and the record. On their master, whichever hall's
    request makes it -- the target hall decides in its own context (`shard_saga.atomic_on_master`)."""
    return shard_saga.atomic_on_master(source)


def _log(soul, payload, actor, *, tenant=None):
    """调拨的领域事件(`STATE_CHANGED` + `action`)经事件总线写:SoulEvent 行、灵魂端推送、网页实时推送、
    租户 webhook 一处出(2026-10-30 收口,此前直接 `SoulEvent.objects.create`,后三者都收不到)。
    `tenant` 默认灵魂此刻所在;记在原属殿时传它(AuditHandler 只认当前或原属)。必须在业务事务里调。"""
    event_bus.publish_soul_event(
        soul, EventType.STATE_CHANGED, payload, actor=str(actor) if actor is not None else "system",
        tenant=tenant, domain="dispatch", permission="dispatch.read",
    )


def _hall(key, tenant):
    """`hall_params` under a dispatch notice's own placeholder (`{{source}}` / `{{target}}`)."""
    return {name.replace("tenant", key): value for name, value in hall_params([tenant.code]).items()}


class DispatchService:
    """
    Service for managing cross-tenant soul dispatch operations.
    """

    @staticmethod
    def check_target_accepts(target_tenant):
        """目标殿必须开着调拨。发起(`propose` / `submit`,经 `_check_proposable`)、批准、执行
        都从这里过 —— 批准与执行再问一次,是因为殿可以在提案挂着的时候关掉。
        `target_tenant` 为空(草稿)放行,完整性另有人查。"""
        # 停用的殿(`is_active=False`,管理员停殿)同样不收:它已不收新灵魂,不能再是调拨的目的地。
        if target_tenant is not None and not (target_tenant.dispatch_enabled and target_tenant.is_active):
            raise TargetHallClosedError(target_tenant)

    @staticmethod
    def eligible_realms(target_tenant):
        """目标文明里可作为移交目的地的界域:属**目标租户**、属目标租户的文明、未软删。

        不再往下筛,理由都在现有数据里:
        * 每一行界域都是灵魂可以站的地方 —— `SoulPathService.enter` 对任何一行都照写,
          拓扑列(`order` / `level` / `fork` ……)描述的是位置,没有一列说「不可前往」。
        * 「只要叶子」看着干净,但会删掉希腊的审判草地(`GR_PLATO_MEADOW`,塔尔塔罗斯与
          至福岛挂在它下面):被移交去**审理**的灵魂最该落的恰是那里。
        * `is_eternal` 不是排除条件:永久的界域(第九层)正是设计稿举的例子。
        * 文明也要对上(同 `submit_sentence`):租户对上而文明不对的行是数据错误,不给选。
        """
        from django.db.models import Case, IntegerField, Value, When


        # `Tenant.civilization`,不是 `TENANT_CIVILIZATION[code]`:后者只认四个种子殿,管理员新建的殿
        # (`declared_civilization`)在那里查不到,于是它永远没有可选界域、选不成调拨目的地。
        civilization = target_tenant.civilization if target_tenant else UNKNOWN_CIVILIZATION
        if civilization == UNKNOWN_CIVILIZATION:
            return Realm.all_objects.none()
        return Realm.all_objects.filter(
            tenant_id=target_tenant.pk, civilization=civilization, is_deleted=False,
        ).exclude(realm_code__in=RETIRED_REALM_CODES).annotate(  # 不再使用的界域不给选(审查 L)
            type_rank=Case(
                *[When(realm_type=t, then=Value(i)) for i, t in enumerate(REALM_TYPE_DISPLAY_ORDER)],
                default=Value(len(REALM_TYPE_DISPLAY_ORDER)), output_field=IntegerField(),
            ),
        ).order_by("type_rank", "tier", "realm_code")

    @staticmethod
    def check_target_realm(target_tenant, realm):
        """`realm` 为空放行;否则必须在 `eligible_realms(target_tenant)` 里。ValueError 说明原因。"""
        if realm is None:
            return
        if target_tenant is None:
            raise ValueError("Choose the target civilization before its realm")
        if not DispatchService.eligible_realms(target_tenant).filter(pk=realm.pk).exists():
            raise ValueError(f"Realm {realm.realm_code} is not a realm of {target_tenant.code}")

    @staticmethod
    def _check_proposable(source_tenant, target_tenant, soul, *, manual):
        """提交审批前的业务检查,`propose` 与 `submit` 共用(受刑计划的 `_dispatch` 走 `propose`,`manual=False`)。
        **调用方持有灵魂行锁**,`soul` 是锁下读到的那一行:灵魂状态与「计划进行中」都在锁内判断(用户 2026-11-01;
        此前计划检查只在视图里、锁外,状态根本不查)。"""
        DispatchService.check_target_accepts(target_tenant)
        if soul.current_state not in DISPATCHABLE_SOUL_STATES:
            raise SoulNotDispatchableError(soul.current_state)
        if manual:
            if in_progress_plan(soul) is not None:
                raise SentencePlanActiveError()
        # Validate soul belongs to source tenant
        if str(soul.tenant_id) != str(source_tenant.id):
            raise ValueError("Soul does not belong to the specified source tenant")
        if manual:
            # 用户 2026-11-11:源殿不能带着这个灵魂未结的审判把它手动移交出去(否则未结案跟着灵魂进了别殿,
            # 审计 A1-01 / A1-02 都出在这种状态)。已经有人在办的在这里就拒绝,先结案或撤案;还没人动过的那件
            # (登记死亡时在死亡所在殿自动开的)等**执行**时才撤(`withdraw_source_cases`):提案被驳回、取消、
            # 撤回批准时灵魂还在原处,案子也该还在。受刑计划的自动移交(`manual=False`)不受影响:计划本身就是审判结出来的。
            from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

            if not all(_untouched(case) for case in open_judgments(soul).filter(tenant_id=source_tenant.id)):
                raise SoulHasPendingJudgmentError()
        # 暂居中的灵魂不再转调。原是保守默认;受刑计划落地后它就是用户的原话(设计稿
        # docs/ARCHITECTURE-sentence-plan.md §0):「完成后回到 A,检查还有嘛,有 C,那就去 C」——
        # 每一站执行完先回原属,再由原属(计划推进,`SentencePlanService.advance`)发起下一段。
        if soul.is_residing:
            raise ValueError(
                "Soul is residing away from its home tenant; it must return home "
                "before its home tenant can dispatch it again"
            )

        # Check no active dispatch exists for this soul.
        # _base_manager is the unfiltered manager, used here (not objects) so this
        # check works regardless of tenant contextvar state. A soft-deleted
        # dispatch should not count as active: the DB's own uniqueness guard
        # (unique_active_dispatch, see models.py) already scopes "active" to
        # is_deleted=False & status in [PROPOSED, APPROVED] — mirror that here
        # so this pre-check can't reject a create the DB constraint would allow.
        active_dispatch = DispatchRecord._base_manager.filter(
            soul=soul,
            status__in=[DispatchStatus.PROPOSED, DispatchStatus.APPROVED],
            is_deleted=False,
        ).exists()
        if active_dispatch:
            raise ValueError("An active dispatch already exists for this soul")

    @staticmethod
    def propose(source_tenant, target_tenant, soul, dispatcher, reason, target_realm=None):
        """
        Propose a cross-tenant dispatch.

        Args:
            source_tenant: Tenant the soul currently belongs to
            target_tenant: Tenant to receive the soul
            soul: Soul to dispatch
            dispatcher: User proposing the dispatch
            reason: Reason for dispatch
            target_realm: Optional realm of the target tenant (`check_target_realm`)

        Returns:
            DispatchRecord: The created dispatch record

        Raises:
            ValueError: If soul doesn't belong to source tenant or active dispatch exists
        """
        refuse_if_frozen()
        with _on_source_master(source_tenant):
            # Inside the transaction (sharding): its reads are the masters', where the target's realm is. Before it,
            # a script's or task's read went to its context's read alias -- the source's shard, or the target's
            # shadow lagging behind control -- and a real realm was refused "not a realm of ...".
            DispatchService.check_target_realm(target_tenant, target_realm)
            # `dispatcher=None` 是系统(受刑计划 `_dispatch`)发起的:它就是计划本身,不受「计划进行中」那条拦。
            locked = Soul.lock(soul.pk)
            DispatchService._check_proposable(source_tenant, target_tenant, locked, manual=dispatcher is not None)
            dispatch_record = DispatchRecord.objects.create(
                source_tenant=source_tenant,
                target_tenant=target_tenant,
                soul=soul,
                target_realm=target_realm,
                dispatched_by=dispatcher,
                status=DispatchStatus.PROPOSED,
                reason=reason,
                tenant=source_tenant,
            )
            DispatchService._announce_proposal(dispatch_record, dispatcher)
        return dispatch_record

    #: What a draft save may write. Everything else on the row is set by the server.
    DRAFT_FIELDS = ("soul", "target_tenant", "target_realm", "reason")

    @staticmethod
    def save_draft(record, *, source_tenant, dispatcher, **fields):
        """建或改一份草稿(`record` 为 None 即新建)。不校验完整性、不通知、不记事件。

        唯一的业务检查是界域:给了就要属目标租户(没给目标文明就给界域,也拒)。
        """
        unknown = set(fields) - set(DispatchService.DRAFT_FIELDS)
        if unknown:
            raise ValueError(f"Not a draft field: {', '.join(sorted(unknown))}")
        with transaction.atomic():
            if record is None:
                record = DispatchRecord(
                    source_tenant=source_tenant, tenant=source_tenant,
                    dispatched_by=dispatcher, status=DispatchStatus.DRAFT,
                )
            else:
                record = DispatchRecord._base_manager.select_for_update(of=("self",)).get(pk=record.pk)
                if record.status != DispatchStatus.DRAFT or record.is_deleted:
                    raise ValueError(f"Only a draft can be edited or submitted; this dispatch is {record.status}")
            for name, value in fields.items():
                setattr(record, name, "" if name == "reason" and value is None else value)
            DispatchService.check_target_realm(record.target_tenant, record.target_realm)
            record.save()
        return record

    @staticmethod
    def submit(record, dispatcher, **fields):
        """草稿提交审批:DRAFT → PROPOSED。与 `propose` 同一套业务检查、同一份通知与事件。

        `fields`(可空)先写到草稿上 —— 表单上最后一次的内容,不必先存一次再提交。
        完整性与理由长度由调用方(视图的提交序列化器)校验过;这里在行锁下再问一次状态,
        两次并发提交只有一次成功。`unique_active_dispatch` 从这一刻才开始约束这一行 ——
        撞上时是 IntegrityError,由视图答 400,与 `create` 同一处理。
        """
        with transaction.atomic():
            # 锁序:灵魂 → 调拨记录(与 `cancel` 等一致),所以灵魂先于 `save_draft` 锁记录。
            soul_pk = fields["soul"].pk if fields.get("soul") is not None else record.soul_id
            if soul_pk is not None:
                Soul.lock(soul_pk)
            locked = DispatchService.save_draft(record, source_tenant=None, dispatcher=dispatcher, **fields)
            if locked.soul_id is None or locked.target_tenant_id is None:
                raise ValueError("A dispatch needs a soul and a target civilization")
            DispatchService._check_proposable(locked.source_tenant, locked.target_tenant, Soul.lock(locked.soul_id),
                                              manual=True)
            # Through the state machine like every other status write (审计 2026-11-20 §4 #12); `save_draft` above
            # already refused anything but a live DRAFT under the same row lock, so this is the edge, not a recheck.
            if not locked.transition_to(DispatchStatus.PROPOSED, proposed_at=timezone.now()):
                raise ValueError(f"Only a draft can be submitted; this dispatch is {locked.status}")
            DispatchService._announce_proposal(locked, dispatcher)
        return locked

    @staticmethod
    def lock_record(record):
        """The record's row, locked: the caller reached it through its scoped queryset. In a transaction."""
        return DispatchRecord._base_manager.select_for_update(of=("self",)).get(pk=record.pk)

    @staticmethod
    def _announce_proposal(dispatch_record, dispatcher):
        """提案成立之后的两件事:通知目标租户(提交后才发),记领域事件(在提案的事务里)。草稿在提交之前一件都不做。"""
        DispatchService._notify_target_tenant(dispatch_record)
        payload = {
            "action": "DISPATCH_PROPOSED",
            "dispatch_id": str(dispatch_record.id),
            "target_tenant": dispatch_record.target_tenant.code,
            "reason": dispatch_record.reason,
        }
        if dispatch_record.target_realm_id:
            payload["target_realm"] = dispatch_record.target_realm.realm_code
        # 受刑计划推进由系统发起(`dispatcher=None` → "system",设计稿 §2.4)。
        _log(dispatch_record.soul, payload, dispatcher, tenant=dispatch_record.source_tenant)

    @staticmethod
    def _notify_target_tenant(dispatch_record):
        """Tell the target tenant a proposal is waiting on them.

        Through `EventService.notify_user`, which is the path the notification
        API and the WebSocket consumer both read. The previous spelling built
        `apps.tenants.Notification` rows in bulk; nothing in this codebase ever
        selected from that table, so this message — the one that says a
        dispatch needs your approval — has never reached anybody.

        One event per user rather than one `bulk_create`. That is the cost of
        the change and it is deliberate: `bulk_create` emits no `post_save`, so
        a row written that way cannot reach the bus, the socket, or a webhook
        even if a reader were added later. Target tenants have operators, not
        populations.
        """
        # 「等你批准」只发给批得了的人(持 `dispatch.approve`);`dispatch.read` 还包括守卫,他们打开没有批准按钮。
        # 殿里没有这样的人时发给管得着这座殿的管理员。
        target_users = holders_or_hall_less_admins(dispatch_record.target_tenant_id, "dispatch.approve")
        soul_name, source = dispatch_record.soul.name, _hall("source", dispatch_record.source_tenant)
        record_id = str(dispatch_record.id)

        def send():
            _notify_localized(
                target_users, "DISPATCH_PROPOSED", {"soul": soul_name, **source}, record_id,
            )

        _after_commit(send)
        from apps.officer_app.push import notify_users  # lazy: tests patch it at its source

        notify_users(target_users, target={"kind": "reassignment", "id": str(dispatch_record.id)})

    @staticmethod
    def approve(dispatch_record, approver):
        """
        Approve a proposed dispatch.

        Args:
            dispatch_record: DispatchRecord to approve
            approver: User approving the dispatch

        Returns:
            DispatchRecord: Updated dispatch record
        """
        refuse_if_frozen()
        # 殿可以在提案挂着的时候关掉:批准是目标殿的「收下」,关着的殿不收(驳回仍可以)。
        DispatchService.check_target_accepts(dispatch_record.target_tenant)

        with _on_source_master(dispatch_record.source_tenant):  # 状态与事件同进退(CLAUDE.md「事件日志是业务记录的一部分」)
            # 锁序 灵魂 → 调拨记录,同 reject / cancel_proposed。事件行的外键要灵魂行的 KEY SHARE 锁:
            # 先锁记录再写事件,与先锁灵魂再锁记录的取消互相等,真 PG 上死锁(test_concurrency 抓到)。
            Soul.lock(dispatch_record.soul_id)
            if not dispatch_record.transition_to(
                DispatchStatus.APPROVED, decided_at=timezone.now(), decided_by=_decider(approver),
            ):
                raise ValueError(f"Cannot approve dispatch in status: {dispatch_record.status}")

            # Notify source tenant (after commit)
            DispatchService._notify_approval(dispatch_record, approved=True)

            _log(dispatch_record.soul, {"action": "DISPATCH_APPROVED", "dispatch_id": str(dispatch_record.id)},
                 approver, tenant=dispatch_record.source_tenant)

        return dispatch_record

    @staticmethod
    def reject(dispatch_record, rejector, reason=""):
        """
        Reject a proposed dispatch.

        Args:
            dispatch_record: DispatchRecord to reject
            rejector: User rejecting the dispatch
            reason: Reason for rejection

        Returns:
            DispatchRecord: Updated dispatch record
        """
        with _on_source_master(dispatch_record.source_tenant):
            # 锁序 灵魂 → 计划 → 节点 → 调拨记录(docs/ARCHITECTURE-sentence-plan.md §8)。
            soul = Soul.lock(dispatch_record.soul_id)
            if not dispatch_record.transition_to(
                DispatchStatus.REJECTED, decided_at=timezone.now(), decided_by=_decider(rejector), decision_reason=reason or "",
            ):
                raise ValueError(f"Cannot reject dispatch in status: {dispatch_record.status}")
            # 系统为受刑计划发起的调拨被拒(Q4):节点退回 PENDING,通知原属判官。
            SentencePlanService.on_dispatch_refused(soul, dispatch_record)

            # Notify source tenant (after commit)
            DispatchService._notify_approval(dispatch_record, approved=False, reason=reason)

            _log(soul, {"action": "DISPATCH_REJECTED", "dispatch_id": str(dispatch_record.id), "reason": reason},
                 rejector, tenant=dispatch_record.source_tenant)

        return dispatch_record

    @staticmethod
    def _notify_approval(dispatch_record, approved, reason="", withdrawn=False):
        """Notify source tenant about dispatch approval/rejection. `withdrawn`: the target took its approval back."""
        target_users = _holders([dispatch_record.source_tenant], "dispatch.read")
        notification_type = "DISPATCH_APPROVED" if approved else "DISPATCH_REJECTED"
        params = {"soul": dispatch_record.soul.name, **_hall("target", dispatch_record.target_tenant)}
        if not approved:
            params["reason"] = reason
            if not reason:
                params["kind"] = "dispatch_rejected_bare"  # 没写理由就用没有「理由：」的句子
            if withdrawn:
                params["kind"] = "dispatch_approval_withdrawn"
        record_id = str(dispatch_record.id)

        def send():
            _notify_localized(target_users, notification_type, params, record_id)

        _after_commit(send)

    @staticmethod
    def check_executable(dispatch_record, soul):
        """The checks `execute` asks under the soul's row lock (the saga's step 1 asks them too)."""
        # 提议时 propose() 检查过这两条;批准到执行之间灵魂可能已经不在源租户
        # (例如被另一条路径调走又没回来)。在行锁下再问一次。
        if soul.tenant_id != dispatch_record.source_tenant_id or soul.is_residing:
            raise ValueError("Soul is no longer held by the source tenant at its home")
        # 提议到执行之间灵魂可能已离开冥府(转生、失踪):同一条状态规则,锁下再问一次。
        if soul.current_state not in DISPATCHABLE_SOUL_STATES:
            raise SoulNotDispatchableError(soul.current_state)

    @staticmethod
    def lock_source_cases(dispatch_record):
        """源殿未结的案子,先于灵魂行锁住 —— 与结案、认领同一锁序(案 → 灵魂)。执行的第一步。"""
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        list(open_judgments(dispatch_record.soul).filter(tenant_id=dispatch_record.source_tenant_id)
             .select_for_update(of=("self",)).order_by("pk"))

    @staticmethod
    def withdraw_source_cases(dispatch_record, soul, executor):
        """手动移交真正执行的这一刻,源殿还没人动过的案子随移交撤案(软删并写明原因,可在回收站恢复);提案挂着期间
        已经有人认领或办理的,拒绝执行(F-DISP-06:未结案不能留在源殿,也不能悄悄撤掉别人手里的案子)。
        受刑计划的调拨不受这条约束(与 `_check_proposable` 的 `manual` 同一个区分)。在执行的事务与锁里做,后面失败时
        一并回滚。返回撤了几件。"""
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        if SentenceNode.all_objects.filter(dispatch_record_id=dispatch_record.pk).exists():
            return 0
        cases = list(open_judgments(soul).filter(tenant_id=dispatch_record.source_tenant_id))
        if not all(_untouched(case) for case in cases):
            raise SoulHasPendingJudgmentError()
        for case in cases:
            case.delete_or_raise(user=_decider(executor), reason=WITHDRAWN_FOR_DISPATCH)
        return len(cases)

    @staticmethod
    def execute(dispatch_record, executor):
        """
        Execute an approved dispatch: the soul starts residing in the target tenant.

        暂居开始。`soul.tenant` 切到目标租户 —— 目标文明的官员据此审判、执行处置,
        租户隔离沿用现状;`soul.home_tenant` 不动。回归见 `end_residence`。

        Raises:
            ValueError: If dispatch is not in APPROVED status, or the soul is no
                longer where the proposal found it.
        """
        refuse_if_frozen()
        if not dispatch_record.can_transition_to(DispatchStatus.EXECUTED):
            raise ValueError(f"Cannot execute dispatch in status: {dispatch_record.status}")
        # 批准到执行之间殿也可能关掉;灵魂真正进殿是这一刻,再问一次。
        DispatchService.check_target_accepts(dispatch_record.target_tenant)


        if shard_saga.crosses(dispatch_record.source_tenant, dispatch_record.target_tenant):
            # 两殿的行写在两个库(分库第 4 阶段):三步 saga,`apps/dispatch/transfer.py`。
            return transfer.execute(dispatch_record, executor)

        with transaction.atomic():
            DispatchService.lock_source_cases(dispatch_record)
            soul = Soul.lock(dispatch_record.soul_id)
            DispatchService.check_executable(dispatch_record, soul)
            DispatchService.withdraw_source_cases(dispatch_record, soul, executor)
            old_tenant = soul.tenant
            source_owner_org_id = soul.owner_org_id
            soul.tenant = dispatch_record.target_tenant
            soul.owner_org = tenant_root(dispatch_record.target_tenant)
            soul.save()
            # 行程拓扑:离开源租户里所在的那一站。指定了目标界域的,同一时刻进入那一站
            # (`enter` 关掉旧的、开新的,这一站记在目标租户);没指定的只记离开。受刑计划的
            # 调拨不带界域,到达的那一站仍由下面 `on_dispatch_executed` 建处置时记。
            if dispatch_record.target_realm_id:
                SoulPathService.enter(
                    soul, dispatch_record.target_realm, tenant_id=dispatch_record.target_tenant_id,
                )
            else:
                SoulPathService.leave(soul)
            dispatch_record.soul = soul

            # 记在目标租户(灵魂此刻所在)。
            _log(soul, {
                "action": "DISPATCH_EXECUTED",
                "from_tenant": old_tenant.code,
                "to_tenant": dispatch_record.target_tenant.code,
                "home_tenant": soul.home_tenant.code,
                "dispatch_id": str(dispatch_record.id),
            }, executor)
            # 受刑计划的这一站:节点 DISPATCHING → ACTIVE,按节点内容建处置(同一事务)。
            SentencePlanService.on_dispatch_executed(soul, dispatch_record)

            # Checked, not dropped (BD-16). `can_transition_to` above read the
            # caller's in-memory row; `transition_to` locks the DB row, which
            # may have been cancelled meanwhile. Raising inside the atomic
            # block rolls the soul's tenant change back with it.
            if not dispatch_record.transition_to(
                DispatchStatus.EXECUTED, executed_at=timezone.now(), source_owner_org_id=source_owner_org_id,
            ):
                raise ValueError(f"Cannot execute dispatch in status: {dispatch_record.status}")
            tell_other_halls([old_tenant, dispatch_record.target_tenant], executor, "dispatch_executed",
                             soul=soul, hall=dispatch_record.target_tenant, record_id=str(dispatch_record.id))
            tell_receiving_judges(soul, dispatch_record.target_tenant)

        return dispatch_record

    @staticmethod
    def cancel(dispatch_record, canceller):
        """
        Cancel a proposed dispatch.

        Args:
            dispatch_record: DispatchRecord to cancel
            canceller: User cancelling the dispatch

        Returns:
            DispatchRecord: Updated dispatch record
        """
        with _on_source_master(dispatch_record.source_tenant):
            soul = Soul.lock(dispatch_record.soul_id)
            if not dispatch_record.transition_to(
                DispatchStatus.CANCELLED, decided_at=timezone.now(), decided_by=_decider(canceller),
            ):
                raise ValueError(f"Cannot cancel dispatch in status: {dispatch_record.status}")
            SentencePlanService.on_dispatch_refused(soul, dispatch_record)

        return dispatch_record

    @staticmethod
    def cancel_proposed(dispatch_record, canceller, reason):
        """发起方在对方批准之前取消移交:PROPOSED → CANCELLED,理由记在记录上,通知执行地。

        与 `cancel` 的区别:`cancel` 是状态机允许的任何取消(受刑计划撤销整份计划时也走它),
        这里只放行 PROPOSED,而且在**行锁下**查 —— 对方的批准与发起方的取消同时到,只有先拿到锁的
        那一个成功,后到的看到 APPROVED 答 `not_cancellable`。锁序同本 app:灵魂 → (计划 → 节点 →) 调拨记录。
        受刑计划自动发起的调拨被取消后,节点照 `on_dispatch_refused` 退回 PENDING(不自动重试)。
        事件写在事务里;站内通知提交后才发。
        """
        with _on_source_master(dispatch_record.source_tenant):
            soul = Soul.lock(dispatch_record.soul_id)
            current = DispatchRecord._base_manager.select_for_update(of=("self",)).get(pk=dispatch_record.pk)
            if current.status != DispatchStatus.PROPOSED:
                raise DispatchNotCancellableError(current.status)
            if not dispatch_record.transition_to(
                DispatchStatus.CANCELLED, decided_at=timezone.now(), decided_by=_decider(canceller), decision_reason=reason or "",
            ):
                raise DispatchNotCancellableError(current.status)
            SentencePlanService.on_dispatch_refused(soul, dispatch_record)
            _log(soul, {"action": "DISPATCH_CANCELLED", "dispatch_id": str(dispatch_record.id), "reason": reason},
                 canceller, tenant=dispatch_record.source_tenant)
            DispatchService._notify_cancelled(dispatch_record, reason)
        return dispatch_record

    @staticmethod
    def withdraw_approval(dispatch_record, user, reason):
        """目标殿撤回自己的批准(F-DISP-01,2026-11-12):APPROVED → CANCELLED,理由记在记录上,通知发起殿。

        此前 APPROVED 只有「执行」一个出口:目标殿关了调拨、灵魂失踪等执行不了时,记录永远 APPROVED,
        占着 `unique_active_dispatch`,计划那一站停在 DISPATCHING。发起殿在对方批准之后不能单方面撤回
        (2026-10-11 用户决定,`cancel_proposed`),所以出口给批准它的那一方。行锁下查,与执行串行。
        """
        with _on_source_master(dispatch_record.source_tenant):
            soul = Soul.lock(dispatch_record.soul_id)
            current = DispatchRecord._base_manager.select_for_update(of=("self",)).get(pk=dispatch_record.pk)
            if current.status != DispatchStatus.APPROVED or not dispatch_record.transition_to(
                DispatchStatus.CANCELLED, decided_at=timezone.now(), decided_by=_decider(user),
                decision_reason=reason or "",
            ):
                raise DispatchNotCancellableError(current.status)
            SentencePlanService.on_dispatch_refused(soul, dispatch_record)
            _log(soul, {"action": "DISPATCH_CANCELLED", "dispatch_id": str(dispatch_record.id), "reason": reason,
                        "approval_withdrawn": True}, user, tenant=dispatch_record.source_tenant)
            DispatchService._notify_approval(dispatch_record, approved=False, reason=reason, withdrawn=True)
        return dispatch_record

    @staticmethod
    def void_in_flight(soul, reason):
        """灵魂离开可调拨的状态(失踪、候转世、安息……;F-DISP-01):它在途的调拨(PROPOSED / APPROVED)作废。

        否则陈旧的批准还能在日后被执行 —— 灵魂转生再死后又在源殿 JUDGING,三项检查全过,被上一世的批准搬走;
        而且记录一直占着 `unique_active_dispatch`。由 `Soul.transition_to` 在灵魂行锁与它的事务里调用。"""
        records = DispatchRecord._base_manager.filter(
            soul_id=soul.pk, status__in=[DispatchStatus.PROPOSED, DispatchStatus.APPROVED], is_deleted=False)
        for record in records.select_related("source_tenant", "target_tenant", "soul"):
            if not record.transition_to(DispatchStatus.CANCELLED, decided_at=timezone.now(), decision_reason=reason):
                continue
            SentencePlanService.on_dispatch_refused(soul, record)
            _log(soul, {"action": "DISPATCH_CANCELLED", "dispatch_id": str(record.id), "reason": reason}, "system",
                 tenant=record.source_tenant)
            # ponytail: 不发站内通知 —— 现有「已被发起方取消」那句不对;事件照写,两殿的列表里它已不在待办。

    @staticmethod
    def _notify_cancelled(dispatch_record, reason):
        """告诉执行地:这次移交已被发起方取消(他们的待批列表里它已经消失)。"""
        target_users = _holders([dispatch_record.target_tenant], "dispatch.read")
        soul_name, source = dispatch_record.soul.name, _hall("source", dispatch_record.source_tenant)
        record_id = str(dispatch_record.id)

        def send():
            _notify_localized(
                target_users, "DISPATCH_CANCELLED",
                {"soul": soul_name, **source, "reason": reason}, record_id,
            )

        _after_commit(send)

    RETURN_ON_DISPOSITION = "DISPOSITION_EXECUTED"
    RETURN_MANUAL = "MANUAL"
    RETURN_ON_CASE_CLOSED = "JUDGMENT_CLOSED"
    #: 受刑计划被撤销(赦免剩余刑期,2026-09-19 用户决定):与计划完成同一条回归路径。
    RETURN_ON_PLAN_CANCELLED = "PLAN_CANCELLED"

    @staticmethod
    def lock_residence_cases(soul, residence):
        """暂居殿未结的案子,先于灵魂行锁住(锁序 案 → 灵魂,同 `lock_source_cases`)。强制召回的第一步。"""
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        list(open_judgments(soul).filter(tenant_id=residence.pk).select_for_update(of=("self",)).order_by("pk"))

    @staticmethod
    def check_returnable(locked, *, force=False, actor=None, reason=""):
        """`end_residence`'s checks under the soul's row lock (the saga's step 1 asks them too).

        `force`(2026-12-31 用户决定):未结的案子都在暂居殿、而且都过了那座殿的审判期限(`judgment.deadline`)时,原属殿
        可以强制召回 —— 那边的案子当场作废(软删,写明原因),承办人收到通知。放进待定不停这个期限。有一件没过期,照旧不放。"""
        from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

        if not locked.is_residing:
            raise ValueError("Soul is not residing away from its home tenant")
        # 在灵魂行锁下问。开新审判(`JudgmentViewSet.perform_create`)也锁灵魂行(G7),两者串行。
        cases = list(open_judgments(locked).select_related("tenant"))
        if not cases:
            return
        overdue = all(case.tenant_id == locked.tenant_id and past_term_even_if_deferred(case) for case in cases)
        if not (force and overdue):
            raise ResidenceReturnBlockedError([case.pk for case in cases], can_force=overdue)
        home = _hall("tenant", locked.home_tenant)
        for case in cases:
            # `soft_delete`,不是 `delete_or_raise`:后者会接着推进受刑计划,而推进由这次回归自己做。
            case.soft_delete(user=_decider(actor), reason=f"{RECALLED_OVERDUE}:{reason}")
            if case.claimed_by_id is not None:
                _tell_recalled(case.claimed_by_id, {"soul": locked.name, "reason": reason, **home})

    @staticmethod
    def audit_return(locked, record, residence, home, actor, trigger, reason):
        write_audit_row(
            tenant=home,
            user=actor if getattr(actor, "is_authenticated", False) else None,
            action=AuditAction.UPDATE,
            resource="dispatch_record",
            resource_id=str(record.id) if record else str(locked.pk),
            changes={"soul_tenant": [residence.code, home.code], "trigger": trigger},
            description=f"暂居结束({trigger}):{locked.name} {residence.code} → {home.code} {reason}"[:500],
        )

    @staticmethod
    def void_residence_dispositions(locked, residence, record):
        """A residence ended by hand: the residence's rows (its dispositions, the stop's path entry) -- written where
        the residence is."""
        # 暂居地还没执行的处置(手动调拨、不挂计划节点的)随暂居一起作废(审查 11-01 P1 #7):灵魂已不在那里,
        # 它执行不了(`_execute_without_node` 查租户),留着又会让 `assert_may_be_reborn` 一直报
        # `disposition_not_executed`。挂在节点上的由下面的 ABORTED 当作赦免。

        here = Disposition.all_objects.filter(
            soul_id=locked.pk, tenant_id=residence.pk, is_deleted=False, sentence_node_id__isnull=True,
        )
        left = here.filter(is_executed=False)
        if left.exists():
            system_void(left, f"residence_ended:{record.pk if record is not None else locked.pk}")
        # 已执行、正在服的:手动结束就是赦免这一段,与挂在节点上的同一笔(`pardon_term`),否则要等到期满日
        # `_unserved_term` 才放行。永久刑期不算赦免,`serving` 不认它,`assert_may_be_reborn` 照旧挡。
        now = timezone.now()
        for served in here.select_for_update(of=("self",)).filter(is_executed=True):
            if serving(served):
                pardon_served(locked, served, None, now)

    @staticmethod
    def advance_plan_after_manual_return(locked, record):
        """A residence ended by hand: the home hall's rows -- the plan's side, and the case the dispatch withdrew,
        opened again when the soul came back unjudged."""
        # 手动结束:这一站的节点 ABORTED,然后推进(设计稿 §3.3 调用点表)。自动回归由
        # `SentencePlanService.advance` 发起,它自己接着推进,这里不再调。
        SentencePlanService.on_residence_ended_by_hand(locked, record)
        SentencePlanService.advance(locked)
        DispatchService.reopen_withdrawn_case(locked)

    @staticmethod
    def reopen_withdrawn_case(locked):
        """The case the dispatch withdrew, opened again at home, and the hall's judges told."""
        # cycle: apps.judgment.services leads back here
        from apps.judgment.services import JudgmentService

        reopened = JudgmentService.reopen_on_return(locked)
        if reopened is not None:
            case, holder_id = reopened
            _after_commit(lambda: _tell_reopened(case, locked.name, holder_id))

    @staticmethod
    def end_residence(soul, *, actor, trigger, reason="", then_advance=False, force=False):
        """暂居结束:`soul.tenant` 回到 `soul.home_tenant`,暂居记录 EXECUTED → RETURNED。

        调用方:`SentencePlanService.advance`(受刑计划这一站刑满)、`DispositionService.execute`
        (无计划的暂居,处置执行完毕)与 `DispatchRecordViewSet.return_home`(原租户或 ADMIN 手动结束)。
        灵魂行在锁下读;SoulEvent 与 AuditLog 在同一事务里写,回滚一起回滚。

        暂居记录可能不存在(数据修正过的灵魂);那样仍然回归,返回 None。

        `then_advance`(只在跨库时有意义):灵魂到家后在原属库上接着推进计划 —— 单库时调用方在返回后自己推进,
        跨库时回归要等中继走完,推进就挪到那时(`transfer._return_settled`)。

        Raises:
            ValueError: 灵魂没有在暂居。
            ResidenceReturnBlockedError: 灵魂还有未结案的审判(任何租户的),什么都不写。`force` 见 `check_returnable`。
        """
        if shard_saga.crosses(soul.tenant, soul.home_tenant):
            # 暂居地与原属地写在两个库(分库第 4 阶段):三步 saga,`apps/dispatch/transfer.py`。

            return transfer.end_residence(soul, actor=actor, trigger=trigger, reason=reason, then_advance=then_advance,
                                          force=force)

        with transaction.atomic():
            if force:
                DispatchService.lock_residence_cases(soul, soul.tenant)
            locked = Soul.lock(soul.pk)
            DispatchService.check_returnable(locked, force=force, actor=actor, reason=reason)
            residence = locked.tenant
            record = (
                DispatchRecord._base_manager.select_for_update(of=("self",))
                .filter(soul_id=locked.pk, status=DispatchStatus.EXECUTED,
                        target_tenant_id=locked.tenant_id, is_deleted=False)
                .order_by("-executed_at").first()
            )
            locked.tenant_id = locked.home_tenant_id
            source = record.source_owner_org_id if record is not None else None
            locked.owner_org = (
                Organization.objects.filter(pk=source, tenant_id=locked.home_tenant_id).first() if source else None
            ) or tenant_root(locked.home_tenant)
            locked.save()
            # 行程拓扑:离开暂居地的那一站(已随处置执行关掉时这里什么都不写)。
            SoulPathService.leave(locked)
            home = locked.home_tenant
            if record is not None and not record.transition_to(DispatchStatus.RETURNED, returned_at=timezone.now()):
                raise ValueError(f"Cannot return dispatch in status: {record.status}")

            payload = {
                "action": "DISPATCH_RETURNED",
                "trigger": trigger,
                "from_tenant": residence.code,
                "to_tenant": home.code,
                "dispatch_id": str(record.id) if record else None,
                "reason": reason,
            }
            _log(locked, payload, actor)  # 灵魂已回到原属殿,记在那里
            DispatchService.audit_return(locked, record, residence, home, actor, trigger, reason)
            if record is not None:
                tell_other_halls([residence, home], actor, "dispatch_returned", soul=locked, hall=residence,
                                 record_id=str(record.id))
            if trigger == DispatchService.RETURN_MANUAL:
                DispatchService.void_residence_dispositions(locked, residence, record)
                DispatchService.advance_plan_after_manual_return(locked, record)

        # 给 `tenant_id` 赋新值时 Django 会丢掉调用方那份缓存的 `tenant` 对象。归属机构一起同步:
        # 调用方之后整行 `save()` 时,旧的 owner_org(暂居殿的根)不能被写回去(数据范围 B3b)。
        soul.tenant_id = locked.tenant_id
        soul.owner_org_id = locked.owner_org_id
        return record

    @staticmethod
    def record_blocked_return(soul, blocked, disposition):
        """自动回归被未结案审判拦下:留一条 SoulEvent,官员从时间线上看得到为什么没回去。

        写在暂居租户(审判在那里);原属租户经只读例外也读得到这条事件。

        同时给两边的官员发站内通知(`_notify_return_blocked`),**每次暂居只发一次**:
        同一暂居里再有处置执行、再被拦,事件照写,通知不再发。「这次暂居发过没有」
        就是「这次暂居已经有 DISPATCH_RETURN_BLOCKED 事件没有」,不另建表;在灵魂行锁下问,
        两次并发的处置执行不会都看到「没有」。
        只在自动回归被拦时发:手动结束的 409 已经把未结案审判的 id 交给了点按钮的那位官员。
        """
        with transaction.atomic():
            # 调用方(`_execute_during_residence`)已持有这把锁;再取一次是可重入的,
            # 让「每次暂居只发一次」不依赖调用方记得先锁。
            locked = Soul.lock(soul.pk)
            record = (
                DispatchRecord._base_manager
                .filter(soul_id=locked.pk, status=DispatchStatus.EXECUTED, target_tenant_id=locked.tenant_id,
                        is_deleted=False)
                .order_by("-executed_at").first()
            )
            dispatch_id = str(record.pk) if record else None
            already_told = SoulEvent.all_objects.filter(
                soul_id=locked.pk, payload__action="DISPATCH_RETURN_BLOCKED", payload__dispatch_id=dispatch_id,
            ).exists()
            _log(locked, {
                "action": "DISPATCH_RETURN_BLOCKED",
                "code": blocked.code,
                "open_judgment_ids": blocked.judgment_ids,
                # None: a return the home hall asked for (a cancel, an appeal) refused at the residence after the
                # home's request found no open judgment there (`transfer._return_requested`).
                "disposition_id": str(disposition.pk) if disposition is not None else None,
                "dispatch_id": dispatch_id,
            }, None)
            if not already_told:
                DispatchService._notify_return_blocked(locked, dispatch_id, len(blocked.judgment_ids))

    #: 「回归被拦下」通知的收件权限。选 `dispatch.read`(默认 ADMIN / GUARDIAN)而不是
    #: `dispatch.return`(默认只有 ADMIN):通知链到调拨记录,收件人必须看得见它;
    #: 而解开它的动作是结案或撤案,不是「结束暂居」—— 那会同样被 409 拦下,所以持有
    #: `dispatch.return` 并不让谁更该知道。JUDGE / VIEWER 不持有 `dispatch.read`,不收。
    RETURN_BLOCKED_PERMISSION = "dispatch.read"
    #: 暂居地还通知能结案或撤案的人(2026-09-18 用户决定):`JudgmentViewSet` 的 `conclude` 与
    #: `destroy`(撤案)都要 `judgment.execute`(默认 ADMIN / JUDGE)。**只限暂居地**:
    #: 案子在那里审;原属地的判官不收。
    RETURN_BLOCKED_CASE_PERMISSION = "judgment.execute"

    @staticmethod
    def return_blocked_recipients(soul):
        """原属租户与暂居租户里持有 `dispatch.read` 的在职(is_active)官员,加上暂居租户里持有
        `judgment.execute` 的在职官员(判官)。
        ADMIN 经 `check_permission` 的旁路自然在内,但**只限这两个租户的** ADMIN。
        灵魂账号(role=SOUL)`check_permission` 恒为 False,不收 —— 用户明确不推给灵魂。"""
        readers = holders({soul.home_tenant_id, soul.tenant_id}, DispatchService.RETURN_BLOCKED_PERMISSION)
        judges = holders([soul.tenant_id], DispatchService.RETURN_BLOCKED_CASE_PERMISSION)
        by_pk = {u.pk: u for u in (*readers, *judges)}
        return [by_pk[pk] for pk in sorted(by_pk)]

    @staticmethod
    def _notify_return_blocked(soul, dispatch_id, open_count):
        """存下 zh-Hans 文本(WebSocket 推送与兜底),读时按请求语言重渲染(apps/notifications/messages.py)。
        只带灵魂名与未结案件数,**不带**审判 id、判决或任何案情。"""
        params = {"soul": soul.name, "count": open_count}
        title, body = messages.render(messages.DEFAULT_LOCALE, "dispatch_return_blocked", params)

        def send():
            for user in DispatchService.return_blocked_recipients(soul):
                EventService.notify_user(
                    user, title=title, message=body, notification_type="DISPATCH_RETURN_BLOCKED",
                    related_resource="DispatchRecord" if dispatch_id else "soul",
                    related_id=dispatch_id or str(soul.pk), params=params,
                )

        _after_commit(send)


def _seat_actor_roles():
    return {
        ParticipantRole.CO_JUDGE: (ActorRole.JUDGE,),
        ParticipantRole.CHAIRMAN: (ActorRole.JUDGE,),
        ParticipantRole.ADVISOR: tuple(ActorRole.values),
    }


#: 席位角色 → 可坐这种席位的神祇角色(设计稿决策记录 D13,2026-09-20 用户确认)。
SEAT_ACTOR_ROLES = _seat_actor_roles()


class CrossTenantJudgmentService:
    """
    Service for managing cross-tenant judgments.
    """

    @staticmethod
    @transaction.atomic()
    def create(title, description, initiating_tenant):
        """
        Create a new cross-tenant judgment.

        Args:
            title: Judgment title
            description: Judgment description
            initiating_tenant: Tenant initiating the judgment

        Returns:
            CrossTenantJudgment: Created judgment
        """
        refuse_if_frozen()
        judgment = CrossTenantJudgment.objects.create(
            title=title,
            description=description,
            initiating_tenant=initiating_tenant,
            status="PROPOSED",
            tenant=initiating_tenant,
        )

        return judgment

    @staticmethod
    @transaction.atomic()
    def add_participant(judgment, participant_tenant, participant_actor, role, node_order=None):
        """
        Add a participant to a cross-tenant judgment.

        Args:
            judgment: CrossTenantJudgment
            participant_tenant: Tenant to add as participant
            participant_actor: Actor representing the participant
            role: Participant role (ADVISOR, CO_JUDGE, CHAIRMAN)

        Returns:
            CrossTenantJudgmentParticipant: Created participant record

        Does NOT activate the judgment. It used to (BD-06): the first
        participant flipped PROPOSED -> ACTIVE and the second was refused by
        the check below, so a "joint" judgment held one participant at most.
        The initiator convenes the bench explicitly through `activate`.

        只在联审还是 PROPOSED 时入席(2026-11-21 用户决定,状态机盘点 #7):与入席视图(`seatable-actors`)、文档一致;
        此前流程在走时 ACTIVE 也收。拒绝是 ValueError,视图答 400 `bad_request`,与选神祇那一步同一个码。
        审批流程已生成(第四十三批):流程还在走(IN_PROGRESS)时可以入席(2026-10-18 用户决定),那个域按自己的
        默认流程接在最后一段之后、收到选站待办(`segments.append_foreign`);席位序号必须排在现有各席之后 ——
        排进中间就是重排,仍然 409 `order_locked`。流程结束了 / 还没走:409。
        先锁流程行(锁序 流程 → 跨域审判,同 `cancel`),入席与流程走完互斥。
        """
        refuse_if_frozen()  # a seat of another civilization is a saga (`transfer.seat`), as a new bench is
        workflow = segments.lock_workflow_of(judgment)
        running = workflow is not None and workflow.status == ApprovalWorkflowStatus.IN_PROGRESS
        # 锁联审行:两次 seat 并发查不到对方的席位与序号。
        CrossTenantJudgment._base_manager.select_for_update(of=("self",)).get(pk=judgment.pk)
        if judgment.status != JudgmentStatus.PROPOSED:
            raise ValueError("Can only add participants to proposed judgments")
        # 召集殿不坐自己的席(它的那一站就是原审判);同一殿一场只坐一席,否则它在一份会审里表两次态。
        if participant_tenant.pk == judgment.initiating_tenant_id:
            raise ValueError("The initiating hall does not take a seat on its own bench")
        if judgment.participants.filter(participant_tenant=participant_tenant, is_deleted=False).exists():
            raise SeatRefusedError("seat_taken", "This hall already has a seat on this bench")
        if workflow is not None and not (running and workflow.segments.exists()):
            raise OrderLockedError()
        if participant_actor is not None and not CrossTenantJudgmentService.seatable_actors(
                participant_tenant, role).filter(pk=participant_actor.pk).exists():
            raise SeatRefusedError("actor_cannot_sit", "That actor cannot hold this seat for the invited hall")
        CrossTenantJudgmentService._check_node_order(judgment, participant_tenant, role, node_order)
        if running and node_order is not None and judgment.participants.filter(
                is_deleted=False, node_order__gt=node_order).exists():
            raise OrderLockedError()

        seat = {
            "judgment": judgment,
            "participant_tenant": participant_tenant,
            "participant_actor": participant_actor,
            # 名字随席位存一份(分库第 4 阶段 C):神祇可能在另一个文明的库里,联审页不再 join 它。
            "participant_actor_name": participant_actor.name if participant_actor is not None else None,
            "participant_actor_name_en": participant_actor.name_en if participant_actor is not None else None,
            "role": role,
            "tenant": participant_tenant,
            "node_order": node_order,
        }
        segment = running and role != ParticipantRole.ADVISOR  # 顾问席不走审批段(用户 2026-10-29,审查 D)。

        if shard_saga.crosses(judgment.tenant, participant_tenant):
            # 席位与它的审批段属被邀殿,写在另一个库(分库第 4 阶段 C):经 saga 写过去(`apps/dispatch/transfer.py`)。

            participant = transfer.seat(judgment.tenant, CrossTenantJudgmentParticipant(**seat),
                                        workflow if segment else None)
        else:
            participant = CrossTenantJudgmentParticipant.objects.create(**seat)
            if segment:
                segments.append_foreign(workflow, participant_tenant)

        # Notify initiating tenant, through the bus so the row lands in the
        # model the notification API actually serves.
        target_users = _holders([judgment.initiating_tenant], "cross_judgment.read")
        # 存 zh-Hans 与 params,读时按请求语言重渲染(apps/notifications/messages.py);此前是写死的英文加租户代码。
        params = {"title": judgment.title, **hall_params([participant_tenant.code])}
        title, joined = messages.render(messages.DEFAULT_LOCALE, messages.kind_for("CROSS_JUDGMENT_INVITED", params), params)
        judgment_id = str(judgment.id)

        def send():
            for user in target_users:
                EventService.notify_user(
                    user,
                    title=title,
                    message=joined,
                    notification_type="CROSS_JUDGMENT_INVITED",
                    related_resource="CrossTenantJudgment",
                    related_id=judgment_id,
                    params=params,
                )

        _after_commit(send)
        if participant_tenant.pk != judgment.initiating_tenant_id:
            CrossTenantJudgmentService._notify_halls(
                judgment, [participant_tenant], "CROSS_JUDGMENT_INVITED",
                {"title": judgment.title, "kind": "cross_judgment_seated",
                 **hall_params([judgment.initiating_tenant.code])})

        return participant

    @staticmethod
    def may_discard(judgment):
        """能不能删掉这场会审(在事务里锁着问):只有还没开庭、也没有任何殿入席的。请过别的殿的走「取消」——
        要写理由,席上的殿会收到通知;此前正在开庭的也能直接删掉,别的殿毫不知情。"""
        locked = CrossTenantJudgment._base_manager.select_for_update(of=("self",)).get(pk=judgment.pk)
        return locked.status == JudgmentStatus.PROPOSED and not locked.participants.filter(is_deleted=False).exists()

    @staticmethod
    def seatable_actors(tenant, seat_role):
        """被邀文明里**可担任这种席位**的神祇(2026-09-20 用户决定:入席时就选席位上的神祇)。

        共同条件:属该租户、在任(`is_active`)、未软删。再按席位角色(`SEAT_ACTOR_ROLES`,设计稿 D13):
        * CO_JUDGE / CHAIRMAN:只有 `role == JUDGE` —— 这两种席位要定处置、带一站,
          而 `ActorRole` 里坐审判席的只有 JUDGE(OVERSEER 是管界域,见 actors_greek.py 里 Minos 那段)。
        * ADVISOR(2026-09-20 用户放开):`ActorRole` 全部五种。顾问不带站、不定处置,只提意见;
          管界域的(OVERSEER)、守门的(GUARDIAN)、引路的(CONDUIT)、行刑的(EXECUTOR)都各有
          判官不具备的第一手知识,没有一种「明显不适合坐席」。
        不认识的席位角色 → 空集(调用方先校验)。
        `all_objects` 而不是 `objects`:后者按**当前请求的租户**过滤,而这里要的恰是另一个租户的行。
        这是 `ActorViewSet` 之外唯一一处跨租户读神祇的地方,只经联审的
        `seatable-actors` 动作(发起方、PROPOSED)与 `participate` 的校验使用。
        """
        allowed = SEAT_ACTOR_ROLES.get(seat_role, ())
        return Actor.all_objects.filter(
            tenant=tenant, is_active=True, is_deleted=False, role__in=allowed,
        ).order_by("role", "name")

    @staticmethod
    def _check_node_order(judgment, participant_tenant, role, node_order):
        """`node_order` 的规则(docs/ARCHITECTURE-sentence-plan.md §2.1、§2.3、§11 N3)。

        没挂审判的联审是存量那种会议:不收 `node_order`,其余照旧。挂了审判的:
        ADVISOR 不带节点;其他角色必须带(发起方自己不入席,`add_participant`:原属节点恒为 1,由原审判产出);
        同一场联审里序号不重复(数据库约束 `unique_cross_judgment_node_order` 兜底并发)。
        """
        if judgment.judgment_id is None:
            if node_order is not None:
                raise ValueError("node_order only applies to a cross-tenant judgment attached to a judgment")
            return
        if role == ParticipantRole.ADVISOR:
            if node_order is not None:
                raise ValueError("An ADVISOR carries no sentence node")
            return
        if node_order is None:
            raise ValueError("node_order is required for a CO_JUDGE or CHAIRMAN")
        # 联审行由 `add_participant` 锁着;数据库约束兜底。
        if judgment.participants.filter(node_order=node_order, is_deleted=False).exists():
            raise ValueError(f"node_order {node_order} is already taken")

    @staticmethod
    @transaction.atomic()
    def reorder_nodes(judgment, participant_ids):
        """发起方重排各站顺序(设计稿 §2.2「发起方 seat 时给,ACTIVE 前可改」)。

        `participant_ids` 是**全部**带节点的席位(非 ADVISOR)按新顺序排好的 id,依次得 2、3……
        只在 PROPOSED:开庭之后各方按顺序填了处置,再改顺序就改了别人签过的那一站。
        Q5 在这里先拦一次:已填的永久刑期只能排最后(结束时 `check_bench_sentences` 再拦一次)。
        """
        locked = CrossTenantJudgment._base_manager.select_for_update(of=("self",)).get(pk=judgment.pk)
        if locked.judgment_id is None:
            raise ValueError("This cross-tenant judgment is not attached to a judgment; it has no sentence nodes")
        if locked.status != JudgmentStatus.PROPOSED:
            raise ValueError("The order can only be changed before the bench is convened")
        _assert_order_open(locked)
        seats = {
            str(p.pk): p for p in locked.participants.filter(is_deleted=False).exclude(role=ParticipantRole.ADVISOR)
        }
        wanted = [str(pk) for pk in participant_ids]
        if sorted(wanted) != sorted(seats):
            raise ValueError("The new order must list every seat that carries a node, once each")
        eternal = [i for i, pk in enumerate(wanted) if seats[pk].sentence_is_eternal and seats[pk].sentence_submitted_at]
        if any(i != len(wanted) - 1 for i in eternal):
            raise ValueError("An eternal sentence must be the last node")
        # 先全部腾空再依次写:`unique_cross_judgment_node_order` 是逐条语句检查的,直接对调两个序号会撞。
        locked.participants.filter(pk__in=list(seats)).update(node_order=None)
        for order, pk in enumerate(wanted, start=2):
            CrossTenantJudgmentParticipant.all_objects.filter(pk=pk).update(node_order=order)
        return locked

    @staticmethod
    @transaction.atomic()
    def submit_sentence(participant, realm_code, sentence_years, notes, user):
        """参与方填自己文明那一站的处置内容。联审结束前可重填。

        `realm_code` 必须属于参与方的文明(不跨宇宙观,同 `StatuteCitationService.resolve`);
        `is_eternal` / `memory_reset` 抄自 realm,与 `DispositionService.create_from_judgment` 同一抄法。
        """
        # 锁序 联审 → 参与方,与 `conclude` 相同:结束与填写并发时,要么填写在校验之前落地,
        # 要么看到 CONCLUDED 被拒 —— 不会有「校验通过之后才改」的节点内容。
        # 联审行在另一个库(席位殿与发起殿分属两个已切写的文明,VERIFY-stage4-r3 H-1):这个事务锁不到它,只读;
        # 席位写在自己的库,联审在它自己的库上、在 `conclude` 的那把锁下收这条刑(`transfer.sentence`)。
        judgment = CrossTenantJudgment._base_manager.get(pk=participant.judgment_id)
        away = not shard_saga.joins(judgment.tenant)
        if not away:
            judgment = CrossTenantJudgment._base_manager.select_for_update(of=("self",)).get(pk=judgment.pk)
        locked = CrossTenantJudgmentParticipant.all_objects.select_for_update(of=("self",)).get(pk=participant.pk)
        if judgment.judgment_id is None:
            raise ValueError("This cross-tenant judgment is not attached to a judgment; it has no sentence nodes")
        if judgment.status not in (JudgmentStatus.PROPOSED, JudgmentStatus.ACTIVE):
            raise ValueError(f"Cannot submit a sentence to a judgment in status: {judgment.status}")
        if locked.role == ParticipantRole.ADVISOR:
            raise ValueError("An ADVISOR carries no sentence node")
        civilization = participant.participant_tenant.civilization  # 新建的殿也有文明(见 `eligible_realms`)
        realm = realm_by_code(realm_code, tenant_id=participant.participant_tenant_id)
        if realm is None or realm.civilization != civilization:
            raise ValueError(f"Realm {realm_code!r} is not a realm of {participant.participant_tenant.code}")


        previous = {f: getattr(locked, f) for f in transfer.SENTENCE_FIELDS}
        locked.sentence_realm_code = realm.realm_code
        locked.sentence_years = sentence_years
        locked.sentence_is_eternal = realm.is_eternal
        locked.sentence_memory_reset = realm.memory_reset_mechanism
        locked.sentence_notes = notes
        locked.sentence_submitted_at = timezone.now()
        locked.sentence_submitted_by = user
        locked.save()
        if away:
            transfer.sentence(locked, previous)  # the bench's master takes it, and tells the bench's judges
        else:
            CrossTenantJudgmentService.notify_sentence(judgment, locked)
        return locked

    @staticmethod
    def notify_sentence(judgment, seat):
        """发起方的判官(§5.1 `cross_sentence_submitted`):只带灵魂名、殿名、节点序号,
        加计划所属文明(`plan_civ`,地府的正文仍说「受刑计划」,第十三批)。提交后发。"""
        source = (Judgment.all_objects.filter(pk=judgment.judgment_id)
                  .select_related("soul__tenant", "soul__home_tenant").first())
        soul = source.soul if source else None
        notify_judges(
            {judgment.initiating_tenant_id}, "cross_sentence_submitted",
            {**(soul_params(soul) if soul else {"soul": ""}), "order": seat.node_order,
             **hall_params([seat.participant_tenant.code])},
            judgment.pk, related_resource="CrossTenantJudgment",
        )

    @staticmethod
    def check_bench_sentences(judgment):
        """挂了审判的联审结束前的校验(§2.3;Q5)。数据库表达不了,所以在这里。

        返回错误信息列表,空 = 通过。没挂审判的联审不校验(存量会议,行为不变)。
        """
        if judgment.judgment_id is None:
            return []
        seats = list(
            judgment.participants.filter(is_deleted=False).exclude(role=ParticipantRole.ADVISOR)
            .select_related("participant_tenant").order_by("node_order")
        )
        errors = []
        missing = [p.participant_tenant.code for p in seats if p.sentence_submitted_at is None]
        if missing:
            errors.append(f"Sentence not submitted by: {', '.join(missing)}")
        orders = [p.node_order for p in seats]
        if orders != list(range(2, 2 + len(seats))):
            errors.append(f"node_order must run 2..{1 + len(seats)} without gaps; got {orders}")
        if seats:
            last = max((p.node_order or 0) for p in seats)
            early = [p.node_order for p in seats if p.sentence_is_eternal and p.node_order != last]
            if early:
                errors.append(f"An eternal sentence must be the last node; eternal at {early}")

        realms = dict(
            Realm.all_objects.filter(
                realm_code__in=[p.sentence_realm_code for p in seats], is_deleted=False,
            ).values_list("realm_code", "civilization")
        )
        foreign = [
            p.participant_tenant.code for p in seats
            if p.sentence_submitted_at is not None
            and realms.get(p.sentence_realm_code) != p.participant_tenant.civilization
        ]
        if foreign:
            errors.append(f"Realm is not of the participant's civilization: {', '.join(foreign)}")
        return errors

    @staticmethod
    @transaction.atomic()
    def activate(judgment):
        """
        Convene a cross-tenant judgment: PROPOSED -> ACTIVE.

        Refuses an empty bench. A hearing with no participant is not joint,
        and once ACTIVE no participant can be added (see add_participant), so
        activating early would strand the case.

        Args:
            judgment: CrossTenantJudgment to activate

        Returns:
            CrossTenantJudgment: Updated judgment
        """
        if not judgment.participants.exists():
            raise ValueError("Cannot activate a judgment with no participants")
        if not judgment.transition_to(JudgmentStatus.ACTIVE):
            raise ValueError(f"Cannot activate judgment in status: {judgment.status}")
        EventService.log_cross_judgment(judgment, "CROSS_JUDGMENT_CONVENED")
        CrossTenantJudgmentService._notify_participants(
            judgment, {"title": judgment.title, "kind": "cross_judgment_convened"}, "CROSS_JUDGMENT_INVITED")
        return judgment

    @staticmethod
    def _notify_participants(judgment, params, notification_type="JUDGMENT_CONCLUDED"):
        """开庭 / 结案 / 取消都通知席上各方租户里持 `cross_judgment.read` 的在职官员。"""
        tenants = [p.participant_tenant for p in judgment.participants.all()]
        CrossTenantJudgmentService._notify_halls(judgment, tenants, notification_type, params)

    @staticmethod
    def _notify_halls(judgment, tenants, notification_type, params):
        """经事件总线,事务提交后发。存 zh-Hans 与 params,读时按请求语言重渲染(apps/notifications/messages.py)。"""
        title, message = messages.render(messages.DEFAULT_LOCALE, messages.kind_for(notification_type, params), params)
        judgment_id = str(judgment.id)

        def send():
            for user in _holders(tenants, "cross_judgment.read"):
                EventService.notify_user(
                    user,
                    title=title,
                    message=message,
                    notification_type=notification_type,
                    related_resource="CrossTenantJudgment",
                    related_id=judgment_id,
                    params=params,
                )

        _after_commit(send)

    @staticmethod
    @transaction.atomic()
    def conclude(judgment, conclusion_type, conclude_by, note="", check=True, by_workflow=False):
        """
        Conclude a cross-tenant judgment.

        Args:
            judgment: CrossTenantJudgment to conclude
            conclusion_type: PASS or FAIL
            conclude_by: User concluding the judgment
            note: 结束说明(网页弹层必填;原审判页显示)
            check: 跑参与方的站的校验。审批流程被驳回而结束(FAIL,第四十三批)时不跑:否决用不到那些站。
            by_workflow: 由流程走完 / 被驳回结束(`segments.on_workflow_finished`,调用方已锁流程行)。

        Returns:
            CrossTenantJudgment: Updated judgment

        挂着的审批流程还在走时,召集人手动结束被拒(`WorkflowRunningError`,409 `workflow_running`;2026-10-18
        用户决定)。只有流程自己那条路(`by_workflow=True`)能结。没有流程的(存量)照旧。

        PASS 而原审判已经结案(审批流程并入的跨域审判,第四十三批):参与方的站在这里追加进灵魂的受刑计划
        (`sentence_plan.requests.append_cross_stops`)。原审判还没结案的(存量那种先结联审、后结原审判)照旧在原审判
        结案时抄。
        """
        if not by_workflow:
            workflow = segments.lock_workflow_of(judgment)  # 锁序 流程 → 跨域审判,同 `cancel`
            if workflow is not None and workflow.status not in TERMINAL_WORKFLOW_STATUSES:
                raise WorkflowRunningError()
        CrossTenantJudgment._base_manager.select_for_update(of=("self",)).get(pk=judgment.pk)
        errors = CrossTenantJudgmentService.check_bench_sentences(judgment) if check else []
        if errors:
            raise ValueError("; ".join(errors))
        if not judgment.transition_to(
            JudgmentStatus.CONCLUDED, concluded_at=timezone.now(), conclusion_type=conclusion_type,
            conclusion_note=note or "", ended_by=_decider(conclude_by),
        ):
            raise ValueError(f"Cannot conclude judgment in status: {judgment.status}")
        EventService.log_cross_judgment(judgment, "CROSS_JUDGMENT_ENDED", status="CONCLUDED", conclusion=conclusion_type)

        if conclusion_type == "PASS":
            try:
                append_cross_stops(judgment)
            except PlanChangeRefusedError as exc:
                raise ValueError(str(exc)) from exc

        if transfer.sentence_in_flight(judgment):  # after every read of the seats (`transfer.sentence_in_flight`)
            raise ValueError("A seat's sentence is still on its way to this bench; conclude once it has arrived")

        params = {"title": judgment.title}
        if conclusion_type == "FAIL":
            params["kind"] = "cross_judgment_concluded_fail"
        CrossTenantJudgmentService._notify_participants(judgment, params)

        return judgment

    @staticmethod
    def can_end(judgment, user, request_tenant=None):
        """结束 / 取消会审的人(第四十批 W-a):召集人(建这场会审的人),或发起殿里持 `workflow.update` 的人
        (默认只有 ADMIN —— MODERATOR 2026-11-07 起只管朋友圈审核;令牌上的租户就是发起方;全局 ADMIN 没有租户也算)。
        参与方不在内 —— 他们入席表态,不替召集人收场。结束与取消共用这一道。"""
        if user is None or not getattr(user, "is_authenticated", False):
            return False
        if judgment.create_user_id is not None and judgment.create_user_id == user.pk:
            return True

        # 按码,不按角色名(fix-queue「fix-be1 遗留」/ 第 21 条):与「管流程」同一个码 workflow.update,
        # 自建角色被授了它也算;此前只认 ADMIN / MODERATOR 两个名字。
        if not check_permission(user, "workflow.update"):
            return False
        if reaches_hall(user, judgment.initiating_tenant_id):  # SYSTEM_ADMIN;文明管理员限召集殿在本文明
            return True
        tenant = request_tenant or getattr(user, "tenant", None)
        return tenant is not None and tenant.pk == judgment.initiating_tenant_id

    @staticmethod
    @transaction.atomic()
    def cancel(judgment, reason, cancelled_by):
        """取消会审:PROPOSED / ACTIVE → CANCELLED,不会有结论。

        席上已填的各站(`sentence_*`)原样保留;`submit_sentence` 只收 PROPOSED / ACTIVE,
        所以之后只能看。原审判结案时 `SentencePlanService.check_cross_judgment` 把 CANCELLED
        当作没挂(不挡、不抄节点)。理由必填,由调用方校验。

        并入了审批流程的(第四十三批):还没走的外域段全部跳过、撤回选站待办;流程正在某个外域段里时那一段也跳过、
        流程随即结束(`apps/workflow/segments.py::on_cross_cancelled`)。同一事务,先锁流程行(与审批同一锁序)。
        """
        workflow = segments.lock_workflow_of(judgment)
        if not judgment.transition_to(
            JudgmentStatus.CANCELLED, cancel_reason=reason, ended_by=_decider(cancelled_by),
        ):
            raise ValueError(f"Cannot cancel judgment in status: {judgment.status}")
        EventService.log_cross_judgment(judgment, "CROSS_JUDGMENT_ENDED", status="CANCELLED", conclusion=None)
        segments.on_cross_cancelled(workflow, judgment, cancelled_by, reason)
        CrossTenantJudgmentService._notify_participants(
            judgment, {"title": judgment.title, "reason": reason, "kind": "cross_judgment_cancelled"},
        )
        return judgment
