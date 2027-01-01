"""灵魂端账号、初始凭据、转生申请。

设计的权威是 docs/ARCHITECTURE-soul-app-and-domain-split.md 文首两段用户决策
(2026-09-14、2026-09-17)。这里只写代码层面的约束。

**按分库约束写**(同文档 2026-09-17「顺序」):主键 UUID;只有同租户的外键
(灵魂、它自己的账号、它自己的工作流);不存 tenant 列 —— 租户经 `soul__home_tenant`
读出(原属租户;调拨是暂居,暂居不改变账号与申请归谁管),于是这几张表不会留下一个过期的租户值。跨文明的动作(转生申请被
判定跨文明)只发事件,不写别的租户的数据。
"""
import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q
from django.utils import timezone

from apps.death_sync.fields import EncryptedCharField
from apps.reincarnation.models import RebirthForm


class AccountOrigin(models.TextChoices):
    DEATH_SYNC = "DEATH_SYNC", "死亡同步自动开通"
    OFFICER = "OFFICER", "官员手动开通"
    BACKFILL = "BACKFILL", "存量补齐"


class SoulAccount(models.Model):
    """一个灵魂某一世的登录账号。

    **每一世一个**:(soul, cycle) 唯一。转世完成时本行 `retired_at` 被写上、关联
    User 停用,**这是终态** —— 没有任何代码路径把它清回 NULL,登录也只找
    `retired_at IS NULL` 的那一行(`current_account_of`),所以前世账号永不可再登录。

    `previous_account` 只供官员追溯与审计。灵魂端读前世数据一律按
    `soul_id + cycle < 本世` 查,**不沿这条链递归**(设计文档「实施约束」)。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="soul_account"
    )
    soul = models.ForeignKey("souls.Soul", on_delete=models.DO_NOTHING, db_constraint=False, related_name="accounts")
    #: 灵魂此刻在哪个殿:`Soul.tenant` 的冗余,只为在控制库上按殿筛账号(朋友圈、搜人),不必把一殿几十万个灵魂 id
    #: 读出来再 IN(2026-12-31 压测:一次 3.6 秒)。只由 `tenants/soul_directory.py` 写,别处判断「在哪」照旧读 `Soul.tenant`。
    soul_tenant = models.ForeignKey(
        "tenants.Tenant", null=True, blank=True, editable=False, on_delete=models.SET_NULL, related_name="+")
    cycle = models.PositiveIntegerField(help_text="这个账号属于第几世;0 是第一世。")
    previous_account = models.OneToOneField(
        "self", null=True, blank=True, on_delete=models.SET_NULL, related_name="next_account"
    )
    origin = models.CharField(max_length=20, choices=AccountOrigin.choices)
    must_change_password = models.BooleanField(default=True)
    # 初始密码(以及官员重置出来的密码)的有效期。首次改密后清空:之后的密码
    # 由灵魂自己设,不过期。
    initial_password_expires_at = models.DateTimeField(null=True, blank=True)
    retired_at = models.DateTimeField(null=True, blank=True)
    #: 为什么注销(`DeviceLoginRevokeReason` 的值:转世 / 被阿米特吞噬);没注销为空。密码登录用它告诉
    #: 被吞噬的灵魂「这个账号不能再登录」,而不是「编号或密码错误」(第四十九批，只在密码对时)。
    retired_reason = models.CharField(max_length=30, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    # App 的欢迎过场(设计「灵魂簿 App · 文明气质」1b)已为哪些文明播过:`Civilization` 值,
    # 按最近一次播放排序,末项 = 上一次欢迎进入的文明。存在服务端,换设备、重装都不再重播。
    # 挂在账号(每一世一行)上:新的一世从空列表开始、欢迎重播一次 —— 产品决定 2026-09-27。
    # 写入只经 `/me/welcomed/`。
    welcomed_civilizations = models.JSONField(default=list, blank=True)

    class Meta:
        # `soul_id`: `soul` is a bare id into a shard and ordering by it JOINs souls (VERIFY-stage2 item 3).
        ordering = ["soul_id", "cycle"]
        constraints = [
            models.UniqueConstraint(fields=["soul", "cycle"], name="soul_account_one_per_life"),
            # 同一时刻只有一个可登录的账号。与上一条互补:上一条挡并发死亡同步,
            # 这一条挡「转世没停用旧号就开了新号」这类顺序错误。
            models.UniqueConstraint(
                fields=["soul"], condition=Q(retired_at__isnull=True),
                name="soul_account_one_current",
            ),
        ]

    def save(self, *args, **kwargs):
        if self._state.adding and self.soul_tenant_id is None:
            self.soul_tenant_id = self.soul.tenant_id
        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.soul_id} cycle {self.cycle}"


class CredentialStatus(models.TextChoices):
    QUEUED = "QUEUED", "待发送"          # 已入库,等事务提交后发送(outbox)
    SENT = "SENT", "已发送"              # 渠道已接受;明文已抹掉
    PENDING = "PENDING", "待交付"        # 无可用渠道或发送失败;明文加密保存,等官员处理
    REVEALED = "REVEALED", "已查看"      # 官员看过一次;明文已抹掉,只能等标记交付或重置
    DELIVERED = "DELIVERED", "已线下交付"
    VOID = "VOID", "已作废"              # 过期、被重置取代、或灵魂已改密


#: 明文还可能在库里的状态。
SECRET_BEARING_STATUSES = (CredentialStatus.QUEUED, CredentialStatus.PENDING)
#: 过期就作废的状态。
EXPIRING_STATUSES = (*SECRET_BEARING_STATUSES, CredentialStatus.REVEALED)


class InitialCredential(models.Model):
    """一次签发的初始密码,及其投递。

    **明文只在两种状态下存在,且加密**(`EncryptedCharField`):QUEUED(等事务
    提交后发送,进程在这之间崩了也不丢)与 PENDING(待交付)。发送成功、官员查看
    一次、过期、被重置取代,都会把它抹成空串。「原文不落库」在这里的准确含义是:
    **成功发出去的密码不留原文**;发不出去的必须留到有人交付,否则就丢了。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    account = models.ForeignKey(SoulAccount, on_delete=models.DO_NOTHING, db_constraint=False, related_name="credentials")
    # 冗余一个 soul 外键,为了按 `soul__home_tenant` 一跳做租户隔离(tests/test_tenant_scoping_contract.py 只认一跳)。
    soul = models.ForeignKey("souls.Soul", on_delete=models.CASCADE, related_name="initial_credentials")
    channel = models.CharField(max_length=10, blank=True, default="", help_text="EMAIL / SMS;空表示没有可用渠道")
    status = models.CharField(max_length=10, choices=CredentialStatus.choices)
    secret = EncryptedCharField(max_length=512, blank=True, default="")
    expires_at = models.DateTimeField()
    attempts = models.PositiveIntegerField(default=0)
    last_error = models.CharField(max_length=200, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    revealed_at = models.DateTimeField(null=True, blank=True)
    revealed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.DO_NOTHING, db_constraint=False, related_name="+"
    )
    delivered_at = models.DateTimeField(null=True, blank=True)
    delivered_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.DO_NOTHING, db_constraint=False, related_name="+"
    )

    class Meta:
        ordering = ["-created_at"]
        indexes = [models.Index(fields=["status", "created_at"])]

    @property
    def is_due_to_expire(self) -> bool:
        return self.status in EXPIRING_STATUSES and self.expires_at <= timezone.now()


