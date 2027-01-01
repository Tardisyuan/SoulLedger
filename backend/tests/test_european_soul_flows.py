"""封圣审查 / 炼狱复核 / 异端审判: a checked subject and a real outcome (user 2026-12-31; apps/workflow/subjects.py).

The roads walked end to end are in `test_main_lines.py`, the wrong soul at every door in
`test_workflow_manual_start.py`; here is what a refusal, a cancellation, a clock and a sealed case do NOT leave.
"""
import datetime

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from apps.disposition import expiry
from apps.disposition.models import Disposition
from apps.events.models import SoulEvent
from apps.judgment import claims
from apps.judgment.models import Judgment
from apps.notifications.models import UserNotification
from apps.realms.models import Realm, SoulPathEntry
from apps.realms.path import SoulPathService
from apps.souls.models import Soul, SoulState
from apps.workflow import timeouts
from apps.workflow.models import ApprovalNode, ApprovalWorkflow
from apps.workflow.services import WorkflowInProgressError, WorkflowService
from apps.workflow.subjects import SubjectRefusedError, refusal
from tests import sentence_plan_support as sp
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db


@pytest.fixture
def eu():
    return sp.tenant("EU_HEAVEN_HELL")


def _realm(eu, code, kind):
    return Realm.all_objects.get_or_create(realm_code=code, tenant=eu, defaults={
        "civilization": "EUROPEAN", "name_local": code, "realm_type": kind})[0]


def _standing_in(eu, code, kind, state=SoulState.SETTLED, **disposition):
    soul = Soul.objects.create(name=f"{code}魂", tenant=eu)
    Soul.objects.filter(pk=soul.pk).update(current_state=state)
    realm = _realm(eu, code, kind)
    Disposition.objects.create(soul=soul, tenant=eu, destination_realm=realm, **{
        "is_executed": True, "executed_at": timezone.now(), **disposition})
    SoulPathService.enter(soul, realm, tenant_id=eu.pk)
    return Soul.objects.get(pk=soul.pk)


def _on_trial(eu, denied=None):
    soul = Soul.objects.create(name="受审魂", tenant=eu, current_state=SoulState.JUDGING, denied_immortality=denied)
    case = Judgment.objects.create(soul=soul, civilization="EUROPEAN", court="—", tenant=eu)
    return soul, case


def _start(soul, case_type):
    return WorkflowService.start_workflow(soul, case_type=case_type, tenant=soul.tenant, manually_started=True)


def _pass(flow):
    while flow.current_node_id is not None:
        assert flow.complete_node(flow.current_node_id, "PASSED")
        flow.refresh_from_db()
    assert flow.status == "COMPLETED"


def _refuse(flow):
    assert flow.complete_node(flow.current_node_id, "FAILED")
    flow.refresh_from_db()
    assert flow.status == "REJECTED"


def _events(soul, event_type):
    return SoulEvent.objects.filter(soul=soul, event_type=event_type)


def _code(soul, case_type):
    refused = refusal(soul, case_type)
    return refused.code if refused else None


def test_only_a_soul_serving_in_purgatory_is_reviewed(eu):
    now = timezone.now()
    assert _code(_standing_in(eu, "EU_PURGATORY", "PURGATORY"), "PURGATORY_REVIEW") is None
    for elsewhere in (
        _standing_in(eu, "EU_HELL_2ND", "HELL"), _standing_in(eu, "EU_HEAVEN", "BLISS"),
        _standing_in(eu, "EU_PURGATORY", "PURGATORY", is_executed=False, executed_at=None),
        _standing_in(eu, "EU_PURGATORY", "PURGATORY", expired_at=now),
    ):
        assert _code(elsewhere, "PURGATORY_REVIEW") == "purgatory_review_not_serving"
        with pytest.raises(SubjectRefusedError):
            _start(elsewhere, "PURGATORY_REVIEW")
    assert not ApprovalWorkflow.objects.exists()


def test_a_refused_purgatory_review_leaves_the_soul_where_it_is(eu):
    soul = _standing_in(eu, "EU_PURGATORY", "PURGATORY")
    _realm(eu, "EU_HEAVEN", "BLISS")
    _refuse(_start(soul, "PURGATORY_REVIEW"))
    assert SoulPathEntry.all_objects.get(soul_id=soul.pk, left_at__isnull=True).realm.realm_code == "EU_PURGATORY"
    assert not _events(soul, "PURGATORY_ASCENDED").exists()


def test_only_a_soul_already_in_heaven_is_canonized(eu):
    assert _code(_standing_in(eu, "EU_HEAVEN", "BLISS"), "CANONIZATION") is None
    # The path enters heaven when the verdict is sealed; until it is executed the soul is DISPOSED.
    for not_there in (_standing_in(eu, "EU_HEAVEN", "BLISS", state=SoulState.DISPOSED, is_executed=False),
                      _standing_in(eu, "EU_HELL_2ND", "HELL")):
        assert _code(not_there, "CANONIZATION") == "canonization_not_in_heaven"


