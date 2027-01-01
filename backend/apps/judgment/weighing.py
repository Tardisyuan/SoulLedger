"""The Egyptian verdict comes from the weighing (docs/02 §2.1, §3, §5; 01 §3.3).

Anubis weighs, Thoth records, and the result is the scale's: a heart not
heavier than the feather passes (02 §5.1), a heavier one goes to Ammit (02
§5.2). The officer does not pick between the two — a verdict that contradicts
the scale is refused (`verdict_contradicts_weighing`). What the officer may
say is that the scale wavers. That third outcome is 系统自设,非出典 (docs/02 文末「系统自设」; the
Ani verdict has only the two endings above, and 02 §5.3's old wording carried no source):
a PURGATORY / RETRY verdict on a weighed case records WAVERING and opens a new
weighing of the same kind; no destination, no disposition, no plan node, so the
soul is never left SETTLED at no station (user decision 2026-10-27).

The scale reads the case's admitted evidence — the same sums the desk shows —
through the Egyptian reading (demerit lightened by merit — also 系统自设, same section).
"""
from django.utils import timezone

from apps.core.problems import Refusal
from apps.judgment import claims
from apps.judgment.models import (
    DuatStage,
    EvidenceAdmission,
    Judgment,
    JudgmentCitation,
    JudgmentKind,
    JudgmentMethod,
    NegativeConfession,
    Verdict,
    WeighingResult,
    case_civilization,
    hears_again,
)
from apps.perm.checker import check_permission
from apps.realms.cosmology import COSMOLOGY

WAVERING_VERDICTS = (Verdict.PURGATORY, Verdict.RETRY)


class WeighingRefusedError(Refusal):
    pass


def applies(judgment) -> bool:
    """A weighed case. An AMENDMENT changes a sentence plan at a stop; it weighs nothing. Nor is an early death
    weighed: it goes straight to the Field of Reeds (docs/01 §4.2, `Soul._after_egyptian_death`)."""
    return (judgment.judgment_method == JudgmentMethod.HEART_WEIGHING and judgment.kind != JudgmentKind.AMENDMENT
            and judgment.duat_stage != DuatStage.EARLY_DEATH)


def scale(judgment) -> dict:
    """The Egyptian reading over this case's admitted evidence."""
    from apps.judgment.services import EvidenceAdmissionService
    from apps.ledger.services import LedgerService

    return LedgerService.get_admitted_weighing(
        judgment.soul, judgment.cycle, EvidenceAdmissionService.not_admitted_ids(judgment))


def weighed_verdict(judgment, reading: dict) -> str:
    """What the scale gives: heavier fails, not heavier passes. One exception, so a case can always end: a light heart
    with a denial recorded untrue may not pass (`confessions.refuse_passed_if_untruthful`), and its way on was
    WAVERING. Once the case has wavered the one time it may (`rehearing_refusal`), the untrue denial decides it, FAILED."""
    if reading["heavier_than_feather"]:
        return Verdict.FAILED
    if (NegativeConfession.all_objects.filter(judgment=judgment, is_deleted=False, truthful=False).exists()
            and rehearing_refusal(judgment) is not None):
        return Verdict.FAILED
    return Verdict.PASSED


def rehearings_before(judgment) -> int:
    """How many cases before this one, along `retrial_of`, ended in "hear it again" (a wavering scale, RETRY). A case
    withdrawn, refused in approval or undone by a changed reading (`late_records.py`) and heard again is not one of
    them: its judge asked for no other hearing, and its verdict is the one that was sealed."""
    count, at = 0, judgment.retrial_of_id
    while at is not None:
        row = Judgment.all_objects.filter(pk=at).select_related("tenant").first()
        if row is None:
            break
        count += row.verdict is not None and hears_again(case_civilization(row), row.verdict)
        at = row.retrial_of_id
    return count


#: From the third rehearing on, one takes the hall lead's consent (`rehearing.py`), or the lead (`judgment.assign`)
#: sealing it (user 2027-01-01).
REHEARINGS_WITHOUT_THE_LEAD = 2


