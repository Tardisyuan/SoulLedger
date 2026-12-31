"""转生申请:复用审批工作流。

状态机(RebirthApplication.status,是工作流状态的投影):

    提交 → UNDER_REVIEW ──工作流 COMPLETED──→ APPROVED
                        └─工作流 REJECTED ──→ REJECTED ──灵魂申诉(仅一次)──→ APPEALING
                                                         申诉工作流 COMPLETED → APPROVED
                                                         申诉工作流 REJECTED  → APPEAL_REJECTED

    工作流(任一份)EXCEPTION → EXCEPTION、APPEAL → RECONSIDERING(都仍算进行中,结束后回到上面的投影);
    工作流 CANCELLED(管理员终止)→ TERMINATED:不可申诉,冷却照算(第六十一批 四,用户 2026-11-21)。

服务端强制:
* 同时只有一份进行中(UNDER_REVIEW / APPEALING / EXCEPTION / RECONSIDERING)—— 锁账号行 + 部分唯一约束;
* 每份申请申诉一次 —— 只有 REJECTED 可申诉,申诉后状态离开 REJECTED 就回不来;
* 冷却 —— 最近一次**终局驳回**(REJECTED 或 APPEAL_REJECTED)之后
  `Tenant.settings["soul_rebirth_cooldown_days"]` 天(默认 30)内不能再提交新申请。
  简报只写了「申诉被驳回后」;未申诉的驳回也算,是更保守的读法 —— 否则
  「被驳回就换一份重新提交」可以绕过申诉与冷却(见报告「待用户确认」);
* 只有本世账号能提交 / 申诉;前世申请只读。

**受刑计划全部完成才开放**(Q6,docs/ARCHITECTURE-sentence-plan.md §6);暂居中的灵魂计划未完,不能申请。
**一律按原属文明**(2026-09-17:跨文明调拨是暂居);
工作流建在原属租户、由原属租户的判官与阎罗审批;冷却天数读原属租户的设置。
调拨前提交的申请照常可申诉 —— `can_appeal` 本来就不看租户。
"""
from datetime import timedelta

from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from apps.events.services import EventService
from apps.notifications import messages
from apps.perm.checker import holders, holders_or_hall_less_admins
from apps.soul_accounts.models import (
    OPEN_APPLICATION_STATUSES,
    CooldownShorteningRequest,
    CooldownShorteningStatus,
    RebirthApplication,
    RebirthApplicationStatus,
)
from apps.soul_accounts.services import SoulAccountError, _locked_account
from apps.tenants.models import REBIRTH_COOLDOWN_SETTING
from apps.workflow.english import NAME_EN

DEFAULT_COOLDOWN_DAYS = 30
COOLDOWN_SETTING = REBIRTH_COOLDOWN_SETTING
FINAL_REJECTIONS = (RebirthApplicationStatus.REJECTED, RebirthApplicationStatus.APPEAL_REJECTED)
#: 冷却由这些终局起算:两种驳回,加上管理员终止(此前终止投影成 REJECTED,本来就起冷却;改名不改这一条,
#: 否则「让殿里终止再立刻重交」绕过冷却)。终止不可申诉,`can_appeal` 只认 REJECTED。
COOLDOWN_STATUSES = (*FINAL_REJECTIONS, RebirthApplicationStatus.TERMINATED)

#: 节点按**角色**指定审批人,不按神祇:转生申请没有经典出处的审理殿,
#: 编一个等于替神话造人(apps/workflow/templates.py 对 TEMPLATE_NODES_WITHOUT_AN_APPROVER 的立场)。
#: MODERATOR 不在里面 —— 它从不持有 workflow.approve,2026-11-07 起只管朋友圈审核(apps/perm/models.py)。
REBIRTH_NODES = [
    ("判官初审", "EVALUATION", "JUDGE"),
    ("终审", "FINAL", "ADMIN"),
]
APPEAL_NODES = [
    ("申诉复核", "APPEAL", "JUDGE"),
    ("申诉终审", "FINAL", "ADMIN"),
]
#: 受刑计划完成时灵魂进 REINCARNATING(可转世文明,§3.3);计划完成才开放申请(Q6),所以是它。
#: 原属地永久刑期收尾的计划让灵魂进 SETTLED(永久 = 不转生,2026-09-29),于是这里答 `soul_state`。
#: **只有它**(2026-09-19 用户改定,设计稿决策记录 D12):DISPOSED 不再放行 —— 「ADMIN 修过数据、
#: 计划完成而灵魂没能转移」的形状也拒,要申请先把灵魂状态修对。
SOUL_STATES_THAT_MAY_APPLY = ("REINCARNATING",)


