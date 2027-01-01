"""灵魂端(`/api/v1/me/`)与官员端(`/api/v1/soul-accounts/`)的序列化器。

**灵魂端一律显式白名单。** 不继承 `FieldPermissionMixin`:那个机制在「没有规则」时
全部可见,是黑名单语义;这里要的是反过来 —— 没写进 `fields` 的字段永远不出去,
新加到模型上的字段也不会自己漏出来。`tests/test_soul_me_api.py` 断言每个响应的
键集合**恰好**等于这里的白名单,并断言 evidence_json / new_identity / notes 等不在场。
"""
from datetime import datetime

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.authentication.mfa import OWNER_CONFIRM_METHODS, SECOND_FACTOR_METHODS
from apps.core.dates import hall_today
from apps.core.problems import ProblemSerializer
from apps.judgment.deadline import WAITING_STEPS, waiting_of
from apps.judgment.models import GrievanceStatus, Judgment, JudgmentKind, JudgmentMethod
from apps.reincarnation.models import RebirthForm
from apps.sentence_plan.soul_view import PLAN_STATES as SOUL_PLAN_STATES
from apps.sentence_plan.soul_view import STATION_STATUSES as SOUL_STATION_STATUSES
from apps.soul_accounts.models import (
    CooldownShorteningRequest,
    CooldownShorteningStatus,
    DataExportStatus,
    InitialCredential,
    RebirthApplication,
    SoulAccount,
)
from apps.soul_accounts.services import email_not_synced as login_email_not_synced
from apps.souls.fields import HistoricalDateField
from apps.souls.models import Civilization, Soul, SoulState
from apps.tenants.models import VISIT_SETTINGS

# ── 灵魂端 ───────────────────────────────────────────────────────────────


class SoulLoginRequestSerializer(serializers.Serializer):
    #: 编号,或已验证的邮箱(含 `@`,2026-11-15;规则见 `services.soul_code_for_email`)。254 = 邮箱的上限。
    soul_code = serializers.CharField(max_length=254)
    password = serializers.CharField(max_length=128, trim_whitespace=False)
    #: 开着两步验证的账号,App 带上上次「这部手机 30 天内不再询问」时拿到的设备令牌;有效就跳过第二步。
    device_token = serializers.CharField(max_length=128, required=False, allow_blank=True)


class SoulRefreshRequestSerializer(serializers.Serializer):
    refresh = serializers.CharField()


class SoulTokenPairSerializer(serializers.Serializer):
    access = serializers.CharField()
    refresh = serializers.CharField()


class MeAccountSerializer(serializers.ModelSerializer):
    class Meta:
        model = SoulAccount
        fields = ["cycle", "must_change_password", "initial_password_expires_at", "created_at"]


class SoulLoginResponseSerializer(SoulTokenPairSerializer):
    soul_code = serializers.CharField()
    account = MeAccountSerializer()


class SoulMfaVerifyRequestSerializer(serializers.Serializer):
    pending_token = serializers.CharField()
    code = serializers.CharField(required=False, allow_blank=True, max_length=32)
    recovery_code = serializers.CharField(required=False, allow_blank=True, max_length=32)
    remember_device = serializers.BooleanField(default=False)

    def validate(self, attrs):
        if not attrs.get("code") and not attrs.get("recovery_code"):
            raise serializers.ValidationError({"code": "code or recovery_code is required"})
        return attrs


class SoulMfaVerifyResponseSerializer(SoulLoginResponseSerializer):
    #: 只在请求带 `remember_device` 时出现:App 存进安全存储,下次登录第一步带上。
    device_token = serializers.CharField(required=False)


class SoulMfaRefusalSerializer(ProblemSerializer):
    """`code` is what to branch on: wrong / expired (400; `remaining_attempts`, `lock_minutes`), locked (429;
    `retry_after` seconds + `locked_until`), pending_invalid (401: the step timed out), rate_limited (429),
    wrong_password / not_enabled / already_enabled / not_started (setup and disable), totp_required (regenerating
    the recovery codes with a password or a recovery code)."""

    remaining_attempts = serializers.IntegerField(required=False)
    lock_minutes = serializers.IntegerField(required=False)
    retry_after = serializers.IntegerField(required=False)
    locked_until = serializers.DateTimeField(required=False)


class SoulMfaStatusSerializer(serializers.Serializer):
    enabled = serializers.BooleanField()
    confirmed_at = serializers.DateTimeField(allow_null=True)
    last_used_at = serializers.DateTimeField(allow_null=True)
    last_used_method = serializers.CharField()
    recovery_codes_remaining = serializers.IntegerField()


class SoulMfaSetupResponseSerializer(serializers.Serializer):
    secret = serializers.CharField()
    otpauth_url = serializers.CharField()


class SoulMfaSetupRequestSerializer(serializers.Serializer):
    """开始设置要先输当前密码(已登录不等于是本人);缺省 / 空按「密码不对」算,同一个原因码。"""

    password = serializers.CharField(required=False, allow_blank=True, default="", max_length=128, trim_whitespace=False)


class SoulMfaCodeRequestSerializer(serializers.Serializer):
    code = serializers.CharField(max_length=32)


class SoulMfaRecoveryCodesSerializer(serializers.Serializer):
    recovery_codes = serializers.ListField(child=serializers.CharField())


class SoulMfaDisableRequestSerializer(serializers.Serializer):
    """重新生成恢复码的确认:只收当前的 6 位数字(2026-11-01)。`method=password` / `recovery` → 400 `totp_required`。"""

    method = serializers.ChoiceField(choices=OWNER_CONFIRM_METHODS)
    code = serializers.CharField(required=False, allow_blank=True, max_length=32)


