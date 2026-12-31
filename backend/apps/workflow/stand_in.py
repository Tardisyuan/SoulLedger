"""Who decides a stop that names a deity nobody acts as (user 2026-12-30, flow walk S1).

A template names deities (转轮王, Christ, Osiris …) and `ApprovalNode.can_approve` compares `User.actor`. When no
account that may approve acts as the named deity, nobody at all could decide the stop, and a FINAL stop can neither be
advanced nor escalated: every original case ended there. So such a stop — and only such a stop — is decided by an
administrator who reaches its hall. The moment an officer is given the deity the stop is that officer's alone again.

Never by whoever concluded the judgment the flow reviews: a second pair of eyes is what the flow is for.

An appeal's flow goes further (user 2027-01-01): the officers of the original judgment (`recused_ids`) decide none of its
stops, not even one naming the deity they act as. A stop only they could decide falls to an administrator the same way.
An ordinary approval flow, and Minos's own final review, are as before.
"""
from __future__ import annotations

from django.db.models import Count, Q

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


def _reviewed(workflow):
    """The judgment this flow reviews: its own, or the one an appeal's ladder hears again."""
    if workflow.judgment is not None:
        return workflow.judgment
    appeal = getattr(workflow, "judgment_appeal", None)
    return appeal.judgment if appeal is not None else None


def concluder_id(workflow):
    """Who concluded the judgment this flow reviews."""
    judgment = _reviewed(workflow)
    return judgment.concluded_by_id if judgment is not None else None


def recused_ids(workflow) -> set:
    """Who may decide no stop of an appeal's flow: whoever concluded, or had claimed, the judgment appealed
    (`appeals.original_officers`). Empty for every other flow."""
    if workflow.case_type != "APPEAL":
        return set()
    judgment = _reviewed(workflow)
    return {judgment.concluded_by_id, judgment.claimed_by_id} - {None} if judgment is not None else set()


def _free_holders(workflow, actor_id) -> list:
    recused = recused_ids(workflow)
    return [u for u in holders(actor_id) if u.pk not in recused]


def may_stand_in(node, actor_id, user) -> bool:
    if actor_id is None or not is_admin(user):
        return False
    hall_id = hall_of(node)
    if getattr(user, "tenant_id", None) != hall_id and not reaches_hall(user, hall_id):
        return False
    if user.pk == concluder_id(node.workflow) or user.pk in recused_ids(node.workflow):
        return False
    return not _free_holders(node.workflow, actor_id)


def deciders(node, actor_id) -> list:
    """Whom to tell that a stop naming `actor_id` is waiting: its holders; with none, the hall's administrators, and
    with none of those the ones above the hall."""
    found = _free_holders(node.workflow, actor_id)
    if found or actor_id is None:
        return found
    hall_id, concluder = hall_of(node), concluder_id(node.workflow)
    active = (User.objects.filter(is_active=True).exclude(pk=concluder).exclude(pk__in=recused_ids(node.workflow))
              .order_by("pk"))
    return (list(active.filter(role__in=ADMIN_ROLES, tenant_id=hall_id).exclude(tenant_id=None))
            or list(active.filter(hall_less_admins_q(hall_id))))


def unheld_actor_ids(workflows) -> list:
    """The deities named at the current stop of `workflows` (a queryset) that nobody acts as, and every one named by an
    appeal's flow (its holder may be recused): the SQL half of `may_stand_in`, for the lists that narrow before asking
    `can_approve`."""
    named = dict(workflows.filter(current_node__approver_type="ACTOR", current_node__approver_actor_id__isnull=False)
                 .order_by("current_node__approver_actor_id")
                 .values_list("current_node__approver_actor_id").annotate(appeals=Count("pk", filter=Q(case_type="APPEAL"))))
    return [pk for pk, appeals in named.items() if appeals or not holders(pk)]
