"""推送的记录、发送、回执。

流程:

    业务代码 EventService.log(soul, ...)          ← 发布者的事务里(若有)
      └ SoulPushHandler(handler.py)
          └ record_for_event:按映射表决定推不推、推给谁,写 PushDelivery(QUEUED)
      └ 事务提交后 → celery `soul_push.send`
          └ send_deliveries:认领(SENDING)→ 按 ≤100 分批交给发送端口 → SENT + ticket / FAILED
    调拨批准 / 暂居开始 / 回归(DispatchService 直接写 SoulEvent,不经总线)→ signals.py → 同一个 SoulPushHandler
    beat `soul_push.sweep`(每 5 分钟,apps/scheduler/registry.py)
      ├ 推送开着时:24 小时内的 DISABLED 补发,更早的标 EXPIRED
      ├ 入队失败或 worker 崩掉而停住的 QUEUED / SENDING 重新入队
      └ SENT 满 15 分钟的查回执 → DELIVERED / FAILED;DeviceNotRegistered → 设备失效

**记与发分开**,与 `apps/events/handlers/webhook_handler.py` 同一个形状:行在发布者的事务里写,
所以事务回滚时推送也不存在;入队失败不丢,行停在 QUEUED 等 sweep。

投递是**至少一次**:认领后、写回 SENT 前 worker 崩掉,sweep 会把 SENDING 退回重发,手机可能收到两次。
同一**事件**被发布两次不会重推 —— 那由 `(dedupe_key, device)` 唯一约束挡。
"""
import logging
import time
import uuid
from datetime import timedelta

from django.conf import settings
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from apps.authentication import signin_sessions
from apps.soul_push import messages
from apps.soul_push.expo import (
    RECEIPT_BATCH,
    SEND_BATCH,
    PushRequestError,
    PushTransientError,
    get_sender,
)
from apps.soul_push.models import (
    DeviceInvalidReason,
    PushDelivery,
    PushDevice,
    PushPreference,
    PushStatus,
)

logger = logging.getLogger(__name__)

#: 一条投递最多被认领发送几次(含首次)。webhook 的节奏是另一套(`apps/events/tasks.py::RETRY_DELAYS`)。
MAX_ATTEMPTS = 5
#: 退避:第 n 次失败后等 min(30·2ⁿ, 1 小时) 秒。
BACKOFF_BASE_SECONDS = 30
BACKOFF_CAP_SECONDS = 3600
#: Expo 建议发送约 15 分钟后再取回执;回执保留 24 小时。
RECEIPT_DELAY = timedelta(minutes=15)
RECEIPT_EXPIRY = timedelta(hours=24)
#: Seconds one sweep spends on receipts, inside the 240 s the job may take.
RECEIPT_BUDGET = 120
STALE_QUEUED = timedelta(minutes=5)
STALE_SENDING = timedelta(minutes=10)

DEVICE_NOT_REGISTERED = "DeviceNotRegistered"


def enabled() -> bool:
    return bool(getattr(settings, "SOUL_PUSH_ENABLED", False))


# ── 事件 → 推送 ──────────────────────────────────────────────────────────

#: 转生申请状态 → 推送种类。**只推结果**(2026-09-18 用户决定):提交申请(REBIRTH_APPLICATION_SUBMITTED)
#: 与提交申诉(new=APPEALING)是灵魂自己刚在 App 里做的事,不推确认;UNDER_REVIEW 同理。
#: 四种结果各有文案(锁屏上区分批准 / 驳回),但仍不含理由原文、转生去向、判决内容。
REBIRTH_STATUS_KINDS = {
    "APPROVED": "rebirth_approved",
    "REJECTED": "rebirth_rejected",
    "APPEAL_REJECTED": "rebirth_appeal_rejected",
    # 管理员终止:不能申诉、冷却照算,灵魂该知道(走查 2027-01-01 中 18)。
    "TERMINATED": "rebirth_terminated",
}

#: 缩短冷却申请的结果(apps/soul_accounts/rebirth.py::decide_cooldown_shortening)。提交不推(灵魂自己刚做的事);
#: 文案不含新截止日期与驳回理由 —— 打开灵魂簿看。类别与转生结果同一个(`rebirth`)。
COOLDOWN_SHORTENING_KINDS = {
    "APPROVED": "cooldown_shortening_approved",
    "REJECTED": "cooldown_shortening_rejected",
}

#: 暂居(已合并的 feat/dispatch-residence)。**两者都没有独立的 EventType**:
#: `DispatchService` 发 `STATE_CHANGED`,用 payload 的 `action` 区分;经事件总线的 dispatch 域到这里
#: (2026-10-30 起;此前直接写 SoulEvent,由已删除的 `signals.py` 挂在 post_save 上接)。
#: 「暂居开始」选调拨执行(DISPATCH_EXECUTED):那一刻 `soul.tenant` 切到目标文明,是灵魂真正换了管辖。
#: 批准(DISPATCH_APPROVED)另推一条「即将暂居」(2026-09-18 用户决定);提议不推 —— 还可能被驳回。
#: 批准与执行的 dedupe_key 分别以各自的 action 结尾,同一次调拨两条各一、互不覆盖。
#: 批准之后被撤销(APPROVED → CANCELLED)**不补发更正**:锁屏上多一条「取消」比少一条更让人困惑;
#: 但还没发出去的批准推送在发送前会被取消(`_claim` → `_stale_approval`)。
RESIDENCE_ACTIONS = {
    "DISPATCH_APPROVED": "residence_approved",
    "DISPATCH_EXECUTED": "residence_started",
    "DISPATCH_RETURNED": "residence_returned",
}