class SoulMfaTurnOffRequestSerializer(serializers.Serializer):
    """关闭:6 位数字(`totp`)或一枚恢复码(`recovery`)。只凭密码不行(2026-10-29)。"""

    method = serializers.ChoiceField(choices=SECOND_FACTOR_METHODS)
    code = serializers.CharField(max_length=32, trim_whitespace=True)


class SoulMfaResetRequestSerializer(serializers.Serializer):
    """理由必填(同官员重置密码:非空、去首尾空白),写进审计行。"""

    reason = serializers.CharField(max_length=500, allow_blank=False, trim_whitespace=True)


class ChangePasswordRequestSerializer(serializers.Serializer):
    old_password = serializers.CharField(max_length=128, trim_whitespace=False)
    new_password = serializers.CharField(min_length=8, max_length=128, trim_whitespace=False)
    #: 这台手机自己的推送 token:其他设备都退出了,它们的推送登记停用,这一条留着。不带就一条都不留。
    push_token = serializers.CharField(max_length=255, required=False, allow_blank=True, default="")
    #: 这部手机的面容/指纹登录凭据:带了且属于本账号的那一条在改密码后保留,其余全部失效(`password_changed`)。
    device_credential = serializers.CharField(max_length=128, required=False, allow_blank=True, default="")


class SoulDeviceLoginEnableRequestSerializer(serializers.Serializer):
    password = serializers.CharField(required=False, allow_blank=True, default="", max_length=128, trim_whitespace=False)


class SoulDeviceLoginIssuedSerializer(serializers.Serializer):
    credential = serializers.CharField(help_text="不透明凭据,只此一次;App 放进要验证生物特征才能取出的安全存储。")


class SoulDeviceLoginCredentialSerializer(serializers.Serializer):
    credential = serializers.CharField(max_length=128)


class SoulDeviceLoginRequestSerializer(serializers.Serializer):
    soul_code = serializers.CharField(max_length=32)
    credential = serializers.CharField(max_length=128)
    #: 与密码登录同名同义:两步验证「30 天内不再询问」的设备令牌。
    device_token = serializers.CharField(max_length=128, required=False, allow_blank=True)


class SoulDeviceLoginRefusalSerializer(ProblemSerializer):
    """`code`: device_login_revoked(401,带 `reason`:password_changed / password_reset_by_officer /
    account_reincarnated / turned_off)、device_login_invalid(401)、rate_limited(429)。"""

    reason = serializers.CharField(required=False)


class SoulDataExportRequestSerializer(serializers.Serializer):
    """申请导出资料要先认出本人:当前密码,或开了面容登录的手机认过面容后取出的凭据(二选一,凭据优先)。"""

    password = serializers.CharField(required=False, allow_blank=True, default="", max_length=128, trim_whitespace=False)
    credential = serializers.CharField(required=False, allow_blank=True, default="", max_length=128)


class SoulDataExportSerializer(serializers.Serializer):
    id = serializers.UUIDField()
    status = serializers.ChoiceField(choices=DataExportStatus.choices,
                                     help_text="READY 过了 `expires_at` 即读作 EXPIRED;FAILED 之后可以重新申请。")
    requested_at = serializers.DateTimeField()
    finished_at = serializers.DateTimeField(allow_null=True)
    expires_at = serializers.DateTimeField(allow_null=True)
    file_name = serializers.CharField(help_text="`soulledger-<编号>-<yyyymmdd>.zip`;生成之前为空。")
    byte_size = serializers.IntegerField(allow_null=True)
    download_url = serializers.CharField(allow_null=True, help_text="仅 READY:站点根相对路径,约 7 天有效,取时仍要灵魂令牌。")


class SoulDataExportStateSerializer(serializers.Serializer):
    export = SoulDataExportSerializer(allow_null=True, help_text="最近一次申请;从没申请过为 null。")


class SoulErrorSerializer(ProblemSerializer):
    """所有业务拒绝的形状。`code` 稳定,App 按它分支;`detail` 是给人看的中文。"""


class MeTenantSerializer(serializers.Serializer):
    code = serializers.CharField()
    display_name = serializers.CharField()
    hall_names = serializers.DictField(child=serializers.CharField(), read_only=True,
                                       help_text="殿司展示名,按语言:{zh-Hans, en, egy}(`Tenant.hall_names`)。")
    seal_glyphs = serializers.ListField(child=serializers.CharField(), read_only=True,
                                        help_text="匾上的印字(1–2 个);空 = 用文明默认字。")
    visit = serializers.SerializerMethodField(
        help_text="到殿办理:{address, hours, phone},没填的是空串(`Tenant.settings`;书信没开时 App 帮助页显示)。")

    def get_visit(self, obj) -> dict[str, str]:
        settings = obj.settings or {}
        return {k.removeprefix("visit_"): str(settings.get(k) or "") for k in VISIT_SETTINGS}


class SoulHallSerializer(MeTenantSerializer):
    civilization = serializers.CharField(source="known_civilization", allow_null=True)


class SoulCredentialSlipSerializer(serializers.Serializer):
    """交付单要印的东西。**没有密码。**"""

    soul_name = serializers.CharField()
    soul_code = serializers.CharField()
    home_tenant = MeTenantSerializer()
    expires_at = serializers.DateTimeField()
    officer_name = serializers.CharField()
    printed_at = serializers.DateTimeField()


