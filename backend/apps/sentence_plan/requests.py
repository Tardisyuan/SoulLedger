"""受刑计划的改动:加减项请求、原审判官的决定、撤回、重开审判、撤销计划(设计稿 §4、§3.1,阶段 3)。

三种未结案情况(图 2)全部落成 `SentencePlanRequest`,全部由原审判官(原属租户的判官)批准:
* 情况 1:灵魂就在 X —— X 开 AMENDMENT 审判,结案时带 `plan_changes`,系统据此生成请求。
* 情况 2.1 / 2.2:灵魂不在 X —— X 的判官直接提请求(AMEND 或 REOPEN)。

锁序同 `services.py`:灵魂 → 计划 → 节点 / 请求。每一种拒绝都是 `PlanChangeRefusedError`(带 code 与 HTTP 状态),
在任何写入之前抛出,视图原样转成 4xx。
"""
from django.db import IntegrityError, transaction
from django.utils import timezone

from apps.audit.models import AuditAction
from apps.audit.signals import write_audit_row
from apps.core.bare_ids import primary_alias
from apps.core.problems import Refusal
from apps.core.recycle_bin import system_void
from apps.core.tenant import RESIDENCE_WRITE_REOPEN, reaches_hall, residence_writable
from apps.dispatch import transfer
from apps.dispatch.models import DispatchRecord, DispatchStatus, ParticipantRole
from apps.disposition.default_terms import MAX_TERM_YEARS, default_term_years, is_long_term
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.events.models import EventType
from apps.events.services import EventService
from apps.judgment.confessions import refuse_passed_if_untruthful
from apps.judgment.models import (
    OPEN_Q,
    Judgment,
    JudgmentKind,
    acquitted_to_rebirth,
    hears_again,
    refuse_passed_if_five_heinous,
)
from apps.judgment.weighing import _claim_for
from apps.perm.checker import check_permission
from apps.realms.models import realm_by_code
from apps.realms.path import SoulPathService
from apps.sentence_plan.models import (
    IN_PROGRESS_PLAN_STATUSES,
    OCCUPYING_NODE_STATUSES,
    SentenceNode,
    SentenceNodeStatus,
    SentencePlan,
    SentencePlanRequest,
    SentencePlanStatus,
    SentenceRequestKind,
    SentenceRequestStatus,
)
from apps.sentence_plan.services import (
    SentencePlanService,
    _lock_nodes,
    _route_home_realm,
    _save,
    _tenant_id,
    hall_params,
    last_refusal,
    lock_plan,
    notify_judges,
    pardon_term,
    record_event,
    rows_elsewhere,
    soul_params,
    stop_dispositions,
)
from apps.souls.models import Civilization, Soul, SoulState
from apps.tenants import shard_saga
from apps.tenants.models import Tenant

LIVE_NODE_STATUSES = tuple(s for s in SentenceNodeStatus if s not in (SentenceNodeStatus.REMOVED,
                                                                         SentenceNodeStatus.CANCELLED))


class PlanChangeRefusedError(Refusal):
    pass


# ── 改动内容的校验 ───────────────────────────────────────────────────────


def normalize_changes(plan, from_tenant_code, changes, kind):
    """`changes` → `{"add": [...], "remove": [...]}`,或 `PlanChangeRefusedError`。

    * N2=(a):请求方只能给**自己文明**加节点(`tenant_code` 省略即自己;写了别的 → 400 `foreign_node`)。
    * `realm_code` 必须是请求方文明的 realm(与联审参与方同一立场,§2.1);`is_eternal` / `memory_reset`
      由服务端抄 realm。
    * 只有 PENDING 节点能被减项(§3.2);已开始的刑要 ABORTED 或撤销整份计划。
    * 减项与加项对称:只能减**自己殿**的节点(别殿的 → 400 `foreign_node`,审计 2026-11-11 A1-05)。
    * REOPEN 不带改动(重开审判的结论才改计划,N1=(a))。
    """
    changes = changes or {}
    if not isinstance(changes, dict) or set(changes) - {"add", "remove"}:
        raise PlanChangeRefusedError("changes takes only `add` and `remove`", "invalid_changes")
    add, remove = changes.get("add") or [], changes.get("remove") or []
    if not isinstance(add, list) or not isinstance(remove, list):
        raise PlanChangeRefusedError("`add` and `remove` are lists", "invalid_changes")
    if kind == SentenceRequestKind.REOPEN:
        if add or remove:
            raise PlanChangeRefusedError("A REOPEN request carries no changes; the reopened judgment decides",
                                    "invalid_changes")
        return {"add": [], "remove": []}
    if not add and not remove:
        raise PlanChangeRefusedError("An AMEND request must add or remove at least one node", "empty_changes")

    from_tenant = Tenant.objects.filter(code=from_tenant_code).first()
    civilization = from_tenant.known_civilization if from_tenant else None
    added = []
    for item in add:
        if not isinstance(item, dict):
            raise PlanChangeRefusedError("Each added node is an object", "invalid_changes")
        tenant_code = item.get("tenant_code") or from_tenant_code
        if tenant_code != from_tenant_code:
            raise PlanChangeRefusedError(
                f"{from_tenant_code} may add nodes only in its own civilization, not {tenant_code}; "
                "a node elsewhere is added by the home judge through a cross-tenant judgment",
                "foreign_node",
            )
        realm = realm_by_code(item.get("realm_code"), tenant_code=from_tenant_code)
        if realm is None or civilization is None or realm.civilization != civilization:
            raise PlanChangeRefusedError(f"Realm {item.get('realm_code')!r} is not a realm of {from_tenant_code}",
                                    "foreign_realm")
        years = item.get("sentence_years")
        if years is not None and (not isinstance(years, int) or isinstance(years, bool)
                                  or not 1 <= years <= MAX_TERM_YEARS):
            raise PlanChangeRefusedError(f"sentence_years is an integer from 1 to {MAX_TERM_YEARS}, or null",
                                         "invalid_changes")
        if is_long_term(years, realm.realm_code) and not str(item.get("reason") or "").strip():
            raise PlanChangeRefusedError("A term over ten times this realm's default needs a written reason",
                                         "long_term_reason_required")
        added.append({
            "tenant_code": from_tenant_code, "realm_code": realm.realm_code, "sentence_years": years,
            "is_eternal": realm.is_eternal, "memory_reset": realm.memory_reset_mechanism or "NONE",
            "reason": str(item.get("reason") or ""),
        })
    removed = [str(pk) for pk in remove]
    nodes = {str(n.pk): n for n in SentenceNode.all_objects.filter(plan_id=plan.pk, is_deleted=False)}
    for pk in removed:
        node = nodes.get(pk)
        if node is None:
            raise PlanChangeRefusedError(f"No node {pk} in this plan", "unknown_node")
        if node.status != SentenceNodeStatus.PENDING:
            raise PlanChangeRefusedError(
                f"Node {node.order} is {node.status}; only a PENDING node can be removed",
                "node_not_pending", node_status=node.status,
            )
        # Symmetric with `add` (audit 2026-11-11 A1-05): a hall removes only its own stops. Another hall's stop —
        # the home hall's included — is taken off by the home judge, not asked away by a third party.
        if node.tenant_code != from_tenant_code:
            raise PlanChangeRefusedError(
                f"{from_tenant_code} may remove only its own nodes; node {node.order} is {node.tenant_code}'s",
                "foreign_node",
            )
    return {"add": added, "remove": removed}


