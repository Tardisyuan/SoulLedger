"""The soul's name on its cases and approval flows, and the soul's hall on its flows (2027-01-02).

Sharded, a soul and a case of it may be in two databases, so `soul__name` on a case was read as ids first: every soul
named like that, in every database, written into the next statement. A whole civilization's souls
(`?civilization=` on the flows) made one statement of 45 MB. `QUOTED` names the columns that answer instead;
`shard_reads.crossing_q` reads it. One database joins as before, and keeps the columns just the same, so that turning
sharding on needs no backfill.

Kept in step: written when the case is opened (`quote`), when the soul is renamed or changes hall (`_on_soul_save`, in
the same transaction for the rows beside the soul, after the commit for the rows on other shards) and when a move
between databases closes (`soul_directory.moved`). Used to FIND rows only: what is shown is read from the soul. A crash
between the soul's commit and the other shards' leaves an old name to search by; `manage.py note_soul_whereabouts`
compares every row and writes what differs.
"""
from django.apps import apps
from django.conf import settings
from django.db import transaction

#: model label -> {path from the row to the soul's value: the row's own column}.
QUOTED = {
    "judgment.Judgment": {"soul__name": "quoted_name"},
    "workflow.ApprovalWorkflow": {"soul__name": "quoted_name", "soul__tenant__code": "quoted_hall"},
}
PAGE = 1000


def quoted_lookup(model, lookup):
    """`lookup` on `model`'s own column, or None: `soul__name__icontains` -> `quoted_name__icontains`."""
    for path, column in QUOTED.get(model._meta.label, {}).items():
        if lookup == path or lookup.startswith(path + "__"):
            return column + lookup[len(path):]
    return None


def _values(label, name, hall_code):
    known = {"soul__name": name, "soul__tenant__code": hall_code or ""}
    return {column: known[path] for path, column in QUOTED[label].items()}


def quote(row):
    """Called by the row's `save()` when it is new."""
    soul, label = row.soul, row._meta.label
    hall_code = soul.tenant.code if soul.tenant_id and "soul__tenant__code" in QUOTED[label] else ""
    for column, value in _values(label, soul.name, hall_code).items():
        setattr(row, column, value)


def _write(alias, soul_pk, name, hall_code):
    """Only rows that differ: a save that changed neither writes nothing."""
    written = 0
    for label in QUOTED:
        values = _values(label, name, hall_code)
        rows = apps.get_model(label)._base_manager.using(alias).filter(soul_id=soul_pk)
        written += rows.exclude(**values).update(**values)
    return written


def requote(soul_pks=None):
    """Every row of these souls (None: of every soul), on every database, compared with its soul. Returns how many were
    rewritten. Idempotent."""
    from apps.core.shard_reads import CONTROL_ALIAS, with_fanout
    from apps.core.shard_sync import shard_aliases
    from apps.souls.models import Soul

    written = 0
    for alias in [CONTROL_ALIAS, *(shard_aliases() if settings.SHARDED else ())]:
        for label in QUOTED:
            model = apps.get_model(label)
            columns = list(QUOTED[label].values())
            rows = model._base_manager.using(alias).order_by("pk")
            if soul_pks is not None:
                rows = rows.filter(soul_id__in=soul_pks)
            last = None
            while page := list((rows if last is None else rows.filter(pk__gt=last)).values("pk", "soul_id", *columns)[:PAGE]):
                last = page[-1]["pk"]
                souls = {pk: (name, code) for pk, name, code in with_fanout(
                    Soul._base_manager.filter(pk__in={r["soul_id"] for r in page})
                ).values_list("pk", "name", "tenant__code")}
                stale = {r["soul_id"] for r in page if r["soul_id"] in souls
                         and {c: r[c] for c in columns} != _values(label, *souls[r["soul_id"]])}
                for pk in stale:
                    with transaction.atomic(using=alias):
                        written += _write(alias, pk, *souls[pk])
    return written


def _on_soul_save(sender, instance, using=None, created=False, raw=False, update_fields=None, **kwargs):
    if raw or created or (update_fields is not None and not {"name", "tenant", "tenant_id"} & set(update_fields)):
        return
    _write(using, instance.pk, instance.name, instance.tenant.code if instance.tenant_id else "")
    if settings.SHARDED:
        requote_after_commit(instance.pk, using)


def requote_after_commit(soul_pk, using):
    """The rows on the other databases, once this one has committed. `robust`: the rename stands without them."""
    transaction.on_commit(lambda: requote([soul_pk]), using=using, robust=True)


def connect():
    from django.db.models.signals import post_save

    post_save.connect(_on_soul_save, sender=apps.get_model("souls", "Soul"), dispatch_uid="souls:quoted")