class SoulMfaRequiredSerializer(serializers.Serializer):
    """Doc-only: the 200 body of the login step 1 when the password was right but the account has
    two-step verification on and the request carried no valid device token. No tokens:
    `pending_token` (5 minutes, type `soul_mfa_pending`, good for `/soul-auth/mfa/verify/` only) goes to step 2.
    `home_tenant` is here so the 「lost phone」 screen can name the hall before there is a session."""

    mfa_required = serializers.BooleanField()
    pending_token = serializers.CharField()
    soul_code = serializers.CharField()
    home_tenant = MeTenantSerializer()


class MeCaptureWarrantSerializer(serializers.Serializer):
    status = serializers.ChoiceField(choices=["ISSUED", "CAPTURED", "HANDED_OVER"])
    issued_at = serializers.DateTimeField()


class MeGreekFerrySerializer(serializers.Serializer):
    ferry_passage = serializers.ChoiceField(choices=Soul.FerryPassage.choices)
    crossed = serializers.BooleanField()
    crosses_on = serializers.DateField(allow_null=True)


class MeVestibuleSerializer(serializers.Serializer):
    entered_at = serializers.DateTimeField()


#: 一条否认的三态(`apps.judgment.confessions.items`):如实、不实、未记。
NEGATIVE_CONFESSION_STATES = ("TRUTHFUL", "UNTRUTHFUL", "UNHEARD")


#: `judgment.deadline.waiting_of` 的步骤里,还没进两真之殿的三种。
BEFORE_THE_HALL = ("EMBALMING", "NAMELESS", "IMPROPER_BURIAL")


class MeNegativeConfessionItemSerializer(serializers.Serializer):
    n = serializers.IntegerField()
    state = serializers.ChoiceField(choices=NEGATIVE_CONFESSION_STATES)


class MeNegativeConfessionSerializer(serializers.Serializer):
    truthful = serializers.IntegerField()
    untruthful = serializers.IntegerField()
    unheard = serializers.IntegerField()
    total = serializers.IntegerField()
    #: 每条一格,按条号排好(v4 第六十二批:App 的 42 格按条序固定位置)。
    items = MeNegativeConfessionItemSerializer(many=True)


class MeProfileSerializer(serializers.Serializer):
    """instance 是灵魂;本世账号经 context["account"] 传入。"""

    soul_code = serializers.CharField()
    name = serializers.CharField()
    birth_name = serializers.CharField()
    civilization = serializers.CharField()
    tenant = MeTenantSerializer()
    # 2026-09-17:调拨是暂居。`tenant` / `civilization` 是此刻管辖(暂居地);
    # `home_tenant` / `home_civilization` 是原属 —— App 按它换肤,显示「暂居 X · 原属 Y」。
    home_tenant = MeTenantSerializer()
    home_civilization = serializers.CharField()
    is_residing = serializers.BooleanField()
    current_state = serializers.CharField()
    birth_date = HistoricalDateField(prefix="birth", read_only=True)
    death_date = HistoricalDateField(prefix="death", read_only=True)
    origin_location = serializers.CharField()
    origin_region = serializers.ChoiceField(choices=Soul.OriginRegion.choices, allow_blank=True)
    #: 地府十三站(docs/06 §一):自己此刻在哪一站;空 = 不在路上(别的文明恒为空)。
    diyu_station = serializers.ChoiceField(choices=Soul.DiyuStation.choices, allow_blank=True)
    #: 四大部洲(docs/07 §人道):这一世生在哪一洲;空 = 不详。
    birth_continent = serializers.ChoiceField(choices=Soul.Continent.choices, allow_blank=True)
    merit_score = serializers.IntegerField()
    demerit_score = serializers.IntegerField()
    account = serializers.SerializerMethodField()
    welcomed_civilizations = serializers.SerializerMethodField()
    #: 助手是否对这个灵魂开通(全局开关 + 原属殿开关,apps/soul_assist/service.py::enabled_for)。
    #: App 据此决定显示不显示「问一问」:设计稿定「未开通就隐藏入口」,所以点开之前就要知道。
    assistant_enabled = serializers.SerializerMethodField()
    # ── 到案前后的进度(2026-10-29 用户决定,App 界面待 Design;不适用时一律 null)──────────────
    #: 勾魂牒(地府):`{status: ISSUED|CAPTURED|HANDED_OVER, issued_at}`。在世时只给还开着的;死后给最近一张没撤销的
    #: (死亡登记时一并签发并交接,用户 2026-10-30 定)。撤销的不给。
    capture_warrant = serializers.SerializerMethodField()
    #: 希腊:卡戎不渡(`Soul.ferry_passage` 有值)时 `{ferry_passage, crossed, crosses_on}`;未葬、无渡资者满百年得渡的那天
    #: (死亡年份没登记时为 null,用户 2026-11-07 起无渡资同此)。照常过河的为 null。
    greek_ferry = serializers.SerializerMethodField()
    #: 欧洲:此刻在地狱前庭(EU_ANTINFERNO,中立者的去处,永久)时 `{entered_at}`,否则 null。
    european_vestibule = serializers.SerializerMethodField()
    #: 埃及:本世受称量的那件审判,四十二条否认已听的计数 `{truthful, untruthful, unheard, total}`;没有这样的案子为 null。
    negative_confession = serializers.SerializerMethodField()
    #: 埃及:案子还没到两真之殿时停在哪一步(制作木乃伊 / 无名 / 葬仪未完);到了、或没有在办的案子,为 null。
    before_the_hall = serializers.SerializerMethodField()
    #: 地府:本世最近一次枉死城超度(冤情属实 · 超度)的时刻;没有为 null。
    wangsi_delivered_at = serializers.SerializerMethodField()

    @extend_schema_field(MeCaptureWarrantSerializer(allow_null=True))
    def get_capture_warrant(self, soul):
        from apps.dispatch.models import OPEN_CAPTURE, CaptureStatus, CaptureWarrant

        shown = OPEN_CAPTURE if soul.current_state == SoulState.ALIVE else (*OPEN_CAPTURE, CaptureStatus.HANDED_OVER)
        row = (CaptureWarrant.all_objects.filter(soul=soul, status__in=shown, is_deleted=False)
               .order_by("-issued_at").values("status", "issued_at").first())
        return MeCaptureWarrantSerializer(row).data if row else None

    @extend_schema_field(MeGreekFerrySerializer(allow_null=True))
    def get_greek_ferry(self, soul):
        from apps.souls import acheron

        if not soul.ferry_passage:
            return None
        return MeGreekFerrySerializer({"ferry_passage": soul.ferry_passage,
                                       "crossed": acheron.crossed(soul, hall_today(soul.tenant)),
                                       "crosses_on": acheron.crosses_on(soul)}).data

    @extend_schema_field(MeVestibuleSerializer(allow_null=True))
    def get_european_vestibule(self, soul):
        from apps.realms.models import SoulPathEntry

        entered = (SoulPathEntry.all_objects.filter(soul_id=soul.pk, left_at__isnull=True,
                                                     realm__realm_code="EU_ANTINFERNO")
                   .values_list("entered_at", flat=True).first())
        return MeVestibuleSerializer({"entered_at": entered}).data if entered else None

    @extend_schema_field(MeNegativeConfessionSerializer(allow_null=True))
    def get_negative_confession(self, soul):
        from apps.judgment import confessions

        judgment = (Judgment.all_objects.filter(soul=soul, cycle=self.context["account"].cycle, is_deleted=False,
                                                judgment_method=JudgmentMethod.HEART_WEIGHING)
                    .exclude(kind=JudgmentKind.AMENDMENT).order_by("-created_at").first())
        tally = judgment and confessions.tally(judgment)
        return MeNegativeConfessionSerializer({**tally, "items": confessions.items(judgment)}).data if tally else None

    @extend_schema_field(serializers.ChoiceField(choices=BEFORE_THE_HALL, allow_null=True))
    def get_before_the_hall(self, soul):
        if soul.current_state != SoulState.JUDGING:
            return None
        case = (Judgment.all_objects.filter(soul=soul, cycle=self.context["account"].cycle, is_deleted=False)
                .order_by("-created_at").first())
        waiting = case and waiting_of(case)
        return waiting["step"] if waiting and waiting["step"] in BEFORE_THE_HALL else None

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_wangsi_delivered_at(self, soul):
        at = (Judgment.all_objects.filter(soul=soul, cycle=self.context["account"].cycle, is_deleted=False,
                                          grievance_status=GrievanceStatus.DELIVERED)
              .order_by("-grievance_decided_at").values_list("grievance_decided_at", flat=True).first())
        return serializers.DateTimeField().to_representation(at) if at else None

    @extend_schema_field(MeAccountSerializer)
    def get_account(self, soul):
        return MeAccountSerializer(self.context["account"]).data

    @extend_schema_field(serializers.ListField(child=serializers.ChoiceField(choices=Civilization.choices)))
    def get_welcomed_civilizations(self, soul):
        return self.context["account"].welcomed_civilizations

    def get_assistant_enabled(self, soul) -> bool:
        from apps.soul_assist.service import enabled_for

        return enabled_for(self.context["account"])


