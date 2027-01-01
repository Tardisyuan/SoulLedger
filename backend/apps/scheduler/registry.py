"""The one list of scheduled jobs. Everything else in this app reads it.

A job here is a celery task that beat is supposed to fire on a cron. The
`setup_scheduled_tasks` command turns this list into `PeriodicTask` rows (one
per (job, active tenant) for TENANT jobs, one per job for GLOBAL ones); the
signal receivers record a `TaskRun` only for tasks that appear here; the API
lists exactly these. A task that is not here is not "scheduled" as far as this
app is concerned, whatever a PeriodicTask row says.

`key` IS the celery task name, on purpose. The design brief kept them as two
fields; collapsing them removes one mapping to keep in sync, and — the real
reason — the `authentication.flush_expired_tokens` PeriodicTask row that the
old `setup_token_flush_task` command wrote is already named by its task name,
so the new command adopts that row in place instead of deleting and recreating
it (which would have thrown away an operator's enabled/cron changes on the
first boot after this landed).

Tenant-scoped jobs call the existing `*_for_tenant` / `*_tenant` subtasks
directly with `tenant_id=` as a keyword, one row per tenant, instead of the old
fan-out parents (`ledger.recalculate_all` etc.). The parents were deleted from
the code on 2026-11-08; leftover PeriodicTask rows naming them are what
`LEGACY_TASKS` below removes.
"""
import hashlib
import re
from dataclasses import dataclass, field

TENANT = "TENANT"
GLOBAL = "GLOBAL"

# Cron fields in django_celery_beat's own order, which is *not* the crontab(5)
# order: the five-field string in each spec below is written the crontab way
# (minute hour day_of_month month day_of_week) because that is what an
# operator will read and type.
CRON_FIELDS = ("minute", "hour", "day_of_month", "month_of_year", "day_of_week")


def monitor_slug(raw: str) -> str:
    """PeriodicTask.name doubles as the Sentry Crons monitor slug: sentry-sdk
    2.71.0 (integrations/celery/beat.py) passes `schedule_entry.name` verbatim
    and validates nothing. Sentry's slug rule (lowercase letters, digits, '-',
    '_', at most 50 chars) is the server side one, so build a name that
    satisfies it: readable base plus a 6-hex hash of the raw name, which keeps
    it deterministic and unique even where sanitising merges two names
    ('a.b' / 'a-b', 'CN' / 'cn') or truncation cuts them.
    """
    digest = hashlib.sha1(raw.encode()).hexdigest()[:6]
    base = re.sub(r"[^a-z0-9_-]+", "-", raw.lower()).strip("-")
    return f"{base[:43].rstrip('-')}-{digest}"


@dataclass(frozen=True)
class JobSpec:
    key: str
    scope: str
    cron: str
    kwargs: dict = field(default_factory=dict)
    timezone: str = "UTC"
    #: The cron is read by the hall's own clock (`Tenant.hall_timezone`) instead: jobs whose row is "the day" or "the
    #: month" of the hall (2027-01-01). Only a new row or `--reset` takes it, like every other schedule default.
    hall_time: bool = False
    #: Seconds after which a RUNNING row is presumed dead and marked LOST, and
    #: the TTL of the single-flight lock. Must exceed the honest worst case of
    #: the task; for the every-5-minutes job it must also stay *under* the
    #: period, or a crashed run's lock would make the next tick SKIPPED.
    max_runtime: int = 600
    #: Souls wait on it (a term that ends, an approval that times out, a place handed out): only SYSTEM_ADMIN may
    #: switch it off (user 2027-01-01).
    critical: bool = False

    @property
    def task(self) -> str:
        return self.key

    @property
    def description_key(self) -> str:
        # Dots are nesting separators in the frontend message bundles, so the
        # task name's own dots are flattened.
        return "scheduler.jobs." + self.key.replace(".", "_")

    def legacy_name(self, tenant) -> str:
        """The PeriodicTask name before names became Sentry-valid slugs."""
        return self.key if tenant is None else f"{self.key}@{tenant.code}"

    def periodic_task_name(self, tenant) -> str:
        return monitor_slug(self.legacy_name(tenant))

    def task_kwargs(self, tenant) -> dict:
        if tenant is None:
            return dict(self.kwargs)
        return {**self.kwargs, "tenant_id": str(tenant.pk)}

    def cron_fields(self) -> dict:
        parts = self.cron.split()
        if len(parts) != 5:
            raise ValueError(f"{self.key}: cron needs 5 fields, got {self.cron!r}")
        return dict(zip(CRON_FIELDS, parts, strict=True))


