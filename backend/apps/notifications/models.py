"""
UserNotification model for in-app notifications.
"""
from django.conf import settings
from django.db import models
from django.utils import timezone

from apps.core.models import AuditUserFields


class NotificationType(models.TextChoices):
    WORKFLOW_ASSIGNED = "WORKFLOW_ASSIGNED", "Workflow Assigned"
    JUDGMENT_COMPLETED = "JUDGMENT_COMPLETED", "Judgment Completed"
    SYSTEM = "SYSTEM", "System Notification"
    APPEAL_REQUIRED = "APPEAL_REQUIRED", "Appeal Required"
    REINCARNATION_COMPLETE = "REINCARNATION_COMPLETE", "Reincarnation Complete"
    KARMIC_UPDATE = "KARMIC_UPDATE", "Karmic Update"
    ROLE_ASSIGNED = "ROLE_ASSIGNED", "Role Assigned"
    # The five below arrive from apps.dispatch. They were previously written to
    # `apps.tenants.Notification`, a second notification model with four
    # writers and no reader anywhere in the codebase — no serializer, no view,
    # no consumer — so every dispatch notification this system has ever
    # produced went into a table nothing selects from. DISPATCH_PROPOSED is the
    # "a proposal is waiting on you" message, which is the entire point of the
    # approve/reject flow.
    DISPATCH_PROPOSED = "DISPATCH_PROPOSED", "Dispatch Proposed"
    DISPATCH_APPROVED = "DISPATCH_APPROVED", "Dispatch Approved"
    DISPATCH_REJECTED = "DISPATCH_REJECTED", "Dispatch Rejected"
    CROSS_JUDGMENT_INVITED = "CROSS_JUDGMENT_INVITED", "Cross-Tenant Judgment Invitation"
    JUDGMENT_CONCLUDED = "JUDGMENT_CONCLUDED", "Judgment Concluded"
    # 暂居的自动回归被未结案审判拦下(`DispatchService.record_blocked_return`)。
    DISPATCH_RETURN_BLOCKED = "DISPATCH_RETURN_BLOCKED", "Dispatch Return Blocked"
    # 受刑计划(docs/ARCHITECTURE-sentence-plan.md §5.1)。文案键见 apps/notifications/messages.py。
    SENTENCE_NODE_ACTIVE = "SENTENCE_NODE_ACTIVE", "Sentence Node Active"
    SENTENCE_NODE_DONE = "SENTENCE_NODE_DONE", "Sentence Node Done"
    SENTENCE_NODE_WAITING = "SENTENCE_NODE_WAITING", "Sentence Node Waiting"
    SENTENCE_NODE_REFUSED = "SENTENCE_NODE_REFUSED", "Sentence Node Refused"
    SENTENCE_PLAN_COMPLETED = "SENTENCE_PLAN_COMPLETED", "Sentence Plan Completed"
    CROSS_SENTENCE_SUBMITTED = "CROSS_SENTENCE_SUBMITTED", "Cross Sentence Submitted"
    SENTENCE_PLAN_AMENDED = "SENTENCE_PLAN_AMENDED", "Sentence Plan Amended"
    SENTENCE_REQUEST_PENDING = "SENTENCE_REQUEST_PENDING", "Sentence Request Pending"
    SENTENCE_REQUEST_DECIDED = "SENTENCE_REQUEST_DECIDED", "Sentence Request Decided"
    SENTENCE_PLAN_CANCELLED = "SENTENCE_PLAN_CANCELLED", "Sentence Plan Cancelled"
    # 登录页「忘记密码」→ 本殿管理员(apps/authentication/tasks.py::notify_password_help)。
    PASSWORD_HELP_REQUESTED = "PASSWORD_HELP_REQUESTED", "Password Help Requested"
    # 殿司收件箱「标给同僚」→ 被标给的那位官员(apps/chat/inbox.py::assign)。
    SOUL_INBOX_ASSIGNED = "SOUL_INBOX_ASSIGNED", "Soul Inbox Assigned"
    # 改派名单空时「请管理员改派」→ 案子所在租户的 ADMIN(apps/judgment/claims.py::request_reassign)。
    JUDGMENT_REASSIGN_REQUESTED = "JUDGMENT_REASSIGN_REQUESTED", "Judgment Reassign Requested"
    # 发起方在对方批准前取消移交 → 执行地的官员(DispatchService.cancel_proposed)。文案键见 messages.py。
    DISPATCH_CANCELLED = "DISPATCH_CANCELLED", "Dispatch Cancelled"
    # 管理员「以此人身份查看」→ 被看的人(apps/authentication/impersonation.py)。账号安全类,不能关。
    IMPERSONATION_STARTED = "IMPERSONATION_STARTED", "Impersonation Started"
    # 管理员改了某位官员的账号(角色、机构、殿、两步验证……)→ 本人(apps/authentication/account_notices.py)。账号安全类,不能关。
    ACCOUNT_CHANGED = "ACCOUNT_CHANGED", "Account Changed"
    # 死亡登记重试仍失败 → 该租户的 ADMIN(apps/death_sync/views.py::_escalate_failed_retry)。
    DEATH_SYNC_RETRY_FAILED = "DEATH_SYNC_RETRY_FAILED", "Death Sync Retry Failed"
    # 管理员替别人放回 / 改派 / 暂缓 / 取消暂缓 → 原认领人(apps/judgment/claims.py::tell_holder)。
    JUDGMENT_CLAIM_CHANGED = "JUDGMENT_CLAIM_CHANGED", "Judgment Claim Changed"
    # 城隍初审(apps/judgment/city_gods.py):收案 → 名下官员(没有就是本殿管理员);退回补正 → 本殿管理员。
    CITY_GOD_CASE_RECEIVED = "CITY_GOD_CASE_RECEIVED", "City God Case Received"
    CITY_GOD_CASE_RETURNED = "CITY_GOD_CASE_RETURNED", "City God Case Returned"
    # 枉死城有人提了冤情申诉 → 城隍名下官员(没有就是本殿管理员),apps/judgment/wangsi.py::_notify_filed。
    WANGSI_GRIEVANCE_FILED = "WANGSI_GRIEVANCE_FILED", "Wangsi Grievance Filed"
    # 后台故障(用户 2027-01-01):定时任务失败 / 没跑 / 停用太久、webhook 放弃、邮件发不出去(apps/scheduler/services.py、
    # faults.py)→ 系统管理员(与该殿的管理员),站内加邮件,没恢复每天再提醒一次。
    SYSTEM_FAULT = "SYSTEM_FAULT", "System Fault"


