"""Retention for `AuditLog` and `LoginLog`: delete rows older than N days, in batches.

What `PERMANENT_AUDIT_ROWS` selects (verdicts, dispositions, transfers, permission changes, purge records) is
never pruned, whatever the window.

The windows are the settings `AUDIT_LOG_RETENTION_DAYS` / `LOGIN_LOG_RETENTION_DAYS` (0 = keep forever). Each run that deletes something leaves one `AuditLog` row
(resource `audit_retention`) saying how many rows, which tenant and the cutoff.

Tenant scope: `AuditLog` has a `tenant` column. `LoginLog` has none, so its
tenant is the user's (`user__tenant`). Rows that belong to no tenant -- audit
rows with `tenant=NULL`, login rows with no user (failed attempts on an unknown
username, soul logins) or a tenant-less user -- are swept by the GLOBAL job
(`tenant=None`), never by a tenant's job.

Deletes go through `_raw_delete`: `QuerySet.delete()` would send one
`post_delete` per row, and `LoginLog` is an audited model, so pruning N login
rows would write N new audit rows. Neither model has anything cascading from it.
"""
import logging
from datetime import timedelta

from django.conf import settings
from django.db.models import Q
from django.utils import timezone

logger = logging.getLogger(__name__)

BATCH_SIZE = 5000

#: `AuditLog.resource` of the row `Soul.purge()` writes: the manifest of a permanent delete. Kept forever
#: whatever AUDIT_LOG_RETENTION_DAYS says (user, 2026-11-14) -- a record of destruction that expired after
#: 365 days would be outlived by nothing it records.
SOUL_PURGE_RESOURCE = "soul_purge"

#: The other rows kept forever (user, 2027-01-01): sentences run for years and lives, so who changed a verdict or
#: approved a change of sentence has to stay answerable. By `AuditLog.resource`: model names (`_get_resource_name`)
#: and the names written by hand, `judgment.claim_override` included. A batch row joins its resources with commas,
#: hence a pattern and not `__in`. Rows deleted before this rule are not coming back; nothing existing is touched.
_PERMANENT_RESOURCES = "|".join((
    SOUL_PURGE_RESOURCE,
    "judgment[a-z]*",  # 判决:案件、引用律条、评议、申诉
    "disposition", "sentenceplan", "sentencenode", "sentenceplanrequest", "sentence_plan",  # 处置与受刑计划
    "dispatch", "dispatchrecord", "dispatch_record", "crosstenantjudgment[a-z]*", "cross_judgment",  # 调拨与联审
    "permission", "permission_config", "role", "rolepermission", "fieldpermission", "roledatascope", "roledatascopeorg",
))
_PERMANENT_PATTERN = rf"(^|,)({_PERMANENT_RESOURCES})([.,]|$)"

#: What an officer may do also follows from their role, extra roles and unit (DECISIONS 5-U7): a `user` row that changed
#: one of these is a permission change, on the permission timeline (`views.py::timeline`) and here alike. A `user` row
#: about anything else (a display name, an e-mail) is not.
OFFICER_GRANTS = Q(resource="user", changes__has_any_keys=["role", "extra_roles", "organization"])

PERMANENT_AUDIT_ROWS = Q(resource__regex=_PERMANENT_PATTERN) | Q(action="PERMISSION_CHANGE") | OFFICER_GRANTS


def retention_days(name: str) -> int:
    return max(int(getattr(settings, name, 0) or 0), 0)


def purge_in_batches(queryset, batch_size: int) -> int:
    """Batches on each master in turn (`per_master`): a global job's `queryset.db` has no single answer once
    writes are cut over (NoShardContext)."""
    from apps.core.shard_reads import per_master

    deleted = 0
    for part in per_master(queryset):
        while True:
            pks = list(part.order_by("pk").values_list("pk", flat=True)[:batch_size])
            if not pks:
                break
            # Each batch is its own statement/transaction: no long lock on a large backlog.
            deleted += part.filter(pk__in=pks)._raw_delete(part.db)
    return deleted


def prune_logs(tenant=None, *, now=None, batch_size: int = BATCH_SIZE) -> dict:
    """Prune one tenant's rows (`tenant=None`: the rows that have no tenant)."""
    from apps.audit.models import AuditAction, AuditLog
    from apps.audit.signals import write_audit_row
    from apps.authentication.models import LoginLog

    now = now or timezone.now()
    label = tenant.code if tenant is not None else "(none)"
    result = {"tenant": label, "audit_deleted": 0, "login_deleted": 0, "audit_cutoff": None, "login_cutoff": None}

    audit_days, login_days = retention_days("AUDIT_LOG_RETENTION_DAYS"), retention_days("LOGIN_LOG_RETENTION_DAYS")
    if not audit_days and not login_days:
        logger.info("audit retention: no retention days set, nothing deleted (%s)", label)
        return result

    if audit_days:
        cutoff = now - timedelta(days=audit_days)
        result["audit_cutoff"] = cutoff.isoformat()
        rows = AuditLog.all_objects.filter(timestamp__lt=cutoff, tenant=tenant).exclude(
            PERMANENT_AUDIT_ROWS)
        result["audit_deleted"] = purge_in_batches(rows, batch_size)
    if login_days:
        cutoff = now - timedelta(days=login_days)
        result["login_cutoff"] = cutoff.isoformat()
        if tenant is not None:
            rows = LoginLog.all_objects.filter(timestamp__lt=cutoff, user__tenant=tenant)
        else:
            rows = LoginLog.all_objects.filter(timestamp__lt=cutoff).filter(
                Q(user__isnull=True) | Q(user__tenant__isnull=True)
            )
        result["login_deleted"] = purge_in_batches(rows, batch_size)

    logger.info("audit retention: %s", result)
    if result["audit_deleted"] or result["login_deleted"]:
        write_audit_row(
            tenant=tenant,
            action=AuditAction.DELETE,
            resource="audit_retention",
            description=(
                f"retention: deleted {result['audit_deleted']} audit rows, "
                f"{result['login_deleted']} login rows"
            ),
            changes=result,
            request=None,
        )
    return result
