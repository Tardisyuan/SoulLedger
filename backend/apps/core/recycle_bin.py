"""
Global recycle bin — cascade-aware soft delete/restore across every
soft-deletable model, plus the small per-entity-type registry the bin API
(apps.core.recycle_bin_views) lists and restores through.

Stage 4 design (§4.7) proposal this implements: deleting a parent record
(e.g. a Soul) also soft-deletes whatever hangs off it, all under one shared
`delete_cascade_id`. The bin lists only the parent — never its cascaded
dependents as separate rows — with a dependent count, and restore reverses
the whole cascade-id set in one action, not just the parent row.

Two kinds of bin entry:
  * reference / config data (Menu, Role, ...): a 30-day window, hard delete
    available to administrators after it expires.
  * domain records that participate in a judicial process (Soul, Judgment,
    Disposition): once a verdict exists these are archivable, not
    deletable, at all — see apps.core.archive. Before a verdict exists they
    soft-delete and land in the bin the same as reference data, but there is
    no hard-delete path for them here; the design doc is explicit that the
    bin should only ever contain things that can be safely destroyed.
"""
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta

from django.apps import apps as django_apps
from django.db import transaction
from django.db.models import Exists, OuterRef, Q
from django.utils import timezone

from apps.core.problems import Refusal
from apps.core.soft_delete import SoftDeleteMixin

REFERENCE_DATA_RETENTION_DAYS = 30


def new_cascade_id() -> uuid.UUID:
    return uuid.uuid4()


def cascade_soft_delete(instance, dependents, user=None, reason=""):
    """Soft-delete `instance` and every row in `dependents` under one shared
    cascade id. `dependents` is any iterable of model instances (typically
    querysets already narrowed to "not already deleted"). Returns the
    cascade id, which the caller can hand back to the client so it can be
    quoted if needed, though restore is looked up by the parent row instead.
    """
    cascade_id = new_cascade_id()
    instance.soft_delete(user=user, reason=reason, cascade_id=cascade_id)
    for dep in dependents:
        if getattr(dep, "is_deleted", False):
            continue
        dep.soft_delete(user=user, reason=reason, cascade_id=cascade_id)
    return cascade_id


def _soft_deletable_models():
    for model in django_apps.get_models():
        if issubclass(model, SoftDeleteMixin) and not model._meta.abstract:
            yield model


def _unfiltered_manager(model):
    # all_objects is declared first on every concrete SoftDeleteMixin
    # subclass precisely so it becomes _base_manager — see soft_delete.py.
    # Falling back to _base_manager covers the (currently theoretical) case
    # of a subclass that didn't redeclare all_objects itself.
    return getattr(model, "all_objects", model._base_manager)


class DeletionNotAllowedError(Refusal):
    """Raised when a record must be archived instead of (soft-)deleted.

    `archivable=True` tells the caller an archive() call is the right
    follow-up rather than a dead end — the record isn't protected outright,
    it just isn't reached through the delete verb once a verdict exists.
    `code` names another reason (e.g. `soul_residing`); none when `archivable` says it all.

    Here, not in `archive.py`: models import that one while the app registry loads, and `problems` cannot load then.
    """

    status = 409

    def __init__(self, message, archivable=False, code=""):
        super().__init__(message, code, archivable=archivable)
        self.archivable = archivable


class RestoreRefusedError(Refusal):
    """A registered restore check refused this cascade. `body` is the 400
    problem: `{"code", "detail", ...}` (the `problem()` arguments)."""

    def __init__(self, body):
        facts = dict(body)
        super().__init__(facts.pop("detail"), facts.pop("code"), **facts)


#: Callables `(cascade_id) -> dict | None`, run before a cascade is restored;
#: the first non-None answer refuses the whole restore (`RestoreRefusedError`).
#: Registered from the owning app's `ready()` — core knows no domain model.
_RESTORE_CHECKS = []


#: `delete_reason` of a row the system voided rather than a person deleted (e.g. a refused Egyptian weighing's
#: disposition and sentence plan, apps/judgment/weighing.py). Such rows are not in the bin and never come back
#: through it (user 2026-10-27).
SYSTEM_VOID_PREFIX = "system_void:"


def system_void(qs, why, cascade_id=None):
    """Soft-delete `qs` as a system void under one cascade id (shared across calls when passed). Returns the id."""
    cascade_id = cascade_id or new_cascade_id()
    qs.update(is_deleted=True, deleted_at=timezone.now(), delete_reason=f"{SYSTEM_VOID_PREFIX}{why}"[:500],
              delete_cascade_id=cascade_id)
    return cascade_id


def _is_system_void(cascade_id) -> bool:
    return any(
        _unfiltered_manager(model).filter(delete_cascade_id=cascade_id, is_deleted=True,
                                          delete_reason__startswith=SYSTEM_VOID_PREFIX).exists()
        for model in _soft_deletable_models()
    )


