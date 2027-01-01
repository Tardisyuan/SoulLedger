"""Whom three case types may be started for, and what their end leaves behind (user 2026-12-31).

CANONIZATION, PURGATORY_REVIEW and HERESY_TRIAL are about a fact of the soul, not about a verdict. Off the shelf from
2026-12-30 because they checked nobody and left nothing; each now has a rule for its subject (`refusal`) and an outcome
(`on_finished`). Keyed by case type: which civilization has the type is `VALID_CASE_TYPES_BY_CIVILIZATION`'s to say.
"""
from apps.core.dates import hall_today
from apps.core.problems import Refusal
from apps.disposition.expiry import ascend_from_purgatory, effective_term_start, has_served_a_tenth
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.events.services import EventService
from apps.judgment import claims
from apps.judgment.models import OPEN_Q, Judgment, JudgmentKind
from apps.realms.models import SoulPathEntry, realm_by_code
from apps.souls.models import Soul, SoulState
from apps.workflow.models import (
    END_REASON_TERM_SERVED,
    SYSTEM_END_REASONS,
    TERMINAL_WORKFLOW_STATUSES,
    ApprovalWorkflow,
    ApprovalWorkflowStatus,
    CaseType,
)


class SubjectRefusedError(Refusal):
    """This soul is not one this case type may be started for. Nothing was written."""

    status = 409


def _stands_in(soul, realm_id) -> bool:
    return realm_id is not None and SoulPathEntry.all_objects.filter(
        soul_id=soul.pk, realm_id=realm_id, left_at__isnull=True).exists()


def _purgatory_term(soul_id):
    """The soul's latest executed purgatory disposition."""
    return (Disposition.all_objects.select_related("destination_realm", "soul")
            .filter(soul_id=soul_id, is_executed=True, is_deleted=False, destination_realm__realm_type="PURGATORY")
            .order_by("-executed_at").first())


def _open_original(soul):
    return Judgment.all_objects.filter(OPEN_Q, soul_id=soul.pk, tenant_id=soul.tenant_id, kind=JudgmentKind.ORIGINAL)


def lock_case(soul, case_type) -> None:
    """The open case a heresy trial will hold, locked BEFORE the soul -- the order a conclusion takes them in, so of a
    conclusion and a trial starting together the second sees the first."""
    if case_type == CaseType.HERESY_TRIAL:
        list(_open_original(soul).select_for_update(of=("self",)).order_by("pk"))


#: Heaven by way of either flow is closed to a denial of immortality nobody recorded as repented (user 2027-01-01).
HERESY_REFUSAL = ("heresy_unrepented", "This soul is recorded as denying immortality and not as having repented it")


def _serving_in_purgatory(soul):
    term = _purgatory_term(soul.pk)
    if term is None or term.expired_at is not None or not _stands_in(soul, term.destination_realm_id):
        return "purgatory_review_not_serving", "A purgatory review is for a soul serving its term in purgatory now"
    if soul.unrepented_heresy:
        return HERESY_REFUSAL
    start = effective_term_start((term.term_start_year, term.term_start_month, term.term_start_day), term.executed_at)
    if not has_served_a_tenth(start, term.sentence_years, hall_today(soul.tenant), term.lost_days):
        return "purgatory_review_too_early", "A purgatory review waits until a tenth of the term has been served"
    return None


def _in_heaven_and_not_canonized(soul):
    if soul.canonized_at is not None:
        return "already_canonized", "This soul has already been canonized"
    if soul.unrepented_heresy:
        return HERESY_REFUSAL
    heaven = realm_by_code(DispositionService.EU_HEAVEN, tenant_id=soul.tenant_id)
    # SETTLED: the path enters heaven when the disposition is written, before its flow passes and it is executed.
    if (soul.is_residing or soul.current_state != SoulState.SETTLED
            or not _stands_in(soul, heaven.pk if heaven is not None else None)):
        return "canonization_not_in_heaven", "Only a soul of this hall that is already in heaven can be canonized"
    return None


def _case_still_open(soul):
    if not _open_original(soul).exists():
        return "heresy_trial_no_open_case", "A heresy trial is for a soul whose original case is still open"
    return None


SUBJECT_RULES = {
    CaseType.PURGATORY_REVIEW: _serving_in_purgatory,
    CaseType.CANONIZATION: _in_heaven_and_not_canonized,
    CaseType.HERESY_TRIAL: _case_still_open,
}


def refusal(soul, case_type) -> SubjectRefusedError | None:
    """Why `case_type` cannot be started for `soul` now, or None (always None for a type with no rule here)."""
    rule = SUBJECT_RULES.get(case_type)
    refused = rule(soul) if rule is not None else None
    return SubjectRefusedError(refused[1], refused[0]) if refused else None