def rehearing_refusal(judgment, user=None) -> str | None:
    """Why this case may not be sent back for another hearing, or None (user 2027-01-01). Egypt's scale may waver
    once: `wavering_used`. Elsewhere the third rehearing and later need the hall lead's consent (`rehearing.py`):
    `retry_needs_lead`, asked only when a caller is named."""
    before = rehearings_before(judgment)
    policy = COSMOLOGY.get(case_civilization(judgment))
    if policy is not None and policy.rehearings is not None:
        return "wavering_used" if before >= policy.rehearings else None
    if (user is not None and before >= REHEARINGS_WITHOUT_THE_LEAD and not judgment.rehearing_approved
            and not check_permission(user, "judgment.assign")):
        return "retry_needs_lead"
    return None


def refuse_rehearing(judgment, user=None) -> None:
    code = rehearing_refusal(judgment, user)
    if code == "wavering_used":
        raise WeighingRefusedError("The scale has wavered once on this case already; it must judge now.", code,
                                   status=409)
    if code is not None:
        raise WeighingRefusedError(
            f"This case has been heard again {REHEARINGS_WITHOUT_THE_LEAD} times; another rehearing needs the "
            "consent of the hall lead.", code, status=403)


def weigh(judgment, verdict) -> tuple[str, int]:
    """(WeighingResult, heart_weight) for this conclusion, or refuse a verdict the scale did not give."""
    reading = scale(judgment)
    if verdict in WAVERING_VERDICTS:
        return WeighingResult.WAVERING, reading["heart_weight"]
    expected = weighed_verdict(judgment, reading)
    if verdict != expected and expected == Verdict.FAILED and not reading["heavier_than_feather"]:
        # A light heart: the scale did not refuse it, the untrue denial did (`weighed_verdict`). Same code as
        # `confessions.refuse_passed_if_untruthful`, which this check runs before.
        raise WeighingRefusedError(
            f"The heart weighs {reading['heart_weight']} and is not heavier than the feather, but a denial was recorded "
            f"as untrue and the scale has wavered once already: the verdict is {expected}, not {verdict}",
            "untruthful_confession", weighed_verdict=expected)
    if verdict != expected:
        raise WeighingRefusedError(
            f"The heart weighs {reading['heart_weight']} against a feather of {reading['counterweight']}; "
            f"the scale gives {expected}, not {verdict}",
            "verdict_contradicts_weighing", weighed_verdict=expected,
            heart_weight=reading["heart_weight"], counterweight=reading["counterweight"],
        )
    return (WeighingResult.HEAVIER if reading["heavier_than_feather"] else WeighingResult.LIGHTER,
            reading["heart_weight"])


#: What a retrial carries over from the case it hears again (2026-10-29): the case's facts as registered — the
#: offence the court routes by (地府 罪目) and the 枉死城 columns (横死, held until the fated date, the cause, the
#: grievance and its decision). Not the soul's confession (`confession`), and not the 42 denials heard nor how they
#: were taken (`NegativeConfession`): the new hearing hears them afresh (user 2026-10-29, review E / I;
#: `tests/test_flow_decisions_2026_10_29.py`). The verdict text, the articles cited and the rulings on the evidence do
#: come along since 2027-01-01 (`_carry_the_work`), as an open case's own, to change like any other.
RETRIAL_CARRIES = (
    "offence", "untimely", "held_until", "wrongful_death_cause",
    "grievance_level", "grievance_status", "grievance_plea", "grievance_note", "grievance_decided_at",
    "grievance_filed_by",
)


def open_retrial(judgment, reason=WeighingResult.WAVERING.value, method=JudgmentMethod.HEART_WEIGHING) -> Judgment:
    """The new weighing a wavering scale (or a refused flow) calls for: same soul, life, court, kind and plan.

    Also the European RETRY (`judgment/services.py`), with that case's own `method`: a RETRY is not a
    purgatory sentence there (docs/01_欧洲天堂地狱整体架构.md §1.2), so the case is heard again."""
    retrial = Judgment.objects.create(
        soul=judgment.soul, tenant=judgment.tenant, civilization=judgment.civilization,
        realm=judgment.realm, court=judgment.court, kind=judgment.kind,
        amends_plan_id=judgment.amends_plan_id, cycle=judgment.cycle,
        judgment_method=method, retrial_of=judgment,
        **{field: getattr(judgment, field) for field in RETRIAL_CARRIES},
    )
    # The soul stands in the court the new case is heard in (review 2026-11-01 P3), as at any case opening
    # (`JudgmentService.open_case`): after a refused flow it has just left the withdrawn disposition's realm.
    from apps.events.services import EventService
    from apps.judgment.services import enter_judgment_realm

    enter_judgment_realm(judgment.soul, retrial)
    EventService.log(judgment.soul, "JUDGMENT_INITIATED", {
        "judgment_id": str(retrial.pk), "retrial_of": str(judgment.pk),
        "reason": reason,
    })
    _carry_the_work(judgment, retrial)
    return retrial