def rule_for(event_type, payload, account):
    """`(category, kind, dedupe_key, data)`,或 None(这个事件不推)。

    `data` 只带导航需要的东西(屏幕名与 id),**不带 payload 里的任何其他字段** ——
    payload 里可能有 reason、new_identity、verdict、调拨去向。
    """
    if event_type == "REBIRTH_STATUS_CHANGED":
        app_id, new = payload.get("application_id"), payload.get("new_status")
        kind = REBIRTH_STATUS_KINDS.get(new)
        if not (app_id and kind):
            return None
        return ("rebirth", kind, f"rebirth:{app_id}:{new}", {"screen": "ApplicationDetail", "application_id": app_id})
    if event_type == "REBIRTH_PATH_PROPOSED":
        app_id, at = payload.get("application_id"), payload.get("proposed_at")
        # 官员可以再提一次,带上提请的时刻,每次都推。锁屏上不说改到哪一道、为什么。
        return ("rebirth", "rebirth_path_proposed", f"rebirth:{app_id}:path:{at}"[:120],
                {"screen": "ApplicationDetail", "application_id": app_id}) if app_id and at else None
    if event_type == "REBIRTH_SEAT_TAKEN":
        # 按等候先后得到的才推;自己抢到的(GRAB)灵魂刚在 App 里做完。
        app_id = payload.get("application_id")
        return ("rebirth", "rebirth_seat_given", f"rebirth:{app_id}:seat:{payload.get('month')}",
                {"screen": "Applications"}) if app_id and payload.get("source") == "QUEUE" else None
    if event_type == "COOLDOWN_SHORTENING_DECIDED":
        request_id, kind = payload.get("request_id"), COOLDOWN_SHORTENING_KINDS.get(payload.get("status"))
        if not (request_id and kind):
            return None
        # 落在转生申请页:缩短申请的状态(新截止 / 驳回理由)就在那页的冷却块里。
        return ("rebirth", kind, f"cooldown-shortening:{request_id}:{payload['status']}", {"screen": "Applications"})
    if event_type == "JUDGMENT_CONCLUDED":
        judgment_id = payload.get("judgment_id")
        kind = _conclusion_kind(judgment_id) if judgment_id else None
        if kind is None:
            return None
        # `judgment_id`:落地时高亮本世「审判」里那一件(第四十批 S-e)。
        return ("judgment", kind, f"judgment:{judgment_id}", {"screen": "Life", "judgment_id": str(judgment_id)})
    if event_type == "JUDGMENT_CONCLUSION_WITHDRAWN":
        # 推过「有了结论」的那一件被撤回了:告诉灵魂,落在新开的那一件上。不说是谁、为什么。
        judgment_id, retrial_id = payload.get("judgment_id"), payload.get("retrial_id")
        if not (judgment_id and retrial_id):
            return None
        return ("judgment", "judgment_withdrawn", f"judgment-withdrawn:{judgment_id}",
                {"screen": "Life", "judgment_id": str(retrial_id)})
    if event_type == "STATE_CHANGED" and payload.get("action") in RESIDENCE_ACTIONS:
        action = payload["action"]
        # 调拨记录 id 是这次暂居的业务主键;回归时记录可能不存在(数据修正过的灵魂,dispatch_id=None),
        # 退回用那条 SoulEvent 的 id —— 由 `SoulPushHandler` 从 AuditHandler 写下的行放进 `_event_id`,一次回归只有一条。
        key = payload.get("dispatch_id") or payload.get("_event_id")
        return ("residence", RESIDENCE_ACTIONS[action], f"residence:{key}:{action}", {"screen": "Life"}) if key else None
    if event_type == "STATE_CHANGED" and payload.get("term_held_days") and payload.get("term_end") and payload.get("_event_id"):
        # 失踪期间刑期不走,召回后期满日往后推(`expiry.hold_term_while_lost`)。
        return ("judgment", "term_extended", f"term-extended:{payload['_event_id']}", {"screen": "Life"})
    if event_type in SENTENCE_EVENTS:
        return _sentence_rule(event_type, payload)
    if event_type == "JUDGMENT_APPEAL_DECIDED":
        # 申诉结论(apps/judgment/appeals.py):维持 / 改判各一句,不说新裁决与理由。撤回是灵魂自己做的,不推。
        appeal_id, kind = payload.get("appeal_id"), APPEAL_KINDS.get(payload.get("status"))
        if not (appeal_id and kind):
            return None
        return ("judgment", kind, f"appeal:{appeal_id}:{payload['status']}",
                {"screen": "Life", "judgment_id": str(payload.get("judgment_id"))})
    if event_type in WANGSI_EVENTS:
        return _wangsi_rule(payload)
    return None


APPEAL_KINDS = {"UPHELD": "appeal_upheld", "AMENDED": "appeal_amended"}

#: 枉死城冤情申诉的结论(apps/judgment/wangsi.py;2026-10-29 用户决定推给灵魂)。按 payload 的 `status` 分四种:
#: 属实 · 提前释放 / 属实(期满后才审,没有可放的)/ 属实 · 超度 / 不属实。提出申诉不推(灵魂自己或官员替它刚做的)。
#: 落点与审判结论同一处:本世里那件审判。超度同时会结案:那一次结案不再推 `judgment_result`
#: (用户 2026-10-29),`wangsi_delivered` 已经说了结果(`_conclusion_kind`)。
WANGSI_EVENTS = frozenset({"WANGSI_GRIEVANCE_UPHELD", "WANGSI_GRIEVANCE_DELIVERED", "WANGSI_GRIEVANCE_REJECTED"})
WANGSI_STATUS_KINDS = {"UPHELD": "wangsi_upheld", "UPHELD_LATE": "wangsi_upheld_late",
                       "DELIVERED": "wangsi_delivered", "REJECTED": "wangsi_rejected"}


def _conclusion_kind(judgment_id) -> str | None:
    """结案推哪一句;None 是不推。这件审判是超度结的案(`wangsi._deliver`:先记 DELIVERED、推 `wangsi_delivered`,再结案)
    就不推:DELIVERED 只由超度写,超度必结案。裁决是「再审一次」(存疑 / 重审 / 天平摇摆)时没有结论可看,单列一句
    (用户 2027-01-01)。同一件审判的结案推送本来就按 `judgment:{id}` 去重只有一条。"""
    from apps.judgment.models import GrievanceStatus, Judgment, case_civilization, hears_again

    try:
        judgment_pk = uuid.UUID(str(judgment_id))
    except ValueError:
        return "judgment_result"  # 非法 id 不查(PostgreSQL 上会中止事务),照旧推
    judgment = Judgment.all_objects.select_related("tenant").filter(pk=judgment_pk).first()
    if judgment is None:
        return "judgment_result"
    if judgment.grievance_status == GrievanceStatus.DELIVERED:
        return None
    return "judgment_rehearing" if hears_again(case_civilization(judgment), judgment.verdict) else "judgment_result"


def _wangsi_rule(payload):
    from apps.judgment.models import Judgment

    kind = WANGSI_STATUS_KINDS.get(payload.get("status"))
    try:
        judgment_pk = uuid.UUID(str(payload.get("judgment_id")))
    except ValueError:
        return None
    # 不属实之后可以再提、再被驳回:dedupe 带上这次审核的时刻,第二次驳回照推。
    decided_at = Judgment.all_objects.filter(pk=judgment_pk).values_list("grievance_decided_at", flat=True).first()
    if not (kind and decided_at):
        return None
    return ("judgment", kind, f"wangsi:{judgment_pk}:{payload['status']}:{decided_at.isoformat()}"[:120],
            {"screen": "Life", "judgment_id": str(judgment_pk)})