def _purgatory_review_ended(flow, passed, now) -> None:
    """炼狱复核 approved (天堂准入): the soul's purgatory counts as served and it goes up to heaven
    (user decision 2026-10-27; docs/01_欧洲 §1.2). Refused: it stays and serves on."""
    disposition = _purgatory_term(flow.soul_id) if passed else None
    if disposition is not None and ascend_from_purgatory(disposition, via="PURGATORY_REVIEW"):
        if disposition.expired_at is None:
            Disposition.all_objects.filter(pk=disposition.pk).update(expired_at=now)
        # 复核通过算服满(同上):受刑中的那一站结束,计划往下走(用户 2026-10-29)。
        DispositionService.finish_serving(disposition)


def end_purgatory_reviews(soul) -> None:
    """The term was served out and the soul went up (`ascend_from_purgatory`): a review still running has nothing left to
    decide. It ends CANCELLED in the caller's transaction; whoever its stop waited for, and its starter, hear of it."""
    from apps.workflow.services import WorkflowService  # cycle: services imports this module

    for flow in ApprovalWorkflow.all_objects.filter(
            soul_id=soul.pk, case_type=CaseType.PURGATORY_REVIEW).exclude(status__in=TERMINAL_WORKFLOW_STATUSES):
        told = {flow.create_user_id} - {None}
        if flow.current_node is not None:
            told |= {u.pk for u in WorkflowService.designated_users(flow.current_node, flow.tenant_id)}
        if flow.terminate(reason="purgatory term served", end_reason=END_REASON_TERM_SERVED):
            claims.notify_after_commit(
                sorted(told), "WORKFLOW_ASSIGNED", "workflow_purgatory_served", flow.pk,
                {"soul": soul.name, "workflow": flow.workflow_name, "workflow_en": flow.workflow_name_en},
                related_resource="workflow")


def _canonization_ended(flow, passed, now) -> None:
    """Approved: the soul is recorded as canonized, dated. Refused: nothing but the flow itself."""
    if not passed:
        return
    soul = Soul.lock(flow.soul_id)
    if refusal(soul, CaseType.CANONIZATION) is not None:
        return  # a flow from before the subject was checked, or the soul left heaven meanwhile
    soul.canonized_at = now
    soul.save(update_fields=["canonized_at"])
    EventService.log(soul, "SOUL_CANONIZED", {"workflow_id": str(flow.pk), "canonized_at": now.isoformat()})


def record_repentance(flow, repented: bool) -> None:
    """What an approver of a heresy trial found about repentance before death, written with the decision (its
    transaction). Read only once the trial upholds the denial; a refused trial clears it (`_heresy_trial_ended`)."""
    lock_case(flow.soul, CaseType.HERESY_TRIAL)
    soul = Soul.lock(flow.soul_id)
    if _case_still_open(soul) is None:
        soul.denial_repented = repented
        soul.save(update_fields=["denial_repented"])


def _heresy_trial_ended(flow, passed, now) -> None:
    """The ruling is written to the register: approved confirms the denial of immortality, refused clears it, and with
    it the repentance (`record_repentance`).

    Only while the original case is open. A verdict sealed meanwhile (sealing waits for the trial, `claims
    .assert_concludable`, but a flow from before that rule may still be running) rested on the register as it stood,
    so then the event says `applied: false` and the register is left alone."""
    lock_case(flow.soul, CaseType.HERESY_TRIAL)
    soul = Soul.lock(flow.soul_id)
    applied = _case_still_open(soul) is None
    if applied:
        soul.denied_immortality = passed
        soul.denial_repented = soul.denial_repented if passed else None
        soul.save(update_fields=["denied_immortality", "denial_repented"])
    EventService.log(soul, "HERESY_TRIAL_DECIDED", {
        "workflow_id": str(flow.pk), "denied_immortality": passed, "denial_repented": soul.denial_repented,
        "applied": applied})


_OUTCOMES = {
    CaseType.PURGATORY_REVIEW: _purgatory_review_ended,
    CaseType.CANONIZATION: _canonization_ended,
    CaseType.HERESY_TRIAL: _heresy_trial_ended,
}


def on_finished(flow, status, end_reason, now) -> None:
    """`ApprovalWorkflow._finish`, in the deciding transaction; not called for a cancelled flow. An end the engine
    wrote on nobody's decision (`SYSTEM_END_REASONS`) decides nothing here either."""
    outcome = _OUTCOMES.get(flow.case_type)
    if outcome is not None and end_reason not in SYSTEM_END_REASONS:
        outcome(flow, status == ApprovalWorkflowStatus.COMPLETED, now)