def _carry_the_work(judgment, retrial) -> None:
    """The officer's own work on the case heard again: the verdict text becomes the new case's draft (`notes`), the
    articles cited and the evidence rulings are copied. A retired article is left behind: it can no longer be cited."""
    if judgment.notes:
        retrial.notes = judgment.notes
        retrial.save(update_fields=["notes"])
    for row in JudgmentCitation.all_objects.filter(judgment=judgment, is_deleted=False, statute__is_deleted=False):
        JudgmentCitation.objects.create(judgment=retrial, statute_id=row.statute_id, note=row.note,
                                        tenant_id=row.tenant_id)
    for row in EvidenceAdmission.objects.filter(judgment=judgment):
        EvidenceAdmission.objects.create(judgment=retrial, record_id=row.record_id, admitted=row.admitted,
                                         reason=row.reason, tenant_id=row.tenant_id)


def _claim_for(retrial, officer) -> None:
    retrial.claimed_by = officer
    retrial.claimed_at = timezone.now()
    retrial.save(update_fields=["claimed_by", "claimed_at"])


def voided(judgment) -> dict | None:
    """The sealed original whose approval flow ended without passing, or None: `{"ending", "retrial"}`.

    ending: WITHDRAWN (the judge took the seal back), READING_CHANGED (a record filed after the seal,
    `late_records.py`), REJECTED (a station refused it), CANCELLED (its merged
    cross-realm bench was cancelled). Its conclusion does not stand, so it has no verdict document (user 2026-12-29);
    `retrial` is the case that hears it again, None when none was opened (`reweigh_after_rejection`). An early death
    has no flow; the lead who took its mark back (`withdraw_conclusion`) left a retrial, and that says it."""
    from apps.workflow.models import (  # registry: workflow.models reaches this module back through its hooks
        END_REASON_READING_CHANGED,
        END_REASON_WITHDRAWN,
        ApprovalWorkflowStatus,
    )

    if judgment.duat_stage == DuatStage.EARLY_DEATH and judgment.is_final:
        retrial = Judgment.objects.filter(retrial_of_id=judgment.pk).order_by("-created_at").first()
        return {"ending": "WITHDRAWN", "retrial": retrial} if retrial is not None else None
    flow = getattr(judgment, "approval_workflow", None)
    if (flow is None or flow.is_deleted or judgment.kind != JudgmentKind.ORIGINAL or not judgment.is_final
            or not flow.decides_judgment
            or flow.status not in (ApprovalWorkflowStatus.CANCELLED, ApprovalWorkflowStatus.REJECTED)):
        return None
    ending = {END_REASON_WITHDRAWN: "WITHDRAWN", END_REASON_READING_CHANGED: "READING_CHANGED"}.get(
        flow.end_reason, str(flow.status))
    return {"ending": ending,
            "retrial": Judgment.objects.filter(retrial_of_id=judgment.pk).order_by("-created_at").first()}


def tell_sealer(flow, retrial=None) -> None:
    """The officer who sealed the case hears how its approval ended, after commit: passed, refused, or refused and
    heard again (the notice then opens the new case). `ApprovalWorkflow._finish` calls it."""
    judgment = flow.judgment
    if judgment is None or judgment.concluded_by_id is None:
        return
    kind = ("judgment_approval_passed" if flow.status == "COMPLETED"
            else "judgment_approval_rejected_reopened" if retrial is not None else "judgment_approval_rejected")
    params = {"soul": judgment.soul.name, "case": judgment.case_number}
    if retrial is not None:
        params["retrial"] = retrial.case_number
    claims.notify_after_commit([judgment.concluded_by_id], "JUDGMENT_COMPLETED", kind,
                               (retrial or judgment).pk, params)