#: 受刑计划(docs/ARCHITECTURE-sentence-plan.md §5.2)。`SentencePlanService` 直接写 SoulEvent,
#: 由 `signals.py` 接。
#: * `disposition_executed` 只推永久的一站(ETERNAL);`stop_served` 推结束了的一站(COMPLETED,走查 2027-01-01 小 12:
#:   刑满出站时说「处置已执行」是错的)。手动结束的 ABORTED 没有处置执行,不推。
#:   它以前挂「灵魂进入 REINCARNATING / SETTLED」,而计划期间处置执行不再改灵魂状态;
#:   dedupe_key 用节点 id,一站一条。
#: * `sentence_completed` 只推给**开放了转生申请**的(文案说「可以申请转生」,终局文明的灵魂、
#:   原属地永久刑期收尾的灵魂不收 —— 永久 = 不转生,2026-09-29 用户决定)。
#:   一站都没受过的(判无罪、枉死超度)改发 `rebirth_ready`(2027-01-01)。
#: * `sentence_waiting`:刑满暂留(Q7)。
#: * `sentence_pardoned`:计划被撤销 = 赦免剩余刑期、视为完成(2026-09-19 用户决定)。**推给所有灵魂**
#:   (2026-09-27 用户决定):文案不提转生,不再按 rebirth_open 门控。
#: * `sentence_amended`:计划的节点集合变了(请求被批准、重开审判结案)。不说加了哪里、为什么;
#:   dedupe 用那条事件的 id(每次变更一条)。请求的创建 / 决定不推(官员之间的流程)。
SENTENCE_EVENTS = frozenset({"SENTENCE_NODE_COMPLETED", "SENTENCE_PLAN_COMPLETED", "SENTENCE_NODE_WAITING",
                             "SENTENCE_PLAN_AMENDED", "SENTENCE_PLAN_CANCELLED"})
NODE_DONE_KINDS = {"COMPLETED": "stop_served", "ETERNAL": "disposition_executed"}


def _sentence_rule(event_type, payload):
    life = {"screen": "Life"}
    if event_type == "SENTENCE_NODE_COMPLETED":
        node_id = payload.get("node_id")
        kind = NODE_DONE_KINDS.get(payload.get("status"))
        if not node_id or not kind:
            return None
        # 落地时高亮「去向」里那一次处置(第四十批 S-e):节点建处置时记下了它的 id;没有(老节点)就只落到本世。
        from apps.sentence_plan.models import SentenceNode

        # 先验成 UUID 再查:非法的 id 在 PostgreSQL 上会让整个事务中止,而推送失败不能连累业务。
        try:
            node_pk = uuid.UUID(str(node_id))
        except ValueError:
            node_pk = None
        disposition_id = node_pk and SentenceNode.objects.filter(pk=node_pk).values_list(
            "disposition_id", flat=True).first()
        data = {**life, "disposition_id": str(disposition_id)} if disposition_id else life
        return ("judgment", kind, f"node:{node_id}:done", data)
    if event_type == "SENTENCE_NODE_WAITING":
        node_id = payload.get("node_id")
        return ("residence", "sentence_waiting", f"node:{node_id}:waiting", {**life, "node_ids": [node_id]}) \
            if node_id else None
    if event_type == "SENTENCE_PLAN_AMENDED":
        key = payload.get("_event_id")
        # 落地时标「新」的站(App「我的受刑」1d)。只有 id,不说加在哪、为什么。
        data = {**life, "node_ids": list(payload.get("added_node_ids") or [])}
        return ("judgment", "sentence_amended", f"plan-amended:{key}", data) if key else None
    plan_id = payload.get("sentence_plan_id")
    if not plan_id:
        return None
    # 赦免推给所有灵魂(2026-09-27 用户决定):文案不提转生,终局文明的灵魂同样该知道自己免了什么。
    if event_type == "SENTENCE_PLAN_CANCELLED":
        return ("rebirth", "sentence_pardoned", f"plan:{plan_id}:pardoned", life)
    if not payload.get("rebirth_open"):
        return None
    # 没有受过刑的(判无罪、枉死超度,复查 N2):不说「服完」,说现在可以转生。老事件没有 `stops`,照旧。
    kind = "rebirth_ready" if payload.get("stops") == 0 else "sentence_completed"
    return ("rebirth", kind, f"plan:{plan_id}:completed", life)


HANDLED_EVENTS = frozenset({"REBIRTH_STATUS_CHANGED", "REBIRTH_PATH_PROPOSED", "REBIRTH_SEAT_TAKEN", "COOLDOWN_SHORTENING_DECIDED", "JUDGMENT_CONCLUDED",
                            "JUDGMENT_CONCLUSION_WITHDRAWN", "STATE_CHANGED", "JUDGMENT_APPEAL_DECIDED", *SENTENCE_EVENTS, *WANGSI_EVENTS})

#: 种类 → 偏好类别。发送前(含补发)再核对一次偏好时用。
KIND_CATEGORY = {
    **{kind: "rebirth" for kind in REBIRTH_STATUS_KINDS.values()},
    **{kind: "rebirth" for kind in COOLDOWN_SHORTENING_KINDS.values()},
    "judgment_result": "judgment",
    "judgment_rehearing": "judgment",
    "judgment_withdrawn": "judgment",
    "disposition_executed": "judgment",
    "stop_served": "judgment",
    "term_extended": "judgment",
    "rebirth_path_proposed": "rebirth",
    "rebirth_seat_given": "rebirth",
    "rebirth_grab_open": "rebirth",
    **{kind: "judgment" for kind in APPEAL_KINDS.values()},
    **{kind: "judgment" for kind in WANGSI_STATUS_KINDS.values()},
    **{kind: "residence" for kind in RESIDENCE_ACTIONS.values()},
    "sentence_waiting": "residence",
    "sentence_completed": "rebirth",
    "rebirth_ready": "rebirth",
    "sentence_amended": "judgment",
    "sentence_pardoned": "rebirth",
    "chat_message": "chat",
    # 官员关闭了灵魂的两步验证:安全通知,不给关(同警告)。
    "mfa_reset_by_officer": None,
    # 个人资料导出好了(apps/soul_accounts/data_export.py):灵魂自己申请的结果,不给关 —— 文件只留 7 天。
    "export_ready": None,
    # 这一世的推送设备被另一个账号登记走了(`_register`,审计 A2-04):安全通知,不给关(同两步验证被关)。
    "push_device_claimed": None,
    # 警告是殿司对灵魂说的话,不给关(2026-09-26 产品定:理由走推送;第四十批 S-c 设置里显示「不能关」)。
    # 按被举报的是什么分三种文案(2026-09-26 产品定):帖子 / 评论 / 账号。
    **{f"social_warned_{target}": None for target in ("post", "comment", "user")},
    # 殿司处置了灵魂的帖子 / 评论(隐藏、删除、先发后审通过、恢复;2026-10-16 用户定四种都推)。
    # 第四十批 S-c:归「朋友圈 › 审核结果」,可以关(此前与警告一样不给关)。
    **{f"content_{outcome}_{target}": "social_review"
       for outcome in ("hidden", "deleted", "approved", "restored") for target in ("post", "comment")},
    # 隐藏 / 删除时官员选了理由(2026-10-16 用户定):锁屏上带理由。通过 / 恢复不带理由,没有这一套。
    **{f"content_{outcome}_{target}_reason": "social_review"
       for outcome in ("hidden", "deleted") for target in ("post", "comment")},
    # 第四十批 S-a:别人评论了我的帖子 / 回复了我的评论(朋友圈 › 评论和回复)。
    "comment": "social_comments",
    "reply": "social_comments",
    # 禁言(2026-11-01 审查 P3):殿司对灵魂的处置,与警告一样不给关;有理由的带理由。
    "social_muted": None,
    "social_muted_reason": None,
}


