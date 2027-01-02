"""加签 (add a co-signer to the CURRENT node) -- distinct from 会签 (`countersign.py`).

A 会签 node is born with its signers. 加签 is done to a node that already has one
designated approver (an actor or a role): that approver adds a colleague, and the
colleague must also sign before the approver's own approval counts (前加签).

THE RULE, stated once:

    * only the node's designated approver adds, only while the node is PENDING
      and of kind APPROVAL (a 会签 node's signers ARE its designation);
    * the co-signer is an active, non-soul user of the SAME hall, not the adder,
      holding `workflow.approve`, not already a co-signer, and not someone who
      could already decide the node alone (a same-role colleague on a ROLE node);
    * a co-signer's approval is recorded and the node stays PENDING; a co-signer's
      refusal refuses the node, as any refusal does;
    * the designated approver's approval is refused (`cosigners_pending`) until
      every co-signer has signed. A refusal is never blocked;
    * a co-signer who has not signed can be taken off again — by the node's designated
      approver or the hall's ADMIN (flow walk 2026-11-12 F-JUDG-05): one who was
      deactivated, moved or lost `workflow.approve` would otherwise hold the node for
      good. A signature already given stays;
    * a node reopened by 驳回到 starts its round without co-signers (the last round's
      go into `decision_history`).

Entries of `ApprovalNode.cosigners_json`:
    {user_id, user_name, added_by_id, added_at, signed_at}   (signed_at null = owed)
"""
from __future__ import annotations

from django.utils import timezone

from apps.core.problems import Refusal

NOT_ALLOWED = "not_allowed"
NOT_FOUND = "not_found"
NOT_ELIGIBLE = "not_eligible"
DUPLICATE = "duplicate"


#: The rest (`not_eligible`, `duplicate`) are about the colleague named: 400.
_STATUS = {NOT_ALLOWED: 403, NOT_FOUND: 404}


class CosignRefusedError(Refusal):
    def __init__(self, code: str, detail: str):
        super().__init__(detail, code, _STATUS.get(code, 400))


def _slot(node, user):
    for entry in node.cosigners_json or []:
        if str(entry.get("user_id")) == str(user.pk):
            return entry
    return None


def already_signs(node, user) -> bool:
    """`user` is a co-signer of `node`, or can decide it alone: adding them is `duplicate`."""
    return _slot(node, user) is not None or node.can_approve(user)


def is_pending_cosigner(node, user) -> bool:
    entry = _slot(node, user)
    return entry is not None and not entry.get("signed_at")


def owes_signatures(node) -> bool:
    return any(not e.get("signed_at") for e in node.cosigners_json or [])


def sign(node, user) -> None:
    """Record `user`'s approval as co-signer (in memory; the caller saves)."""
    entry = _slot(node, user)
    entry["signed_at"] = timezone.now().isoformat()


def blocks_approval(node, user, passed: bool) -> bool:
    """True when `user` is the designated approver trying to pass a node that still owes co-signatures."""
    return bool(passed and owes_signatures(node) and _slot(node, user) is None)


def facts(node, user) -> dict:
    """What a screen shows about 加签 on `node` for `user`: who was added (and whether they signed), and
    the first signer still owed when that blocks THIS user's approval (None = approving is free)."""
    rows = [{"user_id": e.get("user_id"), "name": e.get("user_name", ""), "signed": bool(e.get("signed_at"))}
            for e in node.cosigners_json or []]
    owed = next((r for r in rows if not r["signed"]), None) if blocks_approval(node, user, True) else None
    return {"cosigners": rows, "waiting_on_cosigner": owed and {"id": owed["user_id"], "name": owed["name"]}}


def add(node, adder, candidate) -> dict:
    """Validate and append `candidate` as a co-signer of `node`. Raises CosignRefusedError.

    The caller holds the node lock and saves `cosigners_json`.
    """
    from apps.perm.checker import check_permission
    from apps.workflow.models import NodeKind, NodeStatus

    if node.status != NodeStatus.PENDING or node.kind != NodeKind.APPROVAL:
        raise CosignRefusedError(NOT_ALLOWED, "co-signers can only be added to a pending approval node")
    if _slot(node, adder) is not None or not node.can_approve(adder):
        raise CosignRefusedError(NOT_ALLOWED, "only the node's designated approver can add a co-signer")
    if (
        candidate.pk == adder.pk
        or not candidate.is_active
        or candidate.role == "SOUL"
        or candidate.tenant_id is None
        or candidate.tenant_id != adder.tenant_id
        or not check_permission(candidate, "workflow.approve")
    ):
        raise CosignRefusedError(NOT_ELIGIBLE, "the co-signer must be another active officer of this hall who may approve")
    if already_signs(node, candidate):
        raise CosignRefusedError(DUPLICATE, "already a co-signer, or already able to decide this node")
    entry = {
        "user_id": candidate.pk,
        "user_name": candidate.display_name or candidate.username,
        "added_by_id": adder.pk,
        "added_at": timezone.now().isoformat(),
        "signed_at": None,
    }
    node.cosigners_json = [*(node.cosigners_json or []), entry]
    return entry


def remove(node, actor, user_id) -> dict:
    """Take the unsigned co-signer `user_id` off `node`. Raises CosignRefusedError.

    The caller holds the node lock and saves `cosigners_json`.
    """
    from apps.workflow.models import NodeKind, NodeStatus

    if node.status != NodeStatus.PENDING or node.kind != NodeKind.APPROVAL:
        raise CosignRefusedError(NOT_ALLOWED, "co-signers can only be removed from a pending approval node")
    hall_admin = actor.role == "ADMIN" and actor.tenant_id is not None and actor.tenant_id == node.workflow.tenant_id
    if not hall_admin and (_slot(node, actor) is not None or not node.can_approve(actor)):
        raise CosignRefusedError(NOT_ALLOWED, "only the node's designated approver or the hall's ADMIN can remove one")
    entry = next((e for e in node.cosigners_json or [] if str(e.get("user_id")) == str(user_id)), None)
    if entry is None or entry.get("signed_at"):
        raise CosignRefusedError(NOT_FOUND, "no unsigned co-signer with that id on this node")
    node.cosigners_json = [e for e in node.cosigners_json if e is not entry]
    return entry