def _assert_eternal_last(nodes):
    """Q5 在改动之后再问一遍:永久刑期的节点后面不能还有未执行的节点。"""
    live = [n for n in nodes if n.status in (SentenceNodeStatus.PENDING, SentenceNodeStatus.DISPATCHING,
                                             SentenceNodeStatus.ACTIVE, SentenceNodeStatus.WAITING)]
    for n in live:
        if n.is_eternal and any(m.order > n.order for m in live if m.status == SentenceNodeStatus.PENDING):
            raise PlanChangeRefusedError(f"An eternal sentence must be the last node; node {n.order} is eternal",
                                    "eternal_not_last", status=409)


# ── 提出 ─────────────────────────────────────────────────────────────────


def _assert_open_for(plan, kind):
    if plan.status not in IN_PROGRESS_PLAN_STATUSES:
        raise PlanChangeRefusedError(f"This plan is {plan.status}", "plan_closed", status=409)
    # HELD 拒绝 AMEND(§4.2);REOPEN 也拒:状态机(§3.1)里 RETRIAL 只从 ACTIVE 进。
    if plan.status == SentencePlanStatus.HELD:
        raise PlanChangeRefusedError("The plan is held on an eternal node; end that node first", "plan_held", status=409)
    if kind == SentenceRequestKind.REOPEN and plan.status == SentencePlanStatus.RETRIAL:
        raise PlanChangeRefusedError("A reopened judgment is already under way", "plan_in_retrial", status=409)
    if SentencePlanRequest.all_objects.filter(plan_id=plan.pk, is_deleted=False,
                                              status=SentenceRequestStatus.PENDING).exists():
        raise PlanChangeRefusedError("This plan already has a request awaiting the original judge",
                                "request_pending", status=409)


def _create_request(plan, soul, *, from_tenant_code, kind, changes, reason, user, judgment_id=None):
    try:
        with transaction.atomic():
            req = SentencePlanRequest.objects.create(
                plan=plan, from_tenant_code=from_tenant_code, kind=kind, changes=changes, reason=reason,
                requested_by_judgment_id=judgment_id, create_user=user if getattr(user, "pk", None) else None,
            )
    except IntegrityError:
        # `unique_pending_sentence_request`:并发的第二条。
        raise PlanChangeRefusedError("This plan already has a request awaiting the original judge",
                                "request_pending", status=409) from None
    record_event(soul, EventType.SENTENCE_REQUEST_CREATED, {
        "sentence_plan_id": str(plan.pk), "request_id": str(req.pk), "kind": kind, "from_tenant": from_tenant_code,
    }, tenant_id=plan.tenant_id)
    notify_judges({plan.tenant_id}, "sentence_request_pending", {**soul_params(soul), **hall_params([from_tenant_code])},
                  plan.pk)
    return req


def file_request(plan, tenant, *, kind, changes, reason, user):
    """情况 2.1 / 2.2:X 的判官直接提请求。灵魂此刻就在 X → 400(情况 1 要开审判,§4.2)。"""
    # X is another hall than the plan's (often another civilization's): the plan, its requests and the soul at
    # home are the home hall's rows, on its master -- not X's (`shard_saga.atomic_on_master`).
    with shard_saga.atomic_on_master(plan.tenant):
        soul = Soul.lock(plan.soul_id)
        plan = lock_plan(plan.pk)
        if kind not in SentenceRequestKind.values:
            raise PlanChangeRefusedError(f"Unknown kind {kind!r}", "invalid_kind")
        if soul.tenant_id == tenant.pk:
            raise PlanChangeRefusedError(
                "The soul is here; open an amendment judgment instead of filing a request", "soul_is_here",
            )
        _assert_open_for(plan, kind)
        normalized = normalize_changes(plan, tenant.code, changes, kind)
        if kind == SentenceRequestKind.REOPEN and not (reason or "").strip():
            raise PlanChangeRefusedError("A REOPEN request needs a reason", "reason_required")
        req = _create_request(plan, soul, from_tenant_code=tenant.code, kind=kind, changes=normalized,
                              reason=reason or "", user=user)
        SentencePlanService.advance(soul)
    return req


def request_from_amendment(judgment, plan_changes, reason):
    """情况 1:AMENDMENT 审判结案 → 一条 AMEND 请求(Q2)。没有改动 = 本地审判没改什么,不生成请求。
    调用方(`JudgmentConclusionService.conclude_judgment`)持有事务;拒绝时整个结案回滚。

    计划在另一个库(暂居地结案,两边都切写):在这里只读计划、照样检查,请求由计划所在的殿在提交后写
    (`transfer.file_amendment_request`),返回 None。"""
    soul = Soul.lock(judgment.soul_id)
    elsewhere = transfer.plan_elsewhere(judgment.amends_plan_id)
    plan = elsewhere or lock_plan(judgment.amends_plan_id)
    if not plan_changes:
        return None
    _assert_open_for(plan, SentenceRequestKind.AMEND)
    normalized = normalize_changes(plan, judgment.tenant.code, plan_changes, SentenceRequestKind.AMEND)
    if elsewhere is not None:
        return transfer.file_amendment_request(judgment, plan, normalized, reason)
    return _create_request(plan, soul, from_tenant_code=judgment.tenant.code, kind=SentenceRequestKind.AMEND,
                           changes=normalized, reason=reason, user=None, judgment_id=judgment.pk)


def file_amend_request_from(plan, soul, payload):
    """The plan's hall files the AMEND request a conclusion in another civilization's hall asked for
    (`dispatch.transfer._amendment_request`, after that commit). The caller holds the soul's and the plan's locks
    (soul → plan); the plan is checked again here. `PlanChangeRefusedError` when it will not take it now."""
    _assert_open_for(plan, SentenceRequestKind.AMEND)
    return _create_request(plan, soul, from_tenant_code=payload["from_tenant_code"], kind=SentenceRequestKind.AMEND,
                           changes=payload["changes"], reason=payload["reason"], user=None,
                           judgment_id=payload["judgment_id"])


# ── 决定 / 撤回 ──────────────────────────────────────────────────────────


def _locked_pending_request(plan, request_id):
    import uuid

    try:
        uuid.UUID(str(request_id))
    except ValueError:
        # The route takes any `[^/.]+`; a non-UUID reached the UUIDField lookup and raised a Django
        # ValidationError, which DRF does not handle — a 500 for what is simply no such request.
        raise PlanChangeRefusedError("No such request on this plan", "not_found", status=404) from None
    req = (
        SentencePlanRequest.all_objects.select_for_update(of=("self",))
        .filter(pk=request_id, plan_id=plan.pk, is_deleted=False).first()
    )
    if req is None:
        raise PlanChangeRefusedError("No such request on this plan", "not_found", status=404)
    if req.status != SentenceRequestStatus.PENDING:
        raise PlanChangeRefusedError(f"This request is {req.status}", "request_closed", status=409)
    return req


def awaited_judge(plan, req):
    """The original judge (`Judgment.concluded_by`) when it is them this request waits for: on duty in the home hall,
    still holding `judgment.execute` (a role change can take it away), and not the one who filed it.
    None: the home hall's holders of `judgment.assign` decide it. `awaiting_judge` is the same rule as a query."""
    origin = Judgment.all_objects.filter(pk=plan.origin_judgment_id).select_related("concluded_by").first()
    judge = origin.concluded_by if origin is not None else None
    if judge is None or not judge.is_active or judge.tenant_id != plan.tenant_id or judge.pk == req.create_user_id:
        return None
    return judge if check_permission(judge, "judgment.execute") else None