REGISTRY: tuple[JobSpec, ...] = (
    # ---- tenant-scoped business jobs (one row per active tenant) ----------
    # Every soul's ledger is recomputed; the largest tenant sets the bound. 7200, not 3600 (2026-11-14):
    # be-scale 1.2 measures ~5 ms a soul, so one hall of ~720k souls already passes an hour.
    JobSpec("ledger.recalculate_tenant", TENANT, "0 0 * * *", max_runtime=7200),
    JobSpec(
        "judgment.auto_conclude_stale_for_tenant", TENANT, "0 1 * * *",
        kwargs={"days_threshold": 30}, max_runtime=1800, critical=True,
    ),
    JobSpec(
        "death_sync.cleanup_old_requests_for_tenant", TENANT, "0 2 * * *",
        # 保留天数读 DEATH_SYNC_REQUEST_RETENTION_DAYS(默认 90,0 = 不清),不再写死在这里。
        kwargs={"batch_size": 1000}, max_runtime=1800,
    ),
    # 处置期满(apps/disposition/expiry.py):刑期走完的处置记下 `expired_at`。
    # 每天一次足够 —— 期满以日计;排在 02:00 之后,避开上面三条的时段。幂等,
    # 所以漏跑一天由第二天补上,不会重复发事件。
    JobSpec("disposition.expire_due_for_tenant", TENANT, "30 2 * * *", max_runtime=1800, critical=True),
    # 审批节点超时(apps/workflow/timeouts.py):转交 / 自动驳回 / 提醒。审批流按租户存,
    # 自动驳回写的审计行要带租户,所以按租户一行。每 5 分钟 = 超时最多晚 5 分钟触发;
    # 没有到期节点时只是一条查询。锁 240s 的理由同下面的 webhook 重试。
    JobSpec("workflow.process_timeouts_for_tenant", TENANT, "*/5 * * * *", max_runtime=240, critical=True),
    # 外域选站提醒(第四十三批,apps/workflow/segments.py::remind_due):停在外域门口的流程每天提醒那个域一次,
    # 满 3 天告诉发起殿的管理员一次。按发起殿一行(流程按租户存)。每天 01:30(UTC);条件写在 UPDATE 里,重跑不重发。
    JobSpec("workflow.pick_reminders_for_tenant", TENANT, "30 1 * * *", max_runtime=600),
    # 转世名额(用户 2027-01-01,apps/reincarnation/seats.py):按等候先后的那一半(开抢满 7 天后连同没抢走的)发给排在最前的灵魂,再催办占满 7 天
    # 还没办的。每天 00:10(UTC)。开抢是殿的时区每月 1 日 20:00;那之前这一条在每个时区都已在殿的 1 日跑过一次,所以先发排队的。幂等,漏跑一天由第二天补上。
    JobSpec("reincarnation.rebirth_seats_for_tenant", TENANT, "10 0 * * *", max_runtime=1800, critical=True),
    # 转生名额开抢提醒(用户 2027-01-01,apps/reincarnation/seats.py::announce_opening):殿的时区每月 1 日 19:50,候场页开的那一刻(开抢前 10 分钟,`PREQUEUE`)。
    # 一个月对一份申请只推一次,重跑不重发:19:55 再跑一次,补上 19:50 那次没跑成的。
    JobSpec("reincarnation.announce_grab_for_tenant", TENANT, "50,55 19 1 * *", max_runtime=1800, hall_time=True),
    # 余额月快照(apps/ledger/snapshots.py):仪表盘「平均余额 · 较上月」的上月那一半。
    # 每天覆盖当月那一行,所以过去的月份留下的是它最后一天 23:55(殿的时区)的值;漏跑一天
    # 只是那个月停在前一天。一条聚合查询加一次 upsert。
    JobSpec("ledger.snapshot_balance_for_tenant", TENANT, "55 23 * * *", max_runtime=600, hall_time=True),
    # 灵魂普查日快照(apps/ledger/snapshots.py::census_tenant):仪表盘「趋势」的数据点,按状态 / 文明 /
    # 界域各数一遍。每天 23:50(殿的时区)覆盖当天一行,幂等;漏跑一天只是折线少一个点。三条聚合查询加一次 upsert。
    JobSpec("ledger.snapshot_census_for_tenant", TENANT, "50 23 * * *", max_runtime=600, hall_time=True),
    # 官员邮件通道(apps/notifications/tasks.py):待处理的站内通知再发一封给开了邮件的官员。
    # 按租户:收件人按 `User.tenant` 取。每 5 分钟 = 邮件最多晚 5 分钟;没人开开关时只是一条查询。
    # 锁 240s 的理由同上面的超时任务。
    JobSpec("notifications.email_action_needed_for_tenant", TENANT, "*/5 * * * *", max_runtime=240),
    # 同一条通道给 `tenant=None` 的全局管理员:他们没有租户,按租户那一行扫不到。GLOBAL,同样每 5 分钟。
    JobSpec("notifications.email_action_needed_global", GLOBAL, "*/5 * * * *", max_runtime=240),
    # 官员邀请过期(apps/authentication/tasks.py,5-U4):告诉发邀请的人。每小时第 20 分;每次邀请只说一次,漏跑由下一次补上。
    JobSpec("authentication.notify_expired_invites", GLOBAL, "20 * * * *", max_runtime=600),
    # 每日到期汇总(用户 2027-01-01,apps/notifications/reminders.py):殿的时区每天 08:00 给殿管理员一条,没有到期的不发;
    # 超期审判另外告诉认领的判官。幂等,重跑不重发。
    JobSpec("notifications.daily_digest_for_tenant", TENANT, "0 8 * * *", max_runtime=600, hall_time=True),
    # 审计 / 登录日志留存(apps/audit/retention.py)。保留天数来自 AUDIT_LOG_RETENTION_DAYS /
    # LOGIN_LOG_RETENTION_DAYS,默认 365 / 180 天,设 0 = 不清理(任务只记一行日志)。每天一次,分批删除。
    JobSpec("audit.prune_logs_for_tenant", TENANT, "20 4 * * *", max_runtime=3600),
    # ---- global jobs ---------------------------------------------------------
    # 同上,但处理不属于任何租户的行(审计 tenant=NULL;登录日志无用户或用户无租户)。
    JobSpec("audit.prune_untenanted_logs", GLOBAL, "40 4 * * *", max_runtime=3600),
    JobSpec("authentication.flush_expired_tokens", GLOBAL, "30 3 * * *"),
    # 灵魂登录记录与登录设备行只留 90 天(apps/authentication/tasks.py::prune_soul_sign_ins)。
    JobSpec("authentication.prune_soul_sign_ins", GLOBAL, "50 3 * * *", max_runtime=1800),
    # 登录已到期的手机推送登记停用(apps/authentication/tasks.py::prune_expired_push_registrations)。
    JobSpec("authentication.prune_expired_push_registrations", GLOBAL, "20 4 * * *", max_runtime=600),
    # 运行数据留存(apps/core/retention.py):webhook 投递 90 天、已读站内通知 180 天、推送投递 90 天、停用设备 30 天、
    # 过期的「记住此设备」行、助手用量行 730 天、过期的 Django 会话;各自的窗口是 settings 里的 *_RETENTION_DAYS,
    # 0 = 不清。不碰事件日志、审判与账号(业务记录,用户 2026-10-30 定为保留)。
    # GLOBAL:这些表没有租户列。每天一次,期限以天计。
    JobSpec("audit.prune_retained_data", GLOBAL, "25 4 * * *", max_runtime=1800),
    # 个人资料导出(apps/soul_accounts/data_export.py::prune_expired):文件只留 7 天,过期的删文件、行标 EXPIRED;
    # 顺手把停在排队 10 分钟以上的重新入队。GLOBAL:导出行没有租户列。每天一次,期限以天计。
    JobSpec("soul_accounts.prune_data_exports", GLOBAL, "10 4 * * *", max_runtime=1800),
    # Period 300s; lock TTL / LOST threshold 240s so a crashed run cannot make
    # the next tick SKIPPED.
    JobSpec(
        "events.retry_pending_webhooks", GLOBAL, "*/5 * * * *",
        kwargs={"older_than_seconds": 300, "limit": 200}, max_runtime=240,
    ),
    # 灵魂端推送:补发开启前 24 小时内未启用的推送 + 把停住的投递重新入队 + 查 Expo 回执
    # (apps/soul_push/services.py)。
    # 每 5 分钟;回执只查发出满 15 分钟的,所以更密没有意义。锁 240s 同上一条的理由。
    JobSpec("soul_push.sweep", GLOBAL, "*/5 * * * *", max_runtime=240),
    # 官员端推送的回执(apps/officer_app/push.py::check_receipts):同一节奏、同一理由;回执报设备未注册就停用该设备。
    JobSpec("officer_app.check_receipts", GLOBAL, "*/5 * * * *", max_runtime=240),
    # 朋友圈孤儿图片(apps/social/media.py::cleanup_orphans):上传超过 24 小时仍未挂到帖子的行与文件,
    # 加上 private/post_media/ 下无主的文件。GLOBAL:孤儿图片没有帖子,也就没有租户(租户经帖子);
    # 无主文件连行都没有。每天一次,阈值 24 小时,所以更密没有意义。
    JobSpec("social.cleanup_orphan_post_media", GLOBAL, "15 3 * * *", max_runtime=1800),
    # 殿司收件箱「谁最后说话」按 Synapse 对一遍(apps/chat/tasks.py)。GLOBAL:问的是同一台 Synapse、
    # 用同一个服务账号,它不可达是全局的事,按租户拆只会把一次故障告警 N 遍;写的是 `.update()`,
    # 不经审计信号,不需要租户 contextvar。聊天没配置时什么也不做,记 SUCCESS。
    JobSpec("chat.reconcile_inbox", GLOBAL, "45 3 * * *", max_runtime=1800),
    # 书信里传了没发出的图(apps/chat/images.py::purge_all_stale):上传超过 24 小时的行与文件。
    # GLOBAL:ChatImage 没有租户列(租户经会话),账号再不上传就没人顺手清了。每天一次,阈值以天计。
    JobSpec("chat.cleanup_unsent_images", GLOBAL, "20 3 * * *", max_runtime=1800),
    # 书信房间的发言权(apps/chat/tasks.py):入队失败的同步、到期的禁言在这里兜底。GLOBAL:同 reconcile_inbox。
    JobSpec("chat.sync_all_rooms", GLOBAL, "50 3 * * *", max_runtime=1800),
    # 助手会话留存(apps/soul_assist/service.py::purge_history):超过 30 天的消息、本人删掉的会话、
    # 停用官员的会话、删空的会话真删;已注销的灵魂账号不因注销而删(用户 2026-10-20)。
    # GLOBAL:会话挂在账号上,账号没有租户列。每天一次,留存以天计。
    JobSpec("soul_assist.purge_history", GLOBAL, "30 4 * * *", max_runtime=1800),
    # 影子分库(分库第 2 阶段,apps/core/shard_sync.py):把控制库的行同步到每个已配置的文明分库
    # (`reconcile_shards --all --fix`)。写入后另有 on_commit 去抖触发;这一条兜住 `.update()` 这类不发信号的写。
    # GLOBAL:分库按文明,不按殿。没配分库时什么也不做。
    JobSpec("sharding.sync_shards", GLOBAL, "*/10 * * * *", max_runtime=540),
    # 跨文明 saga 的发件箱(分库第 4 阶段 C,apps/tenants/shard_saga.py):提交时另有 on_commit 投递;broker 宕机时
    # 那次投递丢了,消息仍是 PostgreSQL 里的 PENDING 行,由这一条(或 `manage.py relay_outbox`)补投。收件箱去重,
    # 重投无害。GLOBAL:每个主库都扫。锁 240s 同上面五分钟一次的几条。
    JobSpec("sharding.relay_outbox", GLOBAL, "*/5 * * * *", max_runtime=240),
    # ---- this app's own maintenance --------------------------------------------
    # Every 5 minutes: the finest-grained job above is 5-minutely, so a stuck
    # run is noticed within one period of its own max_runtime; two indexed
    # UPDATEs, so the frequency costs nothing.
    JobSpec("scheduler.reap_stale_runs", GLOBAL, "*/5 * * * *", max_runtime=240),
    # Work written with a business change and not done yet (apps/scheduler/jobs.py): the message was lost, or the worker
    # died with it. The same run closes expired and stalled initial passwords, which the list used to do on every GET.
    JobSpec("scheduler.sweep_jobs", GLOBAL, "*/5 * * * *", max_runtime=240),
    # Every 15 minutes, deliberately coarser than reap: overdue is measured
    # with a 10-minute grace anyway, and each detection is a notification.
    JobSpec("scheduler.check_overdue", GLOBAL, "*/15 * * * *", max_runtime=240),
    # Daily, after the 00:00–02:00 business jobs have written their rows.
    JobSpec("scheduler.prune_runs", GLOBAL, "0 4 * * *", max_runtime=1800),
)