class MeWelcomedRequestSerializer(serializers.Serializer):
    """边界校验:只收 `Civilization` 的四个值;列表里因此不会出现别的字符串。"""

    civilization = serializers.ChoiceField(choices=Civilization.choices)


class MeWelcomedSerializer(serializers.Serializer):
    welcomed_civilizations = serializers.ListField(child=serializers.ChoiceField(choices=Civilization.choices))


class MeStatuteRefSerializer(serializers.Serializer):
    """灵魂看到的律条引用:只有编号与各语言的短标题 —— 不带正文、出处、哈希、版本。"""

    code = serializers.CharField()
    title = serializers.DictField(child=serializers.CharField())


class MeRecordSerializer(serializers.Serializer):
    id = serializers.UUIDField()
    record_type = serializers.CharField()
    category = serializers.CharField()
    description = serializers.CharField()
    weight = serializers.IntegerField()
    event_date = HistoricalDateField(prefix="event", read_only=True)
    is_milestone = serializers.BooleanField()
    recorded_at = serializers.DateTimeField()
    #: 本世页「依据」与「人生阶段」。**刻意不含** `evidence_source` / `evidence_note`:
    #: 记录从哪来(哪位证人、哪本册)是官员的内部信息,灵魂端不读。
    statute_snapshot = serializers.SerializerMethodField()
    life_stage = serializers.CharField()

    @extend_schema_field(MeStatuteRefSerializer(allow_null=True))
    def get_statute_snapshot(self, obj):
        snap = obj.statute_snapshot
        if not snap or not snap.get("code"):
            return None
        return {"code": snap["code"], "title": snap.get("title") or {}}


class MeJudgeSerializer(serializers.Serializer):
    name = serializers.CharField()
    name_zh = serializers.CharField()
    title = serializers.CharField()


class MeWaitingSerializer(serializers.Serializer):
    """`apps/judgment/deadline.py::waiting_of`:这件案子此刻在等什么。「已等 N 天」由 App 按 `since` 算。"""

    step = serializers.ChoiceField(choices=WAITING_STEPS)
    since = serializers.DateTimeField()
    #: 枉死城的阳寿到期日、防腐完成日;别的步骤为空。
    until = serializers.DateField(allow_null=True)
    #: 判官的期限;不计期限的(开审之前、待定)为空。
    deadline = serializers.DateTimeField(allow_null=True)


