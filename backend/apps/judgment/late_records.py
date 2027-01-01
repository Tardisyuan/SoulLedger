"""功过的录入、修改与回向确认,对着这一世已经落印的案子(用户 2026-12-31:2-R4 + 3-U6、1-U1)。

落印之后仍可以补记功过,但要写理由(`SoulRecord.late_reason`),并告诉落印的判官。读数因此变了、而那件原审的审批
还在走时,那次落印作废(流程以 `END_REASON_READING_CHANGED` 结束),案子退回落印的判官重审;审批已经走完的只通知。
心已经称过的案子(埃及)不再收:天平只称一次。

超度回向要录的人之外、持 `judgment.execute` 的另一名官员确认才计分(`record_models.COUNTED_Q`)。

「落印」指结论仍作数的那件案子(`weighing.stands`):判了重审的、被撤回或驳回的都不算,它们已另有新案。

加锁顺序:这一世的案子 → 审批流程 → 功过 → 灵魂,与结案、撤回落印同序;补记与落印同时来时,后到的看得见先到的。
"""
from django.db import transaction
from django.utils import timezone

from apps.authentication.models import User
from apps.core.problems import Refusal
from apps.events.models import EventType
from apps.events.services import EventService
from apps.judgment import claims, weighing
from apps.judgment.models import Judgment, JudgmentKind, JudgmentMethod
from apps.judgment.services import EvidenceAdmissionService
from apps.souls.record_models import Confirmation, RecordCategory
from apps.workflow import segments
from apps.workflow.models import END_REASON_READING_CHANGED, TERMINAL_WORKFLOW_STATUSES

#: The columns a verdict can rest on. Changing any of them is a change to the ledger, not to its wording.
SCORING_FIELDS = ("record_type", "category", "weight", "event_year", "event_month", "event_day", "statute_id",
                  "statute_clause", "occurrence_count", "inferno_article", "sin_gravity")


class LateRecordRefusedError(Refusal):
    status = 409


def _lock_cases(soul_id, cycle) -> list[Judgment]:
    return list(Judgment.all_objects.select_for_update(of=("self",))
                .filter(soul_id=soul_id, cycle=cycle, is_deleted=False).order_by("pk"))


def _standing(cases):
    """(the sealed case of this life whose conclusion holds, its flow locked), or (None, None). The latest one."""
    sealed = [c for c in cases if c.verdict is not None and c.kind != JudgmentKind.AMENDMENT]
    for case in sorted(sealed, key=lambda c: c.concluded_at or c.created_at, reverse=True):
        flow = getattr(case, "approval_workflow", None)
        if flow is not None:
            flow._lock_and_reload()
        if weighing.stands(case):
            return case, flow
    return None, None


def _late_reason(case, reason: str) -> str:
    """The reason a write after `case` was sealed must carry; "" while nothing is sealed."""
    if case is None:
        return ""
    if case.judgment_method == JudgmentMethod.HEART_WEIGHING:
        raise LateRecordRefusedError("The heart has been weighed and the verdict sealed; the ledger of this life "
                                     "takes no more records.", "heart_already_weighed")
    reason = (reason or "").strip()
    if not reason:
        raise LateRecordRefusedError("This soul's case is already sealed; say why the record is filed or changed now.",
                                     "late_reason_required", status=400)
    return reason


def _awaiting_confirmation(actor) -> dict:
    return {"confirmation": Confirmation.PENDING, "confirmation_asked_by": actor, "confirmation_decided_by": None,
            "confirmation_decided_at": None, "confirmation_note": ""}


_NO_CONFIRMATION = {"confirmation": "", "confirmation_asked_by": None, "confirmation_decided_by": None,
                    "confirmation_decided_at": None, "confirmation_note": ""}


def _name(user) -> str:
    return user.display_name or user.username


def _ask_to_confirm(soul, cases, case, actor) -> None:
    """The officer on the case (or the one who sealed it) is asked; without one, everybody here who may confirm."""
    holder = next((c.claimed_by for c in cases if c.is_open and c.claimed_by_id), None) or (case and case.concluded_by)
    if holder is not None and holder.pk != actor.pk and claims.is_assignable(holder, soul.tenant_id):
        asked = [holder.pk]
    else:
        asked = [u.pk for u in claims.assignable_officers(User.objects.all(), soul.tenant_id) if u.pk != actor.pk]
    claims.notify_after_commit(asked, "JUDGMENT_COMPLETED", "dedication_pending", soul.pk,
                               {"by": _name(actor), "soul": soul.name, "plan_civ": soul.civilization},
                               related_resource="soul", visible=soul)


def _return_to_judge(soul, case, flow, record, actor):
    """The new case when the seal could be undone; None when it stays (passed, a bench sits on it, the soul is away)."""
    if (flow is None or flow.status in TERMINAL_WORKFLOW_STATUSES or not flow.decides_judgment
            or case.kind != JudgmentKind.ORIGINAL or soul.is_residing or segments.cross_of(flow) is not None):
        return None
    with transaction.atomic():
        flow.terminate(user=actor, reason="reading changed", end_reason=END_REASON_READING_CHANGED)
        retrial = weighing.reweigh_after_rejection(flow, because="READING_CHANGED")
        if retrial is None:
            transaction.set_rollback(True)  # the soul was already placed: the flow goes on, the judge is only told
            return None
        EventService.log(soul, EventType.JUDGMENT_CONCLUSION_WITHDRAWN, {
            "judgment_id": str(case.pk), "verdict": case.verdict, "workflow_id": str(flow.pk),
            "retrial_id": str(retrial.pk), "record_id": str(record.pk), "reason": "reading_changed",
        }, actor.username)
    return retrial