_BY_KEY = {spec.key: spec for spec in REGISTRY}


#: How long before max_runtime the soft limit fires, so the task can log and clean up before the hard kill.
SOFT_LIMIT_MARGIN = 60


def time_limits(key: str) -> dict:
    """Celery `soft_time_limit` / `time_limit` for a registered job, derived from its max_runtime (2026-11-14).

    The global limits (config/settings.py CELERY_TASK_*_TIME_LIMIT, 300 / 360 s) would kill a job the registry
    says may honestly run 600–7200 s, and would let a 240 s job outlive the moment the reaper marks it LOST and
    its single-flight lock expires. Hard = max_runtime, soft = max_runtime − 60: the task is gone by the time
    the scheduler stops vouching for it. Used on every registered task's decorator:
    `@shared_task(name=K, **time_limits(K))`; `tests/test_task_time_limits.py` checks that none is missing.
    An unknown key raises at import, so a typo cannot silently fall back to the global limits.
    """
    runtime = _BY_KEY[key].max_runtime
    return {"soft_time_limit": runtime - SOFT_LIMIT_MARGIN, "time_limit": runtime}

#: Two queues (2026-12-31): a nightly recalculation used to hold both worker slots while a password-reset mail, whose
#: code lives 300 s, waited behind it. `batch` has a worker of its own (docker-compose.yml `celery-batch`); a worker
#: started without `-Q` consumes both (settings.CELERY_TASK_QUEUES).
DEFAULT_QUEUE, BATCH_QUEUE, OUTBOUND_QUEUE = "celery", "batch", "outbound"
#: A registered job allowed this long is a batch job; the every-few-minutes sweeps (240 s) are not.
BATCH_MIN_RUNTIME = 600
#: Long tasks a person starts, not in REGISTRY.
BATCH_TASKS = frozenset({"soul_assist.run_eval", "soul_accounts.build_data_export"})
#: Calls to other people's servers, each able to wait out its 10 s timeout: one dead webhook address used to hold both
#: slots the reset-code mail needs (2027-01-02).
#: The last three are job keys, not Celery tasks: one task runs every job, in the queue of the job's key (jobs.py).
OUTBOUND_TASKS = frozenset({"events.deliver_webhook", "soul_push.send", "chat.sync_rooms",
                            "officer_app.send_todo_push", "chat.deactivate_matrix", "chat.end_matrix_sessions"})
