"""
Audit event log — immutable record of all soul state changes.
"""
import uuid

from django.db import models

from apps.core.models import AuditUserFields
from apps.tenants.managers import TenantManager


class EventType(models.TextChoices):
    # Soul audit events
    SOUL_CREATED = "SOUL_CREATED"
    STATE_CHANGED = "STATE_CHANGED"
    # Deliberately distinct from STATE_CHANGED: SETTLED's one transition
    # (Soul.can_transition_to) belongs to reopening a finished sentence plan,
    # so reverting it is never a transition the state machine sanctioned
    # for this — it's an ADMIN-only
    # correction of a data-entry error, and the timeline must not render it
    # as if the soul had walked the normal DISPOSED->SETTLED path backwards.
    SETTLEMENT_CORRECTED = "SETTLEMENT_CORRECTED"
    # 一条功过入簿(apps/judgment/late_records.py::file_record)。payload:record_id、record_type、category,
    # 落印之后补记的再带 late_reason;不带分值。
    RECORD_ADDED = "RECORD_ADDED"
    # 超度回向由另一名官员确认(从此计分)或不予确认。payload:record_id、decision(CONFIRMED / REFUSED)、reason。
    DEDICATION_DECIDED = "DEDICATION_DECIDED"
    JUDGMENT_INITIATED = "JUDGMENT_INITIATED"
    JUDGMENT_CONCLUDED = "JUDGMENT_CONCLUDED"
    # 落印的判官在第一位审批人动手之前撤回了这一印(2026-11-14,apps/judgment/weighing.py::withdraw_conclusion)。
    # 与撤回同一事务;随后同一事务里还有 STATE_CHANGED(回到审判中)与新案的 JUDGMENT_INITIATED。
    # payload:judgment_id、verdict、workflow_id、retrial_id。不推送给灵魂。
    JUDGMENT_CONCLUSION_WITHDRAWN = "JUDGMENT_CONCLUSION_WITHDRAWN"
    DISPOSITION_CREATED = "DISPOSITION_CREATED"
    # 刑期走完(`Disposition.expired_at` 被写下)。由每日的期满检查发,
    # 记在灵魂自己的时间线上;灵魂状态不变 —— 期满的灵魂在等轮回,不是被推进了一步。
    DISPOSITION_EXPIRED = "DISPOSITION_EXPIRED"
    REINCARNATION_TRIGGERED = "REINCARNATION_TRIGGERED"
    REINCARNATION_COMPLETED = "REINCARNATION_COMPLETED"
    KARMA_RECALCULATED = "KARMA_RECALCULATED"

    # Workflow events (M12 Phase 2)
    WORKFLOW_CREATED = "WORKFLOW_CREATED"
    WORKFLOW_ASSIGNED = "WORKFLOW_ASSIGNED"
    WORKFLOW_APPROVED = "WORKFLOW_APPROVED"
    WORKFLOW_REJECTED = "WORKFLOW_REJECTED"
    WORKFLOW_TERMINATED = "WORKFLOW_TERMINATED"

    # Dispatch events
    # 这五个从没有路径写入:调拨的进展记作 STATE_CHANGED(`payload.action`)。成员留着,旧的订阅与接口参数仍合法;
    # 网页的事件筛选不列(`frontend/lib/events/event_registry.ts`)。下面的 DEATH_SYNC_RECEIVED 同理。
    DISPATCH_CREATED = "DISPATCH_CREATED"
    DISPATCH_APPROVED = "DISPATCH_APPROVED"
    DISPATCH_REJECTED = "DISPATCH_REJECTED"
    DISPATCH_EXECUTED = "DISPATCH_EXECUTED"
    DISPATCH_STATUS_CHANGED = "DISPATCH_STATUS_CHANGED"

    # Death sync events
    DEATH_SYNC_RECEIVED = "DEATH_SYNC_RECEIVED"
    DEATH_SYNC_PROCESSED = "DEATH_SYNC_PROCESSED"

    # Social events (M13)
    POST_CREATED = "POST_CREATED"
    POST_UPDATED = "POST_UPDATED"
    POST_DELETED = "POST_DELETED"
    COMMENT_CREATED = "COMMENT_CREATED"
    COMMENT_DELETED = "COMMENT_DELETED"
    REACTION_ADDED = "REACTION_ADDED"
    REACTION_REMOVED = "REACTION_REMOVED"
    USER_FOLLOWED = "USER_FOLLOWED"
    USER_UNFOLLOWED = "USER_UNFOLLOWED"

    # Notification events
    #
    # The backend **emits** this — `apps/events/event_bus.py` and
    # `apps/events/services.py` both publish `event_type="NOTIFICATION_CREATED"`
    # — and it was not a member of this enum. The frontend's
    # `lib/events/event_registry.ts` **is** complete and handles it; the
    # incomplete list was this one, which is the direction nobody checks.
    NOTIFICATION_CREATED = "NOTIFICATION_CREATED"

    # Soul account events (灵魂端,2026-09-17;apps/soul_accounts)
    #
    # 都记在灵魂自己的时间线上(EventService.log),payload 里没有密码、没有联系方式。
    # 初审定跨文明记 REBIRTH_CROSS_CIV_DECIDED(payload 带目标殿 code);办转世时迁到目标殿,
    # 迁籍记在 REINCARNATION_COMPLETED 的 payload 里(from_tenant / to_tenant,F-REB-11 2026-11-12)。
    SOUL_ACCOUNT_CREATED = "SOUL_ACCOUNT_CREATED"
    SOUL_ACCOUNT_RETIRED = "SOUL_ACCOUNT_RETIRED"
    REBIRTH_APPLICATION_SUBMITTED = "REBIRTH_APPLICATION_SUBMITTED"
    REBIRTH_STATUS_CHANGED = "REBIRTH_STATUS_CHANGED"
    REBIRTH_CROSS_CIV_DECIDED = "REBIRTH_CROSS_CIV_DECIDED"
    # 缩短冷却申请被批准 / 驳回(apps/soul_accounts/rebirth.py);推送结果给灵魂。
    COOLDOWN_SHORTENING_REQUESTED = "COOLDOWN_SHORTENING_REQUESTED"
    COOLDOWN_SHORTENING_DECIDED = "COOLDOWN_SHORTENING_DECIDED"

    # Sentence plan events (受刑计划,docs/ARCHITECTURE-sentence-plan.md §2.4,Q9)
    #
    # 专门的类型而不是 `STATE_CHANGED + payload.action`(用户 2026-09-18 拍板)。
    # 阶段 1 只声明,没有任何路径写入;阶段 2 起由 `SentencePlanService.advance` 发,
    # `SoulPushHandler` 按类型识别。都记在灵魂自己的时间线上,payload 不带理由与判官。
    SENTENCE_PLAN_CREATED = "SENTENCE_PLAN_CREATED"
    SENTENCE_NODE_ACTIVATED = "SENTENCE_NODE_ACTIVATED"
    SENTENCE_NODE_WAITING = "SENTENCE_NODE_WAITING"
    SENTENCE_NODE_COMPLETED = "SENTENCE_NODE_COMPLETED"
    SENTENCE_NODE_REFUSED = "SENTENCE_NODE_REFUSED"
    # 官员对被拒 / 取消的调拨重新发起(`requests.retry_dispatch`);不推给灵魂(对灵魂仍是 pending)。
    SENTENCE_NODE_REDISPATCHED = "SENTENCE_NODE_REDISPATCHED"
    SENTENCE_PLAN_AMENDED = "SENTENCE_PLAN_AMENDED"
    SENTENCE_REQUEST_CREATED = "SENTENCE_REQUEST_CREATED"
    SENTENCE_REQUEST_DECIDED = "SENTENCE_REQUEST_DECIDED"
    SENTENCE_PLAN_COMPLETED = "SENTENCE_PLAN_COMPLETED"
    SENTENCE_PLAN_CANCELLED = "SENTENCE_PLAN_CANCELLED"

    # Judgment appeal events (申诉,2026-10-24;apps/judgment/appeals.py)
    #
    # 记在灵魂自己的时间线上,与申诉那一笔写入同一事务。DECIDED 推给灵魂(维持 / 改判各一句);
    # payload 不带理由、证据与复核人。
    JUDGMENT_APPEAL_FILED = "JUDGMENT_APPEAL_FILED"
    JUDGMENT_APPEAL_WITHDRAWN = "JUDGMENT_APPEAL_WITHDRAWN"
    JUDGMENT_APPEAL_DECIDED = "JUDGMENT_APPEAL_DECIDED"

    # City god events (城隍初审,2026-10-24;apps/judgment/city_gods.py)
    #
    # 记在灵魂自己的时间线上,与那一笔写入同一事务。RECEIVED = 交到某位城隍(收案或改交),
    # SENT_ON = 解送十殿,RETURNED = 退回补正。payload 带城隍名,不带批语与经办官员。不推送给灵魂。
    CITY_GOD_RECEIVED = "CITY_GOD_RECEIVED"
    CITY_GOD_SENT_ON = "CITY_GOD_SENT_ON"
    CITY_GOD_RETURNED = "CITY_GOD_RETURNED"

    # 孟婆汤(2026-10-25,只在地府;apps/reincarnation/services.py::drink_soup)。地府的灵魂转世前必须饮过,
    # 记在灵魂的时间线上,与记下饮汤的那一笔同一事务。payload 只有时间,不带经办官员。
    MENGPO_SOUP_TAKEN = "MENGPO_SOUP_TAKEN"

    # 炼狱升天堂(2026-10-27,只在欧洲;apps/disposition/expiry.py::ascend_from_purgatory)。炼狱期满或炼狱复核
    # 通过,灵魂从炼狱进天堂,与那一笔同一事务。payload:原处置、从哪一层、到哪、`via`(TERM_SERVED / PURGATORY_REVIEW)。
    PURGATORY_ASCENDED = "PURGATORY_ASCENDED"

    # 封圣审查走完 / 异端审判有了裁定(2026-12-31,只在欧洲;apps/workflow/subjects.py),与那次审批决定同一事务。
    # SOUL_CANONIZED payload:workflow_id、canonized_at。HERESY_TRIAL_DECIDED payload:workflow_id、
    # denied_immortality(裁定)、denial_repented(登记的临终悔改)、applied(登记有没有跟着改;原审已结案时不改)。
    SOUL_CANONIZED = "SOUL_CANONIZED"
    HERESY_TRIAL_DECIDED = "HERESY_TRIAL_DECIDED"

    # 官员交接(2026-10-27,apps/judgment/handover.py::commit):一位官员手上的审判 / 申诉 / 书信交给另一位,
    # 每个受影响的灵魂一条,与交接同一事务。payload:交出人、接手人(用户名)与这个灵魂被移交的各件 id。
    OFFICER_HANDOVER = "OFFICER_HANDOVER"

    # 杜阿特行程改动(2026-10-27,只在埃及;Soul.follow_duat_passage):死后改了 `duat_passage`,未结的原审跟着走 ——
    # 放行入殿、退回杜阿特入口、或在两种未竟之间改记。只在有案子跟着动时写,与那次编辑同一事务。
    # payload:`from` / `to`(passage)与动到的审判 id。
    DUAT_PASSAGE_CHANGED = "DUAT_PASSAGE_CHANGED"
    # 希腊的同一件事(2026-12-30;Soul.follow_ferry_passage):死后改了 `ferry_passage`(未葬 / 无渡资 / 已可渡),
    # 有未结的原审时写,与那次编辑同一事务。payload 同上。
    FERRY_PASSAGE_CHANGED = "FERRY_PASSAGE_CHANGED"
    # Told by the hall that receives a soul reborn into its civilization (the origin hall tells REINCARNATION_COMPLETED).
    REBIRTH_ARRIVED = "REBIRTH_ARRIVED"
    # 占到一个转世名额(2027-01-01,apps/reincarnation/seats.py)。payload:application_id、rebirth_form、source(QUEUE / GRAB)、month。
    REBIRTH_SEAT_TAKEN = "REBIRTH_SEAT_TAKEN"
    # 官员提请改道;灵魂答复(2027-01-01)。payload:application_id、from_form、to_form,答复另带 accepted。
    REBIRTH_PATH_PROPOSED = "REBIRTH_PATH_PROPOSED"
    REBIRTH_PATH_DECIDED = "REBIRTH_PATH_DECIDED"

    # 2026-12-31. The disposition took effect (apps/disposition/services.py::_mark_executed, all three branches).
    # payload: disposition_id, realm, is_eternal, sentence_years.
    DISPOSITION_EXECUTED = "DISPOSITION_EXECUTED"
    # 会审开庭 / 结束(apps/dispatch/services.py),只在挂着原审判的会审上写,记在那件案子的灵魂上。
    # payload:cross_judgment_id、judgment_id;结束另带 status(CONCLUDED / CANCELLED)与 conclusion(PASS / FAIL / null)。
    # 不带取消理由、说明与席位各殿。
    CROSS_JUDGMENT_CONVENED = "CROSS_JUDGMENT_CONVENED"
    CROSS_JUDGMENT_ENDED = "CROSS_JUDGMENT_ENDED"

    # 地府十三站与勾魂(2026-10-28,只在地府)。都记在灵魂自己的时间线上,与那一笔写入同一事务,不推送给灵魂。
    # DIYU_STATION_CHANGED(apps/souls/stations.py):换了一站。payload:from / to / via(death / court / soup / officer)。
    # 勾魂牒(apps/dispatch/capture.py):发牒 / 拘到 / 交接(登记死亡)/ 撤销。payload:牒 id、鬼差、状态、发牒城隍名;
    # 撤销另带 via(officer / death:别的路先登记了死亡)。不带经办官员与撤销理由。
    DIYU_STATION_CHANGED = "DIYU_STATION_CHANGED"
    CAPTURE_WARRANT_ISSUED = "CAPTURE_WARRANT_ISSUED"
    SOUL_CAPTURED = "SOUL_CAPTURED"
    CAPTURE_HANDED_OVER = "CAPTURE_HANDED_OVER"
    CAPTURE_WARRANT_CANCELLED = "CAPTURE_WARRANT_CANCELLED"

    # 枉死城的冤情申诉(2026-10-28,只在地府;apps/judgment/wangsi.py):提出 / 属实即提前释放 / 不属实,
    # 与那一笔同一事务。payload:judgment_id、status、grievance_level;提出另带 via(officer / soul)。
    # 不带申诉原文、审核批语与经办官员(与申诉事件一样不说判官)。
    WANGSI_GRIEVANCE_FILED = "WANGSI_GRIEVANCE_FILED"
    WANGSI_GRIEVANCE_UPHELD = "WANGSI_GRIEVANCE_UPHELD"
    WANGSI_GRIEVANCE_REJECTED = "WANGSI_GRIEVANCE_REJECTED"
    # 属实且超度(2026-10-29):出城到莲花台、免审结案。同一事务里随后还有 DIYU_STATION_CHANGED 与结案的事件。
    WANGSI_GRIEVANCE_DELIVERED = "WANGSI_GRIEVANCE_DELIVERED"

    # 埃及四十二条否定告白整轮记完(2026-10-29,审查 M;apps/judgment/confessions.py):一轮只写一条汇总,
    # 不按条写。payload:judgment_id、truthful、untruthful、total、untruthful_ordinals。与记下最后一条同一事务。
    NEGATIVE_CONFESSION_HEARD = "NEGATIVE_CONFESSION_HEARD"

    # Scheduler events (用户 2026-09-20 拍板:只有失败进枚举)
    #
    # 一条租户的 TaskRun 到了 FAILURE 或 LOST。由 `apps/scheduler/realtime.py`
    # 发;没有 soul,所以和 NOTIFICATION_CREATED 一样**不写 SoulEvent**
    # (AuditHandler 只收带 soul_id 的),走的是 WebSocket 与租户 webhook。
    # 全局任务(tenant 为空)不发:它不属于任何租户,不能出现在任何租户的 webhook 里。
    SCHEDULER_RUN_FAILED = "SCHEDULER_RUN_FAILED"