def register_restore_check(check):
    _RESTORE_CHECKS.append(check)


def _hall_pks(tenant):
    """`tenant` as a set of hall pks: one Tenant (a hall's ADMIN), or a set of pks (a civilization ADMIN's halls)."""
    return set(tenant) if isinstance(tenant, (set, frozenset)) else {tenant.pk}


def _cascade_outside(cascade_id, tenant) -> bool:
    """Whether any row of this cascade is not `tenant`'s: another hall's, or a global row (a model with no
    tenant column, a NULL tenant). A hall's ADMIN restores and destroys its own hall's rows only (2026-10-29); a
    civilization ADMIN its civilization's halls' (`tenant` is then a set of hall pks, 2026-11-15)."""
    pks = _hall_pks(tenant)
    for model in _soft_deletable_models():
        rows = _unfiltered_manager(model).filter(delete_cascade_id=cascade_id, is_deleted=True)
        via = getattr(model, "RECYCLE_TENANT_PATH", None)
        if via:  # no tenant column of its own: the hall is read through the parent row (PostMedia -> post)
            if rows.exclude(**{f"{via}__in": pks}).exists():
                return True
            continue
        if not any(f.name == "tenant" for f in model._meta.get_fields()):
            if rows.exists():
                return True
            continue
        if rows.exclude(tenant_id__in=pks).exists():
            return True
    return False


def restore_cascade(cascade_id, tenant=None, *, allow_duplicate=False) -> int:
    """Restore every soft-deleted row, across every soft-deletable model,
    that shares this cascade id. Returns the number of rows restored.

    Raises `RestoreRefusedError` — restoring nothing — when a registered restore
    check objects (e.g. a workflow template naming a role that is gone,
    apps/perm/matrix.py::template_restore_refusal).

    Reverses exactly the set soft_delete's cascade_id wrote — not more (rows
    from an unrelated delete are never touched), not less (every dependent
    written under this id comes back, not just the parent).

    A registered type with a `listable` filter only restores rows that match
    it: a row the bin does not list (a soul's own deleted post) is not in the
    bin, so it cannot come back through it either.

    `allow_duplicate`: restore although a check answered `duplicate_soul` (the hall has a namesake since; the caller
    has seen it and means it). Every other refusal stands.

    `tenant` (an ADMIN bound to a hall): the cascade must be wholly that hall's, or nothing is restored (0, the
    same answer as an unknown cascade — another hall's cascade is not confirmed to exist).
    """
    if tenant is not None and _cascade_outside(cascade_id, tenant):
        return 0
    if _is_system_void(cascade_id):
        raise RestoreRefusedError({"detail": "The system voided these records; they cannot be restored",
                                   "code": "system_void"})
    for check in _RESTORE_CHECKS:
        refusal = check(cascade_id)
        if refusal and not (allow_duplicate and refusal["code"] == "duplicate_soul"):
            raise RestoreRefusedError(refusal)
    restored = 0
    with transaction.atomic():  # all of the cascade or none of it
        for model in _soft_deletable_models():
            manager = _unfiltered_manager(model)
            qs = manager.filter(delete_cascade_id=cascade_id, is_deleted=True)
            listable = _listable_filter(model)
            if listable is not None:
                qs = qs.filter(listable)
            for row in qs:
                row.restore()
                restored += 1
    return restored


def cascade_dependent_count(cascade_id, parent) -> int:
    """Count soft-deleted rows sharing `cascade_id`, excluding `parent`
    itself — the number the bin shows as "含 N 项关联"."""
    parent_model = type(parent)
    count = 0
    for model in _soft_deletable_models():
        manager = _unfiltered_manager(model)
        qs = manager.filter(delete_cascade_id=cascade_id, is_deleted=True)
        if model is parent_model:
            qs = qs.exclude(pk=parent.pk)
        count += qs.count()
    return count


@dataclass(frozen=True)
class BinEntryType:
    """One entity type the global recycle bin knows how to list/restore.

    `kind` is "reference" (config/reference data — 30-day window, hard
    delete available after expiry) or "domain" (judicial-process records —
    no hard delete offered here at all, per the design doc: the bin should
    only ever contain things safe to destroy).
    """
    entity_type: str
    model: type
    kind: str  # "reference" | "domain"
    label: Callable[[object], str]
    #: Which soft-deleted rows of this model belong in the bin. None = all of them.
    listable: Q | None = None
    #: Where the row lived (the bin's 「原位置」), read off existing fields:
    #: `{"kind": "civilization" | "parent", "value": str}`,
    #: or None for a top-level row with nothing above it.
    location: Callable[[object], dict | None] = lambda row: None
    #: A registered type whose delete takes rows of this one along: a row deleted under the same cascade id as
    #: one of those is that entry's dependent, not an entry of its own (a soul's pending case).
    under: type | None = None