#: 灵魂看的「这一站」(App `currentStation`):在受 / 暂留 / 永久的那一站,否则最后一站。已减项的不算。
OCCUPYING_NODE_STATUSES = ("ACTIVE", "WAITING", "ETERNAL")


def _uuid_or_none(value):
    # 先验成 UUID 再查:非法的 id 在 PostgreSQL 上会让整个事务中止,而推送失败不能连累业务。
    try:
        return uuid.UUID(str(value))
    except ValueError:
        return None


def sentence_wording(kind, payload, home_civilization):
    """受刑一族推送选词用的 `(civ, place)`(Design 第十二批 1.2 / 1.4,与 App「我的受刑」同一套查找):

    * `civ`:计划一层(`sentence_amended`)是灵魂原属文明;灵魂那一层是这一站所在的文明(App 的 `placeKey`
      读 `station.civilization`)。希腊按《理想国》判的(原审判 `greek_account == REPUBLIC`)是
      `("gr_republic", "gr")`,先查前者。
    * `place`:这一站去处的类型(`Realm.realm_type`,与 App 的 `REALM_SHOWN_TYPE` 同源于种子)。
      `sentence_waiting` / `stop_served` 是刑满的那一站;`sentence_completed` / `sentence_pardoned` 是 App 横幅读的那一站
      (`currentStation`:在受 / 暂留 / 永久的,否则最后一站);`sentence_amended` 只按文明(计划一层),没有 place。
    """
    from apps.realms.models import realm_by_code
    from apps.sentence_plan.models import SentenceNode, SentenceNodeStatus, SentencePlan
    from apps.sentence_plan.soul_view import origin_greek_account

    node, plan = None, None
    if kind in ("sentence_waiting", "stop_served"):
        node_pk = _uuid_or_none(payload.get("node_id"))
        node = node_pk and SentenceNode.objects.filter(pk=node_pk).select_related("plan__tenant").first()
        plan = node.plan if node else None
    elif kind in ("sentence_completed", "sentence_pardoned", "sentence_amended"):
        plan_pk = _uuid_or_none(payload.get("sentence_plan_id"))
        plan = plan_pk and SentencePlan.objects.filter(pk=plan_pk).select_related("tenant").first()
        if plan and kind != "sentence_amended":
            nodes = list(plan.nodes.filter(is_deleted=False).exclude(status=SentenceNodeStatus.REMOVED).order_by("order"))
            node = next((n for n in nodes if n.status in OCCUPYING_NODE_STATUSES), nodes[-1] if nodes else None)
    realm = node and realm_by_code(node.realm_code, tenant_code=node.tenant_code)
    civ = messages.PLAN_CIV_SHORT.get(realm.civilization if realm else home_civilization)
    civs = ("gr_republic", "gr") if civ == "gr" and origin_greek_account(plan) == "REPUBLIC" else civ
    return civs, (realm.realm_type if realm else None)


def record_for_event(event_type, payload, tenant_code):
    """写下该推的投递,返回新建的投递 id。已经记过的(同 dedupe_key、同设备)不再返回。"""
    from apps.soul_accounts.models import SoulAccount
    from apps.souls.models import Soul

    soul_id = payload.get("soul_id")
    if not soul_id or event_type not in HANDLED_EVENTS:
        return []
    # 与 AuditHandler 同一条:事件自称的租户与灵魂的租户必须一致,否则不推。账号在控制库、灵魂在它的主份:
    # 不在控制库上 join `soul`(那是写切文明的镜像,阶段 5 删掉它;PREP-stage5 M5),先取账号、再按路由读灵魂。
    account = SoulAccount.objects.filter(soul_id=soul_id, retired_at__isnull=True).first()
    try:
        hall = account.soul.tenant if account is not None else None
    except Soul.DoesNotExist:
        return []
    if account is None or getattr(hall, "code", None) != (tenant_code or None):
        return []
    rule = rule_for(event_type, payload, account)
    if rule is None:
        return []
    wording = sentence_wording(rule[1], payload, account.soul.home_civilization) if rule[1].startswith(("sentence_", "stop_")) else None
    params = None
    if rule[1] == "term_extended":  # 顺延几天、新的期满日,写在推送里(用户 2027-01-01)
        params = lambda _locale: {"days": str(payload["term_held_days"]), "date": payload["term_end"]}  # noqa: E731
    return _record(account, event_type, *rule, params=params, wording=wording)


#: 新书信(apps/chat):私聊的新消息、殿司给灵魂的回信。**不经事件总线** ——
#: 消息在 Synapse 里,Synapse 模块回调 `POST /api/v1/chat/hooks/new-message/`,
#: `apps.chat.services.notify_new_message` 定下收件人(会话那一世的本世账号)后调这里。
#: 锁屏说「谁给你写了信」,**不带正文**(2026-09-19 用户定)。dedupe 用 Matrix 事件 id —— 回调重放不会重推。
CHAT_EVENT = "CHAT_MESSAGE"


def record_chat_message(account, conversation, event_id, sender_name):
    """写下一条新书信推送,返回新建的投递 id;偏好关了「书信」就不写(发送前 `_claim` 还会再核对一次)。

    `sender_name(locale)` 给出锁屏上「谁」:私聊是对方那一世的显示名(与语言无关),
    殿司回信是殿司展示名(按收件灵魂的推送语言)。"""
    return _record(account, CHAT_EVENT, "chat", "chat_message", f"chat:{event_id}"[:120],
                   {"screen": "Conversation", "conversation_id": str(conversation.pk)},
                   params=lambda locale: {"name": sender_name(locale)})


#: 朋友圈举报以 WARN 处理(apps/social/moderation.py::resolve_report)。**不经事件总线**:
#: 总线上的 `SOCIAL_WARNED` 会发给租户 webhook,只带 id;理由只在这条推送里。
SOCIAL_WARNED_EVENT = "SOCIAL_WARNED"


def _circle_landing(post_id=None):
    """朋友圈的处置落在那条帖子;没有帖子可看的(禁言、帖子已删、账号被警告)落在朋友圈,不是「此生」(4-S7)。
    老版本 App 不认识 `Circle`,照旧落在此生。"""
    return {"screen": "CirclePost", "post_id": str(post_id)} if post_id else {"screen": "Circle"}


def record_social_warning(user_id, report_id, target_type, reason, post_id=None):
    """被警告的若是灵魂(有本世账号),给它记一条带理由的推送;官员、已转世的:不记;没有设备的照记一行历史(NO_DEVICE)。

    `target_type` 是举报对象(POST / COMMENT / USER),决定锁屏说「帖子」「评论」还是「账号」。
    `post_id`:帖子本身,或评论所在的帖子 —— 点推送打开它(作者看得到自己被隐藏的帖子);账号被举报时为 None,落在朋友圈。"""
    from apps.soul_accounts.models import SoulAccount

    account = SoulAccount.objects.filter(user_id=user_id, retired_at__isnull=True).first()
    if account is None:
        return []
    kind = f"social_warned_{target_type.lower()}"
    return _record(account, SOCIAL_WARNED_EVENT, None, kind, f"warn:{report_id}"[:120],
                   _circle_landing(post_id),
                   params=lambda locale: {"reason": reason})