def tell_starter(flow) -> None:
    """The officer who started a flow by hand hears how it ended, after commit — unless they decided its last stop."""
    last = flow.nodes.filter(decided_at__isnull=False, approver__isnull=False).order_by("-decided_at").first()
    if flow.create_user_id is None or (last is not None and last.approver_id == flow.create_user_id):
        return
    kind = "workflow_finished_passed" if flow.status == "COMPLETED" else "workflow_finished_rejected"
    claims.notify_after_commit([flow.create_user_id], "WORKFLOW_ASSIGNED", kind, flow.pk,
                               {"soul": flow.soul.name, "workflow": flow.workflow_name,
                                "workflow_en": flow.workflow_name_en}, related_resource="workflow")


def has_retrial(judgment) -> bool:
    """A case opened to hear this one again (`retrial_of`) and not withdrawn."""
    return Judgment.objects.filter(retrial_of_id=judgment.pk).exists()


def stands(judgment) -> bool:
    """Whether this concluded case still decides anything: not one that called for a new hearing (RETRY, a wavering
    scale), not one whose approval ended without passing, not one already heard again."""
    if judgment.kind != JudgmentKind.ORIGINAL:
        return True
    return not (hears_again(case_civilization(judgment), judgment.verdict)
                or voided(judgment) is not None or has_retrial(judgment))


def reweigh_after_rejection(flow, because: str = "REJECTED") -> Judgment | None:
    """A station refused an original judgment's approval flow: the case is heard again (user 2026-10-27 for the
    Egyptian weighing; 2026-10-29 for every civilization's original judgment).

    The refused conclusion placed nothing yet — its disposition cannot execute before the flow completes
    (`unfinished_flow`) — so it is withdrawn: the disposition and the sentence plan it opened are voided by the system (soft-deleted, not
    in the recycle bin, not restorable), the soul takes the system-only edge DISPOSED → JUDGING, and a new case (`retrial_of`, same
    method) is opened with JUDGMENT_INITIATED. Same transaction as the decision that rejected the flow. Returns None, leaving the old
    way out (reopen or appeal), when the soul was already placed or the case is not a concluded original.

    `because="CANCELLED"`: a hall lead reopening a case whose flow a cancelled cross-realm judgment ended
    (`JudgmentViewSet.reopen_cancelled`, rbac-be1 2026-10-29) — the same withdrawal, otherwise that disposition
    is held at `approval_cancelled` for good.
    """
    judgment = flow.judgment
    return None if judgment is None else _hear_again(judgment, because)


