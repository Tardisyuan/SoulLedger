"""
Event logging service — delegates to EventBus.

Which entry point (the same rule as CLAUDE.md, "事件日志是业务记录的一部分"):
    * an event that only goes on the soul's timeline (domain "soul"): ``EventService.log*`` / ``EventService.log``;
    * an event that must also reach the web socket and tenant webhooks, or be recorded in the soul's home tenant:
      ``event_bus.publish_soul_event(soul, ..., domain=..., tenant=...)`` (dispatch and sentence-plan events do).
Both end in ``AuditHandler`` writing the ``SoulEvent`` row, so both must be called INSIDE the transaction of the
write they describe. Never ``SoulEvent.objects.create`` directly: that row reaches no other handler.
"""
from django.db import transaction

from apps.events.event_bus import event_bus
from apps.souls.models import Soul


class EventService:
    """
    Centralised audit logging for all soul-related events.

    Now delegates to the unified EventBus.  The AuditHandler writes
    to the SoulEvent model; WebSocket/Notification/Webhook handlers
    also fire automatically.
    """

    @staticmethod
    def log(soul: Soul, event_type: str, payload: dict, actor: str = "system") -> None:
        event_bus.publish_soul_event(soul, event_type, payload, actor=actor)

    @staticmethod
    def log_soul_created(soul: Soul, actor: str = "system") -> None:
        EventService.log(soul, "SOUL_CREATED", {
            "name": soul.name,
            "civilization": soul.civilization,
            "birth_date": str(soul.birth_date) if soul.birth_date else None,
        }, actor)

    @staticmethod
    def log_soul_state_change(
        soul: Soul, old_state: str, new_state: str, reason: str, actor: str = "system", *, term_held: dict | None = None
    ) -> None:
        """`term_held`: on a recall, by how many days the running term was put back and its new last day (the soul is told)."""
        EventService.log(soul, "STATE_CHANGED", {
            "old_state": old_state,
            "new_state": new_state,
            "reason": reason,
            **(term_held or {}),
        }, actor)
        if new_state == "LOST":
            from apps.notifications.reminders import tell_missing  # cycle: reminders imports the soul models

            tell_missing(soul)

    @staticmethod
    def mark_notices_read(notification_type: str, related_id: str) -> None:
        """What a notice asked for is done: whoever has not read it yet need not (after the caller's commit). A notice
        still waiting in the job table is not written at all: written later, it would be unread for good."""
        from apps.notifications.models import UserNotification  # cycle: notifications imports the soul models
        from apps.scheduler import jobs  # cycle: jobs' handlers import this module

        def settle() -> None:
            # The jobs first: one that is claimed in between has its notice marked by the second statement.
            jobs.withdraw("notifications.fan_out", notification_type=notification_type, related_id=related_id)
            UserNotification.objects.filter(
                notification_type=notification_type, related_id=related_id, is_read=False).update(is_read=True)

        transaction.on_commit(settle)

    @staticmethod
    def log_settlement_corrected(
        soul: Soul, old_state: str, new_state: str, reason: str, actor: str = "system"
    ) -> None:
        EventService.log(soul, "SETTLEMENT_CORRECTED", {
            "old_state": old_state,
            "new_state": new_state,
            "reason": reason,
        }, actor)

    @staticmethod
    def log_disposition_created(disposition, actor: str = "system", *, auto_realm=None, overridden=False,
                                term_reason="") -> None:
        payload = {
            "disposition_id": str(disposition.id),
            "realm": disposition.destination_realm.realm_code if disposition.destination_realm else None,
            "is_eternal": disposition.is_eternal,
        }
        if overridden:
            # 审判台「戊 · 发落」: the officer's own choice, with the automatic
            # routing recorded beside it (absent on automatic conclusions).
            payload.update(
                overridden=True,
                auto_realm=auto_realm.realm_code if auto_realm else None,
                sentence_years=disposition.sentence_years,
            )
        if term_reason:  # 超过默认刑期 10 倍的理由(用户 2027-01-01)
            payload["term_reason"] = term_reason
        EventService.log(disposition.soul, "DISPOSITION_CREATED", payload, actor)

    @staticmethod
    def log_disposition_expired(disposition, actor: str = "system") -> None:
        EventService.log(disposition.soul, "DISPOSITION_EXPIRED", {
            "disposition_id": str(disposition.id),
            "realm": disposition.destination_realm.realm_code if disposition.destination_realm else None,
            "sentence_years": disposition.sentence_years,
            "expired_at": disposition.expired_at.isoformat() if disposition.expired_at else None,
        }, actor)

    @staticmethod
    def log_disposition_executed(disposition, actor: str = "system") -> None:
        EventService.log(disposition.soul, "DISPOSITION_EXECUTED", {
            "disposition_id": str(disposition.id),
            "realm": disposition.destination_realm.realm_code if disposition.destination_realm else None,
            "is_eternal": disposition.is_eternal,
            "sentence_years": disposition.sentence_years,
        }, actor)

    @staticmethod
    def log_cross_judgment(cross, event_type: str, actor: str = "system", **payload) -> None:
        """A joint hearing opened or ended, on the soul of the case it was called for (none: nothing to write on)."""
        if cross.judgment_id is None:
            return
        EventService.log(cross.judgment.soul, event_type, {
            "cross_judgment_id": str(cross.pk), "judgment_id": str(cross.judgment_id), **payload,
        }, actor)

    @staticmethod
    def log_judgment_concluded(judgment, actor: str = "system") -> None:
        court_code = None
        if hasattr(judgment, "court") and judgment.court:
            court_code = judgment.court.code if hasattr(judgment.court, "code") else str(judgment.court)
        EventService.log(judgment.soul, "JUDGMENT_CONCLUDED", {
            "judgment_id": str(judgment.id),
            "verdict": judgment.verdict,
            "court": court_code,
            **({"weighing_result": judgment.weighing_result, "heart_weight": judgment.heart_weight}
               if getattr(judgment, "weighing_result", None) else {}),
            # v4 D6 / D8 / D7:「不过」的理由代码与希腊落印的两样(有才带)。「其他」那一句不进时间线 ——
            # 与判词一样留在案子上(审计行带着它)。
            **({"fail_reasons": list(judgment.fail_reasons)} if getattr(judgment, "fail_reasons", None) else {}),
            **{key: getattr(judgment, key) for key in ("greek_account", "greek_curability")
               if getattr(judgment, key, "")},
        }, actor)

    @staticmethod
    def log_rebirth_arrived(soul: Soul, reincarnation_id: str | None, from_tenant: str) -> None:
        """The hall that receives a soul reborn into its civilization; call once the soul is that hall's."""
        EventService.log(soul, "REBIRTH_ARRIVED", {"reincarnation_id": reincarnation_id, "from_tenant": from_tenant})

    @staticmethod
    def log_karma_recalculated(
        soul,
        old_score: int,
        new_score: int,
        actor: str = "system",
        old_demerit: int | None = None,
        new_demerit: int | None = None,
    ) -> None:
        """Report what the recalculation changed — **both columns**.

        `old_score`/`new_score` are merit. A recalculation that moved
        `demerit_score` by 100 and left merit alone emitted `delta: 0`, i.e.
        an event announcing that nothing happened, on the run where the soul's
        standing changed most. Demerit is optional so existing callers keep
        working; when it is given, `balance_delta` is the number a reader of
        this event actually wants.
        """
        payload = {
            "old_score": old_score,
            "new_score": new_score,
            "delta": new_score - old_score,
        }
        if old_demerit is not None and new_demerit is not None:
            payload["old_demerit"] = old_demerit
            payload["new_demerit"] = new_demerit
            payload["demerit_delta"] = new_demerit - old_demerit
            payload["balance_delta"] = (new_score - new_demerit) - (
                old_score - old_demerit
            )
        EventService.log(soul, "KARMA_RECALCULATED", payload, actor)

    # ------------------------------------------------------------------
    # Workflow events (M12 Phase 2)
    # ------------------------------------------------------------------

    @staticmethod
    def log_workflow_created(workflow, actor: str = "system") -> None:
        """Log workflow creation and publish realtime event."""
        from apps.events.models import EventType
        EventService.log(workflow.soul, EventType.WORKFLOW_CREATED, {
            "workflow_id": str(workflow.id),
            "workflow_name": workflow.workflow_name,
            "workflow_name_en": workflow.workflow_name_en,
            "status": workflow.status,
        }, actor)

    @staticmethod
    def log_workflow_terminated(workflow, reason: str, actor: str = "system") -> None:
        """An administrator ended the flow (`ApprovalWorkflow.terminate`). In that transaction."""
        from apps.events.models import EventType
        EventService.log(workflow.soul, EventType.WORKFLOW_TERMINATED, {
            "workflow_id": str(workflow.id),
            "workflow_name": workflow.workflow_name,
            "workflow_name_en": workflow.workflow_name_en,
            "status": workflow.status,
            "reason": reason,
        }, actor)

    @staticmethod
    def log_workflow_approved(workflow, node=None, actor: str = "system") -> None:
        """Log workflow approval and publish realtime event."""
        from apps.events.models import EventType
        payload = {
            "workflow_id": str(workflow.id),
            "workflow_name": workflow.workflow_name,
            "workflow_name_en": workflow.workflow_name_en,
            "status": workflow.status,
        }
        if node:
            payload["node_id"] = str(node.id)
            payload["node_name"] = node.node_name
            payload["node_name_en"] = node.node_name_en
            payload["verdict"] = node.verdict
        EventService.log(workflow.soul, EventType.WORKFLOW_APPROVED, payload, actor)

    @staticmethod
    def log_workflow_rejected(workflow, node=None, actor: str = "system") -> None:
        """Log workflow rejection and publish realtime event."""
        from apps.events.models import EventType
        payload = {
            "workflow_id": str(workflow.id),
            "workflow_name": workflow.workflow_name,
            "workflow_name_en": workflow.workflow_name_en,
            "status": workflow.status,
        }
        if node:
            payload["node_id"] = str(node.id)
            payload["node_name"] = node.node_name
            payload["node_name_en"] = node.node_name_en
            payload["verdict"] = node.verdict
            payload["reason"] = node.notes or ""
        EventService.log(workflow.soul, EventType.WORKFLOW_REJECTED, payload, actor)

    # ------------------------------------------------------------------
    # Notification publishing via EventBus
    # ------------------------------------------------------------------

    @staticmethod
    def notify_user(
        user,
        title: str,
        message: str,
        notification_type: str = "SYSTEM",
        related_resource: str = None,
        related_id: str = None,
        params: dict = None,
        once: str = None,
    ) -> None:
        """
        Publish a notification event via EventBus. `once`: a key; who already has a notice with it gets none again.

        Business modules should call this instead of notify_user() directly.
        The EventBus routes to NotificationHandler which creates the record,
        and WebSocketHandler which pushes to the channel layer.
        """
        from apps.events.event_bus import event_bus

        tenant_code = None
        if hasattr(user, "tenant") and user.tenant:
            tenant_code = user.tenant.code

        event_bus.publish(
            event_type="NOTIFICATION_CREATED",
            # Nested under "notification", the shape `event_bus.publish_notification` sends: the web client's
            # NOTIFICATION_CREATED handler reads `payload.notification`, so the flat shape this used to send was
            # stored but never toasted (fix-notify 遗留 2). NotificationHandler reads either.
            payload={"notification": {
                "user_id": user.id,
                "title": title,
                "message": message,
                "notification_type": notification_type,
                "related_resource": related_resource,
                "related_id": related_id,
                "params": params or {},
                "once": once,
            }},
            domain="notification",
            tenant_code=tenant_code,
            user_ids=[user.id],
            permission="notification.read",
        )

    @staticmethod
    def notify_workflow_assigned(user, workflow, actor: str = "system") -> None:
        """Publish a workflow-assigned notification via EventBus."""
        from apps.notifications import messages
        from apps.workflow.services import WorkflowService

        # 存 zh-Hans 与 params,读时按请求语言重渲染(apps/notifications/messages.py)。
        params = {"soul": workflow.soul.name, "workflow": workflow.workflow_name,
                  "workflow_en": workflow.workflow_name_en}
        title, body = messages.render(messages.DEFAULT_LOCALE, "workflow_assigned", params)
        EventService.notify_user(
            user=user,
            title=title,
            message=body,
            notification_type="WORKFLOW_ASSIGNED",
            **WorkflowService.notice_target(workflow),
            params=params,
        )


# Alias for backward compatibility
log_soul_state_change = EventService.log_soul_state_change
log_disposition_created = EventService.log_disposition_created
log_disposition_expired = EventService.log_disposition_expired