class RebirthApplicationStatus(models.TextChoices):
    UNDER_REVIEW = "UNDER_REVIEW", "审批中"
    REJECTED = "REJECTED", "已驳回"            # 可申诉一次
    APPEALING = "APPEALING", "申诉中"
    APPEAL_REJECTED = "APPEAL_REJECTED", "申诉被驳回"
    APPROVED = "APPROVED", "已批准"
    # Design v4 第六十一批 四(用户 2026-11-21):审批流的三种状态不再落成「审批中」/「已驳回」。
    #: 工作流在「异常处理」(EXCEPTION):停住、等人处理;仍算进行中。
    EXCEPTION = "EXCEPTION", "异常处理中"
    #: 工作流在 APPEAL 段:流程里有人对一步提出异议、这一步重议。**不是**灵魂的申诉(APPEALING),所以另起一个名字。
    RECONSIDERING = "RECONSIDERING", "复议中"
    #: 管理员终止(工作流 CANCELLED,`ApprovalWorkflow.terminate`):不是按实质驳回,不可申诉;冷却照算(`rebirth.COOLDOWN_STATUSES`)。
    TERMINATED = "TERMINATED", "已终止"


class SeatSource(models.TextChoices):
    """How a place in the month's rebirth quota was got (`apps/reincarnation/seats.py`)."""
    QUEUE = "QUEUE", "按等候先后"
    GRAB = "GRAB", "抢到"
    #: 名额已用于转世(申请上不再占名额)。
    SPENT = "SPENT", "已用"