def awaiting_judge(judge, tenant_id):
    """The pending requests of this hall's plans that wait for `judge` (`awaited_judge` is them)."""
    if not judge.is_active or judge.tenant_id != tenant_id or not check_permission(judge, "judgment.execute"):
        return SentencePlanRequest.objects.none()
    concluded = Judgment.objects.filter(tenant_id=tenant_id, concluded_by=judge).values("pk")
    return SentencePlanRequest.objects.filter(
        status=SentenceRequestStatus.PENDING, plan__tenant_id=tenant_id, plan__origin_judgment_id__in=concluded,
    ).exclude(create_user_id=judge.pk)


def _assert_may_decide(plan, req, user):
    """REOPEN 与 AMEND 都由原审判官本人批(用户 2026-10-29 第 20 条;AMEND 自 2026-12-30:此前原属殿任一判官能自己
    提加项、自己批):原审的结案人(`Judgment.concluded_by`)。他不在职(停用、调离原属殿)、换了角色不再有审判权、没有记录(流程代结)或
    就是提出请求的人时,原属殿持 `judgment.assign` 的人批。提出的人永远不能批自己的。批准 REOPEN 是租户隔离唯一
    一条写例外(`RESIDENCE_WRITE_REOPEN`)的入口,所以不能是「原属殿任一判官」。"""
    if req.create_user_id is not None and req.create_user_id == getattr(user, "pk", None):
        raise PlanChangeRefusedError("Whoever filed a request does not decide it", "own_request", status=403)
    judge = awaited_judge(plan, req)
    if judge is not None and judge.pk == getattr(user, "pk", None):
        return
    if judge is None and check_permission(user, "judgment.assign"):
        return
    raise PlanChangeRefusedError(
        "Only the original judge decides this request (or, when they are no longer on duty, no longer judge or filed it, an officer of "
        "the home hall who may reassign cases)", "not_original_judge", status=403,
        original_judge=judge.pk if judge is not None else None,
    )


def decide(plan, request_id, *, accept, reason, user):
    """原审判官决定。ACCEPT 应用改动(REOPEN 则立即在原属地开重开审判,Q7);REJECT 只记,要写理由(400 `reason_required`)。
    然后推进。"""
    with transaction.atomic():
        soul = Soul.lock(plan.soul_id)
        plan = lock_plan(plan.pk)
        req = _locked_pending_request(plan, request_id)
        _assert_may_decide(plan, req, user)
        if not accept and not (reason or "").strip():
            raise PlanChangeRefusedError("Rejecting a request needs a reason", "reason_required")
        if accept:
            if plan.status not in IN_PROGRESS_PLAN_STATUSES:
                raise PlanChangeRefusedError(f"This plan is {plan.status}", "plan_closed", status=409)
            if plan.status == SentencePlanStatus.HELD:
                raise PlanChangeRefusedError("The plan is held on an eternal node; end that node first",
                                        "plan_held", status=409)
            if req.kind == SentenceRequestKind.REOPEN:
                _open_reopen_judgment(soul, plan)
            else:
                _apply(soul, plan, req)
        req.status = SentenceRequestStatus.ACCEPTED if accept else SentenceRequestStatus.REJECTED
        req.decision_reason = reason or ""
        req.decided_by = user if getattr(user, "pk", None) else None
        req.decided_at = timezone.now()
        _save(req, "status", "decision_reason", "decided_by", "decided_at")
        record_event(soul, EventType.SENTENCE_REQUEST_DECIDED, {
            "sentence_plan_id": str(plan.pk), "request_id": str(req.pk), "kind": req.kind, "status": req.status,
        }, tenant_id=plan.tenant_id)
        notify_judges({_tenant_id(req.from_tenant_code)}, "sentence_request_decided", soul_params(soul), plan.pk)
        SentencePlanService.advance(soul)
    return req


def can_decide(user, req) -> bool:
    """Whether `user` may decide this pending request: reaches the home hall, judges, and passes the rule `decide` applies.
    The page shows its buttons by this."""
    plan = req.plan
    if (req.status != SentenceRequestStatus.PENDING
            or not (user.tenant_id == plan.tenant_id or reaches_hall(user, plan.tenant_id))
            or not check_permission(user, "judgment.execute")):
        return False
    try:
        _assert_may_decide(plan, req, user)
    except PlanChangeRefusedError:
        return False
    return True


def withdraw(plan, request_id, *, tenant, exempt, user):
    """请求方撤回(§4.2)。只有提出方租户(或 ADMIN)。

    `exempt`:True = SYSTEM_ADMIN;一组殿 code = 文明管理员,提出方是其中一殿时可撤;False = 按 `tenant` 判。"""
    # X is another hall than the plan's (often another civilization's): the plan, its requests and the soul at
    # home are the home hall's rows, on its master -- not X's (`shard_saga.atomic_on_master`).
    with shard_saga.atomic_on_master(plan.tenant):
        soul = Soul.lock(plan.soul_id)
        plan = lock_plan(plan.pk)
        req = _locked_pending_request(plan, request_id)
        allowed = exempt is True or (bool(exempt) and req.from_tenant_code in exempt) or (
            tenant is not None and tenant.code == req.from_tenant_code)
        if not allowed:
            raise PlanChangeRefusedError("Only the tenant that filed the request may withdraw it", "not_requester",
                                    status=403)
        req.status = SentenceRequestStatus.WITHDRAWN
        req.decided_at = timezone.now()
        _save(req, "status", "decided_at")
        SentencePlanService.advance(soul)
    return req


def _apply(soul, plan, req):
    """ACCEPT 一条 AMEND:减项 → REMOVED;加项 → 情况 1 插在当前节点之后、2.x 追加到队尾(§4.1)。"""
    nodes = _lock_nodes(plan)
    by_id = {str(n.pk): n for n in nodes}
    for pk in req.changes.get("remove", []):
        node = by_id.get(pk)
        if node is None or node.status != SentenceNodeStatus.PENDING:
            raise PlanChangeRefusedError(
                f"Node {getattr(node, 'order', pk)} is no longer PENDING", "node_not_pending", status=409,
                node_status=getattr(node, "status", None),
            )
        node.move(SentenceNodeStatus.REMOVED)
        node.removed_by_request_id = req.pk
        _save(node, "status", "removed_by_request_id")
    live = [n for n in nodes if n.status in LIVE_NODE_STATUSES]
    added = req.changes.get("add", [])
    added_nodes = []
    if added:
        if req.requested_by_judgment_id is not None:
            current = [n for n in live if n.status in OCCUPYING_NODE_STATUSES]
            started = [n for n in live if n.status != SentenceNodeStatus.PENDING]
            anchor = (current or started or live)[-1].order
        else:
            anchor = max(n.order for n in live)
        shift = len(added)
        # 从后往前挪:`unique_live_sentence_node_order` 在每一行更新时就检查。
        for node in sorted((n for n in live if n.order > anchor), key=lambda n: -n.order):
            node.order += shift
            _save(node, "order")
        for i, item in enumerate(added, start=1):
            added_nodes.append(SentenceNode.objects.create(
                plan=plan, order=anchor + i, tenant_code=item["tenant_code"],
                is_home=item["tenant_code"] == plan.tenant.code,  # else the hall "dispatches" the soul to itself
                status=SentenceNodeStatus.PENDING, realm_code=item["realm_code"],
                sentence_years=item["sentence_years"], is_eternal=item["is_eternal"],
                memory_reset=item["memory_reset"], added_by_request_id=req.pk,
                added_by_judgment_id=req.requested_by_judgment_id, reason=item["reason"],
            ))
        live.extend(added_nodes)
    _assert_eternal_last(live)
    touched = {item["tenant_code"] for item in added} | {by_id[pk].tenant_code for pk in req.changes.get("remove", [])}
    plan_amended(soul, plan, touched, request_id=req.pk, added=added_nodes)