def _hear_again(judgment, because) -> Judgment | None:
    """`reweigh_after_rejection` on the judgment itself: the void, the way back to JUDGING and the new case."""
    if judgment.kind != JudgmentKind.ORIGINAL or not judgment.is_final:
        return None
    # Once (flow walk 2026-11-12 F-JUDG-02): a case already heard again is not withdrawn a second time. A CANCELLED
    # flow stays CANCELLED, so without this `reopen-cancelled` reopened it again after the retrial concluded —
    # the soul back in JUDGING, a third case open, and the retrial's own disposition / plan / flow still live.
    if has_retrial(judgment):
        return None
    from apps.core.recycle_bin import system_void
    from apps.disposition.models import Disposition
    from apps.sentence_plan.models import SentenceNode, SentencePlan
    from apps.souls.models import Soul, SoulState

    soul = Soul.lock(judgment.soul_id)
    dispositions = Disposition.all_objects.filter(judgment_id=judgment.pk, is_deleted=False)
    # LOST too (review K): a soul that went missing in transit while the flow ran was never placed — its disposition
    # is unexecuted — and used to leave the disposition stuck at `approval_rejected`.
    if (soul.current_state not in (SoulState.DISPOSED, SoulState.LOST)
            or dispositions.filter(is_executed=True).exists()):
        return None
    from apps.tenants import shard_saga

    if soul.is_residing and not shard_saga.held(soul):
        # Sharding stage 4, D6: the soul resides in another civilization (dispatched by hand while the flow ran) and
        # its row is written on that master, which this home hall's transaction does not hold -- the soul cannot go
        # back to JUDGING here. Before anything is written; the decision that refused the flow rolls back with it.
        raise WeighingRefusedError(f"Soul {soul.pk} resides in another civilization; return it home before its case "
                                   f"is heard again", "soul_residing", status=409)
    # The withdrawn conclusion's appeals go with it (2026-10-29): an appeal still open would otherwise amend a
    # verdict that no longer stands. Voided like a devoured soul's (`appeals.void_open_appeals`), same transaction.
    from apps.judgment import appeals

    appeals.void_open_appeals(soul, judgment_id=judgment.pk, because="case_reopened",
                              end_reason=appeals.END_REASON_REOPENED)
    # The soul leaves the station the withdrawn disposition put it in (2026-10-29): its path went there when the
    # disposition was written (`SoulPathService.enter`) and must not stay open once the disposition is void.
    from apps.realms.path import SoulPathService

    for realm in {d.destination_realm for d in dispositions.select_related("destination_realm")}:
        if realm is not None:
            SoulPathService.leave(soul, realm=realm)
    # A system void, not a deletion: out of the recycle bin and never restorable (user 2026-10-27).
    plan_ids = list(SentencePlan.all_objects.filter(origin_judgment_id=judgment.pk, is_deleted=False)
                    .values_list("pk", flat=True))
    why = {"REJECTED": "weighing_rejected", "WITHDRAWN": "seal_withdrawn",
           "READING_CHANGED": "reading_changed"}.get(because, "approval_cancelled")
    why = f"{why}:{judgment.pk}"
    void = system_void(SentenceNode.all_objects.filter(plan_id__in=plan_ids, is_deleted=False), why)
    system_void(SentencePlan.all_objects.filter(pk__in=plan_ids), why, void)
    system_void(dispositions, why, void)
    # The state machine's system-only edge (Soul.SYSTEM_ONLY_TRANSITIONS); it writes STATE_CHANGED itself.
    if not soul.transition_to(SoulState.JUDGING, f"Approval flow {because.lower()}", system="weighing_rejected"):
        # A business refusal, not a crash (2026-10-29): the decision that refused the flow is rolled back and
        # answered 409 with this code (`workflow/views.py::_hook_refusals`).
        raise WeighingRefusedError(f"Soul {soul.pk} could not go back to JUDGING after its approval flow was "
                                   f"rejected", "soul_cannot_reopen", status=409)
    retrial = open_retrial(judgment, reason=because, method=judgment.judgment_method)
    # The case goes back to the officer who sealed it, unless they left or may no longer judge. A seal withdrawn is
    # settled by `withdraw_conclusion`.
    if because != "WITHDRAWN" and claims.is_assignable(judgment.concluded_by, judgment.tenant_id):
        _claim_for(retrial, judgment.concluded_by)
    return retrial