class MeJudgmentSerializer(serializers.Serializer):
    id = serializers.UUIDField()
    court = serializers.CharField()
    judge = MeJudgeSerializer(allow_null=True)
    judgment_method = serializers.CharField()
    verdict = serializers.CharField(allow_null=True)
    # 埃及称心的结果(docs/02 §5):灵魂端按天平读裁决,摇摆即「再称」,不是「待定」。
    weighing_result = serializers.CharField(allow_null=True)
    is_final = serializers.BooleanField()
    created_at = serializers.DateTimeField()
    concluded_at = serializers.DateTimeField(allow_null=True)
    waiting = serializers.SerializerMethodField(help_text="已结案为 null。")

    @extend_schema_field(MeWaitingSerializer(allow_null=True))
    def get_waiting(self, judgment):
        waiting = waiting_of(judgment)
        return MeWaitingSerializer(waiting).data if waiting else None


class MeRealmSerializer(serializers.Serializer):
    realm_code = serializers.CharField()
    name_local = serializers.CharField()
    name_zh = serializers.CharField()
    name_en = serializers.CharField()


class MeDispositionSerializer(serializers.Serializer):
    id = serializers.UUIDField()
    judgment_id = serializers.UUIDField(allow_null=True)
    destination_realm = MeRealmSerializer(allow_null=True)
    memory_reset = serializers.CharField()
    is_eternal = serializers.BooleanField()
    sentence_years = serializers.IntegerField(allow_null=True)
    term_start = HistoricalDateField(prefix="term_start", read_only=True)
    is_executed = serializers.BooleanField()
    executed_at = serializers.DateTimeField(allow_null=True)
    created_at = serializers.DateTimeField()


class MeCurrentStepSerializer(serializers.Serializer):
    """当前所在节点:只有节点类型与**角色**,不含审批人是谁(2026-09-14 决定 2)。"""

    node_type = serializers.CharField()
    approver_role = serializers.CharField()
    is_appeal = serializers.BooleanField()


class TargetHallSerializer(serializers.Serializer):
    """从前跨文明转生投生到的殿(转生只在本文明,用户 2027-01-01):code 与展示名,与官员 App 的 FactHall 同形。"""

    code = serializers.CharField()
    display_name = serializers.CharField()


class MePathChangeSerializer(serializers.Serializer):
    """官员提请改道、等灵魂答复(`rebirth.propose_path`)。"""

    rebirth_form = serializers.CharField(source="proposed_form")
    reason = serializers.CharField(source="proposed_reason")
    proposed_at = serializers.DateTimeField()


class MePathChangeAnswerSerializer(serializers.Serializer):
    accept = serializers.BooleanField()


class MeRebirthApplicationSerializer(serializers.ModelSerializer):
    path_change = serializers.SerializerMethodField()
    current_step = serializers.SerializerMethodField()
    can_appeal = serializers.SerializerMethodField()
    cooldown_until = serializers.SerializerMethodField()
    target_hall = serializers.SerializerMethodField()

    class Meta:
        model = RebirthApplication
        fields = [
            "id", "cycle", "desired_form", "statement", "appeal_statement", "status",
            "cross_civilization", "target_hall", "rejection_reason", "decided_at", "first_rejection_reason",
            "first_decided_at", "reconsidered_at", "current_step", "can_appeal", "cooldown_until", "path_change",
            "created_at", "updated_at",
        ]

    @extend_schema_field(MePathChangeSerializer(allow_null=True))
    def get_path_change(self, obj):
        return MePathChangeSerializer(obj).data if obj.proposed_form else None

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_cooldown_until(self, obj):
        """已终止(或被驳回)的申请起的冷却截止;不在冷却中为 null。灵魂端「冷却期到 {date}」读它(第六十一批 四)。"""
        from apps.soul_accounts.rebirth import cooldown_until

        return cooldown_until(obj)

    @extend_schema_field(MeCurrentStepSerializer(allow_null=True))
    def get_current_step(self, obj):
        from apps.soul_accounts.rebirth import current_step

        return current_step(obj)

    def get_can_appeal(self, obj) -> bool:
        from apps.soul_accounts.rebirth import can_appeal

        return can_appeal(obj, self.context.get("account"))

    @extend_schema_field(TargetHallSerializer(allow_null=True))
    def get_target_hall(self, obj):
        """从前跨文明转生的那一世投生到的殿(`rebirth.target_hall_of`);别的为 null。"""
        from apps.soul_accounts.rebirth import target_hall_of

        return target_hall_of(obj)


class MeReincarnationSerializer(serializers.Serializer):
    """结束这一世的那次转世。**没有 new_identity、没有 notes。**"""

    cycle_count = serializers.IntegerField()
    rebirth_form = serializers.CharField()
    target_realm = serializers.CharField()
    reincarnated_at = serializers.DateTimeField()


