"""GET/PATCH jobs, run one, rebuild all; GET runs.

Tenant rule (design brief §3): a non-ADMIN sees and edits only rows of its
own tenant. `scope_to_tenant` filters on `tenant=<caller's tenant>`, which a
GLOBAL row's NULL never matches — so global rows are ADMIN-only without a
second rule. `TenantPermission.has_object_permission` is the backstop on the
write side and refuses a NULL-tenant row to a non-ADMIN for the same reason.

Audit rows are written here, explicitly, because ScheduledJob is not an
AuditUserFields model (see models.py) and the thing an operator changes on
PATCH is the PeriodicTask/CrontabSchedule, not this row.
"""
import logging

import django_filters as filters
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django_celery_beat.models import CrontabSchedule, PeriodicTasks
from drf_spectacular.utils import extend_schema
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response

from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import ProblemSerializer, problem
from apps.core.schema import DetailResponseSerializer
from apps.core.tenant import is_tenant_exempt, scope_to_tenant
from apps.core.viewsets import CodenameViewSetMixin
from apps.scheduler import realtime, services, system_status
from apps.scheduler.models import ScheduledJob, TaskRun
from apps.scheduler.registry import CRON_FIELDS
from apps.scheduler.serializers import (
    RebuildResultSerializer,
    ScheduledJobSerializer,
    ScheduledJobUpdateSerializer,
    SystemStatusSerializer,
    TaskRunSerializer,
)

logger = logging.getLogger(__name__)


def _audit(request, action_name, *, resource_id, description, changes=None, tenant=None):
    from apps.audit.signals import write_audit_row
    from apps.core.client_ip import get_client_ip

    write_audit_row(
        tenant=tenant if tenant is not None else getattr(request, "tenant", None),
        user=request.user,
        action=action_name,
        resource="ScheduledJob",
        resource_id=str(resource_id),
        changes=changes,
        ip_address=get_client_ip(request) or "",
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
        description=description,
    )


