"""
Views for notifications.
"""
from django.db import transaction
from drf_spectacular.utils import extend_schema
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import ProblemSerializer
from apps.core.tenant import scope_to_tenant
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin
from apps.notifications.models import NotificationEmail, UserNotification
from apps.notifications.serializers import (
    BatchDeleteResultSerializer,
    MarkAllReadResultSerializer,
    NotificationBatchSerializer,
    NotificationEmailStatusSerializer,
    UserNotificationListSerializer,
    UserNotificationSerializer,
)


class NotificationViewSet(AuditUserViewSetMixin, CodenameViewSetMixin, viewsets.ModelViewSet):
    """
    ViewSet for user notifications.

    list: GET /api/v1/notifications/ - List user's notifications
    mark_read: POST /api/v1/notifications/{id}/mark_read/ - Mark single notification as read
    mark_all_read: POST /api/v1/notifications/mark_all_read/ - Mark all notifications as read
    """
    # CodenamePermission is what finally enforces the codename below; before
    # it, PermissionMiddleware never saw self.action and it gated nothing.
    #
    # ZERO codes move. All five roles hold notification.read and it is the only
    # codename any action here resolves to, so every case that succeeded before
    # succeeds after. That is worth attaching anyway rather than skipping: an
    # app left off the enforced list is indistinguishable from one nobody got
    # to, and the next reader would have to re-derive that this one is a no-op.
    # Proved rather than claimed, in both directions, by
    # backend/tests/test_perm_write_snapshot_outside_matrix.py.
    permission_classes = [TenantPermission, CodenamePermission]
    # BINARY on `notification.read`, the only notification codename that
    # exists. Not a CRUD family, and deliberately so: get_queryset() below
    # filters to `user=request.user`, so every action on this viewset — listing,
    # marking read, deleting — operates on the caller's own inbox and never on
    # anyone else's. The codename therefore means "may use my notification
    # inbox", not "may edit notifications", and one codename covers it.
    #
    # This replaces notification.create/update/delete, which existed nowhere
    # and were held by nobody, so mark_read was gated on a codename that could
    # only answer no.
    #
    # A previous version of this comment said only ADMIN and MODERATOR hold
    # notification.read, and that under enforcement JUDGE, GUARDIAN and VIEWER
    # would lose their own inbox. That was never true of ROLE_PERMISSIONS: all
    # five roles hold it. Corrected rather than deleted because the false
    # version read as a reason to add grants before enforcing this app, and no
    # grant is needed. Enforcement is now attached and moved nothing.
    # test_notification_read_is_held_by_every_role pins the fact.
    permission_codename = "notification"
    extra_permissions = {
        'mark_read': ['notification.read'],
        'mark_all_read': ['notification.read'],
        'batch_read': ['notification.read'],
        'batch_delete': ['notification.read'],
        'create': ['notification.read'],
        'update': ['notification.read'],
        'partial_update': ['notification.read'],
        'destroy': ['notification.read'],
        'email_status': ['notification.read'],
    }
    serializer_class = UserNotificationSerializer
    # pagination_class = None  # Removed: paginate to prevent large payloads
    # `DjangoFilterBackend` is a default filter backend, but it filters only on
    # fields a viewset declares. This one declared none, so `?is_read=false` —
    # what the masthead badge and the inbox's "unread" tab both send — was
    # silently ignored and read notifications were counted as unread. (FL-15)
    filterset_fields = ["is_read"]

    def get_serializer_class(self):
        if self.action == "list":
            return UserNotificationListSerializer
        return UserNotificationSerializer

    def perform_create(self, serializer):
        """Force `user` to the caller — POST /notifications/ never had this and 500'd.

        `UserNotificationSerializer` marks `user` read-only and this viewset had
        no perform_create, so the default ModelViewSet.create() called
        serializer.save() with no `user` kwarg, writing user_id NULL and letting
        the database's NOT NULL constraint raise an uncaught IntegrityError — a
        500 for every role, always. See
        backend/tests/test_perm_write_snapshot_outside_matrix.py,
        test_notification_create_cannot_succeed_for_anyone (pre-fix version).

        Fixed as self-notify only: request.user, never a client-supplied
        target. The alternative — letting a caller name an arbitrary
        recipient — would be gated by `notification.read` per the
        extra_permissions mapping below, and that codename is held by all
        five roles, so it would let anyone spam anyone else's inbox. That is
        a privilege decision nothing in this file's history establishes, so
        it was not made here. Self-notify matches the codename's own meaning
        as documented in this class's `permission_codename` comment above:
        "may use my notification inbox" already covers creating in it, and
        get_queryset() already scopes every other action on this viewset to
        the caller's own rows.
        """
        serializer.save(user=self.request.user)

    def get_queryset(self):
        """Return only the current user's notifications, tenant-scoped."""
        if not self.request.user.is_authenticated:
            return UserNotification.objects.none()

        qs = UserNotification.objects.filter(user=self.request.user).select_related("user")

        # Defense-in-depth: ensure user belongs to the current tenant.
        # UserNotification reaches Tenant only through `user`, hence the
        # explicit field. Was fail-open (`if tenant:` with no else) — harmless
        # in practice because `user=self.request.user` above already narrows to
        # one person, but it is the same shape that was a real leak elsewhere,
        # so it goes through the same fail-closed helper as everything else.
        return scope_to_tenant(qs, self.request, field="user__tenant")

    @extend_schema(responses={200: NotificationEmailStatusSerializer})
    @action(detail=False, methods=["get"], url_path="email-status", pagination_class=None)
    def email_status(self, request):
        """`GET /notifications/email-status/`:本人邮件通道最近一次失败(apps/notifications/tasks.py),
        没有失败过就是 null。/profile 的开关旁显示它。只看本人:按 `notification__user` 取。"""
        last = (
            NotificationEmail.objects.filter(notification__user=request.user, sent=False)
            .order_by("-created_at")
            .first()
        )
        failure = {"error": last.error, "at": last.created_at} if last else None
        return Response(NotificationEmailStatusSerializer({"last_failure": failure}).data)

    @extend_schema(request=None, responses={200: UserNotificationSerializer, 404: ProblemSerializer})
    @action(detail=True, methods=["post"])
    def mark_read(self, request, pk=None):
        """Mark a single notification as read."""
        notification = self.get_object()
        notification.is_read = True
        notification.save(update_fields=["is_read"])
        return Response(UserNotificationSerializer(notification).data)

    @extend_schema(request=None, responses=MarkAllReadResultSerializer)
    @action(detail=False, methods=["post"])
    def mark_all_read(self, request):
        """Mark all of the user's notifications as read. `marked_read` counts rows that were still unread, as
        `batch-read` does (state-machine audit 2026-11-20 #20); read -> unread through PATCH stays allowed."""
        updated = self.get_queryset().filter(is_read=False).update(is_read=True)
        return Response({"marked_read": updated})

    @extend_schema(request=NotificationBatchSerializer, responses=MarkAllReadResultSerializer)
    @action(detail=False, methods=["post"], url_path="batch-read")
    def batch_read(self, request):
        """Mark the given notifications read. Only the caller's own rows are touched (`get_queryset`);
        any other id is ignored without an error. `marked_read` counts rows that were still unread."""
        body = NotificationBatchSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        updated = self.get_queryset().filter(pk__in=body.validated_data["ids"], is_read=False).update(is_read=True)
        return Response({"marked_read": updated})

    @extend_schema(request=NotificationBatchSerializer, responses=BatchDeleteResultSerializer)
    @action(detail=False, methods=["post"], url_path="batch-delete")
    def batch_delete(self, request):
        """Delete the given notifications, the way `DELETE /notifications/{id}/` does (soft delete).
        Only the caller's own rows; any other id is ignored without an error. `deleted` is the real count."""
        body = NotificationBatchSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        rows = list(self.get_queryset().filter(pk__in=body.validated_data["ids"]))
        with transaction.atomic():
            for row in rows:
                row.delete()
        return Response({"deleted": len(rows)})