#: 官员处置帖子 / 评论(apps/social/moderation.py::moderate_content)。总线上另有 `SOCIAL_CONTENT_MODERATED`
#: (给租户 webhook);推送与警告一样直接记,不经总线。
CONTENT_MODERATED_EVENT = "SOCIAL_CONTENT_MODERATED"
CONTENT_OUTCOMES = {"HIDE": "hidden", "DELETE": "deleted", "APPROVE": "approved", "RESTORE": "restored"}


def record_content_moderated(user_id, target_type, target_id, action, post_id=None, reason_code="", reason_note=""):
    """作者若是灵魂(有本世账号),记一条「你的帖子 / 评论被隐藏 / 删除 / 通过 / 恢复」;官员、已转世的:不记。

    `target_type` 是 POST / COMMENT。`post_id`:帖子本身,或评论所在的帖子 —— 点推送打开它;
    作者看不见那条帖子(已删、被隐藏)时为 None,落在朋友圈(`moderation._openable_post`)。
    dedupe 带时间戳:同一条内容可以先隐藏、再恢复、再隐藏,每次都要推。

    `reason_code`(`ReportReason`)只对隐藏 / 删除有意义:有就换成 `content_*_reason`,`{{reason}}` 是
    该语言的理由名;选「其他」(OTHER)时是官员写的 `reason_note` 原文。没有理由(老客户端)照旧。"""
    from apps.soul_accounts.models import SoulAccount

    account = SoulAccount.objects.filter(user_id=user_id, retired_at__isnull=True).first()
    if account is None:
        return []
    kind = f"content_{CONTENT_OUTCOMES[action]}_{target_type.lower()}"
    params = None
    if reason_code and action in ("HIDE", "DELETE"):
        kind += "_reason"

        def reason_params(locale):
            return {"reason": reason_note if reason_code == "OTHER" else messages.reason_label(locale, reason_code)}
        params = reason_params
    return _record(account, CONTENT_MODERATED_EVENT, "social_review", kind,
                   f"moderated:{target_id}:{action}:{timezone.now().timestamp()}"[:120],
                   _circle_landing(post_id),
                   params=params)


#: 朋友圈禁言(apps/social/moderation.py::mute_user)。**不经事件总线**(总线上的 `SOCIAL_MUTED` 只带 `until`,
#: 给租户 webhook);理由只在这条推送里。此前禁言一声不响:灵魂要到发帖或写信被拒时才知道,而且不知道为什么。
SOCIAL_MUTED_EVENT = "SOCIAL_MUTED"


def record_social_muted(user_id, mute, days):
    """被禁言的若是灵魂(有本世账号),记一条「你被禁言 N 天(:理由)」;官员、已转世的:不记。dedupe 用禁言 id。"""
    from apps.soul_accounts.models import SoulAccount

    account = SoulAccount.objects.filter(user_id=user_id, retired_at__isnull=True).first()
    if account is None:
        return []
    reason = (mute.reason or "").strip()
    kind = "social_muted_reason" if reason else "social_muted"
    return _record(account, SOCIAL_MUTED_EVENT, None, kind, f"mute:{mute.pk}"[:120], _circle_landing(),
                   params=lambda locale: {"days": str(days), **({"reason": reason} if reason else {})})


#: 朋友圈里别人评论了我的帖子 / 回复了我的评论(第四十批 S-a,`apps/social/interactions.py::record_comment`)。
#: **不经事件总线**(总线上的 `SOCIAL_COMMENTED` 只带 id,给租户 webhook)。锁屏上是谁 + 评论的开头;
#: 点开落在那篇帖子并高亮这条评论。dedupe 用评论 id:一条评论对一个人只推一次。
SOCIAL_COMMENT_EVENT = "SOCIAL_COMMENTED"
COMMENT_EXCERPT = 80


def record_social_comment(user_id, kind, comment, actor_name):
    """`kind` 是 `comment` / `reply`。偏好关了「评论和回复」就不写(发送前 `_claim` 还会再核对一次)。"""
    from apps.soul_accounts.models import SoulAccount

    account = SoulAccount.objects.filter(user_id=user_id, retired_at__isnull=True).first()
    if account is None:
        return []
    excerpt = comment.content[:COMMENT_EXCERPT]
    return _record(account, SOCIAL_COMMENT_EVENT, "social_comments", kind, f"{kind}:{comment.pk}"[:120],
                   {"screen": "CirclePost", "post_id": str(comment.post_id), "comment_id": str(comment.pk)},
                   params=lambda locale: {"name": actor_name, "text": excerpt})


#: 官员替灵魂关闭了两步验证(apps/soul_accounts/mfa.py::reset_by_officer)。**不经事件总线**,也不进偏好:
#: 如果不是本人去找的官员,灵魂要能马上发现(Design 第十八批)。锁屏上带官员的显示名;没有设备的照记一行
#: 历史(NO_DEVICE),灵魂重新登录后在「通知记录」里看到。dedupe 用时间戳:同一账号可以被关多次。
MFA_RESET_EVENT = "SOUL_MFA_RESET"


def record_mfa_reset(account, officer_name):
    return _record(account, MFA_RESET_EVENT, None, "mfa_reset_by_officer",
                   f"mfa-reset:{account.pk}:{timezone.now().timestamp()}"[:120], {"screen": "Mfa"},
                   params=lambda locale: {"name": officer_name})


#: 「导出我的资料」好了(Design 第二十八批 S3)。**不经事件总线**(没有租户 webhook 该知道的事),也不进偏好:
#: 灵魂申请了就要被告知,否则 7 天一过就白等。锁屏上不带文件名与大小。dedupe 用导出 id,重放不重推。
EXPORT_READY_EVENT = "SOUL_EXPORT_READY"


def record_export_ready(account, export):
    return _record(account, EXPORT_READY_EVENT, None, "export_ready", f"export:{export.pk}"[:120],
                   {"screen": "DataExport"})


#: 转生名额的候场页开了(apps/reincarnation/seats.py::announce_opening)。**不经事件总线**:只是提醒,灵魂身上什么也没变。
#: dedupe 用申请 id + 月份:一个月只提醒一次,任务重跑不重推。
REBIRTH_GRAB_OPEN_EVENT = "REBIRTH_GRAB_OPEN"


def record_rebirth_grab_open(application, month):
    return _record(application.account, REBIRTH_GRAB_OPEN_EVENT, "rebirth", "rebirth_grab_open",
                   f"rebirth:{application.pk}:grab:{month:%Y-%m}", {"screen": "Applications"})