def _tell_the_judge(soul, case, flow, record, actor, *, moved: bool) -> None:
    """A write after the seal: undo the seal if the reading moved and it still can be, and tell who sealed it."""
    if case is None:
        return
    ruled_out = record.admissions.filter(judgment=case, admitted=False).exists()
    retrial = _return_to_judge(soul, case, flow, record, actor) if moved and not ruled_out else None
    if case.concluded_by_id in (None, actor.pk) and retrial is None:
        return
    params = {"by": _name(actor), "soul": soul.name, "case": case.case_number, "reason": record.late_reason}
    if retrial is not None:
        params["retrial"] = retrial.case_number
    claims.notify_after_commit([case.concluded_by_id], "JUDGMENT_COMPLETED",
                               "late_record_filed" if retrial is None else "late_record_returned",
                               (retrial or case).pk, params)


def file_record(soul, serializer, actor):
    """Write the validated new record of `soul`'s current life. `LateRecordRefusedError` when it may not be."""
    data = serializer.validated_data
    with transaction.atomic():
        cases = _lock_cases(soul.pk, soul.life_index)
        case, flow = _standing(cases)
        dedication = data.get("category") == RecordCategory.DEDICATION
        record = serializer.save(soul=soul, late_reason=_late_reason(case, data.get("late_reason")),
                                 **(_awaiting_confirmation(actor) if dedication else {}))
        EventService.log(soul, EventType.RECORD_ADDED, {
            "record_id": str(record.pk), "record_type": record.record_type, "category": record.category,
            **({"late_reason": record.late_reason} if record.late_reason else {}),
        }, actor.username)
        if dedication:
            _ask_to_confirm(soul, cases, case, actor)
        _tell_the_judge(soul, case, flow, record, actor, moved=record.counts)
    return record


def edit_record(soul, record, serializer, actor):
    """Write the validated edit. Only an edit of what the ledger adds up is held to the sealed case."""
    before = {f: getattr(record, f) for f in SCORING_FIELDS}
    counted = record.counts
    data = serializer.validated_data
    with transaction.atomic():
        cases = _lock_cases(soul.pk, record.cycle)
        if EvidenceAdmissionService.admitted_in_concluded_case(record):
            raise LateRecordRefusedError("This record was admitted as evidence in a concluded case and cannot be "
                                         "edited.", "admitted_in_concluded_case")
        case, flow = _standing(cases)
        reason = data.pop("late_reason", "")
        record = serializer.save()
        if all(getattr(record, f) == before[f] for f in SCORING_FIELDS):
            return record
        record.late_reason = _late_reason(case, reason) or record.late_reason
        dedication = record.category == RecordCategory.DEDICATION
        for field, value in (_awaiting_confirmation(actor) if dedication else _NO_CONFIRMATION).items():
            setattr(record, field, value)
        record.save(update_fields=["late_reason", *_NO_CONFIRMATION])
        # save() 只在新建时重算;改权重 / 类型要同一条共用的重算路径,否则 merit_score 停在旧值。
        record._update_soul_karma()
        if dedication:
            _ask_to_confirm(soul, cases, case, actor)
        _tell_the_judge(soul, case, flow, record, actor, moved=counted or record.counts)
    return record


def decide_dedication(soul, record, actor, *, confirm: bool, reason: str = ""):
    """A second officer confirms the dedication, and it scores from now on, or refuses it with a reason."""
    reason = (reason or "").strip()
    with transaction.atomic():
        case, flow = _standing(_lock_cases(soul.pk, record.cycle))
        record = soul.records.select_for_update(of=("self",)).get(pk=record.pk)
        if record.confirmation != Confirmation.PENDING:
            raise LateRecordRefusedError("This dedication is not waiting for a confirmation.", "already_decided")
        if record.confirmation_asked_by_id == actor.pk:
            raise LateRecordRefusedError("Another officer has to confirm the dedication you entered.", "own_request",
                                         status=403)
        if confirm:
            record.late_reason = _late_reason(case, reason or record.late_reason)
        elif not reason:
            raise LateRecordRefusedError("Say why the dedication is refused.", "reason_required", status=400)
        record.confirmation = Confirmation.CONFIRMED if confirm else Confirmation.REFUSED
        record.confirmation_decided_by = actor
        record.confirmation_decided_at = timezone.now()
        record.confirmation_note = "" if confirm else reason
        record.save(update_fields=["confirmation", "confirmation_decided_by", "confirmation_decided_at",
                                   "confirmation_note", "late_reason"])
        record._update_soul_karma()
        EventService.log(soul, EventType.DEDICATION_DECIDED, {
            "record_id": str(record.pk), "decision": record.confirmation, "reason": reason,
        }, actor.username)
        if confirm:
            _tell_the_judge(soul, case, flow, record, actor, moved=True)
        elif record.confirmation_asked_by_id is not None:
            claims.notify_after_commit([record.confirmation_asked_by_id], "JUDGMENT_COMPLETED", "dedication_refused",
                                       soul.pk, {"by": _name(actor), "soul": soul.name, "reason": reason,
                                                 "plan_civ": soul.civilization},
                                       related_resource="soul")
    return record
