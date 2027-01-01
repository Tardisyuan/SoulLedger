"""Who decides a stop that has nobody of its own to decide it (user 2026-12-30, flow walk S1; widened 2026-12-31).

* A stop naming a deity no account acts as. A template names deities (转轮王, Christ, Osiris …) and
  `ApprovalNode.can_approve` compares `User.actor`: nobody at all could decide the stop, and a FINAL stop can neither
  be advanced nor escalated, so every original case ended there.
* A stop of the role ADMIN (转生终审 / 申诉终审) in a hall with no administrator in service (4-D4). One who
  was invited and has set no password yet is not (`IN_SERVICE_Q`, 2027-01-01): the flow waited on an account nobody
  can sign in as.
* 炼狱复核 and 封圣审查, whose stops are each decided by a different person (2-R10): one whose own officers have all
  decided another stop of the flow.

Such a stop — and only such a stop — is decided by an administrator who reaches its hall, and that is audited
(`services.decide`). The moment the hall has somebody for it, the stop is that officer's alone again.

Never by whoever concluded the judgment the flow reviews: a second pair of eyes is what the flow is for.

An appeal's flow goes further (user 2027-01-01): the officers of the original judgment, and whoever upheld it on review
(`recused_ids`), decide none of its stops, not even one naming the deity they act as. A stop only they could decide falls to an administrator the same way.
An ordinary approval flow, and Minos's own final review, are as before.
"""
from __future__ import annotations

from django.db.models import Q

from apps.authentication.models import User
from apps.core.tenant import ADMIN_ROLE, ADMIN_ROLES, IN_SERVICE_Q, hall_less_admins_q, is_admin, reaches_hall
from apps.perm.checker import check_permission

#: `CaseType` values (this module is imported by the models): each stop of these flows by a different person.
DISTINCT_CASE_TYPES = ("PURGATORY_REVIEW", "CANONIZATION")
#: Flows in which the hall's own officers of a role may be barred from its stop (`barred_from`).
BARRING_CASE_TYPES = (*DISTINCT_CASE_TYPES, "APPEAL")