#: 一个 token 从这个账号转给了另一个账号(`_register`;2026-11-11 用户决定,审计 A2-04)。转移照旧 ——
#: 那是「同一部手机换人登录」的正常机制 —— 但旧账号要知道:若不是本人换的手机,就是有人拿到了它的 token。
#: 不进偏好;锁屏上不带对方是谁。这部手机已经不是它的了,所以推到它别的设备上,没有就只记一行历史。
PUSH_DEVICE_CLAIMED_EVENT = "SOUL_PUSH_DEVICE_CLAIMED"


def record_push_device_claimed(account, device):
    return _record(account, PUSH_DEVICE_CLAIMED_EVENT, None, "push_device_claimed",
                   f"push-claimed:{device.pk}:{timezone.now().timestamp()}"[:120], {})


def _record(account, event_type, category, kind, dedupe_key, data, params=None, wording=None):
    preference = PushPreference.objects.filter(account=account).first()
    if preference is not None and category and not getattr(preference, category):
        return []
    locale = preference.locale if preference else messages.DEFAULT_LOCALE
    # 受刑一族的推送按灵魂原属文明选词(第十二批 1.2:地府的「受刑计划有变动」),灵魂自己那一层再按这一站的
    # 去处类型(天界的「停留期已满」、炼狱的「蒙减免」,1.4):`sentence_wording`。
    if wording is None and kind.startswith("sentence_"):
        wording = (messages.PLAN_CIV_SHORT.get(account.soul.home_civilization), None)
    civ, place = wording or (None, None)
    title, body = messages.render(locale, kind, civ=civ, place=place, **(params(locale) if params else {}))
    title, body = title[:120], body[:300]  # 列宽(PushDelivery);警告理由最长 500
    data = {**data, "kind": kind}
    created_ids = []
    devices = list(signin_sessions.live_devices(
        PushDevice.objects.filter(account=account, is_active=True),
        user_field="account__user_id", lifetime=signin_sessions.soul_lifetime()))
    if not devices:
        # 没有可推的设备:仍记一行历史(通知记录读它),标 NO_DEVICE,不入队 —— 返回的 id 只含要发送的。
        PushDelivery.objects.get_or_create(
            dedupe_key=dedupe_key, device=None, account=account,
            defaults={"soul_id": account.soul_id, "event_type": event_type, "kind": kind, "title": title,
                      "body": body, "data": data, "status": PushStatus.NO_DEVICE},
        )
    for device in devices:
        delivery, created = PushDelivery.objects.get_or_create(
            dedupe_key=dedupe_key, device=device,
            defaults={"account": account, "soul_id": account.soul_id, "event_type": event_type, "kind": kind,
                      "title": title, "body": body, "data": data},
        )
        if created:
            created_ids.append(str(delivery.pk))
    return created_ids


def enqueue_on_commit(delivery_ids):
    """事务提交后入队(与 `handler.py` 同一个形状):回滚了,行不存在,也不入队。"""
    if not delivery_ids:
        return
    if transaction.get_connection().in_atomic_block:
        transaction.on_commit(lambda: enqueue(delivery_ids))
    else:
        enqueue(delivery_ids)


def enqueue(delivery_ids):
    """尽力入队。失败不丢:行停在 QUEUED,sweep 会捡。"""
    from apps.soul_push.tasks import send_push

    try:
        send_push.delay(list(delivery_ids))
    except Exception:  # noqa: BLE001
        logger.exception("soul_push: 入队 %s 条失败,留给 sweep", len(delivery_ids))


# ── 设备与偏好 ───────────────────────────────────────────────────────────


#: 一个账号同时有效的设备上限。超过时停用最久没露面的(一个人没有那么多部手机;
#: 多出来的是 token 轮换或重装留下的死登记)。
MAX_ACTIVE_DEVICES = 10


def register_device(account, token, platform, session=None):
    """登记或认领一个 token。已属于别的账号的 token **转给这个账号** —— 旧账号从此收不到它,
    但会收到一条「你的推送设备已被另一个账号登记」并留一条审计(`_tell_previous_owner`,审计 A2-04)。
    同一会话换了新 token(Expo 轮换)时,这个会话上旧的停用;账号的有效设备不超过 `MAX_ACTIVE_DEVICES`。"""
    device, created = _register(account, token, platform, session)
    stale = PushDevice.objects.filter(account=account, is_active=True).exclude(pk=device.pk)
    if session is not None:
        stale.filter(session=session).update(is_active=False, invalid_reason=DeviceInvalidReason.UNREGISTERED)
    keep = list(PushDevice.objects.filter(account=account, is_active=True).order_by("-last_seen_at")
                .values_list("pk", flat=True)[:MAX_ACTIVE_DEVICES])
    PushDevice.objects.filter(account=account, is_active=True).exclude(pk__in=keep).update(
        is_active=False, invalid_reason=DeviceInvalidReason.UNREGISTERED)
    return device, created


def _register(account, token, platform, session):
    now = timezone.now()
    with transaction.atomic():
        device = PushDevice.objects.select_for_update(of=("self",)).filter(token=token).first()
        if device is None:
            try:
                with transaction.atomic():
                    device = PushDevice.objects.create(account=account, soul=account.soul, token=token,
                                                       platform=platform, session=session, last_seen_at=now)
                return device, True
            except IntegrityError:  # 并发的同一 token 注册;退回认领路径
                device = PushDevice.objects.select_for_update(of=("self",)).get(token=token)
        previous_account, was_active = device.account_id, device.is_active
        device.account = account
        device.soul = account.soul
        device.platform = platform
        device.is_active = True
        if session is not None or previous_account != account.pk:  # 不带 sid 的登记不抹掉已记下的会话
            device.session = session
        device.invalid_reason = ""
        device.last_seen_at = now
        device.save()
        if previous_account != account.pk:
            _tell_previous_owner(previous_account, was_active, device, account)
    return device, False


def _tell_previous_owner(previous_account_id, was_active, device, account):
    """token 从另一个账号转过来(审计 A2-04):写一条审计;旧账号还在用这部设备(登记有效)且没停用(没转世)时,
    再给它一条站内通知。同一账号重复登记走不到这里。审计与通知都在转移的同一事务里,推送提交后才入队。"""
    from apps.audit.models import AuditAction
    from apps.soul_accounts.models import SoulAccount
    from apps.soul_accounts.services import audit

    previous = SoulAccount.objects.filter(pk=previous_account_id).first()  # no soul join: control's mirror of it lags the shard (soul_accounts.views.scoped_accounts)
    if previous is None:
        return
    audit(AuditAction.UPDATE, previous.soul, f"推送设备被另一个账号登记({previous.soul.soul_code} → {account.soul.soul_code})",
          actor=account.user, resource="soul_push_device", resource_id=device.pk,
          changes={"account": [str(previous.pk), str(account.pk)], "was_active": was_active})
    if was_active and previous.retired_at is None:
        enqueue_on_commit(record_push_device_claimed(previous, device))