OPEN_APPLICATION_STATUSES = (
    RebirthApplicationStatus.UNDER_REVIEW,
    RebirthApplicationStatus.APPEALING,
    RebirthApplicationStatus.EXCEPTION,
    RebirthApplicationStatus.RECONSIDERING,
)


class RebirthApplication(models.Model):
    """灵魂发起的转生申请。审批本身是一个 `ApprovalWorkflow`(case_type
    REBIRTH_APPLICATION),申诉是另一个(is_appeal=True,original_workflow 指回来)。
    `status` 是两个工作流状态的投影,由 `rebirth.sync_from_workflow` 在工作流变化时写。

    灵魂只表达期望形态(`desired_form`)。转生只在本文明(用户 2027-01-01)。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    soul = models.ForeignKey("souls.Soul", on_delete=models.CASCADE, related_name="rebirth_applications")
    account = models.ForeignKey(SoulAccount, on_delete=models.DO_NOTHING, db_constraint=False, related_name="rebirth_applications")
    cycle = models.PositiveIntegerField()
    desired_form = models.CharField(max_length=20, choices=RebirthForm.choices)
    statement = models.TextField(blank=True, default="", max_length=2000)
    appeal_statement = models.TextField(blank=True, default="", max_length=2000)
    status = models.CharField(max_length=20, choices=RebirthApplicationStatus.choices)
    workflow = models.OneToOneField(
        "workflow.ApprovalWorkflow", on_delete=models.DO_NOTHING, db_constraint=False, related_name="rebirth_application"
    )
    appeal_workflow = models.OneToOneField(
        "workflow.ApprovalWorkflow", null=True, blank=True, on_delete=models.DO_NOTHING, db_constraint=False,
        related_name="rebirth_appeal",
    )
    cross_civilization = models.BooleanField(null=True, blank=True)
    # 跨文明转生已取消(用户 2027-01-01):这两列只留着读从前的决定(租户 code),不再写,办转世也不看。
    target_tenant_code = models.CharField(max_length=50, blank=True, default="")
    # `rejection_reason` / `decided_at` 是**最近一次**决定:未申诉时是初审结论,申诉后是申诉结论
    # (APPROVED 或 APPEAL_REJECTED;申诉审理中两者为空)。冷却从**首次**驳回起算(用户 2027-01-01):
    # `first_decided_at`,没申诉过就是 `decided_at`(`rebirth.cooldown_start`)。
    #
    # 首次驳回另存两列(2026-09-17 用户决定):`appeal()` 在清空上面两列之前把它们抄到这里,
    # 申诉期间与申诉之后灵魂仍看得到当初为何被驳回、何时被驳回。选「另存首次」而不是「另存申诉结论」,
    # 是因为已有读 `rejection_reason` 的客户端读到的始终是最新结论,不会在申诉被驳回后读到旧理由。
    rejection_reason = models.TextField(blank=True, default="")
    decided_at = models.DateTimeField(null=True, blank=True)
    first_rejection_reason = models.TextField(blank=True, default="")
    first_decided_at = models.DateTimeField(null=True, blank=True)
    # 这份申请的冷却天数:驳回 / 终止那一刻的殿规。殿规调短时跟着调短,调长不动(用户 2027-01-01;
    # `rebirth.change_running_cooldowns`)。空 = 还没驳回过。
    cooldown_days = models.PositiveIntegerField(null=True, blank=True)
    # 官员提请改道、等灵魂答复(用户 2027-01-01):所愿的道没有名额时,改道要灵魂同意。`proposed_form` 空 = 没有待答复的。
    proposed_form = models.CharField(max_length=20, choices=RebirthForm.choices, blank=True, default="")
    proposed_reason = models.CharField(max_length=500, blank=True, default="")
    proposed_at = models.DateTimeField(null=True, blank=True)
    # 最近一次复议(RECONSIDERING)结束的时刻:灵魂端时间线上留一行「复议 · 日期」(第六十一批 四)。
    reconsidered_at = models.DateTimeField(null=True, blank=True)
    # 占着的转世名额(用户 2027-01-01,`apps/reincarnation/seats.py`):算在哪个月、怎么得的、何时得的、上次催办时刻。
    # `seat_month` 非空 = 正占着。只在灵魂行锁下写。
    seat_month = models.DateField(null=True, blank=True)
    seat_source = models.CharField(max_length=10, choices=SeatSource.choices, blank=True, default="")
    seat_held_at = models.DateTimeField(null=True, blank=True)
    seat_reminded_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["soul", "cycle"]),
            # 本月占着的名额(`reincarnation/seats.py::usage_by_form`):抢名额时在殿的行锁里数。
            models.Index(fields=["seat_month"], condition=Q(seat_month__isnull=False), name="rebirth_application_seat_month"),
        ]
        constraints = [
            # 「同时只能有一份进行中的申请」由数据库兜底;服务层另外锁账号行给出可读的 409。
            models.UniqueConstraint(
                fields=["soul"], condition=Q(status__in=list(OPEN_APPLICATION_STATUSES)),
                name="rebirth_application_one_open_per_soul",
            ),
        ]


class CooldownShorteningStatus(models.TextChoices):
    PENDING = "PENDING", "待决定"
    APPROVED = "APPROVED", "已批准"
    REJECTED = "REJECTED", "已驳回"


class CooldownShorteningRequest(models.Model):
    """灵魂在转生冷却期内申请缩短本次冷却;官员批准(给出剩余天数)或驳回(附理由)。

    **每份被驳回的申请只能请求一次**(`application` 唯一),与「每份申请申诉一次」同形:
    驳回之后不能为同一段冷却再申请,下一次终局驳回开始的冷却才有新的一次机会。
    **同时只有一份待决**(部分唯一约束)由数据库兜底,服务层另在账号行锁下给出可读的 409。

    批准不改殿的设置(`Tenant.settings["soul_rebirth_cooldown_days"]`):`approved_days` 是
    **从决定那一刻起**还要等的天数,`rebirth._cooldown_end` 取「殿规截止」与「决定时刻 + 批准天数」
    中较早者 —— 殿规后来调短也照样生效。不存 tenant 列,租户经 `soul__home_tenant`(见文件头)。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    soul = models.ForeignKey("souls.Soul", on_delete=models.CASCADE, related_name="cooldown_shortenings")
    account = models.ForeignKey(SoulAccount, on_delete=models.DO_NOTHING, db_constraint=False, related_name="cooldown_shortenings")
    application = models.OneToOneField(
        RebirthApplication, on_delete=models.PROTECT, related_name="cooldown_shortening",
        help_text="其终局驳回引起这段冷却的那份申请。",
    )
    cycle = models.PositiveIntegerField()
    reason = models.TextField(max_length=2000)
    desired_remaining_days = models.PositiveIntegerField(
        null=True, blank=True, help_text="灵魂希望批准后还剩几天(0 = 立即结束);可选,仅供官员参考。")
    status = models.CharField(max_length=10, choices=CooldownShorteningStatus.choices,
                              default=CooldownShorteningStatus.PENDING)
    approved_days = models.PositiveIntegerField(null=True, blank=True, help_text="批准后,自决定时刻起还要等的天数。")
    decision_note = models.TextField(blank=True, default="", max_length=2000)
    decided_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.DO_NOTHING, db_constraint=False, related_name="+"
    )
    decided_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["soul"], condition=Q(status="PENDING"),
                name="cooldown_shortening_one_pending_per_soul",
            ),
        ]


