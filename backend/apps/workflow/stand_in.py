"""Who decides a stop that names a deity nobody acts as (user 2026-12-30, flow walk S1).

A template names deities (转轮王, Christ, Osiris …) and `ApprovalNode.can_approve` compares `User.actor`. When no
account that may approve acts as the named deity, nobody at all could decide the stop, and a FINAL stop can neither be
advanced nor escalated: every original case ended there. So such a stop — and only such a stop — is decided by an
administrator who reaches its hall. The moment an officer is given the deity the stop is that officer's alone again.

Never by whoever concluded the judgment the flow reviews: a second pair of eyes is what the flow is for.
"""
from __future__ import annotations

from apps.authentication.models import User
from apps.core.tenant import ADMIN_ROLES, hall_less_admins_q, is_admin, reaches_hall
from apps.perm.checker import check_permission


def holders(actor_id) -> list:
    """The accounts that act as this deity and may approve at all (a guardian named Michael may not)."""
    if actor_id is None:
        return []
    return [u for u in User.objects.filter(actor_id=actor_id, is_active=True).order_by("pk")
            if check_permission(u, "workflow.approve")]


def hall_of(node):
    return node.segment.tenant_id if node.segment_id is not None else node.workflow.tenant_id


def _concluder_id(workflow):
    """Who concluded the judgment this flow reviews: its own, or the one an appeal's ladder hears again."""
    judgment = workflow.judgment
    if judgment is None:
        appeal = getattr(workflow, "judgment_appeal", None)
        judgment = appeal.judgment if appeal is not None else None
    return judgment.concluded_by_id if judgment is not None else None


def may_stand_in(node, actor_id, user) -> bool:
    if actor_id is None or not is_admin(user):
        return False
    hall_id = hall_of(node)
    if getattr(user, "tenant_id", None) != hall_id and not reaches_hall(user, hall_id):
        return False
    return user.pk != _concluder_id(node.workflow) and not holders(actor_id)


def deciders(node, actor_id) -> list:
    """Whom to tell that a stop naming `actor_id` is waiting: its holders; with none, the hall's administrators, and
    with none of those the ones above the hall."""
    found = holders(actor_id)
    if found or actor_id is None:
        return found
    hall_id, concluder = hall_of(node), _concluder_id(node.workflow)
    active = User.objects.filter(is_active=True).exclude(pk=concluder).order_by("pk")
    return (list(active.filter(role__in=ADMIN_ROLES, tenant_id=hall_id).exclude(tenant_id=None))
            or list(active.filter(hall_less_admins_q(hall_id))))


def unheld_actor_ids(workflows) -> list:
    """The deities named at the current stop of `workflows` (a queryset) that nobody acts as: the SQL half of
    `may_stand_in`, for the lists that narrow before asking `can_approve`."""
    named = set(workflows.filter(current_node__approver_type="ACTOR", current_node__approver_actor_id__isnull=False)
                .order_by().values_list("current_node__approver_actor_id", flat=True).distinct())
    return [pk for pk in named if not holders(pk)]