#: Long by its time limit, but due at a minute: it must not wait behind a clean-up in the batch queue.
PROMPT_TASKS = frozenset({"reincarnation.announce_grab_for_tenant"})


def route_task(name, *_args, **_kwargs):
    """settings.CELERY_TASK_ROUTES: long jobs to the batch queue, calls to outside servers to the outbound one,
    everything else to the default one."""
    if name in OUTBOUND_TASKS:
        return {"queue": OUTBOUND_QUEUE}
    if name in PROMPT_TASKS:
        return None
    spec = _BY_KEY.get(name)
    if name in BATCH_TASKS or (spec is not None and spec.max_runtime >= BATCH_MIN_RUNTIME):
        return {"queue": BATCH_QUEUE}
    return None


#: Celery task names whose PeriodicTask rows the sync removes: the fan-out
#: parents that the per-tenant rows replace. Matched on the row's `task`, not
#: its `name`, so a hand-made row pointing at a parent goes too.
LEGACY_TASKS = (
    "ledger.recalculate_all",
    "judgment.auto_conclude_stale",
    "death_sync.cleanup_old_requests",
)


def get(task_name: str) -> JobSpec | None:
    return _BY_KEY.get(task_name)


def tenant_specs() -> list[JobSpec]:
    return [s for s in REGISTRY if s.scope == TENANT]