def append_cross_stops(cross):
    """审批流程并入的跨域审判以 PASS 结束(第四十三批):参与方的站追加到灵魂受刑计划的队尾 —— 与 `_apply` 的
    2.x 追加同一条路(排在现有各站之后,永久刑期必须最后,事件 / 审计 / 通知走 `plan_amended`)。

    只在原审判**已经结案**时追加:还没结案的是存量那种先结联审、后结原审判的,参与方的站在原审判结案时
    由 `SentencePlanService.create_from_conclusion` 抄。同一场联审已经抄过 / 追加过(有本审判加的外站)就什么都不做。
    计划已经结束(刑满、撤销)或没有建计划的:记 warning、不追加。原审要等审批流程走完才执行(2026-10-29),
    并入流程的联审在流程结束时结束,计划不会先于它刑满 —— 所以此前「刑满后重开计划」那条路(2026-10-18)已删
    (用户 2026-10-29)。
    """
    import logging


    if cross.judgment_id is None:
        return []
    judgment = Judgment.all_objects.filter(pk=cross.judgment_id).first()
    if judgment is None or not judgment.is_final:
        return []
    found = SentencePlan.all_objects.filter(
        origin_judgment_id=judgment.pk, is_deleted=False, status__in=IN_PROGRESS_PLAN_STATUSES,
    ).select_related("soul").first()
    if found is None:
        logging.getLogger(__name__).warning(
            "sentence_plan: cross judgment %s concluded PASS but judgment %s has no plan in progress; no stops added",
            cross.pk, judgment.pk)
        return []
    soul = Soul.lock(found.soul_id)
    plan = lock_plan(found.pk)
    nodes = _lock_nodes(plan)
    if any(n.added_by_judgment_id == judgment.pk and not n.is_home for n in nodes):
        return []
    seats = list(cross.participants.filter(is_deleted=False).exclude(role=ParticipantRole.ADVISOR)
                 .select_related("participant_tenant").order_by("node_order"))
    if not seats:
        return []
    live = [n for n in nodes if n.status in LIVE_NODE_STATUSES]
    # 判无罪的计划一个站都没有(F-DISP-02,2026-11-12):此前 `max()` 对空列表抛 ValueError,被包成
    # CrossConclusionRefusedError,流程终审永远批不过。锚点取 1:外地站从 2 起(1 号只能是原属站,
    # `first_sentence_node_is_home`),与 `create_from_conclusion` 抄席位的序号一致。
    anchor = max((n.order for n in nodes), default=1) if not live else max(n.order for n in live)
    added = [
        SentenceNode.objects.create(
            plan=plan, order=anchor + i, tenant_code=seat.participant_tenant.code, is_home=False,
            status=SentenceNodeStatus.PENDING, realm_code=seat.sentence_realm_code,
            sentence_years=seat.sentence_years, is_eternal=seat.sentence_is_eternal,
            memory_reset=seat.sentence_memory_reset or "NONE", added_by_judgment_id=judgment.pk,
            reason=seat.sentence_notes,
        )
        for i, seat in enumerate(seats, start=1)
    ]
    _assert_eternal_last(live + added)
    plan_amended(soul, plan, {n.tenant_code for n in added}, judgment_id=judgment.pk, added=added)
    return added


def plan_amended(soul, plan, touched_codes, *, request_id=None, judgment_id=None, added=()):
    """节点集合变了:事件、审计、通知(被加 / 被删节点所在文明的判官 + 原属判官)、推送。

    `added_node_ids`:新加的站 —— 推送落地时 App 在这几站上标「新」(画布 1d)。减项的站灵魂看不见,不列。"""
    record_event(soul, EventType.SENTENCE_PLAN_AMENDED, {
        "sentence_plan_id": str(plan.pk), "request_id": str(request_id) if request_id else None,
        "judgment_id": str(judgment_id) if judgment_id else None,
        "added_node_ids": [str(n.pk) for n in added],
    })
    write_audit_row(
        tenant_id=plan.tenant_id, action=AuditAction.UPDATE, resource="sentence_plan", resource_id=str(plan.pk),
        changes={"request": str(request_id) if request_id else None,
                 "judgment": str(judgment_id) if judgment_id else None,
                 "nodes": [[n.order, n.tenant_code, n.status] for n in plan.nodes.order_by("order")]},
        description=f"受刑计划变更:{soul.name}"[:500],
        request=None,
    )
    tenant_ids = {_tenant_id(code) for code in touched_codes} | {plan.tenant_id}
    notify_judges({t for t in tenant_ids if t}, "sentence_plan_amended",
                  {**soul_params(soul), **hall_params(touched_codes)}, plan.pk)


# ── 重开审判(Q7、N1=(a))────────────────────────────────────────────────


def _open_reopen_judgment(soul, plan):
    """批准 REOPEN:原属地**立刻**开一件重开审判,即使灵魂在外地;计划进 RETRIAL。

    「一个灵魂同时只能有一个未结案审判」不改(Q7 澄清):已有未结案的(情况 1 的加减项审判还没结)
    → 409 `open_judgment`,请求留在 PENDING,原审判官等它结案后再批(§4.3 表第一行)。
    租户隔离的唯一一条写例外(`apps.core.tenant.residence_writable`)。返回新开的那件案子。
    """
    from apps.judgment.models import open_judgments  # lazy: tests patch it at its source
    from apps.judgment.services import (  # cycle: apps.judgment.services leads back here
        JudgmentService,
        OpenCaseRefusedError,
    )

    # Asked first so an open case answers 409 even where `not_home` would also apply (unchanged order);
    # `open_case` asks it again under the soul lock and owns the rule.
    open_ids = list(open_judgments(soul).values_list("pk", flat=True))
    if open_ids:
        _refuse_open_case(open_ids)
    home = plan.tenant
    if soul.is_residing and not residence_writable(soul, home, RESIDENCE_WRITE_REOPEN):
        raise PlanChangeRefusedError("Only the home tenant opens a reopened judgment", "not_home", status=403)
    try:
        case = JudgmentService.open_case(
            soul, tenant=home, civilization=home.known_civilization or soul.civilization,
            court="重开审判", kind=JudgmentKind.REOPEN, amends_plan_id=plan.pk, notes="",
        )
    except OpenCaseRefusedError as exc:
        if exc.code != "open_case":
            # e.g. `cannot_enter_judgment` on a LOST soul (review 2026-11-01 #10): a refusal, not a 500.
            raise PlanChangeRefusedError(str(exc), exc.code, status=409) from None
        _refuse_open_case(exc.open_ids)
    plan.status = SentencePlanStatus.RETRIAL
    _save(plan, "status")
    return case