def withdrawal_refusal(judgment, user=None) -> str | None:
    """Why the judge `user` may not withdraw this seal now (`withdraw_conclusion`), or None. No lock, no write:
    the serializer's `can_withdraw` asks the same question. `user=None` is an in-process caller (no seal-holder check).

    The window (user 2026-11-14): an ORIGINAL case concluded with its own approval flow, from the seal until the first
    approver acts. The disposition cannot execute before that flow completes (`unfinished_flow`), so nothing has
    happened to the soul yet. "Acted" is anything a person did on the flow after the seal: a decision, a 会签 signature,
    a 加签, a return (退回), a station skipped mid-way (`SkipKind.LATER`) — or an escalation, even a timer's.
    Not withdrawable, and why: a case concluded without a flow (a wavering scale / RETRY opens a new case at once and
    places nobody; 枉死城超度 is not an officer's seal; REOPEN / AMENDMENT change a plan through their
    own request), and a flow that merged a cross-realm judgment (other halls sit on it; cancel that bench instead).

    An early death (user 2027-01-01) is nobody's seal either: it was concluded by its mark. A mark made in error is
    taken back by the hall lead (`judgment.assign`) while the soul has not been sent on (its disposition not executed).
    """
    from apps.workflow.models import ApprovalWorkflowStatus, NodeStatus, SkipKind

    if judgment.kind != JudgmentKind.ORIGINAL or not judgment.is_final:
        return "not_withdrawable"
    if judgment.duat_stage == DuatStage.EARLY_DEATH:
        if user is not None and not check_permission(user, "judgment.assign"):
            return "not_your_seal"
        if has_retrial(judgment):
            return "not_withdrawable"
        disposition = getattr(judgment, "disposition", None)
        return "cannot_withdraw" if disposition is None or disposition.is_executed else None
    if user is not None and judgment.concluded_by_id != user.pk:
        return "not_your_seal"
    flow = getattr(judgment, "approval_workflow", None)
    if (flow is None or not flow.decides_judgment or flow.is_deleted
            or flow.status not in (ApprovalWorkflowStatus.PENDING, ApprovalWorkflowStatus.IN_PROGRESS)):
        return "no_pending_flow"
    from apps.workflow import segments

    if segments.cross_of(flow) is not None:
        return "cross_judgment_merged"
    decided = (NodeStatus.APPROVED, NodeStatus.REJECTED, NodeStatus.ESCALATED)
    if flow.return_count or any(
            n.status in decided or n.approver_id is not None or n.signatures_json or n.cosigners_json
            or n.decision_history or n.skip_kind == SkipKind.LATER
            for n in flow.nodes.all()):
        return "approval_started"
    return None


_WITHDRAWAL_STATUS = {"not_your_seal": 403}
_WITHDRAWAL_MESSAGES = {
    "not_withdrawable": "Only a concluded original case can have its seal withdrawn.",
    "not_your_seal": "Only the officer who sealed this case can withdraw the seal.",
    "no_pending_flow": "This case has no approval flow still waiting; the seal cannot be withdrawn.",
    "cross_judgment_merged": "A cross-realm judgment sits on this case's flow; cancel that bench instead.",
    "approval_started": "An approver has already acted on this case's flow; the seal can no longer be withdrawn.",
    "cannot_withdraw": "The soul has already left the place the seal put it in; the seal cannot be withdrawn.",
}


def _refuse_withdrawal(code):
    raise WeighingRefusedError(_WITHDRAWAL_MESSAGES[code], code, status=_WITHDRAWAL_STATUS.get(code, 409))


def withdraw_conclusion(judgment, by=None, reason: str = "") -> Judgment:
    """The judge takes back their seal on an original case before any approver acted (user 2026-11-14).

    The same withdrawal a refused flow makes (`reweigh_after_rejection`): the flow ends CANCELLED
    (`END_REASON_WITHDRAWN`, its waiting stations skipped), the disposition and plan are voided, the soul goes back to
    JUDGING, and a new case (`retrial_of`) is opened — claimed by the judge who withdrew, so the case is back on their
    desk. The sealed judgment stays as it was: its verdict, citations and JUDGMENT_CONCLUDED event are the record of
    what was sealed and then withdrawn (JUDGMENT_CONCLUSION_WITHDRAWN, with the `reason` given), not rewritten.

    An early death marked in error goes the same way (`withdrawal_refusal`): the mark is cleared, and the new case sets
    out as the death would have without it — embalming, then the hall. It waits in the queue, claimed by nobody.

    One transaction, the event inside it. The judgment row and then the flow row are locked and the window re-checked
    under the locks, so a withdrawal racing an approver's decision either lands first (the decision then finds the flow
    CANCELLED) or is refused 409 `approval_started`. Refusals: `WeighingRefusedError` with the codes of
    `withdrawal_refusal` (403 `not_your_seal`, the rest 409), plus 409 `cannot_withdraw` when the soul moved on.
    """
    from django.db import transaction

    from apps.events.models import EventType
    from apps.events.services import EventService
    from apps.workflow.models import END_REASON_WITHDRAWN

    with transaction.atomic():
        locked = claims._lock(judgment.pk)
        flow = getattr(locked, "approval_workflow", None)
        if flow is not None:
            flow._lock_and_reload()
        code = withdrawal_refusal(locked, by)
        if code is not None:
            _refuse_withdrawal(code)
        early_death = locked.duat_stage == DuatStage.EARLY_DEATH
        if not early_death:
            flow.terminate(user=by, reason=reason or "seal withdrawn", end_reason=END_REASON_WITHDRAWN)
        retrial = _hear_again(locked, "WITHDRAWN")
        if retrial is None:
            _refuse_withdrawal("cannot_withdraw")
        if early_death:
            retrial.soul.unmark_early_death(retrial)
        elif by is not None:
            _claim_for(retrial, by)
        EventService.log(locked.soul, EventType.JUDGMENT_CONCLUSION_WITHDRAWN, {
            "judgment_id": str(locked.pk), "verdict": locked.verdict, "workflow_id": str(flow.pk) if flow else None,
            "retrial_id": str(retrial.pk), "reason": reason,
        }, getattr(by, "username", None) or "system")
    return retrial