class MeSentenceStationSerializer(serializers.Serializer):
    """受刑计划的一站(App「我的受刑」1a):九档节点状态已合并成灵魂看的五档 + 赦免(`apps/sentence_plan/soul_view.py`)。
    **没有** reason、disposition / dispatch / request 的 id(Q10)。"""

    id = serializers.UUIDField()
    #: 第几站:按灵魂看得见的站重新数(已减项的站不占号)。
    n = serializers.IntegerField()
    status = serializers.ChoiceField(choices=SOUL_STATION_STATUSES)
    is_home = serializers.BooleanField()
    civilization = serializers.CharField()
    realm = MeRealmSerializer(allow_null=True)
    sentence_years = serializers.IntegerField(allow_null=True)
    is_eternal = serializers.BooleanField()
    started_on = serializers.DateField(allow_null=True)
    #: 已结束的站:结束那天;在受 / 暂留的站:起始 + 刑期。其余为空。
    ends_on = serializers.DateField(allow_null=True)
    #: 希腊至福岛或(可医者的)塔尔塔罗斯那一千年已过几年(与账本 SENTENCE 读数的 `elapsed_years` 同一个数,
    #: `soul_view.thousand_years_run`);别的站、永罚、起点没登记为空。
    elapsed_years = serializers.IntegerField(allow_null=True)


class MeSentencePlanSerializer(serializers.Serializer):
    """本人本世的受刑计划。没有计划时 `state=none`、`stations=[]`。"""

    state = serializers.ChoiceField(choices=SOUL_PLAN_STATES)
    #: 希腊的案子按哪篇文书判的(GORGIAS / REPUBLIC);别的文明、没有计划为空串(`soul_view.origin_greek_account`)。
    greek_account = serializers.CharField(allow_blank=True)
    #: 原属文明有转生、且没有永久刑期(与推送 `sentence_completed` 的 rebirth_open 同一条判据)。
    rebirth_open = serializers.BooleanField()
    stations = MeSentenceStationSerializer(many=True)


class MeLifeSerializer(serializers.Serializer):
    cycle = serializers.IntegerField()
    records = MeRecordSerializer(many=True)
    judgments = MeJudgmentSerializer(many=True)
    dispositions = MeDispositionSerializer(many=True)
    rebirth_applications = MeRebirthApplicationSerializer(many=True)
    reincarnation = MeReincarnationSerializer(allow_null=True)


class MeCooldownShorteningSerializer(serializers.ModelSerializer):
    """灵魂看自己的那份:没有 decided_by。"""

    class Meta:
        model = CooldownShorteningRequest
        fields = ["id", "application", "cycle", "reason", "desired_remaining_days", "status", "approved_days",
                  "decision_note", "decided_at", "created_at"]
        read_only_fields = fields


class MeRebirthEligibilitySerializer(serializers.Serializer):
    can_apply = serializers.BooleanField()
    reason = serializers.CharField(allow_null=True)
    cooldown_until = serializers.DateTimeField(allow_null=True)


class MeRebirthSeatSerializer(serializers.Serializer):
    """The soul's place in this month's rebirth quota (`apps/reincarnation/seats.py::state_of`)."""
    rebirth_form = serializers.CharField()
    #: QUEUE / GRAB while a place is held, with the last day the hall has to do the rebirth; null = none held.
    held = serializers.ChoiceField(choices=["QUEUE", "GRAB"], allow_null=True)
    held_until = serializers.DateTimeField(allow_null=True)
    #: null = no limit on this path: no line and nothing to take, only what it still waits for (`reason`).
    limit = serializers.IntegerField(allow_null=True)
    #: 1 = first in line; null = holding a place, or not in line yet (`reason`).
    position = serializers.IntegerField(allow_null=True)
    queue_left = serializers.IntegerField(allow_null=True)
    #: null = nothing is opened to be taken: a limit of 1, or seven days after the opening (`seats.queue_only`).
    grab_left = serializers.IntegerField(allow_null=True)
    #: The next time open places are released; null = this path's never are.
    opens_at = serializers.DateTimeField(allow_null=True)
    #: From then on `seat/` takes the soul into the waiting room (409 `rebirth_grab_prequeue`), before `opens_at`.
    room_opens_at = serializers.DateTimeField(allow_null=True)
    can_grab = serializers.BooleanField()
    reason = serializers.ChoiceField(
        choices=["soup_not_taken", "not_in_line", "rebirth_grab_not_open", "rebirth_grab_full", "rebirth_queue_only",
                 "waiting_for_hall"], allow_null=True)


class MeRebirthApplicationListSerializer(MeRebirthEligibilitySerializer):
    results = MeRebirthApplicationSerializer(many=True)
    #: 冷却期内才有意义:能不能申请缩短,以及本世最近一份缩短申请(待决 / 已批准 / 已驳回)。
    can_shorten_cooldown = serializers.BooleanField()
    cooldown_shortening = MeCooldownShorteningSerializer(allow_null=True)
    #: 已批准才有:占着的名额,或排第几、还剩几个可抢;这一道没设上限时只说还差哪一步。
    seat = MeRebirthSeatSerializer(allow_null=True)


# OTHER 不收:灵魂只能选六道之一;希腊灵魂不带这个字段,服务端记 OTHER(`rebirth.submit`)。
DESIRED_REBIRTH_FORMS = [c for c in RebirthForm.choices if c[0] != "OTHER"]


class RebirthApplicationCreateSerializer(serializers.Serializer):
    #: 地府灵魂必填(缺了是 400 `desired_form_required`);希腊灵魂不带(带了是 400 `rebirth_form_not_applicable`)。
    desired_form = serializers.ChoiceField(choices=DESIRED_REBIRTH_FORMS, required=False)
    statement = serializers.CharField(max_length=2000, required=False, allow_blank=True, default="")


class RebirthAppealSerializer(serializers.Serializer):
    #: 必填:申诉只有一次,空着交等于白用掉(走查 2027-01-01 中 24)。
    statement = serializers.CharField(max_length=2000)


# ── 官员端 ───────────────────────────────────────────────────────────────