def unregister_device(account, token):
    """只停用属于本账号的那一个;别人的 token 不动,也不回答它是否存在。"""
    PushDevice.objects.filter(account=account, token=token, is_active=True).update(
        is_active=False, invalid_reason=DeviceInvalidReason.UNREGISTERED)


def invalidate_account_devices(account, reason=DeviceInvalidReason.ACCOUNT_RETIRED):
    return PushDevice.objects.filter(account=account, is_active=True).update(is_active=False, invalid_reason=reason)


def preference_for(account):
    return PushPreference.objects.filter(account=account).first() or PushPreference(account=account, soul=account.soul)


# ── 发送 ─────────────────────────────────────────────────────────────────


class PushRetryError(Exception):
    def __init__(self, delivery_ids, countdown):
        super().__init__(f"retry {len(delivery_ids)} in {countdown}s")
        self.delivery_ids = delivery_ids
        self.countdown = countdown


def backoff_seconds(attempts):
    return min(BACKOFF_BASE_SECONDS * 2 ** attempts, BACKOFF_CAP_SECONDS)


#: 灵魂 App 的安卓通知渠道(`mobile/src/push.ts::ANDROID_CHANNEL_ID`,两处要相同)。不是 "default":安卓的渠道
#: 锁屏可见性只在建渠道时生效,RBAC A9 之前建的 "default" 在老手机上仍显示全文;新 id 在每台手机上都按 PRIVATE 新建。
#: iOS 忽略这一项。
ANDROID_CHANNEL_ID = "default-v2"


def _message(delivery):
    return {"to": delivery.device.token, "title": delivery.title, "body": delivery.body, "data": delivery.data,
            "sound": "default", "priority": "high", "channelId": ANDROID_CHANNEL_ID}


#: 本来就是发给刚被退出登录的那部手机的通知:记下之后同一笔业务停用了它的登记,发送时照发
#: (官员关闭两步验证:灵魂的每部手机随之退出,而这条就是告诉它「为什么被退出、是谁关的」)。
#: 设备转给了别的账号、账号已转世 —— 照旧不发。
SIGNED_OUT_NOTICE_KINDS = frozenset({"mfa_reset_by_officer"})


def _claim(delivery_ids):
    """把可发的行从 QUEUED 改成 SENDING 并返回它们。同一批 id 被两个 worker 拿到时,
    后一个在锁上等,醒来看到的已不是 QUEUED —— 不会两个都发。"""
    claimed, touched, preferences = [], [], {}
    with transaction.atomic():
        rows = (PushDelivery.objects.select_for_update(of=("self",))
                .select_related("device", "account").filter(pk__in=delivery_ids, status=PushStatus.QUEUED))
        for row in rows:
            if row.account_id not in preferences:
                preferences[row.account_id] = PushPreference.objects.filter(account_id=row.account_id).first()
            preference = preferences[row.account_id]
            category = KIND_CATEGORY.get(row.kind)
            if ((not row.device.is_active and row.kind not in SIGNED_OUT_NOTICE_KINDS)
                    or row.device.account_id != row.account_id
                    or row.account.retired_at is not None):
                # 事件记下之后设备被注销、转给了别的账号、或账号已转世停用:不推。
                row.status, row.error = PushStatus.CANCELLED, "设备已失效或已不属于该账号"
            elif _stale_approval(row):
                row.status, row.error = PushStatus.CANCELLED, "调拨已不在「已批准」状态(已撤销、或已执行)"
            elif preference is not None and category and not getattr(preference, category):
                # 记下之后灵魂关了这一类(补发时尤其可能:未启用期间记的行可能是一天前的)。
                row.status, row.error = PushStatus.CANCELLED, "灵魂已关闭这一类推送"
            elif not enabled():
                row.status, row.error = PushStatus.DISABLED, "推送未启用(SOUL_PUSH_ENABLED 未打开)"
            else:
                row.status = PushStatus.SENDING
                row.attempts += 1
                claimed.append(row)
            touched.append(row)
        _save(touched, ["status", "error", "attempts"])
    return claimed


def _stale_approval(row):
    """「即将暂居」只在调拨仍是 APPROVED 时发。已撤销:不该再说「即将」;已执行:「暂居开始」那条
    会自己到(补发时两条同时在队里,只发后一条)。调拨 id 取自 dedupe_key —— 不放进 `data`,
    那是给手机的,只带导航需要的东西。"""
    if row.kind != "residence_approved":
        return False
    from apps.dispatch.models import DispatchRecord, DispatchStatus

    dispatch_id = row.dedupe_key.split(":")[1]
    return not DispatchRecord._base_manager.filter(pk=dispatch_id, status=DispatchStatus.APPROVED).exists()


def _invalidate_device(device_id):
    PushDevice.objects.filter(pk=device_id, is_active=True).update(
        is_active=False, invalid_reason=DeviceInvalidReason.DEVICE_NOT_REGISTERED)


def _apply_ticket(row, ticket, now):
    ticket = ticket if isinstance(ticket, dict) else {}
    if ticket.get("status") == "ok" and ticket.get("id"):
        row.status, row.ticket_id, row.sent_at, row.error = PushStatus.SENT, str(ticket["id"])[:64], now, ""
        return
    details = ticket.get("details") or {}
    row.status = PushStatus.FAILED
    row.error = (details.get("error") or ticket.get("message") or "无效的 ticket")[:200]
    if details.get("error") == DEVICE_NOT_REGISTERED:
        _invalidate_device(row.device_id)


def _save(rows, fields):
    """bulk_update 不触发 auto_now,updated_at 手动写 —— sweep 靠它判断「卡住多久了」。"""
    now = timezone.now()
    for row in rows:
        row.updated_at = now
    PushDelivery.objects.bulk_update(rows, [*fields, "updated_at"])


def _save_claimed(rows, fields):
    """`_save` for rows this worker claimed: only those still its claim. The claim token is `attempts` (each claim
    adds one); a row stuck SENDING past STALE_SENDING is put back QUEUED by the sweep and claimed again, and this
    worker's late result must not overwrite the second claim's (another ticket, another error), nor be lost when no
    one has claimed it again yet (QUEUED, same attempts: the send happened, so it is SENT and not sent twice)."""
    if not rows:
        return
    with transaction.atomic():
        ours = set(PushDelivery.objects.select_for_update().filter(
            Q(*[Q(pk=row.pk, attempts=row.attempts) for row in rows], _connector=Q.OR),
            status__in=[PushStatus.SENDING, PushStatus.QUEUED]).values_list("pk", flat=True))
        _save([row for row in rows if row.pk in ours], fields)