_REGISTRY: dict[str, BinEntryType] = {}


def register_bin_type(
    entity_type: str,
    model: type,
    kind: str,
    label: Callable[[object], str],
    listable: Q | None = None,
    location: Callable[[object], dict | None] | None = None,
    under: type | None = None,
):
    if kind not in ("reference", "domain"):
        raise ValueError(f"unknown recycle bin kind: {kind!r}")
    extra = {"location": location} if location is not None else {}
    _REGISTRY[entity_type] = BinEntryType(
        entity_type=entity_type, model=model, kind=kind, label=label, listable=listable, under=under, **extra,
    )


def _listable_filter(model):
    for bin_type in _REGISTRY.values():
        if bin_type.model is model:
            return bin_type.listable
    return None


def registered_types():
    return list(_REGISTRY.values())


def get_bin_type(entity_type: str) -> BinEntryType | None:
    return _REGISTRY.get(entity_type)


def list_bin_entries(tenant=None, is_admin=False):
    """List every soft-deleted PARENT row across all registered entity
    types — never their cascaded dependents, which is what would make a
    single soul's delete look like eight rows in the bin.

    A row counts as a "parent" (its own bin entry) whenever it's a
    registered type; cascaded dependents on *other* models are folded into
    its dependent_count instead of appearing as their own entries. A registered
    type whose rows can themselves be a cascade dependent of another names
    that one in `under`.
    """
    entries = []
    for bin_type in registered_types():
        manager = _unfiltered_manager(bin_type.model)
        qs = manager.filter(is_deleted=True).exclude(delete_reason__startswith=SYSTEM_VOID_PREFIX)
        if bin_type.listable is not None:
            qs = qs.filter(bin_type.listable)
        if bin_type.under is not None:
            qs = qs.exclude(Exists(_unfiltered_manager(bin_type.under).filter(
                is_deleted=True, delete_cascade_id=OuterRef("delete_cascade_id"))))
        if not is_admin:
            if not hasattr(bin_type.model, "tenant_id"):
                # Tenantless types (Role, Menu) are global configuration, not one hall's business:
                # only the global ADMIN lists them (rbac-be3 L-8; a hall's `recycle_bin.read` saw them all).
                continue
            # Fail closed: a non-ADMIN with no tenant context used to get every tenant's rows.
            qs = qs.filter(tenant_id__in=_hall_pks(tenant)) if tenant is not None else qs.none()
        for row in qs.order_by("-deleted_at"):
            cascade_id = row.delete_cascade_id
            dependent_count = cascade_dependent_count(cascade_id, row) if cascade_id else 0
            deleted_at = row.deleted_at
            hard_delete_eligible = False
            retention_days = None
            if bin_type.kind == "reference":
                retention_days = REFERENCE_DATA_RETENTION_DAYS
                if deleted_at:
                    hard_delete_eligible = (
                        timezone.now() - deleted_at >= timedelta(days=REFERENCE_DATA_RETENTION_DAYS)
                    )
            entries.append({
                "entity_type": bin_type.entity_type,
                "kind": bin_type.kind,
                "id": row.pk,
                "label": bin_type.label(row),
                "location": bin_type.location(row),
                "deleted_at": deleted_at,
                "deleted_by": getattr(row.deleted_by, "username", None) if row.deleted_by_id else None,
                "delete_reason": row.delete_reason,
                "cascade_id": str(cascade_id) if cascade_id else None,
                "dependent_count": dependent_count,
                "retention_days": retention_days,
                "hard_delete_eligible": hard_delete_eligible,
            })
    entries.sort(key=lambda e: e["deleted_at"] or timezone.now(), reverse=True)
    return entries


def hard_delete(entity_type: str, pk, tenant=None) -> bool:
    """Permanently remove a reference-data row past its retention window.
    Returns False if the type isn't registered, isn't reference-data,
    doesn't exist, isn't soft-deleted, or hasn't cleared the retention
    window yet — the view turns each into its own error message."""
    bin_type = get_bin_type(entity_type)
    if bin_type is None or bin_type.kind != "reference":
        return False
    manager = _unfiltered_manager(bin_type.model)
    row = manager.filter(pk=pk, is_deleted=True).first()
    if row is None or not row.deleted_at:
        return False
    # A hall's ADMIN: only its own hall's rows (global reference rows, NULL tenant, are not its own).
    if tenant is not None and getattr(row, "tenant_id", None) not in _hall_pks(tenant):
        return False
    if timezone.now() - row.deleted_at < timedelta(days=REFERENCE_DATA_RETENTION_DAYS):
        return False
    # QuerySet.delete() issues the real SQL DELETE — SoftDeleteMixin only
    # overrides the *instance* delete() method, so going through the
    # manager/queryset here is what actually removes the row.
    manager.filter(pk=pk).delete()
    return True