class SoulMfa(models.Model):
    """灵魂账号的两步验证(2026-10-11)。**挂在账号上,于是跟着这一世走**:转世换账号时旧行被删
    (`mfa.void_all`),新账号默认没有这一行。规则与数字(窗口、锁定、重放、恢复码)全在
    `apps/authentication/mfa.py`,与官员共用同一份 —— 这个模型的字段名刻意与 `OfficerMfa` 逐个相同,
    那些函数按鸭子类型读写它。`confirmed_at` 为空 = 向导没走完,等于没开启;灵魂端向导
    「验证 · 下一步」一步就开启并给出恢复码(没有官员那样单独的「完成」)。
    `secret` 与官员一样用 Fernet 字段加密落库。"""

    account = models.OneToOneField(SoulAccount, on_delete=models.CASCADE, related_name="mfa")
    secret = EncryptedCharField(max_length=255)
    confirmed_at = models.DateTimeField(null=True, blank=True)
    last_used_at = models.DateTimeField(null=True, blank=True)
    last_used_method = models.CharField(max_length=10, blank=True, default="")
    #: 最近一次验证通过的 TOTP 时间步 —— 同一个码不能用第二次。
    last_step = models.BigIntegerField(null=True, blank=True)
    failed_attempts = models.PositiveSmallIntegerField(default=0)
    locked_until = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    @property
    def enabled(self) -> bool:
        return self.confirmed_at is not None

    @property
    def user(self):
        """`apps.authentication.mfa` 的审计与失败计数按 `mfa.user` 找人。"""
        return self.account.user


