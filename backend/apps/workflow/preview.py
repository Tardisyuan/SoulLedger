"""Who a template node's approver resolves to — without building a workflow.

THIS DOES NOT DECIDE ANYTHING. It calls `WorkflowService._resolve_approver`, the
method `_create_nodes` calls, with the same arguments `_create_nodes` would pass,
and describes the answer. A second resolver here would be a second opinion that
could disagree with the first in silence — the preview would show 米诺斯 while
the workflow went to SYSTEM. `tests/test_workflow_approver_preview.py` builds the
workflow for real and asserts the two agree, node for node.

What is returned is names and roles only: no user ids, no actor ids. The editor
needs to say "this node will go to 秦广王 (JUDGE), whom two accounts act as" —
not hand out keys to rows it cannot otherwise read.
"""
from __future__ import annotations

from apps.workflow import stand_in
from apps.workflow.node_shape import normalize_template_node

#: How many accounts to name per designation. The count is always exact; the
#: list is a sample, because a ROLE on a large tenant is hundreds of people.
USER_SAMPLE = 10


def _users(qs) -> tuple[list[dict], int]:
    qs = qs.filter(is_active=True).order_by("username")
    total = qs.count()
    sample = [
        {"display_name": u.display_name or u.username, "role": u.role}
        for u in qs[:USER_SAMPLE]
    ]
    return sample, total


def describe_assignment(assignment: dict, tenant) -> dict:
    """Describe the kwargs `_resolve_approver` returned, for a person to read."""
    from apps.authentication.models import User

    approver_type = assignment.get("approver_type", "SYSTEM")
    out = {
        "approver_type": approver_type,
        "actor": None,
        "role": None,
        "users": [],
        "user_count": 0,
    }
    if approver_type == "ACTOR":
        actor = assignment["approver_actor"]
        out["actor"] = {
            "name": actor.name,
            "name_zh": actor.name_zh,
            "role": actor.role,
        }
        out["users"], out["user_count"] = _users(
            User.objects.filter(pk__in=[u.pk for u in stand_in.holders(actor.pk)]))
    elif approver_type == "ROLE":
        role = assignment.get("approver_role") or ""
        out["role"] = role
        out["users"], out["user_count"] = _users(
            User.objects.filter(role=role, tenant=tenant)
        )
    return out


def preview_node(node_def: dict, civilization: str, tenant) -> dict:
    """What `_create_nodes` would assign for `node_def` in `tenant`/`civilization`."""
    from apps.workflow.services import WorkflowService

    node = normalize_template_node(node_def)
    kind = node.get("kind") or "APPROVAL"
    if kind == "END":
        # `_kind_columns` writes SYSTEM for 结束 whatever its label says.
        out = describe_assignment({"approver_type": "SYSTEM"}, tenant)
    else:
        assignment = WorkflowService._resolve_approver(node, civilization, tenant.pk)
        out = describe_assignment(assignment, tenant)
    out["kind"] = kind
    out["signers"] = []
    if kind == "COUNTERSIGN":
        # Each signer through the same resolver `_kind_columns` uses.
        for signer in node.get("signers") or []:
            if not isinstance(signer, dict):
                continue
            assignment = WorkflowService._resolve_approver(
                WorkflowService.signer_def(signer), civilization, tenant.pk
            )
            out["signers"].append(
                {"label": signer.get("label") or "", **describe_assignment(assignment, tenant)}
            )
    return out


def unstaffed_nodes(nodes: list, civilization: str, case_type: str, tenant) -> list[dict]:
    """The stations of a draft the people of `tenant` could not decide, as publish issues (user 2027-01-01):
    `nobody_can_act`, and for a 会签 that wants more different people than could sign it `too_few_signers` (`needs`,
    `has`). A 会签 slot that names nobody at all is refused even where the threshold could do without it: it was meant
    to be somebody.
    """
    from apps.workflow.services import WorkflowService  # cycle: services -> segments -> preview

    def named(node_def) -> dict:
        found = WorkflowService._resolve_approver(node_def, civilization, tenant.pk)
        actor = found.get("approver_actor")
        return {"actor_id": actor and actor.pk, "role": found.get("approver_role")}

    issues = []
    for raw in nodes:
        node = normalize_template_node(raw)
        kind = node.get("kind") or "APPROVAL"
        issue = {"node": str(node.get("id") or ""), "code": "nobody_can_act", "name": node["node_name"]}
        if kind == "APPROVAL":
            if not stand_in.can_be_filled(tenant, case_type, **named(node)):
                issues.append(issue)
        elif kind == "COUNTERSIGN":
            slots = [named(WorkflowService.signer_def(s)) for s in node.get("signers") or []]
            needs = node.get("threshold") or len(slots)
            if any(not slot["actor_id"] and not slot["role"] for slot in slots):
                issues.append(issue)
            elif (has := stand_in.most_signatures(tenant, case_type, slots)) < needs:
                issues.append({**issue, "code": "too_few_signers", "needs": needs, "has": has} if has else issue)
    return issues
