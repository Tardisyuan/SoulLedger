"""Stable machine codes for "why can't this user decide this node right now".

One answer, asked by both `approve_node` (to label its refusals) and the
officer app's item detail (to say whether the buttons should be there at all).

    already_handled     the node is no longer PENDING; `handled_by` names who
    deadline_passed     the node's timeout fired (auto-rejected, or re-routed)
    signed_elsewhere    炼狱复核 / 封圣审查: this user decided another stop of the flow (2-R10)
    original_judge      an appeal's flow: this user decided, or had claimed, the judgment appealed (2-R5)
    upheld_on_review    an appeal's flow: this user upheld the judgment on its review (user 2027-01-01)
    permission_changed  the node is still open but this user no longer fills it
"""
from __future__ import annotations

from apps.workflow import stand_in


def person(user) -> dict | None:
    if user is None:
        return None
    return {"id": user.pk, "name": getattr(user, "display_name", "") or user.username}


def handled_by(node) -> dict | None:
    """Who decided `node`. A countersign node answers with its latest signer."""
    if node.approver_id:
        return person(node.approver)
    signatures = node.signatures_json or []
    if signatures:
        last = signatures[-1]
        return {"id": last.get("user_id"), "name": last.get("user_name", "")}
    return None


#: What `services.decide` says where "only the approver this stop names" is not the reason.
SAID = {
    "original_judge": "原判由你作出或经手，这条申诉流程的每一站都要由别人来审。",
    "signed_elsewhere": "你已经审过这条流程的另一站：每一站要由不同的人来审。",
    "upheld_on_review": "你复核这份申诉时判了维持原判，不能再审它的上诉流程，这一站要由别人来审。",
}


def block_for(node, user) -> tuple[str, dict] | None:
    """None when `user` may decide `node`; else `(code, extra_fields)`."""
    from apps.perm.checker import check_permission
    from apps.workflow.models import NodeStatus

    if node.status != NodeStatus.PENDING:
        if node.timed_out_at is not None and node.approver_id is None:
            return "deadline_passed", {}
        return "already_handled", {"handled_by": handled_by(node)}
    if check_permission(user, "workflow.approve") and node.can_approve(user):
        return None
    if user.pk in stand_in.upheld_by_ids(node.workflow):  # also in `recused_ids`: the nearer reason first
        return "upheld_on_review", {}
    if user.pk in stand_in.recused_ids(node.workflow):
        return "original_judge", {}
    if user.pk in stand_in.signed_elsewhere(node):
        return "signed_elsewhere", {}
    if node.timed_out_at is not None:
        return "deadline_passed", {}
    return "permission_changed", {}