def cooldown_days(tenant) -> int:
    try:
        return max(0, int((tenant.settings or {}).get(COOLDOWN_SETTING, DEFAULT_COOLDOWN_DAYS)))
    except (TypeError, ValueError):
        return DEFAULT_COOLDOWN_DAYS


def eligibility(account):
    """`(can_apply, reason_code, cooldown_until)`。App 用它决定是否显示「提交」。"""
    from apps.ledger.constants import REBIRTH_CAPABLE_CIVILIZATIONS

    soul = account.soul
    if account.retired_at is not None:
        return False, "account_retired", None
    if soul.home_civilization not in REBIRTH_CAPABLE_CIVILIZATIONS:
        return False, "terminal_cosmology", None
    # Q6:受刑计划**全部完成**才开放(docs/ARCHITECTURE-sentence-plan.md §6)。本世最新的那份计划;
    # 没有计划 = 本世还没结过案,同样不开放。已提交的申请照常可申诉(`can_appeal` 不看这里)。
    from apps.sentence_plan.models import SentencePlan, SentencePlanStatus

    plan = (
        SentencePlan.all_objects.filter(soul_id=soul.pk, cycle=account.cycle, is_deleted=False)
        .order_by("-create_time").first()
    )
    # CANCELLED = 撤销,即赦免剩余刑期、视为完成(2026-09-19 用户决定),同样开放。
    served = plan is not None and plan.status in (SentencePlanStatus.COMPLETED, SentencePlanStatus.CANCELLED)
    # 候转世而本世没有计划(F-DISP-07,用户 2026-11-12):无计划暂居在外地受完刑、回原属即候转世 —— 那份审判在
    # 暂居殿,不建原属的计划。灵魂已经候转世,就没有在受的刑;刑期与处置另由 `assert_may_be_reborn` 把关。
    if plan is None and soul.current_state == "REINCARNATING":
        served = True
    if soul.current_state not in SOUL_STATES_THAT_MAY_APPLY:
        # 计划期间灵魂保持 DISPOSED(§3.3):那时答「受刑未完」比答「状态不对」说得清楚。
        # 计划已完成而灵魂仍是 DISPOSED(ADMIN 修过数据)→ soul_state,不放行(D12)。
        if soul.current_state == "DISPOSED" and not served:
            return False, "sentence_in_progress", None
        return False, "soul_state", None
    if not served:
        return False, "sentence_in_progress", None
    mine = RebirthApplication.objects.filter(soul=soul)
    if mine.filter(status__in=OPEN_APPLICATION_STATUSES).exists():
        return False, "application_open", None
    if mine.filter(cycle=account.cycle, status=RebirthApplicationStatus.APPROVED).exists():
        return False, "application_approved", None
    last = cooldown_application(soul)
    if last is not None:
        until = cooldown_until(last)
        if until is not None:
            return False, "cooldown", until
    return True, None, None


def cooldown_application(soul):
    """最近一次终局驳回(或终止)的申请 —— 冷却期(若还在)由它起算。"""
    return (
        RebirthApplication.objects.filter(soul=soul, status__in=COOLDOWN_STATUSES, decided_at__isnull=False)
        .order_by("-decided_at").first()
    )


def _cooldown_end(application):
    """这份申请的终局驳回引起的冷却截止时刻,不看现在几点。殿规截止与「批准缩短」取较早者;
    殿的设置本身不动(`Tenant.settings`),所以殿规后来调短也照样生效。"""
    until = application.decided_at + timedelta(days=cooldown_days(application.soul.home_tenant))
    shortening = CooldownShorteningRequest.objects.filter(
        application=application, status=CooldownShorteningStatus.APPROVED, decided_at__isnull=False,
    ).first()
    if shortening is not None:
        until = min(until, shortening.decided_at + timedelta(days=shortening.approved_days or 0))
    return until