def send_deliveries(delivery_ids, sender=None):
    """发送这些投递中仍 QUEUED 的。可重试的失败抛 `PushRetryError`(由任务转成 celery retry)。"""
    claimed = _claim(delivery_ids)
    if not claimed:
        return 0
    sender = sender or get_sender()
    fields = ["status", "ticket_id", "sent_at", "error"]
    for start in range(0, len(claimed), SEND_BATCH):
        chunk = claimed[start:start + SEND_BATCH]
        try:
            tickets = sender.send([_message(row) for row in chunk])
        except PushTransientError as exc:
            _defer(claimed[start:], str(exc))  # 抛 PushRetryError;全部用尽次数时不抛
            break  # 这一批与后面各批都已由 _defer 处置
        except Exception as exc:  # noqa: BLE001 — PushRequestError 及意外:记下,不让一批拖垮其余批
            for row in chunk:
                row.status, row.error = PushStatus.FAILED, f"{type(exc).__name__}: {exc}"[:200]
            _save_claimed(chunk, fields)
            continue
        now = timezone.now()
        for row, ticket in zip(chunk, tickets, strict=True):
            _apply_ticket(row, ticket, now)
        _save_claimed(chunk, fields)
    return len(claimed)


def _defer(rows, error):
    """429 / 5xx / 网络:剩下的行退回 QUEUED 等退避后重试;已用满次数的判失败。"""
    retry, attempts = [], 0
    for row in rows:
        if row.attempts >= MAX_ATTEMPTS:
            row.status, row.error = PushStatus.FAILED, f"放弃:已试 {row.attempts} 次,最后一次 {error}"[:200]
        else:
            row.status, row.error = PushStatus.QUEUED, error[:200]
            retry.append(row)
            attempts = max(attempts, row.attempts)
    countdown = backoff_seconds(attempts)
    for row in retry:
        # 记下退避到期时刻:celery 的 retry 丢了,sweep 也按这个时刻而不是提前重发。
        row.next_attempt_at = timezone.now() + timedelta(seconds=countdown)
    _save_claimed(rows, ["status", "error", "next_attempt_at"])
    if retry:
        raise PushRetryError([str(row.pk) for row in retry], countdown)


# ── sweep:兜底入队 + 回执 ────────────────────────────────────────────────


def requeue_stale(now=None, limit=500):
    now = now or timezone.now()
    PushDelivery.objects.filter(status=PushStatus.SENDING, updated_at__lt=now - STALE_SENDING).update(
        status=PushStatus.QUEUED, updated_at=now)
    due = Q(next_attempt_at__isnull=True, updated_at__lt=now - STALE_QUEUED) | Q(next_attempt_at__lt=now)
    ids = [str(pk) for pk in PushDelivery.objects.filter(due, status=PushStatus.QUEUED).order_by("created_at")
        .values_list("pk", flat=True)[:limit]]
    for start in range(0, len(ids), SEND_BATCH):
        enqueue(ids[start:start + SEND_BATCH])
    return len(ids)


#: 开启推送后补发多久以内因未启用而记为 DISABLED 的推送(2026-09-18 用户决定)。
BACKFILL_WINDOW = timedelta(hours=24)


def backfill_disabled(now=None, limit=500):
    """推送开着时:补发 24 小时内的 DISABLED,更早的标 EXPIRED(不删)。

    **由 sweep 触发,不做成一次性管理命令**:开关是环境变量,打开要重启进程,重启后第一个
    5 分钟的 sweep 自然就补了 —— 不需要运维记得再跑一条命令,忘了跑的后果是静默不补。
    推送一直开着时 DISABLED 行不会产生,这一步是空查询。

    幂等:补发的是**原来那一行**(同一 dedupe_key、同一设备),不新建;DISABLED → QUEUED 是带条件的
    UPDATE,两次 sweep 并发时只有一次改得到。之后走正常的 `_claim`,设备有效 / 归属 / 账号未停用 /
    偏好仍开都在那里再核对一次。文案用行上记下的 title / body,不重新渲染。

    时间按 `created_at`(事件发生、行被记下的时刻),不按开关打开的时刻:锁屏上出现一条两天前的
    「审判有了结论」,比不出现更让人困惑。
    """
    if not enabled():
        return 0
    now = now or timezone.now()
    cutoff = now - BACKFILL_WINDOW
    PushDelivery.objects.filter(status=PushStatus.DISABLED, created_at__lt=cutoff).update(
        status=PushStatus.EXPIRED, error="未启用期间记录,超过 24 小时不补发", updated_at=now)
    ids = [str(pk) for pk in PushDelivery.objects.filter(status=PushStatus.DISABLED, created_at__gte=cutoff)
           .order_by("created_at").values_list("pk", flat=True)[:limit]]
    if not ids:
        return 0
    revived = PushDelivery.objects.filter(pk__in=ids, status=PushStatus.DISABLED).update(
        status=PushStatus.QUEUED, error="", updated_at=now)
    for start in range(0, len(ids), SEND_BATCH):
        enqueue(ids[start:start + SEND_BATCH])  # _claim 只认 QUEUED:没被本次改到的 id 什么也不会发生
    return revived


def check_receipts(now=None, sender=None, limit=RECEIPT_BATCH, budget=RECEIPT_BUDGET):
    """SENT 满 15 分钟的查回执,一页 `limit` 条,查到没有为止或用完 `budget` 秒。没配置推送时不查
    (不存在 SENT 行以外的理由,也没有可问的对象)。

    只查一页时每 5 分钟一千条,一天至多 28.8 万,而回执只留 24 小时;还没出回执的行排在最前,也会一直占着那一页。
    所以按 (sent_at, pk) 往后翻,不从头再取。"""
    if not enabled():
        return 0
    now, sender, stop = now or timezone.now(), sender or get_sender(), time.monotonic() + budget
    waiting = page = PushDelivery.objects.filter(
        status=PushStatus.SENT, receipt_checked_at__isnull=True, sent_at__lt=now - RECEIPT_DELAY,
    ).exclude(ticket_id="").order_by("sent_at", "pk")
    asked = 0
    while time.monotonic() < stop:
        rows = list(page[:limit])
        if not rows:
            break
        try:
            receipts = sender.receipts([row.ticket_id for row in rows])
        except (PushTransientError, PushRequestError) as exc:
            logger.warning("soul_push: 取回执失败 %s,下个周期再试", exc)
            break
        _apply_receipts(rows, receipts, now)
        asked += len(rows)
        last = rows[-1]
        page = waiting.filter(Q(sent_at__gt=last.sent_at) | Q(sent_at=last.sent_at, pk__gt=last.pk))
    return asked


def _apply_receipts(rows, receipts, now):
    for row in rows:
        receipt = receipts.get(row.ticket_id)
        if receipt is None:
            if row.sent_at < now - RECEIPT_EXPIRY:
                row.receipt_checked_at, row.error = now, "回执已过期(24 小时内未取到)"
            continue
        row.receipt_checked_at = now
        if receipt.get("status") == "ok":
            row.status = PushStatus.DELIVERED
            continue
        details = receipt.get("details") or {}
        row.status = PushStatus.FAILED
        row.error = (details.get("error") or receipt.get("message") or "回执报错")[:200]
        if details.get("error") == DEVICE_NOT_REGISTERED:
            _invalidate_device(row.device_id)
    _save(rows, ["status", "error", "receipt_checked_at"])