def reopen_settled(soul, *, by=None):
    """更正结案之后的下一步(用户 2027-01-01,`Soul.correct_settlement`,同一事务、灵魂行已锁):这一世的受刑计划重新打开、
    进 RETRIAL,并开一件重开审判;操作人能审案就直接归他,否则留在队列里。没有计划的(早于受刑计划的结案)补一份空的。
    重开案结案时照常加一个新的原属节点(`conclude_reopened`);撤案则计划照旧收尾,灵魂回到结案。
    认不出文明的殿没有可开的案子,返回 None。"""
    home = soul.home_tenant or soul.tenant
    if home is None or home.known_civilization is None:
        return None
    plan = SentencePlan.all_objects.filter(soul_id=soul.pk, cycle=soul.life_index, is_deleted=False).order_by(
        "-create_time").first()
    if plan is None:
        plan = SentencePlan.objects.create(soul=soul, tenant=home, cycle=soul.life_index, origin_judgment_id=(
            Judgment.all_objects.filter(soul_id=soul.pk, cycle=soul.life_index, kind=JudgmentKind.ORIGINAL,
                                        is_final=True, is_deleted=False)
            .order_by("-concluded_at").values_list("pk", flat=True).first()))
    elif plan.status not in IN_PROGRESS_PLAN_STATUSES:
        plan.status, plan.completed_at, plan.cancel_reason = SentencePlanStatus.ACTIVE, None, ""
        _save(plan, "status", "completed_at", "cancel_reason")
    case = _open_reopen_judgment(soul, plan)
    if by is not None and check_permission(by, "judgment.execute"):
        _claim_for(case, by)
    EventService.log(soul, "JUDGMENT_INITIATED", {
        "judgment_id": str(case.pk), "sentence_plan_id": str(plan.pk), "reason": "SETTLEMENT_CORRECTED"})
    return case


def _refuse_open_case(open_ids):
    raise PlanChangeRefusedError("The soul has an open judgment; decide once it is concluded or withdrawn",
                                 "open_judgment", status=409, open_judgment_ids=[str(pk) for pk in open_ids])


def _refuse_undecided(soul, verdict):
    """「再审一次」的裁决(`hears_again`:RETRY,及地府、埃及的 PURGATORY)不是一个去处。原审判结案时它们重开一案
    (`JudgmentConclusionService`,用户 2026-10-29 四文明统一);重开审判与申诉改判本身就是再审,没有「再开一案」
    这一步,所以拒绝 —— 给一个终局裁决(欧洲还可以给 PURGATORY),或另开审判。此前只拒欧洲的 RETRY,
    地府 / 希腊会把灵魂排进待审所 / 草地这一「站」,埃及会排进永远执行不了的 Duat 入口。"""
    if hears_again(soul.home_civilization, verdict):
        raise PlanChangeRefusedError(
            f"{verdict} hears the case again; it is not a destination. Give a final verdict or open a new judgment",
            "retry_not_a_destination")


def conclude_reopened(judgment):
    """重开审判结案(N1=(a)):新裁决 + 一个新的原属节点,排在所有已开始的节点之后、未执行的节点之前
    (灵魂回原属地后先执行它)。计划 RETRIAL → ACTIVE 由随后的 `advance` 做。

    新节点的 realm 按**原属**文明与新裁决路由(同原审判);处置在节点激活时建(`_activate_home_node`),
    挂这件重开审判。永久刑期而后面还有未执行节点 → 409 `eternal_not_last`(Q5),结案回滚。
    """
    soul = Soul.lock(judgment.soul_id)
    plan = lock_plan(judgment.amends_plan_id)
    nodes = _lock_nodes(plan)
    _refuse_undecided(soul, judgment.verdict)
    for node in nodes:
        # 原属地的永久刑期只有更正结案会带进重审(`reopen_settled`;平常它一立计划就完成了):新裁决取代它,
        # 不然计划收尾时还当它永久,灵魂转不了世。
        if node.is_home and node.status == SentenceNodeStatus.ETERNAL:
            node.move(SentenceNodeStatus.ABORTED)
            _save(node, "status")
    if acquitted_to_rebirth(soul.home_civilization, judgment.verdict):
        # 地府判无罪不加刑期节点(用户 2026-10-29,docs/11 第六步),而且原判的原属刑期就此撤下(2026-10-29,
        # 与申诉改判无罪同一套):受刑中的那一站记期满、COMPLETED;还没执行的原属站 REMOVED、处置由系统作废。
        # 外地站不动(那是联审的站)。计划照常走完剩下的站,随后的 `advance` 收尾。此前这里直接 return,
        # 原判的刑期照样执行。
        _acquit_home_stops(soul, plan, nodes, judgment)
        return
    live = [n for n in nodes if n.status in LIVE_NODE_STATUSES]
    started = [n for n in live if n.status != SentenceNodeStatus.PENDING]
    anchor = max(n.order for n in started) if started else 0
    for node in sorted((n for n in live if n.order > anchor), key=lambda n: -n.order):
        node.order += 1
        _save(node, "order")
    realm_code = _route_home_realm(soul, judgment.verdict, judgment.judgment_method, judgment=judgment)
    realm = realm_by_code(realm_code, tenant_id=plan.tenant_id)
    home_code = plan.tenant.code
    new_node = SentenceNode.objects.create(
        plan=plan, order=anchor + 1, tenant_code=home_code, is_home=True, status=SentenceNodeStatus.PENDING,
        realm_code=realm.realm_code if realm else "", is_eternal=realm.is_eternal if realm else False,
        memory_reset=(realm.memory_reset_mechanism if realm else None) or "NONE",
        added_by_judgment_id=judgment.pk, reason=judgment.notes or "",
    )
    live.append(new_node)
    _assert_eternal_last(live)
    plan_amended(soul, plan, {home_code}, judgment_id=judgment.pk, added=[new_node])


def _end_serving(soul, plan, executed):
    """受刑中的站(处置已执行、节点仍 ACTIVE)改判即止:期满记在处置上(`assert_may_be_reborn` 才不再当它没服完),
    节点 COMPLETED,离开那个界域。`executed` 是 `[(节点, 已执行的处置)]`。申诉改判与重开审判改判无罪共用。"""
    now = timezone.now()
    for node, served in executed:
        if node.status == SentenceNodeStatus.ACTIVE:
            elsewhere = rows_elsewhere(node)  # the return's step there records the term (`transfer._settle_plan_stops`)
            if not elsewhere:
                served.expired_at = now
                served.save(update_fields=["expired_at"])
            node.move(SentenceNodeStatus.COMPLETED)
            node.completed_at = now
            _save(node, "status", "completed_at")
            SentencePlanService._node_finished(soul, plan, node)
            if not elsewhere:
                DispositionService._leave_served_realm(served, soul, node)


def _withdraw_stop(soul, node, reason, why):
    """撤下一站还没执行的刑:节点 REMOVED,它的处置(若已建)由系统作废,灵魂离开那一站的界域(处置建好时
    进的,`_activate_home_node`)。"""
    node.move(SentenceNodeStatus.REMOVED)
    node.reason = reason
    _save(node, "status", "reason")
    if node.disposition_id is None or rows_elsewhere(node):  # voided by the return's step there
        return
    disposition = Disposition.all_objects.select_related("destination_realm").filter(pk=node.disposition_id).first()
    if disposition is not None:  # on the row's own master: a queryset names no row the router could ask
        system_void(Disposition.all_objects.using(primary_alias(disposition)).filter(pk=disposition.pk), why)
    if disposition is not None and disposition.destination_realm is not None:
        SoulPathService.leave(soul, realm=disposition.destination_realm)


def _withdraw_foreign_stop(soul, node, reason, why):
    """申诉改判、不保留外地站(F-DISP-14):在途的撤调拨,已到未执行的撤刑(`_withdraw_stop`)。"""
    if node.status == SentenceNodeStatus.DISPATCHING and node.dispatch_record_id is not None:
        record = DispatchRecord._base_manager.filter(pk=node.dispatch_record_id).first()
        if record is not None and record.status in (DispatchStatus.PROPOSED, DispatchStatus.APPROVED):
            _cancel_stop_dispatch(record, node, timezone.now())
    _withdraw_stop(soul, node, reason, why)