class ScheduledJobViewSet(CodenameViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """Registered scheduled jobs, one row per (job, tenant); global rows are ADMIN-only."""

    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "scheduler"
    extra_permissions = {
        "partial_update": ["scheduler.manage"],
        "run": ["scheduler.manage"],
        "rebuild": ["scheduler.manage"],
        "system_status": ["scheduler.read"],
    }
    queryset = ScheduledJob.objects.select_related("periodic_task", "periodic_task__crontab", "tenant")
    serializer_class = ScheduledJobSerializer
    filterset_fields = ["tenant", "job_key"]
    pagination_class = None  # a handful of rows per tenant; the page groups them client-side

    def get_queryset(self):
        return scope_to_tenant(super().get_queryset(), self.request)

    @extend_schema(request=ScheduledJobUpdateSerializer, responses={200: ScheduledJobSerializer, 403: ProblemSerializer})
    def partial_update(self, request, pk=None):
        """Change enabled / cron / timezone. On a critical job anything but switching it back on is
        SYSTEM_ADMIN's (403 `critical_job`): a schedule can stop it as well as the switch can. Never edits the shared CrontabSchedule
        row in place: it get_or_creates the schedule the new fields describe and
        re-points this PeriodicTask at it, so the other rows sharing the old
        schedule keep theirs."""
        job = self.get_object()
        pt = job.periodic_task
        current_cron = {name: getattr(pt.crontab, name) for name in CRON_FIELDS} if pt.crontab_id else {}
        serializer = ScheduledJobUpdateSerializer(data=request.data, context={"current_cron": current_cron})
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        if data != {"enabled": True} and job.spec is not None and job.spec.critical and not is_tenant_exempt(request.user):
            return problem(status.HTTP_403_FORBIDDEN, "critical_job",
                           "only the system administrator may switch this task off or change its schedule: souls wait on it")

        before = {**current_cron, "timezone": str(pt.crontab.timezone) if pt.crontab_id else None, "enabled": pt.enabled}
        with transaction.atomic():
            if "_cron" in data or "timezone" in data:
                fields = data.get("_cron", current_cron)
                tz = data.get("timezone", before["timezone"] or "UTC")
                try:
                    pt.crontab, _ = CrontabSchedule.objects.get_or_create(**fields, timezone=tz)
                except DjangoValidationError as exc:
                    # TimeZoneField.to_python refuses an unknown zone name here;
                    # the cron fields were already parsed by the serializer, so
                    # a rejection at this layer is the timezone's.
                    raise ValidationError({"timezone": exc.messages}) from exc
            if "enabled" in data:
                pt.enabled = data["enabled"]
            pt.save()
            PeriodicTasks.update_changed()
        after = {**{n: getattr(pt.crontab, n) for n in CRON_FIELDS}, "timezone": str(pt.crontab.timezone), "enabled": pt.enabled}
        changes = {k: {"old": before.get(k), "new": after[k]} for k in after if before.get(k) != after[k]}
        if changes:
            _audit(
                request, "UPDATE", resource_id=job.pk, tenant=job.tenant,
                description=f"UPDATE schedule {pt.name}", changes=changes,
            )
        realtime.emit_job_updated(job, reason="patch")
        return Response(ScheduledJobSerializer(job).data)

    @extend_schema(
        request=None,
        responses={202: TaskRunSerializer, 409: DetailResponseSerializer, 503: DetailResponseSerializer},
    )
    @action(detail=True, methods=["post"])
    def run(self, request, pk=None):
        """Enqueue one execution now. 409 while another run holds the lock."""
        job = self.get_object()
        try:
            run = services.trigger_manual(job, request.user)
        except services.JobLockedError:
            return problem(status.HTTP_409_CONFLICT, None, "a run of this job is already in progress")
        except services.EnqueueFailedError as exc:
            return problem(status.HTTP_503_SERVICE_UNAVAILABLE, None, f"could not enqueue: {exc}")
        _audit(
            request, "EXECUTE", resource_id=job.pk, tenant=job.tenant,
            description=f"EXECUTE {job.periodic_task.name} (manual)", changes={"task_run": run.pk},
        )
        return Response(TaskRunSerializer(run, context=self.get_serializer_context()).data, status=status.HTTP_202_ACCEPTED)

    @extend_schema(request=None, responses={200: RebuildResultSerializer, 403: ProblemSerializer})
    @action(detail=False, methods=["post"])
    def rebuild(self, request):
        """Re-run the registry sync (what the boot command does). SYSTEM_ADMIN
        only: it touches every tenant's rows, which no tenant-scoped role may."""
        if not is_tenant_exempt(request.user):
            return problem(status.HTTP_403_FORBIDDEN, "system_admin_only",
                           "only the system administrator may rebuild every hall's schedule")
        stats = services.sync_schedules()
        result = {k: stats.get(k, 0) for k in ("created", "updated", "removed", "legacy_removed")}
        _audit(request, "EXECUTE", resource_id="rebuild", description="EXECUTE scheduler rebuild", changes=result)
        realtime.emit_jobs_rebuilt(result)
        return Response(RebuildResultSerializer(result).data)

    @extend_schema(responses={200: SystemStatusSerializer, 403: ProblemSerializer})
    @action(detail=False, methods=["get"], url_path="system-status")
    def system_status(self, request):
        """Redis memory, queues, requests by hour and what waits to be sent. SYSTEM_ADMIN only: it is every hall's."""
        if not is_tenant_exempt(request.user):
            return problem(status.HTTP_403_FORBIDDEN, "system_admin_only",
                           "only the system administrator may read the system's status")
        return Response(SystemStatusSerializer(system_status.snapshot()).data)


class _CharInFilter(filters.BaseInFilter, filters.CharFilter):
    pass


class TaskRunFilter(filters.FilterSet):
    # `?status=FAILURE,LOST` — a comma list; a single value still works as before.
    status = _CharInFilter(field_name="status", lookup_expr="in")
    queued_after = filters.IsoDateTimeFilter(field_name="queued_at", lookup_expr="gte")
    queued_before = filters.IsoDateTimeFilter(field_name="queued_at", lookup_expr="lte")

    class Meta:
        model = TaskRun
        fields = ["job", "status", "tenant", "task_name", "trigger"]


class TaskRunViewSet(CodenameViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """Execution history, newest first. Filter by job / status (comma list) /
    tenant / task_name / trigger / queued_after / queued_before; `?search=`
    matches task_name and error. Every filter and the search run on the
    tenant-scoped queryset, so they narrow what the caller could already list."""

    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "scheduler"
    queryset = TaskRun.objects.select_related("job", "tenant", "triggered_by")
    serializer_class = TaskRunSerializer
    filterset_class = TaskRunFilter
    search_fields = ["task_name", "error"]
    ordering_fields = ["queued_at", "started_at", "finished_at", "duration_ms"]
    ordering = ["-queued_at"]

    def get_queryset(self):
        return scope_to_tenant(super().get_queryset(), self.request)