class SoulMfaRecoveryCode(models.Model):
    """恢复码:像密码一样只存哈希,一次一用。"""

    mfa = models.ForeignKey(SoulMfa, on_delete=models.CASCADE, related_name="recovery_codes")
    code_hash = models.CharField(max_length=128)
    used_at = models.DateTimeField(null=True, blank=True)


class SoulMfaDevice(models.Model):
    """「这部手机 30 天内不再询问」。原生 App 没有 cookie:登录第二步成功且勾选时下发一个不透明的
    随机令牌,App 存进安全存储,下次登录第一步带上;这里只存 sha256,绑定账号,30 天过期。
    关闭 / 重新开启 / 官员关闭 / 转世 / 改密码都会删光该账号的设备行。"""

    account = models.ForeignKey(SoulAccount, on_delete=models.CASCADE, related_name="mfa_devices")
    token_hash = models.CharField(max_length=64, unique=True)
    expires_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)
    last_used_at = models.DateTimeField(null=True, blank=True)


class DeviceLoginRevokeReason(models.TextChoices):
    PASSWORD_CHANGED = "password_changed", "密码已在别处修改"
    PASSWORD_RESET_BY_OFFICER = "password_reset_by_officer", "官员重置了密码"
    ACCOUNT_REINCARNATED = "account_reincarnated", "转生换了新账号"
    ACCOUNT_ANNIHILATED = "account_annihilated", "被阿米特吞噬"
    TURNED_OFF = "turned_off", "在这部手机上关闭"