class SoulEvent(AuditUserFields, models.Model):
    """
    Immutable audit log entry. Never delete — except with its soul, through `Soul.purge()`.

    `soul` is PROTECT (user, 2026-11-14): a cascade from a soul, tenant or anything else cannot remove events
    as a side effect; `Soul.purge()` deletes them explicitly and leaves one AuditLog row saying how many.
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    tenant = models.ForeignKey(
        "tenants.Tenant",
        on_delete=models.PROTECT,
        related_name="soul_events",
        null=True,
        db_index=False,  # (tenant, create_time) below serves it; every event paid for the second index
    )
    soul = models.ForeignKey(
        "souls.Soul",
        on_delete=models.DO_NOTHING, db_constraint=False,
        related_name="events",
        db_index=False,  # (soul, create_time) below serves it
    )
    event_type = models.CharField(max_length=50, choices=EventType.choices)
    payload = models.JSONField(default=dict)
    actor = models.CharField(max_length=255, blank=True, help_text="User or system")

    class Meta:
        ordering = ["-create_time"]
        verbose_name = "Soul Event"
        verbose_name_plural = "Soul Events"
        indexes = [
            models.Index(fields=["soul", "create_time"]),
            models.Index(fields=["event_type"]),
            models.Index(fields=["tenant", "create_time"]),
            # The events page of a hall also lists its souls residing away (`residence_read_q`): an OR across the
            # soul, which no (tenant, …) index orders. Read newest first and filtered, 20 rows come at once (27 s
            # with 13 million events, 2026-12-31).
            models.Index(fields=["create_time"], name="soulevent_time_idx"),
            # 事件页按类型筛 + 日期区间(`date_range_q`,半开区间才走得上它)。
            models.Index(fields=["tenant", "event_type", "create_time"], name="soulevent_tenant_type_time_idx"),
        ]

    all_objects = models.Manager()  # unfiltered; declared first so it's _base_manager
    objects = TenantManager()

    def __str__(self):
        return f"{self.event_type}: {self.soul.name} at {self.create_time}"


class EventWebhookStatus(models.TextChoices):
    PENDING = "PENDING", "Pending"
    SUCCESS = "SUCCESS", "Delivered"
    FAILED = "FAILED", "Failed"
    ABANDONED = "ABANDONED", "Abandoned after max retries"


#: 「发测试事件」的事件名。不是 `EventType` 的成员:没有业务发布它,订阅清单里也不出现。
WEBHOOK_TEST_EVENT = "WEBHOOK_TEST"

#: 没有送到、也还没重投的真实事件:「全部重投」投的是这些,故障提醒数的也是这些(测试事件不算)。
UNDELIVERED = models.Q(status=EventWebhookStatus.ABANDONED, redelivered_at__isnull=True) & ~models.Q(
    event_type=WEBHOOK_TEST_EVENT)


class EventWebhookDelivery(AuditUserFields, models.Model):
    """一条 EventBus webhook 投递的记录 —— 而不只是一次即发即忘的 HTTP 调用。

    WHY THIS EXISTS. `WebhookHandler` 过去在**请求线程上**对每个活跃 webhook 直接
    `urlopen(..., timeout=10)`,串行,而那个端点是租户自己配的。M26 修掉的是它
    发生在**发布者的事务内**(占着连接与行锁);剩下的两半是:请求要等它,
    而**失败之后没有任何东西记得这件事**。

    这张表就是「记得」。行在发布者的事务里写下(所以事务回滚时投递也不存在),
    投递本身在提交后交给 worker。**入队失败不算数据丢失** —— 行还在 PENDING,
    `events.retry_pending_webhooks` 会把它捡起来。这是它比「发不出去就算了」
    强的全部地方。

    (2026-09-13 起 `death_sync.WebhookDeliveryLog` 已随那条无入口的管线删除,
    下面这段只解释当初为什么没合表。)
    与 `death_sync.WebhookDeliveryLog` 分开而不是复用:那张表的 `registration`
    是**非空外键**,而 EventBus 送的是一个 `EventEnvelope`,没有登记行。
    强行合并要把那个外键改成可空,让两个主体挤在一张表里——两边都读不清楚。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    webhook = models.ForeignKey(
        "death_sync.WebhookConfig",
        on_delete=models.CASCADE,
        related_name="event_deliveries",
        help_text="目标端点。租户自己配的,所以它的可靠性不在本系统控制内。",
    )
    tenant = models.ForeignKey(
        "tenants.Tenant",
        on_delete=models.CASCADE,
        related_name="event_webhook_deliveries",
        null=True,
        blank=True,
    )
    domain = models.CharField(max_length=50)
    event_type = models.CharField(max_length=50)
    payload_json = models.JSONField(
        help_text="投递的 envelope 快照。重试要发的是当时那一份,不是重新拼一份。"
    )

    status = models.CharField(
        max_length=20,
        choices=EventWebhookStatus.choices,
        default=EventWebhookStatus.PENDING,
        db_index=True,
    )
    attempt = models.IntegerField(default=0)
    response_status = models.IntegerField(null=True, blank=True)
    error = models.TextField(blank=True, default="")
    delivered_at = models.DateTimeField(null=True, blank=True)
    #: 管理员已把这条失败重投过(另写了一行)。同一条只重投一次:连点两下从前建出两行,对方收到两次。
    redelivered_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        verbose_name = "Event Webhook Delivery"
        verbose_name_plural = "Event Webhook Deliveries"
        ordering = ["-create_time"]
        indexes = [
            models.Index(fields=["status", "create_time"]),
            models.Index(fields=["tenant", "event_type"]),
        ]

    def __str__(self):
        return f"{self.event_type} → {self.webhook_id} [{self.status}]"