def holders(actor_id) -> list:
    """The accounts in service that act as this deity and may approve at all (a guardian named Michael may not)."""
    if actor_id is None:
        return []
    return [u for u in User.objects.filter(IN_SERVICE_Q, actor_id=actor_id).order_by("pk")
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


def upheld_by_ids(workflow) -> set:
    """Who upheld the judgment of an appeal's flow on an earlier review: the flow is that decision heard again."""
    judgment = _reviewed(workflow) if workflow.case_type == "APPEAL" else None
    if judgment is None:
        return set()
    return set(judgment.appeals.filter(status="UPHELD", is_deleted=False, reviewer__isnull=False)
               .values_list("reviewer_id", flat=True))


def recused_ids(workflow) -> set:
    """Who may decide no stop of an appeal's flow: whoever concluded, or had claimed, the judgment appealed
    (`appeals.original_officers`), and whoever upheld it on review (`upheld_by_ids`). Empty for every other flow."""
    if workflow.case_type != "APPEAL":
        return set()
    judgment = _reviewed(workflow)
    if judgment is None:
        return set()
    return ({judgment.concluded_by_id, judgment.claimed_by_id} - {None}) | upheld_by_ids(workflow)


def signed_elsewhere(node) -> set:
    """Who decided another stop of this flow and so may not decide this one (`DISTINCT_CASE_TYPES`; else nobody).
    A stop sent back is open again and its decision cleared, so whoever made it may make it once more."""
    if node.workflow.case_type not in DISTINCT_CASE_TYPES:
        return set()
    others = node.workflow.nodes.exclude(pk=node.pk).values_list("approver_id", "signatures_json")
    return {pk for approver, signatures in others
            for pk in (approver, *(s.get("user_id") for s in signatures or [])) if pk is not None}


def barred_from(node) -> set:
    """Who may not decide this stop: who decided another stop of the flow (`signed_elsewhere`), and in an appeal's flow
    the officers of the original judgment and of its review (`recused_ids`)."""
    return signed_elsewhere(node) | recused_ids(node.workflow)


def role_holders(node, role):
    """The hall's officers of `role`, in service, who may still decide this stop."""
    return User.objects.filter(IN_SERVICE_Q, role=role, tenant_id=hall_of(node)).exclude(
        pk__in=barred_from(node)).order_by("pk")


def _vacant(node, actor_id, role) -> bool:
    """This stop (or 会签 slot) names a deity or a role, and nobody is left to fill it."""
    if actor_id is not None:
        used = barred_from(node)
        return not any(u.pk not in used for u in holders(actor_id))
    return bool(role) and (role == ADMIN_ROLE or node.workflow.case_type in BARRING_CASE_TYPES) and not role_holders(
        node, role).exists()


def _could_sign(hall, case_type, actor_id, role) -> set:
    """Who could fill a template's stop (or 会签 slot) naming this deity or role in `hall`; `None` among them is an
    administrator above the hall there is no account for yet: somebody will be appointed."""
    if actor_id is not None:
        found = {u.pk for u in holders(actor_id)}
    elif role:
        officers = User.objects.filter(IN_SERVICE_Q if role == ADMIN_ROLE else Q(is_active=True), role=role, tenant=hall)
        found = {u.pk for u in officers if check_permission(u, "workflow.approve")}
        if not found and role != ADMIN_ROLE and case_type not in DISTINCT_CASE_TYPES:
            return set()
    else:
        return set()
    if found:
        return found
    stand_ins = User.objects.filter(
        Q(IN_SERVICE_Q, role__in=ADMIN_ROLES, tenant=hall) | Q(hall_less_admins_q(hall.pk), is_active=True))
    return set(stand_ins.values_list("pk", flat=True)) or {None}


def can_be_filled(hall, case_type, *, actor_id=None, role=None) -> bool:
    """Whether a template's stop naming this deity or role has anybody to decide it in `hall`, asked before it is
    published. A deity's always has, and an administrator's: somebody above the hall stands in."""
    return bool(_could_sign(hall, case_type, actor_id, role))


def most_signatures(hall, case_type, slots) -> int:
    """How many of a template's 会签 `slots` (kwargs of `can_be_filled`) can be signed at once in `hall`, one person
    being one signature (`countersign.open_slot`): the largest matching of people to slots."""
    people = [_could_sign(hall, case_type, slot["actor_id"], slot["role"]) for slot in slots]
    slot_of: dict = {}

    def seat(index, tried) -> bool:
        for person in people[index] - tried:
            tried.add(person)
            if person not in slot_of or seat(slot_of[person], tried):
                slot_of[person] = index
                return True
        return False

    return sum(seat(index, set()) for index in range(len(people)))


def may_stand_in(node, user, *, actor_id=None, role=None) -> bool:
    if (actor_id is None and not role) or not is_admin(user):
        return False
    hall_id = hall_of(node)
    if getattr(user, "tenant_id", None) != hall_id and not reaches_hall(user, hall_id):
        return False
    if user.pk == concluder_id(node.workflow) or user.pk in barred_from(node):
        return False
    return _vacant(node, actor_id, role)


def deciders(node, *, actor_id=None, role=None) -> list:
    """Whom to tell that a stop naming this deity or role is waiting: whoever fills it; with none of those, the
    hall's administrators, and with none of those the ones above the hall."""
    if actor_id is None and not role:
        return []
    used = barred_from(node)
    found = [u for u in holders(actor_id) if u.pk not in used] if actor_id is not None else list(role_holders(node, role))
    if found or not _vacant(node, actor_id, role):
        return found
    hall_id = hall_of(node)
    active = User.objects.filter(is_active=True).exclude(pk__in={*used, concluder_id(node.workflow)} - {None}).order_by("pk")
    return (list(active.filter(IN_SERVICE_Q, role__in=ADMIN_ROLES, tenant_id=hall_id).exclude(tenant_id=None))
            or list(active.filter(hall_less_admins_q(hall_id))))


def candidates_q(workflows) -> Q:
    """The flows among `workflows` (a queryset) whose current stop an administrator may have to stand in for: the SQL
    half of `may_stand_in`, for the lists that narrow before asking `can_approve`."""
    named = set(workflows.filter(current_node__approver_type="ACTOR", current_node__approver_actor_id__isnull=False)
                .order_by().values_list("current_node__approver_actor_id", flat=True).distinct())
    staffed = list(User.objects.filter(IN_SERVICE_Q, role=ADMIN_ROLE, tenant__isnull=False)
                   .order_by().values_list("tenant_id", flat=True).distinct())
    return (Q(current_node__approver_actor_id__in=[pk for pk in named if not holders(pk)])
            | Q(case_type__in=BARRING_CASE_TYPES)
            | (Q(current_node__approver_type="ROLE", current_node__approver_role=ADMIN_ROLE)
               & (Q(current_node__segment__isnull=False) | ~Q(tenant_id__in=staffed))))