def test_a_refused_canonization_leaves_nothing_but_the_flow(eu):
    soul = _standing_in(eu, "EU_HEAVEN", "BLISS")
    _refuse(_start(soul, "CANONIZATION"))
    assert Soul.objects.get(pk=soul.pk).canonized_at is None
    assert not _events(soul, "SOUL_CANONIZED").exists()
    _pass(_start(soul, "CANONIZATION"))  # a refusal bars nothing: it may be asked again
    assert Soul.objects.get(pk=soul.pk).canonized_at is not None
    assert _events(soul, "SOUL_CANONIZED").count() == 1


def test_a_canonization_already_running_for_the_damned_canonizes_nobody(eu):
    """Started before the subject was checked: it runs on, and its end writes nothing on the soul."""
    soul = _standing_in(eu, "EU_HEAVEN", "BLISS")
    flow = _start(soul, "CANONIZATION")
    SoulPathService.enter(soul, _realm(eu, "EU_HELL_2ND", "HELL"), tenant_id=eu.pk)
    _pass(flow)
    assert Soul.objects.get(pk=soul.pk).canonized_at is None
    assert not _events(soul, "SOUL_CANONIZED").exists()


@pytest.mark.parametrize("was", [None, True, False])
def test_a_person_refusing_the_heresy_trial_clears_the_register(eu, was):
    soul, _case = _on_trial(eu, denied=was)
    _refuse(_start(soul, "HERESY_TRIAL"))
    assert Soul.objects.get(pk=soul.pk).denied_immortality is False
    assert _events(soul, "HERESY_TRIAL_DECIDED").get().payload["denied_immortality"] is False


def _heretic(soul, repented=None):
    Soul.objects.filter(pk=soul.pk).update(denied_immortality=True, denial_repented=repented)
    return Soul.objects.get(pk=soul.pk)


@pytest.mark.parametrize(("code", "kind", "case_type"), [
    ("EU_PURGATORY", "PURGATORY", "PURGATORY_REVIEW"), ("EU_HEAVEN", "BLISS", "CANONIZATION")])
def test_no_flow_leads_an_unrepented_heretic_to_heaven(eu, code, kind, case_type):
    """User 2027-01-01: the register may say so after the verdict. Repented, both flows are open again."""
    soul = _heretic(_standing_in(eu, code, kind))
    assert _code(soul, case_type) == "heresy_unrepented"
    assert _code(_heretic(soul, repented=True), case_type) is None


def test_a_heresy_registered_while_a_purgatory_review_runs_keeps_the_soul_there(eu):
    soul = _standing_in(eu, "EU_PURGATORY", "PURGATORY")
    _realm(eu, "EU_HEAVEN", "BLISS")
    flow = _start(soul, "PURGATORY_REVIEW")
    _heretic(soul)
    _pass(ApprovalWorkflow.objects.get(pk=flow.pk))
    assert SoulPathEntry.all_objects.get(soul_id=soul.pk, left_at__isnull=True).realm.realm_code == "EU_PURGATORY"
    assert not _events(soul, "PURGATORY_ASCENDED").exists()


def test_a_term_served_out_ends_the_purgatory_review_still_running(eu, django_capture_on_commit_callbacks):
    """It used to stay IN_PROGRESS for a soul in heaven, every stop still approvable to no effect (复查 3 小4)."""
    michael = sp.officer("eu_review_judge", "JUDGE", eu)
    starter = sp.officer("eu_review_starter", "MODERATOR", eu)
    soul = _standing_in(eu, "EU_PURGATORY", "PURGATORY", sentence_years=1,
                        executed_at=timezone.now() - datetime.timedelta(days=400))
    _realm(eu, "EU_HEAVEN", "BLISS")
    flow = _start(soul, "PURGATORY_REVIEW")
    ApprovalWorkflow.objects.filter(pk=flow.pk).update(create_user=starter)
    ApprovalNode.objects.filter(pk=flow.current_node_id).update(
        approver_type="ROLE", approver_role="JUDGE", approver_actor=None)
    term = Disposition.objects.get(soul=soul)
    with django_capture_on_commit_callbacks(execute=True):
        assert expiry.ascend_from_purgatory(term, via="TERM_SERVED")
    flow = ApprovalWorkflow.objects.get(pk=flow.pk)
    assert (flow.status, flow.end_reason, flow.current_node_id) == ("CANCELLED", "TERM_SERVED", None)
    assert not flow.nodes.filter(status="PENDING").exists()
    told = UserNotification.objects.filter(params__kind="workflow_purgatory_served").values_list("user_id", flat=True)
    assert set(told) == {michael.pk, starter.pk}


def test_an_approved_purgatory_review_still_completes(eu):
    soul = _standing_in(eu, "EU_PURGATORY", "PURGATORY")
    _realm(eu, "EU_HEAVEN", "BLISS")
    _pass(_start(soul, "PURGATORY_REVIEW"))
    assert _events(soul, "PURGATORY_ASCENDED").get().payload["via"] == "PURGATORY_REVIEW"