def _cancel_stop_dispatch(record, node, now):
    """The stop's live dispatch CANCELLED, or 409: one the saga is executing (or that moved under its lock) cannot be
    withdrawn, and its node must not be marked gone while the soul is still on its way (state-machine audit
    2026-11-20). Raising rolls back what the caller wrote."""
    if not record.transition_to(DispatchStatus.CANCELLED, decided_at=now):
        raise PlanChangeRefusedError("The soul is on its way to this stop; decide once it has arrived",
                                     "plan_in_transit", status=409, node_order=node.order)


def _return_from_withdrawn_stop(soul, plan):
    """撤下的是灵魂此刻所在的外地站:节点是 REMOVED,`advance` 不会把它送回(它只认 COMPLETED),这里送。"""
    from apps.dispatch.services import (  # cycle: apps.dispatch.services leads back here
        DispatchService,
        ResidenceReturnBlockedError,
    )

    # Across masters the soul is home once the relay has run; the plan moves on there (`then_advance`).
    away = shard_saga.crosses(soul.tenant, soul.home_tenant)
    try:
        DispatchService.end_residence(soul, actor="system", trigger=DispatchService.RETURN_ON_CASE_CLOSED,
                                      reason=f"appeal amended sentence plan {plan.pk}; foreign stop withdrawn",
                                      then_advance=away)
    except ResidenceReturnBlockedError as exc:
        raise PlanChangeRefusedError("The soul has an open judgment where it resides; it cannot be returned yet",
                                     "open_judgment", status=409, open_judgment_ids=exc.judgment_ids) from None
    if not away:
        soul.refresh_from_db()


def _acquit_home_stops(soul, plan, nodes, judgment):
    """重开审判改判地府无罪:原属的刑期就此撤下(见 `conclude_reopened`)。调用方持有灵魂、计划、节点的锁。"""
    dispositions = {
        d.pk: d for d in Disposition.all_objects.select_for_update(of=("self",))
        .filter(pk__in=[n.disposition_id for n in nodes if n.is_home and n.disposition_id], is_deleted=False)
    }
    executed = [(n, dispositions[n.disposition_id]) for n in nodes
                if n.disposition_id in dispositions and dispositions[n.disposition_id].is_executed]
    serving = [n for n, _ in executed if n.status == SentenceNodeStatus.ACTIVE]
    _end_serving(soul, plan, executed)
    done = {n.pk for n, _ in executed}
    withdrawn = [n for n in nodes if n.is_home and n.pk not in done
                 and n.status in (SentenceNodeStatus.PENDING, SentenceNodeStatus.ACTIVE)]
    for node in withdrawn:
        _withdraw_stop(soul, node, f"重开审判改判:{judgment.verdict}", f"reopen_acquitted:{judgment.pk}")
    if serving or withdrawn:
        plan_amended(soul, plan, {plan.tenant.code}, judgment_id=judgment.pk)


# ── 申诉改判(apps/judgment/appeals.py,用户 2026-10-24 决定)───────────────


def refuse_verdict_by_facts(soul, judgment, verdict) -> None:
    """案子的事实不许的改判:没有去处的裁决、大罪 / 小罪、不实的告白、五逆。不写任何东西。
    `amend_for_appeal` 改判时问它;`appeals.lighter_verdicts` 用它看还有没有更轻的裁决可改。"""
    _refuse_undecided(soul, verdict)

    if soul.home_civilization == Civilization.EUROPEAN:
        # 大罪 / 小罪(docs/01 §1.2-1.3):改判同样不能把未悔的大罪判进炼狱,也不能把只有小罪的判下地狱。
        # 与 `_route_home_realm(..., judgment=judgment)` 读同一套已采信证据(结案处同样传 excluded)。
        from apps.judgment.services import EvidenceAdmissionService  # cycle: apps.judgment.services leads back here
        DispositionService.refuse_against_gravity(
            soul, verdict, excluded=EvidenceAdmissionService.not_admitted_ids(judgment))
    # 埃及否定告白(docs/02 §2.2、§四):原审有一条记为「不实」,申诉也不能改判 PASSED。

    refuse_passed_if_untruthful(judgment, verdict)

    refuse_passed_if_five_heinous(judgment, verdict)  # 五逆不能改判 PASSED(审查 J)