def cooldown_span(application):
    """`(原截止, 现截止, 总天数, 已过天数)`:官员台的「已过 a / 共 b 天」用。

    原截止 = 殿规截止(不含批准的缩短);现截止 = `_cooldown_end`(含缩短,可能已过去)。
    总天数以**现截止**起算,所以批准后进度线仍然是满刻度:`past ≤ total`。
    没有终局驳回的申请(`decided_at` 为空)返回 `None`。
    """
    if application.status not in COOLDOWN_STATUSES or application.decided_at is None:
        return None
    original = application.decided_at + timedelta(days=cooldown_days(application.soul.home_tenant))
    end = _cooldown_end(application)
    total = max(0, -(-int((end - application.decided_at).total_seconds()) // 86400))
    past = max(0, min(total, int((timezone.now() - application.decided_at).total_seconds() // 86400)))
    return original, end, total, past


REFUSALS = {
    "account_retired": "账号已停用。",
    "terminal_cosmology": "本文明没有转生。",
    "soul_state": "当前状态不能申请转生。",
    "application_open": "已有一份进行中的转生申请。",
    "application_approved": "本世的转生申请已获批准。",
    "cooldown": "驳回后的冷却期内不能重新申请。",
    "sentence_in_progress": "受刑计划尚未完成,完成后才能申请转生。",
    # 缩短冷却申请(下面 request_cooldown_shortening)
    "not_in_cooldown": "只有在转生冷却期内才能申请缩短冷却。",
    "shortening_pending": "已有一份待决的缩短冷却申请。",
    "shortening_used": "这段冷却期已经申请过一次缩短。",
}


def _create_workflow(soul, nodes, *, name, name_en="", original=None):
    """The application's flow, through the workflow app's own builder (`WorkflowService._build`, the core of
    `start_workflow`): row, nodes, the first node entered, WORKFLOW_CREATED. No realm segment. Inside the caller's
    transaction; the caller tells the approver after commit. `original` links an appeal the way `_start_ladder` does."""
    from apps.workflow.models import ApprovalWorkflow, CaseType
    from apps.workflow.services import WorkflowService

    template = {"name": name, "name_en": name_en, "nodes": [
        {"name": node_name, "name_en": NAME_EN.get(node_name, ""), "order": order, "type": node_type,
         "court": "转生申请", "approver_type": "ROLE", "approver_role": role}
        for order, (node_name, node_type, role) in enumerate(nodes, start=1)
    ]}
    workflow, _ = WorkflowService._build(
        soul, template, soul.home_civilization, case_type=CaseType.REBIRTH_APPLICATION, tenant=soul.home_tenant,
        is_appeal=original is not None, segmented=False,
    )
    if original is not None:
        ApprovalWorkflow.all_objects.filter(pk=workflow.pk).update(original_workflow_id=original.pk)
        workflow.original_workflow_id = original.pk
    return workflow


def _lock_account(account):
    """锁序 灵魂 → 账号(2026-10-29),与期满释放 / 受刑计划推进(灵魂 → … → 推送行,推送行的外键对账号取 KEY SHARE)、
    转世停用账号(灵魂 → 账号)同一个方向。此前是账号 → 灵魂:提交转生申请握着账号等灵魂,期满释放握着灵魂、
    写 `PushDelivery` 时等账号 —— 真 PG 上死锁(tests/test_sentence_plan_concurrency.py 第 4 组)。
    申诉、缩短冷却握着账号插入带灵魂外键的行,是同一个形状,所以锁放在这里,三个调用方一起。"""
    from apps.souls.models import Soul

    return _locked_account(account, Soul.lock_many([account.soul_id]))


def submit(account, desired_form=None, statement=""):
    from apps.events.services import EventService
    from apps.reincarnation.services import RebirthFormNotApplicable, rebirth_form_for
    from apps.souls.models import Civilization
    from apps.workflow.services import WorkflowService

    with transaction.atomic():
        # 灵魂行锁在 `_lock_account` 里先拿:受刑计划在灵魂行锁下完成(`SentencePlanService.advance`),
        # 资格要在同一把锁下读,才不会读到一份正在变的计划(设计稿 §8 PG 测试 4)。
        account = _lock_account(account)
        can, code, _ = eligibility(account)
        if not can:
            raise SoulAccountError(REFUSALS[code], code, 409)
        soul = account.soul
        # 六道只属于地府(G-2):地府灵魂必须选一道;希腊灵魂不选,记 OTHER(「六道之外」),选了就拒绝。
        if soul.home_civilization == Civilization.CHINESE and not desired_form:
            raise SoulAccountError("请选择希望转入的一道。", "desired_form_required", 400)
        try:
            desired_form = rebirth_form_for(soul, desired_form)
        except RebirthFormNotApplicable:
            raise SoulAccountError("本文明的再生不走六道,不能指定一道。", "rebirth_form_not_applicable", 400) from None
        try:
            with transaction.atomic():
                workflow = _create_workflow(soul, REBIRTH_NODES, name=f"转生申请: {soul.soul_code}",
                                            name_en=f"Rebirth application: {soul.soul_code}")
                application = RebirthApplication.objects.create(
                    soul=soul, account=account, cycle=account.cycle, desired_form=desired_form,
                    statement=statement, status=RebirthApplicationStatus.UNDER_REVIEW, workflow=workflow,
                )
        except IntegrityError:
            raise SoulAccountError(REFUSALS["application_open"], "application_open", 409) from None
        # WORKFLOW_CREATED is written by `_create_workflow`; both are the application's record, same transaction.
        EventService.log(soul, "REBIRTH_APPLICATION_SUBMITTED", {
            "application_id": str(application.pk), "cycle": application.cycle,
            "desired_form": desired_form, "workflow_id": str(workflow.pk),
        })
    WorkflowService.announce(workflow, created=True)
    return application


def appeal(account, application_id, statement=""):
    from apps.workflow.services import WorkflowService

    with transaction.atomic():
        account = _lock_account(account)
        application = (
            RebirthApplication.objects.select_for_update()
            .filter(pk=application_id, soul=account.soul).first()
        )
        if application is None:
            raise SoulAccountError("申请不存在。", "not_found", 404)
        if application.cycle != account.cycle:
            raise SoulAccountError("前世的申请只读。", "past_life_read_only", 403)
        if application.appeal_workflow_id is not None:
            raise SoulAccountError("每份申请只能申诉一次。", "appeal_used", 409)
        if application.status != RebirthApplicationStatus.REJECTED:
            raise SoulAccountError("只有被驳回的申请可以申诉。", "not_appealable", 409)
        if RebirthApplication.objects.filter(soul=account.soul, status__in=OPEN_APPLICATION_STATUSES).exists():
            raise SoulAccountError(REFUSALS["application_open"], "application_open", 409)
        workflow = _create_workflow(
            account.soul, APPEAL_NODES, name=f"转生申请申诉: {account.soul.soul_code}",
            name_en=f"Rebirth application appeal: {account.soul.soul_code}",
            original=application.workflow,
        )
        old = application.status
        application.appeal_workflow = workflow
        application.appeal_statement = statement
        application.status = RebirthApplicationStatus.APPEALING
        # 首次驳回留档,再清空「最近一次决定」两列给申诉结论用(见模型上的注释)。
        application.first_rejection_reason = application.rejection_reason
        application.first_decided_at = application.decided_at
        application.rejection_reason = ""
        application.decided_at = None
        application.save()
        _log_status_change(application, old)
    WorkflowService.announce(workflow, created=True)
    _notify_status_change(application)
    return application


def _project(application):
    """两个工作流的状态 → 申请状态。看的是正在起作用的那一份(有申诉就是申诉那份)。"""
    appealed = application.appeal_workflow_id is not None
    status = (application.appeal_workflow if appealed else application.workflow).status
    if status == "COMPLETED":
        return RebirthApplicationStatus.APPROVED
    if status == "REJECTED":
        return RebirthApplicationStatus.APPEAL_REJECTED if appealed else RebirthApplicationStatus.REJECTED
    # 管理员终止(`terminate`):不是按实质驳回,不显示成「已驳回 / 申诉被驳回」(第六十一批 四)。
    if status == "CANCELLED":
        return RebirthApplicationStatus.TERMINATED
    if status == "EXCEPTION":
        return RebirthApplicationStatus.EXCEPTION
    # 审批流内部的 APPEAL 段 = 复议,不是灵魂自己的申诉(APPEALING)。
    if status == "APPEAL":
        return RebirthApplicationStatus.RECONSIDERING
    return RebirthApplicationStatus.APPEALING if appealed else RebirthApplicationStatus.UNDER_REVIEW


def active_workflow(application):
    return application.appeal_workflow if application.appeal_workflow_id else application.workflow


# ── 两边序列化器共用的派生字段(/me 与官员侧必须给出同一个答案)──────────────


def current_step(application):
    """当前节点的类型与**角色**;不含审批人是谁。申请已终结时为 None。"""
    if application.status not in OPEN_APPLICATION_STATUSES:
        return None
    node = active_workflow(application).current_node
    if node is None:
        return None
    return {"node_type": node.node_type, "approver_role": node.approver_role,
            "is_appeal": application.appeal_workflow_id is not None}


def can_appeal(application, account) -> bool:
    """本世的、被驳回的、还没申诉过的申请。`account` 是当前(未停用)账号。"""
    return bool(
        account is not None and account.retired_at is None and application.cycle == account.cycle
        and application.status == RebirthApplicationStatus.REJECTED and application.appeal_workflow_id is None
    )


def cooldown_until(application):
    """这份申请的终局驳回(或终止)引起的冷却截止时刻;不在冷却中为 None。批准的缩短已算在内。"""
    if application.status not in COOLDOWN_STATUSES or application.decided_at is None:
        return None
    until = _cooldown_end(application)
    return until if until > timezone.now() else None


# ── 缩短冷却申请 ─────────────────────────────────────────────────────────
#
# 与申诉同形:灵魂在账号行锁下提交;每段冷却(= 每份终局驳回的申请)只能申请一次,驳回后不能再提;
# 官员在申请行锁下决定。批准写 `approved_days`(自决定时刻起还要等的天数,< 当时的剩余天数),
# `_cooldown_end` 据此把这份申请的冷却截止提前;**殿的设置不动**。


def remaining_cooldown_days(until, now=None) -> int:
    """到 `until` 还有几天,向上取整;已过为 0。批准的天数必须小于它。"""
    seconds = (until - (now or timezone.now())).total_seconds()
    return max(0, -(-int(seconds) // 86400))


def cooldown_shortening_eligibility(account):
    """`(can_request, reason_code, application)`。App 用它决定是否显示「申请缩短冷却」。"""
    can, code, _ = eligibility(account)
    if can or code != "cooldown":
        return False, "not_in_cooldown", None
    application = cooldown_application(account.soul)
    existing = CooldownShorteningRequest.objects.filter(application=application).first()
    if existing is not None:
        code = "shortening_pending" if existing.status == CooldownShorteningStatus.PENDING else "shortening_used"
        return False, code, application
    return True, None, application


def shortening_is_live(shortening) -> bool:
    """待决、且它那段冷却还在:只有这样的才能批准、才算待办(F-REB-02 / F-OFF-01,2026-11-12)。

    冷却自然到期、或那份驳回因申诉不再是终局时,PENDING 行就失了效:批不了(没有剩余天数可缩),
    此前也驳不了,又按灵魂的部分唯一约束挡住它以后的每一次申请。现在它不进待办与计数,官员可以驳回,
    灵魂再申请时由 `close_stale_shortenings` 收掉。
    """
    return shortening.status == CooldownShorteningStatus.PENDING and cooldown_until(shortening.application) is not None


STALE_SHORTENING_NOTE = "冷却期已经结束或已作废,这份缩短申请随之作废。"


def close_stale_shortenings(soul):
    """把这个灵魂已失效的待决缩短申请收成「已驳回」(系统,无决定人)。在账号行锁下、新申请之前调用。"""
    now = timezone.now()
    for row in CooldownShorteningRequest.objects.select_for_update(of=("self",)).select_related("application").filter(
            soul=soul, status=CooldownShorteningStatus.PENDING):
        if cooldown_until(row.application) is None:
            row.status = CooldownShorteningStatus.REJECTED
            row.decision_note = STALE_SHORTENING_NOTE
            row.decided_at = now
            row.save(update_fields=["status", "decision_note", "decided_at", "updated_at"])


def current_cooldown_shortening(account):
    """本世最近一份缩短冷却申请(给 /me 列表):没有为 None。"""
    return CooldownShorteningRequest.objects.filter(soul=account.soul, cycle=account.cycle).first()


def request_cooldown_shortening(account, reason, desired_remaining_days=None):
    with transaction.atomic():
        account = _lock_account(account)
        can, code, application = cooldown_shortening_eligibility(account)
        if not can:
            raise SoulAccountError(REFUSALS[code], code, 409)
        if desired_remaining_days is not None:
            # 与官员批准同一条规则:0 ≤ 天数 < 此刻剩余天数。
            remaining = remaining_cooldown_days(cooldown_until(application))
            if not 0 <= desired_remaining_days < remaining:
                raise SoulAccountError(f"希望的天数须在 0 到 {remaining - 1} 之间(剩余 {remaining} 天)。",
                                       "invalid_days", 400)
        # 上一段冷却里没人决定的那份(已失效)还占着「每魂一份待决」的位:先收掉(F-REB-02)。
        close_stale_shortenings(account.soul)
        try:
            with transaction.atomic():
                shortening = CooldownShorteningRequest.objects.create(
                    soul=account.soul, account=account, application=application, cycle=account.cycle,
                    reason=reason, desired_remaining_days=desired_remaining_days,
                )
        except IntegrityError:
            raise SoulAccountError(REFUSALS["shortening_pending"], "shortening_pending", 409) from None
        EventService.log(account.soul, "COOLDOWN_SHORTENING_REQUESTED", {
            "request_id": str(shortening.pk), "application_id": str(application.pk),
            "desired_remaining_days": desired_remaining_days,
        })
    from apps.authentication.models import User
    from apps.officer_app.push import notify_users

    # 本殿官员端的「待我处理」多了一件;没有审批权限的人在计数里是 0,不会被推。
    notify_users(User.objects.filter(tenant_id=account.soul.home_tenant_id, is_active=True),
                 target={"kind": "cooldown", "id": str(shortening.id)})
    return shortening


def decide_cooldown_shortening(request_id, user, *, approve: bool, approved_days=None, note="", request=None):
    """官员批准或驳回。行锁下再读一次状态(与 decide_cross_civilization 同形):
    两个官员同时决定,只有先拿到锁的那个算数。"""
    from apps.events.services import EventService
    from apps.soul_accounts.services import audit

    with transaction.atomic():
        shortening = (
            CooldownShorteningRequest.objects.select_for_update(of=("self",))
            .select_related("application__soul__home_tenant", "account__user").get(pk=request_id)
        )
        if shortening.status != CooldownShorteningStatus.PENDING:
            raise SoulAccountError("这份申请已经决定过了。", "already_decided", 409)
        until = cooldown_until(shortening.application)
        if until is None and approve:
            # 冷却已结束 / 已作废:没有剩余天数可缩,批不了;驳回照样可以,把这一行收掉(F-REB-02)。
            raise SoulAccountError("冷却期已经结束或已作废,无需决定。", "cooldown_over", 409)
        now = timezone.now()
        if approve:
            remaining = remaining_cooldown_days(until, now)
            if approved_days is None or not 0 <= approved_days < remaining:
                raise SoulAccountError(f"批准的天数须在 0 到 {remaining - 1} 之间(剩余 {remaining} 天)。",
                                       "invalid_days", 400)
            shortening.status = CooldownShorteningStatus.APPROVED
            shortening.approved_days = approved_days
        else:
            if not note.strip():
                raise SoulAccountError("驳回必须写给灵魂看的理由。", "note_required", 400)
            shortening.status = CooldownShorteningStatus.REJECTED
        shortening.decision_note = note
        shortening.decided_by = user
        shortening.decided_at = now
        shortening.save()
        soul = shortening.application.soul
        audit("EXECUTE", soul, f"{'批准' if approve else '驳回'}缩短转生冷却申请"
              + (f"(剩余 {approved_days} 天)" if approve else ""),
              actor=user, request=request, resource_id=shortening.pk, resource="cooldown_shortening",
              changes={"status": ["PENDING", shortening.status], "approved_days": [None, shortening.approved_days]})
        # The event row is part of the decision's record: same transaction as the decision.
        EventService.log(soul, "COOLDOWN_SHORTENING_DECIDED", {
            "request_id": str(shortening.pk), "application_id": str(shortening.application_id),
            "status": shortening.status, "decided_by": user.username,
        })
    from apps.notifications import messages

    # 存 zh-Hans 与 params,读时按请求语言重渲染(apps/notifications/messages.py)。
    params = {"kind": f"cooldown_decided_{shortening.status.lower()}"}
    title, body = messages.render(messages.DEFAULT_LOCALE, params["kind"], params)
    EventService.notify_user(
        user=shortening.account.user,
        title=title,
        message=body,
        params=params,
        notification_type="SYSTEM",
        related_resource="cooldown_shortening",
        related_id=str(shortening.pk),
    )
    return shortening


def sync_from_workflow(workflow_id):
    """把申请状态对齐到它的工作流。状态没变什么也不做,幂等。

    **由 `ApprovalWorkflow._finish` 在结束流程的那个事务里调用**:流程的每一种结束(审批、超时自动驳回、
    管理员终止、跨域段撤销)都经过它,审批和申请状态一起提交或一起回滚,`REBIRTH_STATUS_CHANGED` 事件写不进去时
    整个审批回滚、调用方拿到原始错误。未结束的流程投影不变,不必对齐。只有给灵魂的站内通知挂在 `on_commit` 上
    (提交后才发,失败只丢通知)。此前是工作流 post_save 信号(2026-10-10 起同步),2026-11-26 改为显式调用。

    **锁序:工作流行 → 节点行 → 申请行。** `complete_node` 先锁工作流再锁节点,这里随后才锁申请;
    `decide_cross_civilization` 因此也先锁工作流再锁申请(此前是反过来)。其余写申请的路径
    (`submit` / `appeal` 新建工作流、缩短冷却)不先持有这个申请的工作流行。
    """
    with transaction.atomic():
        application = (
            RebirthApplication.objects.select_for_update()
            .filter(Q(workflow_id=workflow_id) | Q(appeal_workflow_id=workflow_id)).first()
        )
        if application is None:
            return None
        application.refresh_from_db()  # 丢掉 select_related 缓存的工作流,读提交后的状态
        new = _project(application)
        if new == application.status:
            return application
        old = application.status
        application.status = new
        if new in (RebirthApplicationStatus.APPROVED, *COOLDOWN_STATUSES):
            application.decided_at = timezone.now()
        if old == RebirthApplicationStatus.RECONSIDERING:
            application.reconsidered_at = timezone.now()
        # 驳回理由不在这里取:它是审批人另填的「给灵魂的理由」,由 approve_node 在同一事务里
        # 写进 rejection_reason(record_reason_for_soul)。节点 notes 是内部备注,灵魂看不到。
        application.save()
        _log_status_change(application, old)
        transaction.on_commit(lambda: _notify_status_change(application))
        if new == RebirthApplicationStatus.APPROVED:
            transaction.on_commit(lambda: tell_rebirth_officers(application, "rebirth_ready"))
    return application


PASSING_VERDICTS = ("PASSED", "CONFIRMED")


def requires_reason_for_soul(workflow, verdict) -> bool:
    """这次决定是不是在驳回一份转生申请(complete_node 把非 PASSED/CONFIRMED 都当驳回)。"""
    from apps.workflow.models import CaseType

    return workflow.case_type == CaseType.REBIRTH_APPLICATION and verdict not in PASSING_VERDICTS


def record_reason_for_soul(workflow, reason):
    RebirthApplication.objects.filter(Q(workflow=workflow) | Q(appeal_workflow=workflow)).update(
        rejection_reason=reason[:2000]
    )


def _log_status_change(application, old_status):
    """The status change on the soul's timeline. Call INSIDE the transaction that saved the new status."""
    from apps.events.services import EventService

    EventService.log(application.soul, "REBIRTH_STATUS_CHANGED", {
        "application_id": str(application.pk), "old_status": old_status, "new_status": application.status,
    })


def _notify_status_change(application):
    """Tell the soul. Best-effort, after the transaction."""
    from apps.events.services import EventService
    from apps.notifications import messages

    params = {"kind": f"rebirth_status_{application.status.lower()}"}
    title, body = messages.render(messages.DEFAULT_LOCALE, params["kind"], params)
    EventService.notify_user(
        user=application.account.user,
        title=title,
        message=body,
        params=params,
        notification_type="SYSTEM",
        related_resource="rebirth_application",
        related_id=str(application.pk),
    )


def tell_rebirth_officers(application, kind):
    """The soul's home hall is told, so somebody does the rebirth (user 2026-12-30): `rebirth_ready` on approval,
    `rebirth_seat_overdue` while a held place waits past its days (`reincarnation/seats.py`). Those who may do it
    (`reincarnation.reborn`) and those who may only record the soup (`reincarnation.manage`); a hall with neither
    falls back to the administrators who answer for it. Best-effort, after the transaction."""

    soul = application.soul
    hall = soul.home_tenant_id
    people = {u.pk: u for u in (*holders_or_hall_less_admins(hall, "reincarnation.reborn"),
                                *holders([hall], "reincarnation.manage"))}
    params = {"kind": kind, "soul": soul.name}
    title, body = messages.render(messages.DEFAULT_LOCALE, params["kind"], params)
    for user in people.values():
        EventService.notify_user(user, title=title, message=body, notification_type="SYSTEM",
                                 related_resource="soul", related_id=str(soul.pk), params=params)


def cross_civilization_refusal(application, user):
    """`user` 此刻能不能决定这份申请是否跨文明。None = 能;否则是拒绝它的 SoulAccountError。

    **唯一一处判定。** `decide_cross_civilization`(`cross-civilization/` 端点)在行锁下调用它,
    官员侧序列化器的 `can_decide_cross_civilization` 也调用它 —— 前端按钮只读那个字段,
    不再自己拼「node_type == EVALUATION 且角色相同」。两处各写一份,就会有一天按钮亮着而端点 403。
    """
    from apps.perm.checker import check_permission

    workflow = application.workflow
    first = workflow.nodes.order_by("node_order").first()
    if (
        application.status != RebirthApplicationStatus.UNDER_REVIEW or application.appeal_workflow_id is not None
        or first is None or workflow.current_node_id != first.pk or first.status != "PENDING"
    ):
        return SoulAccountError("初审已结束,不能再决定是否跨文明。", "not_in_initial_review", 409)
    if not check_permission(user, "workflow.approve"):
        return SoulAccountError("没有审批权限。", "missing_permission", 403)
    if not first.can_approve(user):
        return SoulAccountError("只有初审节点指定的审批人可以决定。", "not_the_approver", 403)
    return None


def cross_civilization_targets(soul):
    """跨文明转生可选的目标殿(F-REB-11,用户 2026-11-12):启用中的殿,文明能转生
    (`REBIRTH_CAPABLE_CIVILIZATIONS`;欧洲天堂地狱、埃及是终局,不在其中),且不是灵魂的原属文明。

    **唯一一处判定。** 初审写目标(`decide_cross_civilization`)、两个官员端给出的选项
    (`OfficerRebirthApplicationSerializer.cross_civilization_targets`、官员 App 待办的 facts)、
    办转世时再核一次(`approved_rebirth_target`)都读它。"""
    from apps.ledger.constants import REBIRTH_CAPABLE_CIVILIZATIONS
    from apps.tenants.models import Tenant

    home = soul.home_civilization
    return [
        hall for hall in Tenant.objects.filter(is_active=True).order_by("code")
        if hall.civilization in REBIRTH_CAPABLE_CIVILIZATIONS and hall.civilization != home
    ]


def target_hall_fact(hall):
    """目标殿给客户端的形状:与官员 App 的 `FactHallSerializer` 同形(code + display_name)。"""
    return {"code": hall.code, "display_name": hall.display_name}


def target_hall_of(application):
    """申请上记的目标殿(`target_hall_fact` 的形状);不跨或没选为 None。殿被删了仍给出 code(展示名退回 code)。"""
    from apps.tenants.models import Tenant

    code = application.target_tenant_code
    if not application.cross_civilization or not code:
        return None
    hall = Tenant.objects.filter(code=code).first()
    return target_hall_fact(hall) if hall else {"code": code, "display_name": code}


def _target_refusal(soul, code):
    """`code` 能不能作这个灵魂的跨文明目标。None = 能;否则 400 的 SoulAccountError。"""
    from apps.ledger.constants import REBIRTH_CAPABLE_CIVILIZATIONS
    from apps.tenants.models import Tenant

    if not code:
        return SoulAccountError("跨文明要选目标殿。", "cross_civilization_target_required", 400)
    if any(hall.code == code for hall in cross_civilization_targets(soul)):
        return None
    hall = Tenant.objects.filter(code=code).first()
    if hall is None or not hall.is_active:
        return SoulAccountError("没有这个殿,或它已停用。", "cross_civilization_target_unknown", 400)
    if hall.civilization not in REBIRTH_CAPABLE_CIVILIZATIONS:
        return SoulAccountError("那个文明是终局,灵魂不在那里投生。", "cross_civilization_target_terminal", 400)
    return SoulAccountError("目标殿与灵魂原属同一文明,不是跨文明。", "cross_civilization_target_same", 400)


def approved_cross_application(soul):
    """本世已批准、初审定为跨文明并选了目标殿的申请;没有为 None。"""
    return soul.rebirth_applications.filter(
        cycle=soul.life_index, status=RebirthApplicationStatus.APPROVED, cross_civilization=True,
    ).exclude(target_tenant_code="").order_by("-created_at").first()


def approved_rebirth_target(soul):
    """本世已批准、且初审定为跨文明的申请所选的目标殿;没有就是 None(照旧在原文明转世)。

    办转世时(`ReincarnationService.complete_rebirth`,灵魂行锁下)再核一次:初审之后殿可能停用。
    核不过就拒绝(409 `rebirth_target_unavailable`),灵魂留在候转世 —— 不悄悄留在原文明,
    那会违背判官的决定;殿重新启用后再办。没有目标的旧申请(此前跨文明只是标记)照旧不迁。"""
    from apps.reincarnation.services import RebirthTargetUnavailable

    application = approved_cross_application(soul)
    if application is None:
        return None
    code = application.target_tenant_code
    for hall in cross_civilization_targets(soul):
        if hall.code == code:
            return hall
    raise RebirthTargetUnavailable(code)


def decide_cross_civilization(application_id, user, value: bool, target_tenant_code: str = ""):
    """判官初审决定是否跨文明;跨文明时一并选目标殿(F-REB-11)。只在初审节点仍待决、且调用者正是该节点
    指定的审批人时可写。目标殿只写成 code 记在申请上;真正迁到目标文明是办转世那一刻
    (`ReincarnationService.complete_rebirth`)。"""
    from apps.events.services import EventService
    from apps.workflow.models import ApprovalWorkflow

    with transaction.atomic():
        # 锁序与 `sync_from_workflow` 一致:工作流行在前,申请行在后。
        workflow_id = RebirthApplication.objects.values_list("workflow_id", flat=True).get(pk=application_id)
        ApprovalWorkflow._base_manager.select_for_update().get(pk=workflow_id)
        application = (
            RebirthApplication.objects.select_for_update(of=("self",))
            .select_related("workflow__current_node", "soul__tenant", "soul__home_tenant").get(pk=application_id)
        )
        refusal = cross_civilization_refusal(application, user)
        if refusal is not None:
            raise refusal
        target = (target_tenant_code or "").strip() if value else ""
        if value:
            refusal = _target_refusal(application.soul, target)
            if refusal is not None:
                raise refusal
        workflow = application.workflow
        application.cross_civilization = value
        application.target_tenant_code = target
        application.save(update_fields=["cross_civilization", "target_tenant_code", "updated_at"])
        workflow.cross_civilization = value
        workflow.save(update_fields=["cross_civilization"])
        EventService.log(application.soul, "REBIRTH_CROSS_CIV_DECIDED", {
            "application_id": str(application.pk), "cross_civilization": value,
            "target_tenant": target or None,
            "desired_form": application.desired_form, "decided_by": user.username,
        })
    return application