def test_the_approver_of_a_heresy_trial_rules_on_the_repentance_too(eu):
    from apps.workflow.services import decide

    soul, _case = _on_trial(eu)
    flow = _start(soul, "HERESY_TRIAL")
    judge = sp.officer("eu_trial_judge", "JUDGE", eu)
    decide(flow, judge, "PASSED", denial_repented=True)
    flow.refresh_from_db()
    while flow.current_node_id is not None:
        assert flow.complete_node(flow.current_node_id, "PASSED")
        flow.refresh_from_db()
    found = Soul.objects.get(pk=soul.pk)
    assert (found.denied_immortality, found.denial_repented) == (True, True)
    assert _events(soul, "HERESY_TRIAL_DECIDED").get().payload["denial_repented"] is True
    # A refused trial finds no denial, so nothing was repented either.
    other, _case = _on_trial(eu, denied=True)
    _refuse(_start(_heretic(other, repented=True), "HERESY_TRIAL"))
    assert Soul.objects.get(pk=other.pk).denial_repented is None


def test_a_cancelled_or_system_ended_trial_changes_nothing(eu):
    for end in (lambda flow: flow.terminate(reason="卡死"),
                lambda flow: flow._finish("REJECTED", timezone.now(), end_reason="SOUL_DEVOURED")):
        soul, case = _on_trial(eu, denied=True)
        flow = _start(soul, "HERESY_TRIAL")
        end(flow)
        assert Soul.objects.get(pk=soul.pk).denied_immortality is True
        assert not _events(soul, "HERESY_TRIAL_DECIDED").exists()
        claims.assert_concludable(claims._lock(case.pk))  # the case is no longer held


def test_a_clock_does_not_clear_the_register(eu):
    """AUTO_REJECT is nobody's refusal: the stop goes up to the hall's administrator instead."""
    soul, _case = _on_trial(eu, denied=True)
    flow = _start(soul, "HERESY_TRIAL")
    ApprovalNode.objects.filter(pk=flow.current_node_id).update(
        timeout_hours=1, timeout_action="AUTO_REJECT", activated_at=timezone.now() - datetime.timedelta(hours=2))
    timeouts.process_due(tenant_id=eu.pk)
    flow.refresh_from_db()
    assert flow.status == "IN_PROGRESS" and flow.current_node.approver_role == "ADMIN"
    assert Soul.objects.get(pk=soul.pk).denied_immortality is True


@pytest.mark.parametrize("end", [_pass, _refuse])
def test_a_ruling_after_the_verdict_leaves_the_register_the_verdict_relied_on(eu, end):
    """A trial that was running before sealing waited for it: the case is sealed under it."""
    soul, case = _on_trial(eu, denied=None)
    flow = _start(soul, "HERESY_TRIAL")
    Judgment.objects.filter(pk=case.pk).update(verdict="PASSED", is_final=True)
    end(flow)
    assert Soul.objects.get(pk=soul.pk).denied_immortality is None
    assert _events(soul, "HERESY_TRIAL_DECIDED").get().payload["applied"] is False


def test_an_open_trial_holds_the_seal_for_every_caller_but_not_the_claim(eu):
    soul, case = _on_trial(eu)
    _other_soul, other = _on_trial(eu)
    judge = sp.officer("heresy_judge", "JUDGE", eu)
    _start(soul, "HERESY_TRIAL")
    with pytest.raises(claims.ClaimRefusedError) as refused:
        case.conclude("PASSED")  # in-process, no officer named
    assert (refused.value.code, refused.value.status) == ("heresy_trial_open", 409)
    case.refresh_from_db()
    assert case.verdict is None
    claims.claim(case.pk, judge)
    claims.assert_concludable(claims._lock(other.pk))

    client = officer_client(judge)
    rows = {row["id"]: row["conclude_refusal"] for row in client.get("/api/v1/judgment/").data["results"]}
    assert rows == {str(case.pk): "heresy_trial_open", str(other.pk): ""}


def test_the_queue_asks_about_trials_once_per_page(eu):
    client = officer_client(sp.officer("heresy_reader", "JUDGE", eu))

    def queries():
        with CaptureQueriesContext(connection) as seen:
            assert client.get("/api/v1/judgment/").status_code == 200
        return sum("HERESY_TRIAL" in q["sql"] for q in seen.captured_queries)

    _on_trial(eu)
    assert queries() == 1
    for _ in range(3):
        _on_trial(eu)
    assert queries() == 1


def test_one_open_flow_of_the_type_per_soul(eu):
    soul, _case = _on_trial(eu)
    first = _start(soul, "HERESY_TRIAL")  # no `exclusive` asked for: these types always are
    with pytest.raises(WorkflowInProgressError):
        _start(soul, "HERESY_TRIAL")
    first.terminate(reason="重来")
    _start(soul, "HERESY_TRIAL")


def test_the_register_is_still_editable_and_canonization_is_not(eu):
    soul, _case = _on_trial(eu)
    client = officer_client(sp.officer("heresy_admin", "ADMIN", eu))
    edited = client.patch(f"/api/v1/souls/{soul.pk}/", {
        "denied_immortality": True, "canonized_at": "2026-01-01T00:00:00Z"}, format="json")
    assert edited.status_code == 200, edited.data
    assert (edited.data["denied_immortality"], edited.data["canonized_at"]) == (True, None)