def amend_for_appeal(soul, judgment, verdict, *, keep_foreign=None):
    """申诉改判:**未执行**的部分改按新裁决,**已执行**的交还调用方记补偿。返回已执行的 `[(节点或 None, 处置)]`。

    「执行」= 处置已执行(`Disposition.is_executed`,执行即开始服刑,2026-09-25 决定)。
    * 原属地正受着的节点(ACTIVE)而处置还没执行 → 就地改:节点与处置换成新裁决路由的 realm;
    * 未开始的节点(PENDING,含联审抄来的外地站)→ REMOVED —— 它们是按原判排的;
    * 没有就地可改的节点(原属那一站已执行)→ 追加一个原属节点,内容按新裁决路由,与重开审判结案同形;
    * 外地站(未开始、在途、已到未执行、正在服)一律按 `keep_foreign`(F-DISP-14,用户 2026-11-12):保留则照旧
      服完再回来;不保留则在途的撤调拨、已到未执行的撤刑(灵魂当场送回)、正在服的记期满;有外地站而没给选择 → 400;
    * 原属站在途(灵魂正被送回原属)→ 409 `plan_in_transit`;
    * 计划在重审 / 永久挂起 / 有待决请求 → 409 `plan_busy`;
    * 计划已结束 → 只返回已执行的部分(灵魂可能已转生,不再开新的一站)。
    没有计划的(早于受刑计划的结案)看审判自己的处置:未执行就地改,已执行记补偿。
    * 受刑中的原属站(处置已执行、刑期没满,节点仍 ACTIVE;用户 2026-10-29)→ 原判被改,刑期就此止:记期满、节点
      COMPLETED、离开那个界域;已服的部分照样交还调用方记补偿。
    * 新裁决是地府判无罪(`acquitted_to_rebirth`)→ 不加刑期节点;就地可改的那一站(处置未执行)撤下
      (节点 REMOVED、处置由系统作废),随后的 `advance` 完成计划 → 灵魂候转世。
    调用方持有灵魂行锁与事务;计划上的锁序照旧(计划 → 节点 → 处置)。
    """
    acquitted = acquitted_to_rebirth(soul.home_civilization, verdict)
    why = f"appeal_acquitted:{judgment.pk}"

    refuse_verdict_by_facts(soul, judgment, verdict)
    realm_code = _route_home_realm(soul, verdict, judgment.judgment_method, judgment=judgment)
    realm = realm_by_code(realm_code, tenant_id=soul.home_tenant_id or soul.tenant_id)

    content = {
        "realm_code": realm.realm_code if realm else "", "is_eternal": realm.is_eternal if realm else False,
        "memory_reset": (realm.memory_reset_mechanism if realm else None) or "NONE",
        # 改判后的那一站按新界域的默认刑期(2026-10-29,`default_terms`)。
        "sentence_years": default_term_years(realm.realm_code if realm else "",
                                             is_eternal=realm.is_eternal if realm else False),
    }

    def reroute(disposition):
        disposition.destination_realm = realm
        disposition.is_eternal = content["is_eternal"]
        disposition.memory_reset = content["memory_reset"]
        disposition.sentence_years = content["sentence_years"]
        disposition.term_reason = ""  # 新界域的默认刑期,不是写了理由的那个
        disposition.save(update_fields=["destination_realm", "is_eternal", "memory_reset", "sentence_years", "term_reason"])
        SoulPathService.enter(soul, realm, tenant_id=disposition.tenant_id)

    found = (SentencePlan.all_objects.filter(origin_judgment_id=judgment.pk, is_deleted=False)
             .order_by("-create_time").values_list("pk", flat=True).first())
    if found is None:
        # Not a voided one (2026-10-29): a refused flow withdraws its disposition (`weighing.reweigh_after_rejection`)
        # and the appeal must not reroute or count as served what no longer stands.
        own = Disposition.all_objects.select_for_update(of=("self",)).filter(
            judgment_id=judgment.pk, is_deleted=False).first()
        if own is None:
            return []
        if own.is_executed:
            return [(None, own)]
        if acquitted:
            system_void(Disposition.all_objects.filter(pk=own.pk), why)

            # 答复要读(review 2026-11-01 #9):此前丢掉,灵魂停在原状态而处置已作废,申诉照样记「改判」。
            if not soul.transition_to(SoulState.REINCARNATING, f"Appeal acquitted judgment {judgment.pk}"):
                raise PlanChangeRefusedError(
                    f"The soul is {soul.current_state}; it cannot go to rebirth on this amendment",
                    "soul_cannot_reincarnate", status=409, soul_state=soul.current_state)
            return []
        reroute(own)
        return []

    plan = lock_plan(found)
    nodes = _lock_nodes(plan)
    dispositions = stop_dispositions(nodes)
    executed = [(n, dispositions[n.disposition_id]) for n in nodes
                if n.disposition_id in dispositions and dispositions[n.disposition_id].is_executed]
    if plan.status not in IN_PROGRESS_PLAN_STATUSES:
        return executed
    if plan.status != SentencePlanStatus.ACTIVE or SentencePlanRequest.all_objects.filter(
            plan_id=plan.pk, is_deleted=False, status=SentenceRequestStatus.PENDING).exists():
        raise PlanChangeRefusedError("The sentence plan is in retrial, held, or awaiting a request; decide later",
                                     "plan_busy", status=409, plan_status=plan.status)
    done = {n.pk for n, _ in executed}
    # 外地站一律按「保留外地站」走(F-DISP-14,用户 2026-11-12):开着,外地这一站(未开始、在途、已到未执行、
    # 正在服)照旧服完再回来;关着,正在服的与已到 / 在途未执行的当场终止。此前正在服的不问开关一律终止,
    # 在途 / 已到未执行的答 409 `plan_in_transit`。只在真有外地站时才要这个选择。
    foreign = [n for n in nodes if not n.is_home and (
        n.status == SentenceNodeStatus.PENDING or n.status in OCCUPYING_NODE_STATUSES)]
    if foreign and keep_foreign is None:
        raise PlanChangeRefusedError("Decide whether the foreign stops stay (keep_foreign_stops)",
                                     "foreign_stops_choice_required", status=400,
                                     foreign_orders=[n.order for n in foreign])
    _end_serving(soul, plan, [(n, d) for n, d in executed if n.is_home or not keep_foreign])
    in_place = None
    withdrawn_abroad = False
    touched = {plan.tenant.code}
    for node in nodes:
        if node.status not in OCCUPYING_NODE_STATUSES or node.pk in done:
            continue
        if node.is_home and node.status == SentenceNodeStatus.ACTIVE:
            in_place = node
            continue
        if not node.is_home:
            if keep_foreign:
                continue
            # 已到(ACTIVE)的那一站就是灵魂此刻暂居的地方;在途的灵魂还在原属。
            withdrawn_abroad = withdrawn_abroad or (node.status == SentenceNodeStatus.ACTIVE and soul.is_residing)
            _withdraw_foreign_stop(soul, node, f"申诉改判:{verdict}", why)
            touched.add(node.tenant_code)
            continue
        raise PlanChangeRefusedError("The soul is on its way to a home stop whose sentence has not been "
                                     "executed yet; decide once it has", "plan_in_transit", status=409,
                                     node_order=node.order)
    if withdrawn_abroad:
        _return_from_withdrawn_stop(soul, plan)
    for node in nodes:
        if node.status == SentenceNodeStatus.PENDING and not (keep_foreign and not node.is_home):
            node.move(SentenceNodeStatus.REMOVED)
            _save(node, "status")
            touched.add(node.tenant_code)
    added = []
    if acquitted:
        if in_place is not None:
            _withdraw_stop(soul, in_place, f"申诉改判:{verdict}", why)
    elif in_place is not None:
        reroute(dispositions[in_place.disposition_id])
        for field, value in content.items():
            setattr(in_place, field, value)
        in_place.reason = f"申诉改判:{verdict}"
        _save(in_place, *content, "reason")
    else:
        # 与 `conclude_reopened` 同一个锚点(F-DISP-05):排在已开始的站之后、未执行的站(保留的外地站)之前,
        # 灵魂回原属后先受这一站。此前排在 `max(order) + 1`,即保留的外地站之后。
        live = [n for n in nodes if n.status in LIVE_NODE_STATUSES]
        started = [n for n in live if n.status != SentenceNodeStatus.PENDING]
        anchor = max(n.order for n in started) if started else 0
        for node in sorted((n for n in live if n.order > anchor), key=lambda n: -n.order):
            node.order += 1
            _save(node, "order")
        added.append(SentenceNode.objects.create(
            plan=plan, order=anchor + 1, tenant_code=plan.tenant.code, is_home=True,
            status=SentenceNodeStatus.PENDING, added_by_judgment_id=judgment.pk, reason=f"申诉改判:{verdict}",
            **content,
        ))
    # Q5 在改动之后再问(F-DISP-05):就地改成永久、或追加的永久站,后面不能还有保留的外地站。
    _assert_eternal_last(list(nodes) + added)
    plan_amended(soul, plan, touched, judgment_id=judgment.pk, added=added)
    return executed


# ── 撤销(Q11)──────────────────────────────────────────────────────────