def mask_email(value):
    if not value or "@" not in value:
        return ""
    local, domain = value.split("@", 1)
    return f"{local[:1]}***@{domain}"


def mask_phone(value):
    return f"{value[:3]}****{value[-2:]}" if value and len(value) > 5 else ("****" if value else "")


#: 联系邮箱没有同步成登录邮箱的原因。只有一个:地址已被别的账号占用
#: (`services.sync_login_email`)。None = 已同步,或没有联系邮箱。
EMAIL_NOT_SYNCED_FIELD = serializers.ChoiceField(choices=["taken"], allow_null=True, read_only=True)


class SoulAccountSerializer(serializers.ModelSerializer):
    soul_code = serializers.CharField(source="soul.soul_code", read_only=True)
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    username = serializers.CharField(source="user.username", read_only=True)
    last_login = serializers.DateTimeField(source="user.last_login", read_only=True, allow_null=True)
    contact_email_masked = serializers.SerializerMethodField()
    contact_phone_masked = serializers.SerializerMethodField()
    email_not_synced = serializers.SerializerMethodField()
    mfa_enabled = serializers.SerializerMethodField()
    mfa_enabled_at = serializers.SerializerMethodField()

    class Meta:
        model = SoulAccount
        fields = [
            "id", "soul", "soul_code", "soul_name", "cycle", "previous_account", "origin", "username",
            "must_change_password", "initial_password_expires_at", "retired_at", "created_at", "last_login",
            "contact_email_masked", "contact_phone_masked", "email_not_synced", "mfa_enabled", "mfa_enabled_at",
        ]
        read_only_fields = fields

    def get_mfa_enabled(self, obj) -> bool:
        """是否已开启两步验证 —— 只给布尔值与开启时间,不给任何密钥材料。"""
        row = getattr(obj, "mfa", None)
        return row is not None and row.enabled

    def get_mfa_enabled_at(self, obj) -> datetime | None:
        row = getattr(obj, "mfa", None)
        return row.confirmed_at if row is not None and row.enabled else None

    @extend_schema_field(EMAIL_NOT_SYNCED_FIELD)
    def get_email_not_synced(self, obj):
        return login_email_not_synced(obj)

    def get_contact_email_masked(self, obj) -> str:
        return mask_email(obj.soul.contact_email)

    def get_contact_phone_masked(self, obj) -> str:
        return mask_phone(obj.soul.contact_phone)


class ProvisionRequestSerializer(serializers.Serializer):
    soul_id = serializers.UUIDField()
    contact_email = serializers.EmailField(required=False, allow_blank=True)
    contact_phone = serializers.RegexField(
        r"^\+?[1-9]\d{6,14}$", max_length=20, required=False, allow_blank=True,
        error_messages={"invalid": "手机号须为 7-15 位数字,可带 + 前缀"},
    )


class ResetRequestSerializer(serializers.Serializer):
    contact_email = serializers.EmailField(required=False, allow_blank=True)
    contact_phone = serializers.RegexField(
        r"^\+?[1-9]\d{6,14}$", max_length=20, required=False, allow_blank=True,
        error_messages={"invalid": "手机号须为 7-15 位数字,可带 + 前缀"},
    )


#: 一次最多重置几份:每份要跑一次密码哈希,在请求里同步做。
BATCH_RESET_MAX = 50


class BatchResetRequestSerializer(serializers.Serializer):
    accounts = serializers.ListField(child=serializers.UUIDField(), min_length=1, max_length=BATCH_RESET_MAX)


class BatchResetResultSerializer(serializers.Serializer):
    account = serializers.UUIDField()
    soul_name = serializers.CharField(allow_null=True)
    #: 空 = 已重置;否则没有重置的原因(`initial_password_not_expired` / `account_retired` / `not_home_hall` / `not_found`)。
    code = serializers.CharField(allow_null=True)


class BatchResetResponseSerializer(serializers.Serializer):
    results = BatchResetResultSerializer(many=True)


class InitialCredentialSerializer(serializers.ModelSerializer):
    """**没有 secret。** 明文只经 `reveal` 动作出去一次。"""

    soul_code = serializers.CharField(source="soul.soul_code", read_only=True)
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    cycle = serializers.IntegerField(source="account.cycle", read_only=True)
    revealed_by = serializers.CharField(source="revealed_by.username", read_only=True, allow_null=True)
    delivered_by = serializers.CharField(source="delivered_by.username", read_only=True, allow_null=True)
    email_not_synced = serializers.SerializerMethodField()

    class Meta:
        model = InitialCredential
        fields = [
            "id", "account", "soul", "soul_code", "soul_name", "cycle", "channel", "status", "expires_at",
            "attempts", "last_error", "created_at", "sent_at", "revealed_at", "revealed_by",
            "delivered_at", "delivered_by", "email_not_synced",
        ]
        read_only_fields = fields

    @extend_schema_field(EMAIL_NOT_SYNCED_FIELD)
    def get_email_not_synced(self, obj):
        return login_email_not_synced(obj.account)

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if instance.is_due_to_expire:
            data["status"] = "VOID"  # expired: `scheduler.sweep_jobs` writes it within 5 minutes
        return data


class RevealedCredentialSerializer(serializers.Serializer):
    soul_code = serializers.CharField()
    password = serializers.CharField()
    expires_at = serializers.DateTimeField()