class UserNotification(AuditUserFields, models.Model):
    """
    In-app notification for users (separate from tenant dispatch notifications).
    Inherits AuditUserFields for audit trail and soft delete.
    """
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="app_notifications",
    )
    title = models.CharField(max_length=200)
    message = models.TextField()
    notification_type = models.CharField(
        max_length=30,
        choices=NotificationType.choices,
        default=NotificationType.SYSTEM,
    )
    is_read = models.BooleanField(default=False, db_index=True)
    related_resource = models.CharField(
        max_length=50,
        blank=True,
        null=True,
        help_text="e.g., 'workflow', 'judgment', 'soul'",
    )
    related_id = models.CharField(
        max_length=36,
        blank=True,
        null=True,
        help_text="UUID of related resource",
    )
    # 分语言的类型(`apps/notifications/messages.py::KIND_BY_TYPE`)读时渲染要的参数。
    # 不进 API:序列化器用它渲染 title / message,客户端看到的仍是那两个字段。
    params = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    #: What this notice is about, where writing it twice must not show it twice: the job that writes it
    #: (apps/scheduler/jobs.py), or the day, the case or the invitation (`notify_user(once=...)`).
    dedupe_key = models.CharField(max_length=160, null=True, blank=True, editable=False)

    class Meta:
        ordering = ["-created_at"]
        verbose_name = "User Notification"
        verbose_name_plural = "User Notifications"
        indexes = [
            models.Index(fields=["user", "is_read"]),
            models.Index(fields=["user", "created_at"]),
            # 铃铛与收件箱「未读」页(`?is_read=false`,按 `-created_at`)。
            models.Index(fields=["user", "created_at"], name="notif_unread_idx", condition=models.Q(is_read=False)),
        ]
        constraints = [
            models.UniqueConstraint(fields=["user", "dedupe_key"], name="notif_once_per_user_and_key",
                                    condition=models.Q(dedupe_key__isnull=False, is_deleted=False)),
        ]

    def __str__(self):
        return f"{self.user.username}: {self.title}"


class NotificationEmail(models.Model):
    """一条站内通知**尝试**发邮件的结果(apps/notifications/tasks.py)。一条通知最多一行,一封最多发成一次;
    失败的隔一阵再试(`MAX_TRIES` 次为止),结果改写在同一行上。/profile 开关旁显示的「上次发送失败」读的是本人最近一行。"""

    notification = models.OneToOneField(UserNotification, on_delete=models.CASCADE, related_name="email")
    sent = models.BooleanField()
    error = models.CharField(max_length=300, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    attempts = models.PositiveSmallIntegerField(default=1)
    tried_at = models.DateTimeField(default=timezone.now)

    class Meta:
        ordering = ["-created_at"]


def notify_user(
    user,
    title: str,
    message: str,
    notification_type: str = NotificationType.SYSTEM,
    related_resource: str = None,
    related_id: str = None,
    params: dict = None,
    once: str = None,
) -> None:
    """
    Publish a notification event to EventBus.

    The EventBus routes to NotificationHandler, which creates the
    UserNotification record, and to WebSocketHandler, which does the push.
    (This said "pushes to WebSocket via RealtimeEventPublisher" and was
    already untrue before that facade was deleted: NotificationHandler has
    never pushed anything — see its own note at handlers/notification_handler.py.)

    Business modules should use event_bus.publish_notification() or
    event_bus.publish("notification", {...}) directly for full decoupling.
    This helper is a convenience wrapper.

    Args:
        user: User instance to notify
        title: Notification title (max 200 chars)
        message: Notification message body
        notification_type: Type of notification (choices from NotificationType)
        related_resource: Optional resource type (e.g., 'workflow', 'judgment')
        related_id: Optional resource UUID
        once: A key; a user who already has a notice with it gets neither the row nor the push again
    """
    from apps.events.event_bus import event_bus

    # Resolve tenant code from user for realtime push
    tenant_code = None
    if hasattr(user, "tenant") and user.tenant:
        tenant_code = user.tenant.code

    event_bus.publish_notification(
        user_id=user.id,
        notification_data={
            "user_id": user.id,
            "title": title,
            "message": message,
            "notification_type": notification_type,
            "related_resource": related_resource,
            "related_id": related_id,
            "params": params or {},
            "once": once,
        },
        tenant_code=tenant_code,
        permission="notification.read",
    )