def cancel(plan, *, reason, user):
    """`sentence_plan.cancel`:**撤销 = 赦免剩余刑期,视为完成**(2026-09-19 用户决定,取代 §3.1 原来的
    「撤销 = 否认计划、灵魂在外不自动回归」)。

    1. 未开始的节点(PENDING / DISPATCHING)→ CANCELLED,进行中的调拨 → CANCELLED;
    2. 正在受的刑(ACTIVE / WAITING / ETERNAL)→ ABORTED(赦免);
    3. 待决请求 → WITHDRAWN,未结的重开审判撤案;
    4. 灵魂在外 → 回归原属(`end_residence`,与计划推进里的回归同一个函数);
    5. 计划完成的同一条路径(`SentencePlanService._complete(pardoned=True)`):灵魂进 REINCARNATING / SETTLED,
       事件、通知、推送;终态记 **CANCELLED**(与「刑满完成」的 COMPLETED 区分),`eligibility` 把两者都当作已完成。

    拒绝(什么都不写):理由为空;计划已结束;灵魂还有别的未结案审判(与正常完成一致 —— 未结案审判
    拦住回归与完成);灵魂不在能完成的状态。
    """
    from apps.dispatch.services import DispatchService  # cycle: apps.dispatch.services leads back here
    from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

    if not (reason or "").strip():
        raise PlanChangeRefusedError("A reason is required to cancel a sentence plan", "reason_required")
    with transaction.atomic():
        soul = Soul.lock(plan.soul_id)
        plan = lock_plan(plan.pk)
        if plan.status not in IN_PROGRESS_PLAN_STATUSES:
            raise PlanChangeRefusedError(f"This plan is {plan.status}", "plan_closed", status=409)
        retrials = Judgment.all_objects.filter(
            OPEN_Q, amends_plan_id=plan.pk, kind=JudgmentKind.REOPEN,
        )
        other_open = [str(pk) for pk in open_judgments(soul).exclude(pk__in=retrials.values("pk"))
                      .values_list("pk", flat=True)]
        if other_open:
            raise PlanChangeRefusedError(
                "The soul has an open judgment; conclude or withdraw it before the plan can be cancelled",
                "open_judgment", status=409, open_judgment_ids=other_open,
            )
        by_user = user if getattr(user, "pk", None) else None
        for case in retrials:
            case.soft_delete(user=by_user, reason=f"sentence plan cancelled: {reason}")
        SentencePlanRequest.all_objects.filter(
            plan_id=plan.pk, is_deleted=False, status=SentenceRequestStatus.PENDING,
        ).update(status=SentenceRequestStatus.WITHDRAWN, decided_at=timezone.now())
        now = timezone.now()
        nodes = _lock_nodes(plan)
        for node in nodes:
            if node.status in (SentenceNodeStatus.PENDING, SentenceNodeStatus.DISPATCHING):
                if node.dispatch_record_id is not None:
                    record = DispatchRecord._base_manager.filter(pk=node.dispatch_record_id).first()
                    if record is not None and record.status in (DispatchStatus.PROPOSED, DispatchStatus.APPROVED):
                        _cancel_stop_dispatch(record, node, now)
                node.move(SentenceNodeStatus.CANCELLED)
                _save(node, "status")
            elif node.status in (SentenceNodeStatus.ACTIVE, SentenceNodeStatus.WAITING, SentenceNodeStatus.ETERNAL):
                node.move(SentenceNodeStatus.ABORTED)
                node.completed_at = now
                _save(node, "status", "completed_at")
                pardon_term(soul, node, now)  # 赦免 = 刑期就此止,否则转生报 term_not_served(审查 11-01 P1 #2)
        # The soul resides in another civilization whose rows another database holds (sharding stage 4, D6): its
        # return is a saga that completes after this transaction commits, so the plan completes then too -- at home,
        # as the cancellation it is (`cancel_reason`; `_step` -> `_complete(pardoned=True)`, `then_advance`). The
        # stops are closed here either way; the residence's rows of them follow with the return
        # (`transfer._settle_plan_stops`). VERIFY-stage4-r2 H-A: this refused 409 (or, both civilizations cut,
        # committed the return and rolled the cancellation back).
        away = soul.is_residing and shard_saga.crosses(soul.tenant, soul.home_tenant)
        if soul.is_residing:
            DispatchService.end_residence(
                soul, actor=user if getattr(user, "is_authenticated", False) else "system",
                trigger=DispatchService.RETURN_ON_PLAN_CANCELLED, reason=reason, then_advance=away,
            )
            if not away:
                soul = Soul.lock(soul.pk)
        plan.cancel_reason = reason
        _save(plan, "cancel_reason")
        if not away and not SentencePlanService._complete(soul, plan, nodes, pardoned=True):
            raise PlanChangeRefusedError(
                f"The soul is {soul.current_state}; the plan cannot be closed from there", "soul_state", status=409,
            )
        write_audit_row(
            tenant_id=plan.tenant_id, user=user if getattr(user, "is_authenticated", False) else None,
            action=AuditAction.UPDATE, resource="sentence_plan", resource_id=str(plan.pk),
            changes={"status": ["IN_PROGRESS", "CANCELLED"], "reason": reason},
            description=f"受刑计划撤销(赦免剩余刑期):{soul.name} {reason}"[:500],
            request=None,
        )
    return plan


# ── 重新发起调拨 ────────────────────────────────────────────────────────


def retry_dispatch(plan, node_id, *, user):
    """调拨被拒或取消后节点退回 PENDING(Q4、D5 不自动重试):官员对这一站重新发起调拨。

    走的是首次发起的同一条路径 —— `SentencePlanService.advance` → `_step` → `_dispatch` —— 这里只在
    它前面加「这一站确实被拒过、现在轮到它」的检查,并在它后面确认调拨真的发出去了。拒绝(什么都不写):
    计划不在进行中(`plan_closed` / `plan_held`);节点不存在(`unknown_node` 404)、不是外地的 PENDING
    (`node_not_retryable`)、从没被拒或取消过(`not_refused`)、前面还有没执行的节点(`not_next`);
    灵魂不在原属(`soul_away`);有未结案审判(`open_judgment`)、待决请求(`request_pending`);
    调拨没发出去(`dispatch_not_started`,例如还有一条手动调拨在 PROPOSED)。

    锁序同本 app:灵魂 → 计划 → 节点 → 调拨记录。并发的第二个调用在锁后看到节点已是 DISPATCHING,
    答 409 `node_not_retryable`。事件写在这笔业务的事务里。
    """
    from apps.judgment.models import open_judgments  # lazy: tests patch it at its source

    with transaction.atomic():
        soul = Soul.lock(plan.soul_id)
        plan = lock_plan(plan.pk)
        if plan.status == SentencePlanStatus.HELD:
            raise PlanChangeRefusedError("The plan is held on an eternal stop", "plan_held", status=409)
        if plan.status not in (SentencePlanStatus.ACTIVE, SentencePlanStatus.RETRIAL):
            raise PlanChangeRefusedError(f"This plan is {plan.status}", "plan_closed", status=409)
        nodes = _lock_nodes(plan)
        node = next((n for n in nodes if str(n.pk) == str(node_id)), None)
        if node is None:
            raise PlanChangeRefusedError("No such stop on this plan", "unknown_node", status=404)
        if node.status != SentenceNodeStatus.PENDING or node.is_home:
            raise PlanChangeRefusedError(f"This stop is {node.status}; there is nothing to send again",
                                         "node_not_retryable", status=409)
        if last_refusal(node) is None:
            raise PlanChangeRefusedError("This stop's dispatch was never refused or cancelled", "not_refused",
                                         status=409)
        if next(n for n in nodes if n.status == SentenceNodeStatus.PENDING).pk != node.pk:
            raise PlanChangeRefusedError("An earlier stop is still waiting to start", "not_next", status=409)
        if soul.is_residing:
            raise PlanChangeRefusedError("The soul is not at home", "soul_away", status=409)
        if open_judgments(soul).exists():
            raise PlanChangeRefusedError("The soul has an open judgment", "open_judgment", status=409)
        if SentencePlanRequest.all_objects.filter(
            plan_id=plan.pk, is_deleted=False, status=SentenceRequestStatus.PENDING,
        ).exists():
            raise PlanChangeRefusedError("A request on this plan awaits the original judge", "request_pending",
                                         status=409)
        SentencePlanService.advance(soul)
        node = SentenceNode.all_objects.get(pk=node.pk)
        if node.status != SentenceNodeStatus.DISPATCHING:
            raise PlanChangeRefusedError("The dispatch could not be started now", "dispatch_not_started", status=409)
        record_event(soul, EventType.SENTENCE_NODE_REDISPATCHED, {
            "sentence_plan_id": str(plan.pk), "node_id": str(node.pk), "order": node.order,
            "tenant_code": node.tenant_code, "dispatch_id": str(node.dispatch_record_id),
        })
    return node


__all__ = [
    "PlanChangeRefusedError", "SentencePlan", "cancel", "retry_dispatch", "conclude_reopened", "decide", "file_request",
    "normalize_changes", "request_from_amendment", "withdraw", "amend_for_appeal",
]