class OfficerRebirthApplicationSerializer(serializers.ModelSerializer):
    """官员侧。`current_step` / `can_appeal` 与 /me 同一个函数算(rebirth.py),
    `rejection_reason` 就是审批人驳回时填的「给灵魂的理由」,节点内部备注不在这里。"""

    soul_code = serializers.CharField(source="soul.soul_code", read_only=True)
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    current_step = serializers.SerializerMethodField()
    can_appeal = serializers.SerializerMethodField()
    cooldown_until = serializers.SerializerMethodField()
    target_hall = serializers.SerializerMethodField()

    class Meta:
        model = RebirthApplication
        fields = [
            "id", "soul", "soul_code", "soul_name", "account", "cycle", "desired_form", "statement",
            "appeal_statement", "status", "workflow", "appeal_workflow", "cross_civilization", "target_hall",
            "rejection_reason", "decided_at", "first_rejection_reason", "first_decided_at",
            "current_step", "can_appeal", "cooldown_until",
            "created_at", "updated_at",
        ]
        read_only_fields = fields

    @extend_schema_field(MeCurrentStepSerializer(allow_null=True))
    def get_current_step(self, obj):
        from apps.soul_accounts.rebirth import current_step

        return current_step(obj)

    def get_can_appeal(self, obj) -> bool:
        from apps.soul_accounts.rebirth import can_appeal
        from apps.soul_accounts.services import current_account_of

        return can_appeal(obj, current_account_of(obj.soul))

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_cooldown_until(self, obj):
        from apps.soul_accounts.rebirth import cooldown_until

        return cooldown_until(obj)

    @extend_schema_field(TargetHallSerializer(allow_null=True))
    def get_target_hall(self, obj):
        """从前跨文明转生的那一世投生到的殿;定过跨文明而没转的为 null(按本文明办,用户 2027-01-01)。"""
        from apps.soul_accounts.rebirth import target_hall_of

        return target_hall_of(obj)


# ── 缩短冷却申请 ──────────────────────────────────────────────────────────


class CooldownShorteningCreateSerializer(serializers.Serializer):
    reason = serializers.CharField(max_length=2000)
    #: 上限(< 此刻剩余天数)在服务层校验,那里才知道剩余几天。
    desired_remaining_days = serializers.IntegerField(min_value=0, max_value=36500, required=False, allow_null=True)


class OfficerCooldownShorteningSerializer(serializers.ModelSerializer):
    soul_code = serializers.CharField(source="soul.soul_code", read_only=True)
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    decided_by_username = serializers.CharField(source="decided_by.username", read_only=True, default=None, allow_null=True)
    #: 此刻这段冷却的截止(含已批准的缩短);结束了为 None —— 待决的申请到那时就不必决定了。
    cooldown_until = serializers.SerializerMethodField()
    remaining_days = serializers.SerializerMethodField()
    #: A11:详情里「冷却截止 2026-10-13(原 10-26)」与进度线「已过 a / 共 b 天」。
    #: `cooldown_end` 含批准的缩短且结束后仍给出(`cooldown_until` 结束后为 None);
    #: `cooldown_original_until` 是殿规截止,批准前后相同。
    cooldown_end = serializers.SerializerMethodField()
    cooldown_original_until = serializers.SerializerMethodField()
    cooldown_total_days = serializers.SerializerMethodField()
    cooldown_past_days = serializers.SerializerMethodField()
    #: 用户决定 #17(2026-11-21):冷却已结束的待决申请批不了(`cooldown_over`),但驳回照样可以、把这一行收掉。
    #: 网页按它放「驳回」,不再按 `cooldown_until` 自己推。权限(`reincarnation.reborn`)仍由调用方看。
    can_reject = serializers.SerializerMethodField()

    class Meta:
        model = CooldownShorteningRequest
        fields = ["id", "soul", "soul_code", "soul_name", "account", "application", "cycle", "reason", "desired_remaining_days",
                  "status", "approved_days", "decision_note", "decided_by", "decided_by_username", "decided_at",
                  "cooldown_until", "remaining_days", "cooldown_end", "cooldown_original_until",
                  "cooldown_total_days", "cooldown_past_days", "can_reject", "created_at", "updated_at"]
        read_only_fields = fields

    def get_can_reject(self, obj) -> bool:
        return obj.status == CooldownShorteningStatus.PENDING

    @staticmethod
    def _span(obj):
        from apps.soul_accounts.rebirth import cooldown_span

        return cooldown_span(obj.application)

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_cooldown_end(self, obj):
        span = self._span(obj)
        return span[1] if span else None

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_cooldown_original_until(self, obj):
        span = self._span(obj)
        return span[0] if span else None

    def get_cooldown_total_days(self, obj) -> int:
        span = self._span(obj)
        return span[2] if span else 0

    def get_cooldown_past_days(self, obj) -> int:
        span = self._span(obj)
        return span[3] if span else 0

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_cooldown_until(self, obj):
        from apps.soul_accounts.rebirth import cooldown_until

        return cooldown_until(obj.application)

    def get_remaining_days(self, obj) -> int:
        """批准的天数必须小于它(向上取整);0 = 冷却已结束。"""
        from apps.soul_accounts.rebirth import cooldown_until, remaining_cooldown_days

        until = cooldown_until(obj.application)
        return remaining_cooldown_days(until) if until else 0


class CooldownShorteningCountsSerializer(serializers.Serializer):
    PENDING = serializers.IntegerField()
    APPROVED = serializers.IntegerField()
    REJECTED = serializers.IntegerField()


class CooldownShorteningApproveSerializer(serializers.Serializer):
    approved_days = serializers.IntegerField(min_value=0)
    note = serializers.CharField(max_length=2000, required=False, allow_blank=True, default="")


class CooldownShorteningRejectSerializer(serializers.Serializer):
    note = serializers.CharField(max_length=2000)