def origin_flow_open(*, judgment=None, soul=None) -> bool:
    """An original judgment's own approval flow is still running (PENDING / IN_PROGRESS) — for `judgment`, or for
    any original judgment of `soul` (user 2026-10-29, review B and R). Until it ends, the conclusion is not final
    in fact: no appeal, no escalated appeal, no rebirth (`origin_flow_open`). A flow that ended — completed,
    refused, cancelled — does not count: a refusal reopens the case (`reweigh_after_rejection`)."""
    from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus, judgment_deciding

    flows = judgment_deciding(ApprovalWorkflow._base_manager.filter(
        judgment__kind=JudgmentKind.ORIGINAL, is_deleted=False,
        status__in=(ApprovalWorkflowStatus.PENDING, ApprovalWorkflowStatus.IN_PROGRESS)))
    if judgment is not None:
        flows = flows.filter(judgment_id=judgment.pk)
    else:
        flows = flows.filter(soul_id=soul.pk)
    return flows.exists()


_UNREAD = object()


def unfinished_flow(disposition, flow_status=_UNREAD) -> str | None:
    """Why this disposition may not execute yet, or None (user 2026-10-29; Egypt: docs/02 §2.1, §5.1–5.2).

    An original judgment's disposition waits for its approval flow to be COMPLETED. Egypt's is the weighing flow
    (Thoth reads, the tribunal confirms, Horus leads, Osiris receives — or Ammit devours): `weighing_in_progress`
    / `weighing_rejected`; every other civilization's: `approval_in_progress` / `approval_rejected`. A refused flow
    normally withdraws its disposition and opens a new case (`reweigh_after_rejection`); the `…_rejected` code is
    the one that could not (the soul already placed: reopen or appeal). A case concluded without a flow (before
    this rule, an early death, or not an original) is not held. `flow_status` is the flow's status when the caller
    already read it (the list's `judgment_flow_status` annotation; None = no flow).
    """
    from apps.core.shard_reads import related_of

    # Where they are: a disposition with no hall (D2) lives on control, its judgment and realm on their hall's shard.
    judgment = related_of(disposition, "judgment")
    # A wavering scale sends the soul nowhere (02 §5.3): a disposition written before that rule, parked at
    # the Duat entry by an undecided Egyptian verdict, must not execute into SETTLED at no station.
    realm = related_of(disposition, "destination_realm")
    if (judgment is not None and judgment.civilization == "EGYPTIAN"
            and realm is not None and realm.realm_code == "EG_DUAT_ENTRY"):
        return "weighing_wavers"
    if judgment is None or judgment.kind != JudgmentKind.ORIGINAL:
        return None
    from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus

    if flow_status is _UNREAD:
        # A flow started by hand naming the judgment does not hold it (`ApprovalWorkflow.decides_judgment`).
        flow = ApprovalWorkflow.objects.filter(judgment=judgment).first()
        flow_status = flow.status if flow is not None and flow.decides_judgment else None
    if flow_status is None or flow_status == ApprovalWorkflowStatus.COMPLETED:
        return None
    if flow_status == ApprovalWorkflowStatus.CANCELLED:
        # Ended by a cancelled cross-realm judgment (review C): not passed, so not released.
        return "approval_cancelled"
    prefix = "weighing" if applies(judgment) else "approval"
    return f"{prefix}_rejected" if flow_status == ApprovalWorkflowStatus.REJECTED else f"{prefix}_in_progress"