class SoulDeviceLogin(models.Model):
    """「面容 / 指纹登录」的服务端一半(2026-10-11)。不存密码:开启时发这部手机一个不透明的随机凭据,
    App 把它放进要验证生物特征才能取出的安全存储,以后用「编号 + 凭据」代替「编号 + 密码」。
    这里只存 sha256(同 `SoulMfaDevice`)。吊销是软的(`revoked_at` + 原因),不是删行:
    登录页要按原因告诉灵魂为什么面容登录失效。凭据挂在开启时的账号上;转生后旧账号的行被标
    `account_reincarnated`,登录时按编号 + 凭据哈希在**同一灵魂的所有世**里找,于是旧凭据得到原因而不是「不认识」。"""

    account = models.ForeignKey(SoulAccount, on_delete=models.CASCADE, related_name="device_logins")
    credential_hash = models.CharField(max_length=64, unique=True)
    created_at = models.DateTimeField(auto_now_add=True)
    last_used_at = models.DateTimeField(null=True, blank=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoked_reason = models.CharField(max_length=30, choices=DeviceLoginRevokeReason.choices, blank=True, default="")
    #: 开启、或最近一次用它登录时那部手机的登录会话。「登录设备」里退出那台时,这条凭据一并失效
    #: (`device_login.revoke_signed_out`)。会话行被清理后为空。
    session = models.ForeignKey("authentication.SignInSession", on_delete=models.SET_NULL, null=True, blank=True,
                                related_name="+")


class DataExportStatus(models.TextChoices):
    QUEUED = "QUEUED", "排队中"
    RUNNING = "RUNNING", "正在生成"
    READY = "READY", "已准备好"
    FAILED = "FAILED", "生成失败"
    EXPIRED = "EXPIRED", "已过期"


#: 占着「一次只能有一份在准备」这个名额的状态。
EXPORT_IN_PROGRESS = (DataExportStatus.QUEUED, DataExportStatus.RUNNING)


class SoulDataExport(models.Model):
    """「导出我的资料」(Design 第二十八批 S3)的一次申请,以及它生成出来的那个 zip。

    **挂在账号上**(每一世一行,与别的账号数据同形);租户经 `soul__home_tenant`,不存 tenant 列。
    **一次只有一份在准备**:部分唯一约束兜底,服务层另在账号行锁下给出可读的 409。
    文件在私有存储 `private/exports/` 下(nginx 与 DEBUG 路由都不公开这个前缀),只经
    `GET /api/v1/me/export/file/?t=<签名>` 出去,7 天后文件由定时任务清掉(行留着,标 EXPIRED)。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    account = models.ForeignKey(SoulAccount, on_delete=models.DO_NOTHING, db_constraint=False, related_name="data_exports")
    # 冗余 soul:租户隔离按 `soul__home_tenant` 一跳(与 InitialCredential 同一理由)。
    soul = models.ForeignKey("souls.Soul", on_delete=models.CASCADE, related_name="data_exports")
    status = models.CharField(max_length=10, choices=DataExportStatus.choices, default=DataExportStatus.QUEUED)
    requested_at = models.DateTimeField(auto_now_add=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    expires_at = models.DateTimeField(null=True, blank=True)
    file_name = models.CharField(max_length=80, blank=True, default="")
    #: 默认存储里的名字(`private/exports/<id>.zip`);文件被清掉后为空。
    file_path = models.CharField(max_length=200, blank=True, default="")
    byte_size = models.PositiveBigIntegerField(null=True, blank=True)
    error = models.CharField(max_length=200, blank=True, default="")

    class Meta:
        ordering = ["-requested_at"]
        indexes = [models.Index(fields=["account", "requested_at"]), models.Index(fields=["status", "expires_at"])]
        constraints = [
            models.UniqueConstraint(
                fields=["account"], condition=Q(status__in=list(EXPORT_IN_PROGRESS)),
                name="soul_data_export_one_in_progress",
            ),
        ]
