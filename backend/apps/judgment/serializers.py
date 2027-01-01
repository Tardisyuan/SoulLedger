"""
REST serializers for Judgment app.
"""
import datetime
from types import SimpleNamespace

from django.db.models import Q
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.core.archive import ARCHIVE_FIELDS, ArchiveSerializerMixin
from apps.core.export_labels import in_chinese
from apps.core.field_permissions import FieldPermissionMixin, SoulFieldRulesMixin
from apps.core.locale import locale_from_context
from apps.core.problems import ProblemSerializer
from apps.core.shard_reads import related_of, with_fanout
from apps.core.tenant import ADMIN_ROLES
from apps.core.tenant_fields import same_tenant_or_404_message, tenant_scoped
from apps.core.viewer import sees, viewer_tenant_id
from apps.disposition.default_terms import MAX_TERM_YEARS
from apps.disposition.models import Disposition
from apps.disposition.serializers import DispositionSerializer
from apps.judgment import deadline, rehearing, snapshot, sources, wangsi, weighing
from apps.judgment.claims import BATCH_LIMIT, ClaimRefusedError, assert_concludable, ferry_barred, may_edit
from apps.judgment.models import (
    CitationSnapshotKind,
    EvidenceAdmission,
    GreekAccount,
    GreekCurability,
    Judgment,
    JudgmentCitation,
    JudgmentComment,
    Statute,
    Verdict,
    open_judgments,
)
from apps.judgment.services import EvidenceAdmissionService, barred_verdicts
from apps.ledger.serializers import LedgerSummarySerializer
from apps.org.ownership import check_owner_org, owner_org_field
from apps.realms.models import Realm
from apps.realms.serializers import RealmLocalizedSerializer
from apps.reincarnation.serializers import ReincarnationSerializer
from apps.souls.models import Civilization, SoulState
from apps.souls.record_models import COUNTED_Q
from apps.souls.serializers import SoulSerializer, is_viewer


def _locale_from(context) -> str:
    """The caller's locale, read the same way RealmLocalizedSerializer reads it.

    Statutes are multilingual reference data and the three bundles are not
    interchangeable: the Chinese articles have no English body, the Egyptian
    ones have no Chinese body at all. Resolving server-side keeps that
    fallback chain in one place (`Statute.get_localized_*`) instead of
    re-deriving it in the client."""
    return locale_from_context(context)


class StatuteSerializer(serializers.ModelSerializer):
    """One citable article.

    `display_text` is where a *derived* article becomes readable: for the
    Egyptian 42 the body lives on `Actor.powers_json["negative_confession"]`
    and this is the field that reads it. `text_en` on those rows is empty and
    stays empty — see Statute's docstring on why there is no second copy.
    """
    display_title = serializers.SerializerMethodField()
    display_text = serializers.SerializerMethodField()
    is_derived = serializers.SerializerMethodField()
    citation_count = serializers.SerializerMethodField()

    class Meta:
        model = Statute
        fields = [
            "id", "code", "civilization", "corpus", "ordinal", "polarity",
            "title_zh", "title_en", "title_egy",
            "text_zh", "text_en", "text_egy",
            "display_title", "display_text", "is_derived", "citation_count",
            "source", "source_notes", "payload_json",
            "revision", "effective_from",
        ]
        # 版本由 `Statute.save` 在条文变了时定,不是谁填的值(这个视图集本来就只读)。
        read_only_fields = ["revision", "effective_from"]

    def get_citation_count(self, obj) -> int | None:
        """How many times this tenant has cited the article — or ``None``.

        A method field rather than ``IntegerField`` because the annotation is
        only present on one of this serializer's two paths.
        ``StatuteViewSet.get_queryset`` adds it; the nested use at
        ``JudgmentCitationSerializer.statute`` reaches the row through the FK,
        where no annotation exists and a declared ``IntegerField`` would raise
        ``AttributeError`` on every citation read.

        ``None``, not ``0``. "Nobody has cited this" and "this response does
        not carry the count" are different facts, and collapsing them puts a
        confident zero next to an article that may be the most-cited one in the
        corpus. The frontend renders the absent case through ``MissingValue``
        for the same reason.
        """
        return getattr(obj, "citation_count", None)

    def get_display_title(self, obj) -> str:
        return obj.get_localized_title(_locale_from(self.context))

    def get_display_text(self, obj) -> str:
        return obj.get_localized_text(_locale_from(self.context))

    def get_is_derived(self, obj) -> bool:
        return obj.source_actor_id is not None


class CitationSnapshotSerializer(serializers.Serializer):
    """Schema of `JudgmentCitationSerializer.snapshot` (read-only)."""
    kind = serializers.ChoiceField(choices=CitationSnapshotKind.choices)
    taken_at = serializers.DateTimeField()
    display_title = serializers.CharField()
    display_text = serializers.CharField()
    source = serializers.CharField()
    current_differs = serializers.BooleanField()


class JudgmentCitationSerializer(serializers.ModelSerializer):
    """A ground, with the article inlined.

    Nested rather than a bare statute id: the point of the feature is that a
    reader can see WHY a verdict was given without a second round trip, and a
    list of UUIDs is not a reason.
    """
    statute = StatuteSerializer(read_only=True)
    snapshot = serializers.SerializerMethodField()

    class Meta:
        model = JudgmentCitation
        fields = ["id", "statute", "note", "created_at", "snapshot"]

    @extend_schema_field(CitationSnapshotSerializer(allow_null=True))
    def get_snapshot(self, obj):
        """What the article said when the verdict was given — or ``None``.

        ``None`` for an open case (it reads the live ``statute``) and for a
        citation that was never snapshotted. ``current_differs`` compares the
        stored hash with today's rendering, so the desk can offer the
        「现行文本已修订」 comparison without shipping both texts twice."""
        if not obj.snapshot_at or not obj.judgment.is_final:
            return None
        key = snapshot.locale_key(_locale_from(self.context))
        return {
            "kind": obj.snapshot_kind,
            "taken_at": obj.snapshot_at,
            "display_title": (obj.snapshot_title or {}).get(key, ""),
            "display_text": (obj.snapshot_text or {}).get(key, ""),
            "source": obj.snapshot_source,
            "current_differs": snapshot.content_hash(snapshot.render(obj.statute)) != obj.snapshot_hash,
        }


class JudgmentSerializer(ArchiveSerializerMixin, FieldPermissionMixin, SoulFieldRulesMixin, serializers.ModelSerializer):
    """A proceeding. Soul and judge are the requester's own (BD-01).

    `validate_soul` / `validate_judge` were declared on
    `JudgmentCitationSerializer` above, which has neither field, so DRF never
    called them and this class resolved bare primary keys. A cross-tenant
    hearing is `apps.dispatch.CrossTenantJudgment`; here both parties belong
    to the tenant that opened the case. ADMIN is exempt as everywhere else.

    `verdict`, `is_final`, `concluded_at` are read-only and an attempt to write
    them is an explicit 400 (BD-03) — a plain field write produced a "final"
    judgment with no Disposition and a soul still JUDGING, and `conclude/`
    then refused it as already concluded. `civilization` is read-only and
    derived from the soul (BD-08).
    """
    # What the case quotes from its soul follows the Soul field rules (SoulFieldRulesMixin, P-11).
    soul_field_keys = {
        "soul_name": "name", "merit_score": "merit_score", "demerit_score": "demerit_score",
        "karmic_balance": "karmic_balance",
    }
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    judge_name = serializers.CharField(source="judge.name", read_only=True)
    judge_name_en = serializers.CharField(source="judge.name_en", read_only=True)
    citations = JudgmentCitationSerializer(many=True, read_only=True)
    # 认领 / 暂缓(apps/judgment/claims.py)。全部只读:只有那几个动作能写,它们在行锁下写。
    claimed_by_name = serializers.SerializerMethodField()
    deferred_by_name = serializers.SerializerMethodField()
    # 落印的官员。判官没有关联神祇(`judge` 为空)时 `judge_name` 也写他(`to_representation`)。
    concluded_by_name = serializers.SerializerMethodField()
    # 官员端「{name}请求改派」那一行要名字(Design 第四十批 O-a)。
    reassign_requested_by_name = serializers.SerializerMethodField()
    # 队列一行要显示的两个数,免得每行再请求一次灵魂与证据。
    karmic_balance = serializers.SerializerMethodField()
    evidence_count = serializers.SerializerMethodField()
    # 队列「功 / 过」分列:灵魂此刻的两本账,分开给,不是净值 —— 所以不像 `karmic_balance`
    # 那样只给中国(希腊两条并行的账、欧洲罪与罚分离,本来就是分开读的)。VIEWER 拿掉,同 SoulSerializer。
    merit_score = serializers.IntegerField(source="soul.merit_score", read_only=True)
    demerit_score = serializers.IntegerField(source="soul.demerit_score", read_only=True)
    # 审判台「所在界域」:案子挂的那一站(`realm`),按请求语言给名字;没挂站是 null。
    realm_name = serializers.SerializerMethodField()
    city_god_name = serializers.CharField(source="city_god.name", read_only=True, allow_null=True, default=None)
    # 希腊原审此刻过不了阿刻戎的原因(UNBURIED / NO_FARE),能过河是空串;队列据此不画「认领」(第五十七批 G-1)。
    ferry_barred = serializers.SerializerMethodField()
    # 此刻还押在枉死城(`wangsi.is_held`,按服务端的日期判):官员端「还押 / 已到期」读它,不拿手机日期比 `held_until`。
    wangsi_held = serializers.SerializerMethodField()
    # 判不属实之后哪一天起可以再提申诉(`wangsi.refile_on`);没判过不属实是 null。
    grievance_refile_on = serializers.SerializerMethodField()
    # 此刻为什么不能结案(`claims.assert_concludable` 的拒绝码:at_city_god / held_until_fated_date / embalming /
    # duat_unfinished / unferried / heresy_trial_open),能结案是空串。审判台据此置灰「落判」,不在前端重抄一遍规则。
    conclude_refusal = serializers.SerializerMethodField()
    # 调用者此刻能不能改这件案子(`claims.may_edit`,与 `assert_may_edit` 同一条规则):别人认领中、自己又不持
    # judgment.assign 是 false,审判台据此藏起编辑控件(fix-be1 遗留,2026-10-29)。没有请求的上下文按 true。
    can_edit = serializers.SerializerMethodField()
    # 这件案子自己的审批流以 CANCELLED 结束(跨界联审撤销),发落卡在 approval_cancelled:审判台据此给「重开一案」
    # (`reopen-cancelled/`,judgment.assign)。与那个动作的前提同一条:流决定这件案子、状态 CANCELLED。
    flow_cancelled = serializers.SerializerMethodField()
    # 调用者此刻能撤回这一印(`weighing.withdrawal_refusal` 为空):他落的印、原审流程还没人动过。审判台据此给「撤回落印」。
    can_withdraw = serializers.SerializerMethodField()
    concluded_at_local = serializers.SerializerMethodField()
    deadline_at = serializers.SerializerMethodField()
    deadline_remaining_seconds = serializers.SerializerMethodField()
    is_overdue = serializers.SerializerMethodField()
    # 案卷台的来源:queue / city_god / cross(`apps/judgment/sources.py`)。列表在查询里算好,别处逐个判。
    source = serializers.SerializerMethodField()

    validate_judge = tenant_scoped("judge")
    # 行程拓扑契约的 `judgment.realm_id`。`Realm.objects` 滤掉软删的界域,但**不滤租户**
    # (apps/core/tenant_fields.py):与 judge 相同,租户在 `validate_realm_id` 里查。
    # 与 `court` 互不推导:两者都可以写,谁也不覆盖谁。
    realm_id = serializers.PrimaryKeyRelatedField(
        source="realm", queryset=Realm.objects.all(), allow_null=True, required=False,
    )
    validate_realm_id = tenant_scoped("realm")
    # 「戊 · 发落」草稿的界域;只读,只经 `draft/` 写。
    draft_destination_realm_id = serializers.UUIDField(read_only=True, allow_null=True)
    # 这次审判挂着的审批(结案时「同时发起审批」或手动发起时关联);没有是 null。
    # 「发起审批」(W-11)的关联审判下拉据此把已有审批的置灰。列表的 queryset 已 select_related。
    workflow = serializers.PrimaryKeyRelatedField(source="approval_workflow", read_only=True)
    # 所属机构(数据范围 B3a):建时可显式给,缺省按 `default_owner_org`(court 前缀 > 建案人机构 > 殿根);
    # 建后持 judgment.assign 可改,已结案的案子也可以(归属是管理上的事,不是判决的依据)。
    owner_org = owner_org_field()
    owner_org_name = serializers.CharField(source="owner_org.name", read_only=True, default=None)
    owner_org_name_en = serializers.CharField(source="owner_org.name_en", read_only=True, default=None)

    def validate_owner_org(self, value):
        return check_owner_org(value, self.context, "judgment", self.instance, "judgment.assign")

    class Meta:
        model = Judgment
        fields = [
            "id", "case_number", "soul", "soul_name", "civilization", "judge", "judge_name", "judge_name_en",
            "court", "realm_id", "evidence_json", "confession", "summary", "verdict", "notes",
            "citations",
            "is_final", "created_at", "concluded_at", "concluded_by_name", "sealed_on_behalf", "untimely", "held_until", "duat_stage", "ferry_barred",
            "wangsi_held", "conclude_refusal", "can_edit", "flow_cancelled", "can_withdraw",
            "kind", "amends_plan_id",
            "draft_verdict", "draft_saved_at", "draft_version",
            "draft_destination_realm_id", "draft_term_years", "draft_eternal",
            "claimed_by", "claimed_by_name", "claimed_at",
            "deferred_at", "deferred_by", "deferred_by_name", "defer_reason",
            "reassign_requested_at", "reassign_requested_by", "reassign_requested_by_name", "reassign_reason",
            "stale_since",
            # 城隍初审(apps/judgment/city_gods.py):全部只读,只经 `/judgment/city-god-cases/` 的动作写。
            "city_god", "city_god_name", "city_god_status", "city_god_note", "sent_on_at",
            "karmic_balance", "evidence_count",
            # 世次(`cycle`,0 是第一世,判决创建时盖章)与审判方式,都是模型上已有的列,此前没出线。
            "cycle", "judgment_method", "merit_score", "demerit_score", "realm_name",
            "workflow",
            # 埃及称心的结果,结案时冻结;天平摇摆而再称的案子指回上一件(apps/judgment/weighing.py)。
            "weighing_result", "heart_weight", "retrial_of",
            # 罪目(地府,自动选殿按它)与枉死城(docs/10)。罪目、死因、冤情等级可由 PATCH 写(`validate` 守规则);
            # 申诉那几列只读,只经 `/judgment/wangsi/{id}/grievance|decide/` 写(apps/judgment/wangsi.py)。
            "offence", "wrongful_death_cause", "grievance_level",
            "grievance_status", "grievance_plea", "grievance_note", "grievance_decided_at", "grievance_filed_by",
            "grievance_refile_on",
            "owner_org", "owner_org_name", "owner_org_name_en",
            # v4:「不过」的理由与希腊落印的两样(只由 `conclude/` 写)、文书时辰的时区(D12)、审判期限(D10)。
            "fail_reasons", "fail_reason_note", "greek_account", "greek_curability",
            "concluded_tz", "concluded_at_local",
            "claimable_since", "deadline_at", "deadline_remaining_seconds", "is_overdue",
            "source",
            *ARCHIVE_FIELDS,
        ]
        # 草稿各列只读:只有 `draft/`(带版本前提)写它们,见 JudgmentDraftService。
        # `kind` / `amends_plan_id` 只读:由服务端定(docs/ARCHITECTURE-sentence-plan.md §4),
        # 不由 POST 的 body 定 —— 灵魂有进行中的计划即 AMENDMENT;REOPEN 只由批准请求时开。
        read_only_fields = [
            *ARCHIVE_FIELDS, "civilization", "verdict", "is_final", "concluded_at", "sealed_on_behalf", "kind", "amends_plan_id", "untimely", "held_until", "duat_stage",
            "draft_verdict", "draft_saved_at", "draft_version",
            "draft_destination_realm_id", "draft_term_years", "draft_eternal",
            "claimed_by", "claimed_at", "deferred_at", "deferred_by", "defer_reason",
            "reassign_requested_at", "reassign_requested_by", "reassign_reason",
            "stale_since",
            "cycle", "judgment_method", "weighing_result", "heart_weight", "retrial_of",
            "city_god", "city_god_status", "city_god_note", "sent_on_at",
            "grievance_status", "grievance_plea", "grievance_note", "grievance_decided_at", "grievance_filed_by",
            "fail_reasons", "fail_reason_note", "greek_account", "greek_curability", "concluded_tz",
            "claimable_since",
        ]

    def update(self, instance, validated_data):
        """Write only the columns this PATCH/PUT carries (2026-10-29 审查).

        DRF's default `instance.save()` rewrites the whole row from the copy loaded at the start of the request,
        so a PATCH of `grievance_level` racing `wangsi.decide_grievance` put the old `grievance_status` and
        `held_until` back — an upheld grievance undone, the soul held again. Every column the serializer can
        write is a plain field (no many-to-many), so `update_fields` covers it; `Judgment.save` adds
        `stale_since` itself, and the audit columns ride along as everywhere else.
        """
        for name, value in validated_data.items():
            setattr(instance, name, value)
        instance.save(update_fields=[*validated_data])  # AuditUserFields.save adds version / update_user / update_time
        return instance

    # Fields that only `conclude/` may write. Checked against `initial_data`
    # (the ApprovalNodeSerializer shape) because DRF strips read-only fields
    # before `validate` runs and would otherwise answer 200 to a forgery.
    _DECIDED_BY_CONCLUDE = ("verdict", "is_final", "concluded_at")
    # 同理:认领与暂缓只经 claim / release / reassign / defer / undefer 写,那条路径在
    # 案子的行锁下检查「已被别人认领」。一个 PATCH 能写 `claimed_by`,就能绕过那把锁。
    _WRITTEN_BY_CLAIM_ACTIONS = (
        "claimed_by", "claimed_at", "deferred_at", "deferred_by", "defer_reason",
        "reassign_requested_at", "reassign_requested_by", "reassign_reason",
    )

    @staticmethod
    def _user_name(user) -> str | None:
        if user is None:
            return None
        return user.display_name or user.username

    def get_claimed_by_name(self, obj) -> str | None:
        return self._user_name(obj.claimed_by)

    def get_concluded_by_name(self, obj) -> str | None:
        return self._user_name(obj.concluded_by)

    def get_deferred_by_name(self, obj) -> str | None:
        return self._user_name(obj.deferred_by)

    def get_reassign_requested_by_name(self, obj) -> str | None:
        return self._user_name(obj.reassign_requested_by)

    def get_karmic_balance(self, obj) -> int | None:
        """功过相抵的净值 —— **只对中国的案子**,其他宇宙观是 null。

        `apps/ledger/readings.py`:净值是功過格的读法,埃及是称心、欧洲是罪与罚分离、
        希腊是两条并行的账,给它们一个净值就是把中国的读法套到所有人头上。按案子的
        `civilization`(审理它的宇宙观)判,不按灵魂此刻的管辖 —— 暂居不改变这件案子
        在哪个法庭上审。VIEWER 在 `to_representation` 里整个拿掉,与 `SoulSerializer` 同一条。
        """
        if obj.civilization != Civilization.CHINESE:
            return None
        return obj.soul.karmic_balance

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_concluded_at_local(self, obj):
        """落印那一刻,按当时所在殿的时区(`concluded_tz`)写出、带偏移的 ISO 串 —— 文书的日期与时辰读它(D12)。
        这一列之前结的案没有时区,按 UTC;未结案是 null。"""
        if obj.concluded_at is None:
            return None
        from zoneinfo import ZoneInfo

        return obj.concluded_at.astimezone(ZoneInfo(obj.concluded_tz or "UTC")).isoformat()

    @extend_schema_field(serializers.DateTimeField(allow_null=True))
    def get_deadline_at(self, obj):
        """审判期限的截止时刻(D10,系统自设;`apps/judgment/deadline.py`)。不计期限是 null。"""
        return deadline.deadline_at(obj)

    def get_deadline_remaining_seconds(self, obj) -> int | None:
        """离截止还有多少秒,过了是负数;正在待定的停在放进待定那一刻。不计期限是 null。"""
        return deadline.remaining_seconds(obj)

    def get_is_overdue(self, obj) -> bool:
        """已过期限且不在待定里 —— 与队列 `?overdue=true` 同一条规则。"""
        return deadline.is_overdue(obj)

    @extend_schema_field(serializers.ChoiceField(choices=sources.CHOICES))
    def get_source(self, obj) -> str:
        return sources.source_of(obj)

    def get_ferry_barred(self, obj) -> str:
        return ferry_barred(obj)

    def get_wangsi_held(self, obj) -> bool:
        return wangsi.is_held(obj)

    def get_grievance_refile_on(self, obj) -> datetime.date | None:
        return wangsi.refile_on(obj)

    def get_conclude_refusal(self, obj) -> str:
        try:
            assert_concludable(obj)
        except ClaimRefusedError as exc:
            return exc.code
        return ""

    def get_can_edit(self, obj) -> bool:
        request = self.context.get("request")
        user = getattr(request, "user", None)
        return user is None or not user.is_authenticated or may_edit(obj, user)

    def get_flow_cancelled(self, obj) -> bool:
        from apps.workflow.models import ApprovalWorkflowStatus

        flow = getattr(obj, "approval_workflow", None)
        if flow is None or not flow.decides_judgment or flow.status != ApprovalWorkflowStatus.CANCELLED:
            return False
        from apps.judgment.weighing import has_retrial

        return not has_retrial(obj)  # reopened once already (F-JUDG-02): no button

    def get_can_withdraw(self, obj) -> bool:
        request = self.context.get("request")
        user = getattr(request, "user", None)
        # Cheap columns first: only the caller's own sealed original cases go on to read the flow and its nodes.
        # ponytail: a list of a judge's own pending seals reads each flow's nodes (one query per row); annotate if it shows.
        # An early death was sealed by its mark, not by an officer: the lead's to take back (`withdrawal_refusal`).
        if (user is None or not user.is_authenticated or not obj.is_final or obj.kind != "ORIGINAL"
                or (obj.concluded_by_id != user.pk and obj.duat_stage != "EARLY_DEATH")):
            return False
        from apps.judgment.weighing import withdrawal_refusal

        return withdrawal_refusal(obj, user) is None

    def get_realm_name(self, obj) -> str | None:
        realm = obj.realm
        return realm.get_localized_name(locale_from_context(self.context)) if realm is not None else None

    def get_evidence_count(self, obj) -> int:
        """`evidence_json` 的条目数 —— 详情页「事实」一栏标题旁的那个数
        (`JudgmentEvidenceColumn`,`Object.entries(evidence).length`)。"""
        evidence = obj.evidence_json
        if isinstance(evidence, dict | list):
            return len(evidence)
        return 0

    def to_representation(self, instance):
        data = super().to_representation(instance)
        # VIEWER 默认不持有任何 judgment.* 码名,到不了这里;但权限矩阵可以授予它
        # judgment.read,而功过分数对 VIEWER 的隐藏是写死的底线(SoulSerializer 的
        # docstring:数据库规则只能收窄,不能放宽)。这里守同一条底线。
        if is_viewer(self.context):
            for field in ("karmic_balance", "merit_score", "demerit_score"):
                data.pop(field, None)
        # 暂居只读(原属殿读暂居地的案子,决定 24):暂居地经手官员的名字不给,只看案子在哪一殿。
        viewer = viewer_tenant_id(self.context.get("request"))
        if not sees(viewer, instance.tenant_id):
            for field in ("claimed_by", "claimed_by_name", "concluded_by_name", "deferred_by", "deferred_by_name",
                          "reassign_requested_by", "reassign_requested_by_name"):
                if field in data:
                    data[field] = None
        # 没关联神祇的判官落的印,判官就是落印的人(复查 2 小17):文书、案卷、导出同一个名字。没有殿的管理员代办的不算。
        if "judge_name" in self.fields and instance.judge_id is None and not instance.sealed_on_behalf:
            data["judge_name"] = data.get("concluded_by_name")
        return data

    def validate_soul(self, value):
        value = same_tenant_or_404_message(value, self.context, "soul")
        # ADMIN is exempt from the two rules below as well, not only from
        # tenant ownership: it is the role that repairs data, and the states
        # these rules refuse are exactly the ones that need repairing. The
        # exemption is a user decision (2026-09-12), not an oversight. It follows the role, not the reach:
        # an ADMIN bound to a hall keeps it inside its hall (2026-10-29) — the soul is already known to be in
        # the caller's hall by the line above.
        request = self.context.get("request")
        user = getattr(request, "user", None) if request is not None else None
        if getattr(user, "role", None) in ADMIN_ROLES and not getattr(user, "hall_view", None):
            return value
        if value.current_state == SoulState.SETTLED:
            raise serializers.ValidationError(
                "This soul is SETTLED; its fate is final and no further case can be opened."
            )
        open_cases = open_judgments(value)
        if self.instance is not None:
            open_cases = open_cases.exclude(pk=self.instance.pk)
        if open_cases.exists():
            raise serializers.ValidationError(
                "This soul already has an open case. Conclude it before opening another."
            )
        return value

    def validate(self, attrs):
        blocked = [f for f in self._DECIDED_BY_CONCLUDE if f in self.initial_data]
        if blocked:
            raise serializers.ValidationError({
                f: (
                    "Not settable through this endpoint. A verdict is filed through "
                    "`conclude/`, which also creates the Disposition and moves the "
                    "soul; a plain field write does neither."
                )
                for f in blocked
            })
        claim_fields = [f for f in self._WRITTEN_BY_CLAIM_ACTIONS if f in self.initial_data]
        if claim_fields:
            raise serializers.ValidationError({
                f: (
                    "Not settable through this endpoint. Use claim/, release/, "
                    "reassign/, defer/ or undefer/, which check the case under its row lock."
                )
                for f in claim_fields
            })
        if self.instance is not None:
            self._validate_fixed_after_creation(attrs)
        if "soul" in attrs:
            attrs["civilization"] = attrs["soul"].civilization
        self._validate_chinese_case_fields(attrs)
        request = self.context.get("request")
        if (self.instance is not None and request is not None
                and attrs.get("grievance_level", self.instance.grievance_level) != self.instance.grievance_level):
            wangsi.assert_may_set_level(request.user, self.instance)
        return attrs

    #: 已结案的案子还能改的列:没有判决内容。判官、法庭、界域、证据、供词、摘要……都是判决的依据(用户 2026-10-29
    #: 第 18 条);`notes` 就是判词本身,印在文书上,同样冻结。改错走重开 / 更正结算。
    _WRITABLE_AFTER_CONCLUSION = frozenset({"owner_org"})

    def _validate_fixed_after_creation(self, attrs):
        """M1:案子是关于哪个灵魂的,建后不改 —— 换灵魂会把已采信的证据、引条文、认领一并挪到别人头上,
        原灵魂停在 JUDGING 却没有案子。第 18 条:已结案的案子全部冻结,判词(`notes`)在内。只拦真的改了值的列,
        原样回传的 PUT 照过。"""
        instance = self.instance
        if "soul" in attrs and attrs["soul"].pk != instance.soul_id:
            raise serializers.ValidationError(
                {"soul": "A judgment's soul is fixed once the case is opened."}, code="soul_fixed")
        if not instance.is_concluded:
            return
        changed = sorted(f for f, v in attrs.items()
                         if f not in self._WRITABLE_AFTER_CONCLUSION and v != getattr(instance, f, v))
        if changed:
            raise serializers.ValidationError(
                {f: "This judgment is concluded and can no longer change. Reopen it or correct the settlement."
                 for f in changed}, code="judgment_concluded")

    def _validate_chinese_case_fields(self, attrs):
        """罪目只在地府的案子上;死因与冤情等级只在枉死的案子上;已结案的案子三者都不再改
        (罪目在结案时已决定了去哪一殿,事后改它只会让记录与处置对不上)。空串总是可以写回。"""
        instance = self.instance
        errors = {}
        concluded = instance is not None and instance.is_concluded
        civilization = attrs.get("civilization") or (instance.civilization if instance else None)
        untimely = bool(instance and instance.untimely)
        for field in ("offence", "wrongful_death_cause", "grievance_level"):
            if field not in attrs:
                continue
            if concluded and attrs[field] != getattr(instance, field):
                errors[field] = "This judgment is concluded."
            elif attrs[field] and field == "offence" and civilization != Civilization.CHINESE:
                errors[field] = "Only a 地府 (Chinese) case has an offence category."
            elif attrs[field] and field != "offence" and not untimely:
                errors[field] = "Only an untimely death (枉死) has a cause and a grievance level."
        if errors:
            raise serializers.ValidationError(errors)


class EvidenceAdmissionSerializer(serializers.ModelSerializer):
    """One ruling on one ledger record in this case. A record with no ruling
    is admitted; only rulings that were made are listed."""

    class Meta:
        model = EvidenceAdmission
        fields = ["id", "record", "admitted", "reason", "created_at", "update_time"]


class EvidenceRulingWriteSerializer(serializers.Serializer):
    """Input for `PUT /judgment/{id}/evidence/{record_id}/`. Shape only; the
    reason-required rule and which records are evidence here are
    `EvidenceAdmissionService.rule`'s."""
    admitted = serializers.BooleanField()
    reason = serializers.CharField(required=False, allow_blank=True, default="")


class WeighingSerializer(serializers.Serializer):
    """埃及称心,按本案采信的证据(apps/judgment/weighing.py)。"""
    heart_weight = serializers.IntegerField()
    counterweight = serializers.IntegerField()
    heavier_than_feather = serializers.BooleanField()
    weighed_verdict = serializers.CharField()


class AdmittedBalanceSerializer(serializers.Serializer):
    """`LedgerService.get_admitted_balance`. `balance` and `not_admitted_net`
    are null unless `reading_kind` is BALANCE (and the judgment is from the
    current life); `reason_code` says which."""
    reading_kind = serializers.CharField(allow_null=True)
    balance = serializers.IntegerField(allow_null=True)
    not_admitted_count = serializers.IntegerField()
    not_admitted_net = serializers.FloatField(allow_null=True)
    reason_code = serializers.CharField(allow_null=True)
    #: Admitted merit and demerit, each on its own. Null for an earlier life, and for a VIEWER.
    merit = serializers.IntegerField(allow_null=True)
    demerit = serializers.IntegerField(allow_null=True)
    #: A concluded case whose `balance` is the conclusion snapshot: today's
    #: admitted figure for the same reading. Null otherwise.
    current_balance = serializers.IntegerField(allow_null=True, required=False)
    #: Egyptian cases only: what the scale gives today. Absent elsewhere.
    weighing = WeighingSerializer(required=False)


class EvidenceRulingResultSerializer(serializers.Serializer):
    """What a ruling returns: the row, and the balance it changed."""
    admission = EvidenceAdmissionSerializer()
    admitted_balance = AdmittedBalanceSerializer()


class JudgmentFlowProgressSerializer(serializers.Serializer):
    """审判详情上的审批流程一行(Design 第五十九批 M-1,官员 App 只读)。"""

    workflow = serializers.UUIDField()
    status = serializers.CharField(help_text="`ApprovalWorkflowStatus`:IN_PROGRESS / COMPLETED / REJECTED …")
    index = serializers.IntegerField(help_text="走到第几站(只数要人决定的节点,同 `officer_app.facts`);没有当前节点时是最后决定的那站。")
    total = serializers.IntegerField()
    waiting = serializers.CharField(allow_null=True, help_text="处置为什么还不能执行:`weighing.unfinished_flow` 的码;"
                                    "没有处置、已执行或不被拦时为 null。")


class JudgmentListSerializer(JudgmentSerializer):
    """`GET /judgment/` (and its CSV) — every list column but `citations` (perf-audit A3, 2026-10-30).

    The nested grounds cost the list three prefetches per page, and a concluded case renders and hashes each
    cited article's snapshot. No list screen reads them: the desk reads them from `GET /judgment/{id}/`, and the
    grounds panel from `/judgment/{id}/citations/`. Nor `can_withdraw` (2026-11-14): it reads the flow's nodes,
    and only the desk's detail read offers the button.
    """
    citations = None
    can_withdraw = None

    class Meta(JudgmentSerializer.Meta):
        fields = [f for f in JudgmentSerializer.Meta.fields if f not in ("citations", "can_withdraw")]


class JudgmentExportSerializer(JudgmentListSerializer):
    """A row of the case CSV: the judge under the name the reader's language has for the deity, or the officer who
    sealed it where no deity did."""

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if "judge_name" in data:
            judge = related_of(instance, "judge")
            locale = "zh" if in_chinese(locale_from_context(self.context)) else "en"
            data["judge_name"] = judge.get_localized_name(locale) if judge else data.get("concluded_by_name")
        return data


class JudgmentVoidedSerializer(serializers.Serializer):
    """The approval of this sealed case ended without passing (`weighing.voided`)."""
    ending = serializers.ChoiceField(choices=["WITHDRAWN", "READING_CHANGED", "REJECTED", "CANCELLED"])
    #: The case that hears it again, null when none was opened.
    retrial = serializers.UUIDField(allow_null=True)
    retrial_case_number = serializers.CharField(allow_null=True)


class JudgmentDispositionSummarySerializer(serializers.Serializer):
    """What the verdict document reads of the case's disposition."""
    realm_code = serializers.CharField(allow_null=True)
    suggested_rebirth_form = serializers.CharField(allow_null=True)


class JudgmentRehearingSerializer(serializers.Serializer):
    """`JudgmentDetail.rehearing`:再审的提请与答复。Schema only。"""

    state = serializers.ChoiceField(choices=["PENDING", "APPROVED", "REFUSED"])
    requested_at = serializers.DateTimeField()
    requested_by_name = serializers.CharField(allow_null=True)
    reason = serializers.CharField()
    decision_note = serializers.CharField(allow_blank=True)


class JudgmentDetailSerializer(JudgmentSerializer):
    """`GET /judgment/{id}/` — the list shape plus the evidence rulings and the
    admitted balance. Detail only: the balance walks the soul's ledger, which
    the list must not do once per row."""
    evidence_admissions = EvidenceAdmissionSerializer(many=True, read_only=True)
    admitted_balance = serializers.SerializerMethodField()
    # 挂在这份审判上的跨域审判(`CrossTenantJudgment.judgment` 一对一的反向),没有就是 null。
    # 审判页据此把「开联审」换成去那场联审的链接 —— 此前它照样显示,点了才被服务端拒(审计 1017 #10)。
    # 反向访问在没有时抛的 RelatedObjectDoesNotExist 也是 AttributeError,`allow_null` 让它读作 null。
    cross_judgment_id = serializers.UUIDField(source="cross_judgment.pk", read_only=True, allow_null=True)
    # 原审的审批流程走到哪一站、处置是否因此还不能执行(第五十九批 M-1);没有流程为 null。
    flow_progress = serializers.SerializerMethodField()
    # 欧洲文书「哪一宗大罪」(v4 D9):本案引用的炼狱七台条文对应的罪(`fail_reasons.DEADLY_SIN_BY_STATUTE`),
    # 键名同 `reject_reason.eu.sin.*`。只读、不存;没引用是空列表,文书不写那一句。不挂圈号(`8308204`)。
    cited_deadly_sins = serializers.SerializerMethodField()
    # 实际做了终裁的那一位(Actor 的 id):本案审批流程里**已经决定**的终审(`NodeType.FINAL`)人工节点的指定神祇,
    # 没指定就取决定它的官员绑定的 Actor;流程没走到终审、或没有流程是 null。希腊《高尔吉亚》文书只在这里有值时
    # 才落「米诺斯 终裁」—— 艾亚哥斯、拉达曼迪斯判通过就结案,米诺斯没有参与(GR-5,用户 2026-11-07)。
    final_review_by = serializers.SerializerMethodField()
    # 审批被驳回 / 撤回的原审:结论不作数,没有判决文书,页头标出并链到新案;否则 null。
    voided = serializers.SerializerMethodField()
    # 调用者此刻落不了的裁决 → 拒绝码(`services.barred_verdicts`:欧洲按已采信的罪,各殿再审几次);没有是空的。
    barred_verdicts = serializers.SerializerMethodField()
    # 判决文书读的处置(炼狱第几层、第十殿的六道建议);没有处置为 null。
    disposition = serializers.SerializerMethodField()
    # 开案后新增了几条计分的功过(重审案从上一次落印算起);已结案的恒为 0。主审案卷据此提示(1-U1)。
    records_since_opening = serializers.SerializerMethodField()
    # 再审第三次起的提请(`apps/judgment/rehearing.py`);没提请过为 null。
    rehearing = serializers.SerializerMethodField()

    class Meta(JudgmentSerializer.Meta):
        fields = [*JudgmentSerializer.Meta.fields, "evidence_admissions", "admitted_balance", "cross_judgment_id",
                  "flow_progress", "cited_deadly_sins", "final_review_by", "voided", "disposition", "barred_verdicts",
                  "records_since_opening", "rehearing"]

    @extend_schema_field(JudgmentRehearingSerializer(allow_null=True))
    def get_rehearing(self, obj):
        state = rehearing.state(obj)
        if state is None or not sees(viewer_tenant_id(self.context.get("request")), obj.tenant_id):
            return None  # 暂居只读:别殿看案子,不看经手官员之间的话(决定 24)
        return {"state": state, "requested_at": obj.rehearing_requested_at,
                "requested_by_name": self._user_name(obj.rehearing_requested_by),
                "reason": obj.rehearing_request_reason, "decision_note": obj.rehearing_decision_note}

    def get_records_since_opening(self, obj) -> int:
        if not obj.is_open:
            return 0
        since = (obj.retrial_of.concluded_at if obj.retrial_of_id else None) or obj.created_at
        return obj.soul.records.filter(
            COUNTED_Q, Q(recorded_at__gt=since) | Q(confirmation_decided_at__gt=since),
            cycle=obj.cycle, record_type__in=EvidenceAdmissionService.SCORED_TYPES).count()

    def get_barred_verdicts(self, obj) -> dict[str, str]:
        request = self.context.get("request")
        user = getattr(request, "user", None)
        return barred_verdicts(obj, user if user is not None and user.is_authenticated else None)

    @extend_schema_field(JudgmentVoidedSerializer(allow_null=True))
    def get_voided(self, obj):
        voided = weighing.voided(obj)
        if voided is None:
            return None
        retrial = voided["retrial"]
        return {"ending": voided["ending"], "retrial": retrial and str(retrial.pk),
                "retrial_case_number": retrial and retrial.case_number}

    def _own_disposition(self, obj):
        """The judgment's live disposition or None, read once per serialized case (`flow_progress`, `disposition`)."""
        if not hasattr(obj, "_live_disposition"):
            # Not `obj.disposition`: the accessor reads the database the judgment came from, and a disposition with no
            # hall (written before `DispositionViewSet.create_tenant` filled one in) lives in control only (D2), so a
            # judgment read from its hall's shard found none and read the flow as holding nothing (shadow_read_diff
            # --all, 2026-11-16). Every database is asked; one query while nothing is cut over, as before.
            obj._live_disposition = with_fanout(
                Disposition._base_manager.filter(judgment_id=obj.pk, is_deleted=False)).first()
        return obj._live_disposition

    @extend_schema_field(JudgmentDispositionSummarySerializer(allow_null=True))
    def get_disposition(self, obj):
        disposition = self._own_disposition(obj)
        if disposition is None:
            return None
        realm = related_of(disposition, "destination_realm")
        # Read off this case, not `disposition.soul`: a hall-less disposition lives in another database than its soul.
        form = DispositionSerializer().get_suggested_rebirth_form(SimpleNamespace(soul=obj.soul, judgment=obj))
        return {"realm_code": realm.realm_code if realm else None, "suggested_rebirth_form": form}

    @extend_schema_field(serializers.UUIDField(allow_null=True))
    def get_final_review_by(self, obj):
        from apps.workflow.models import AUTOMATIC_KINDS, NodeStatus, NodeType

        wf = getattr(obj, "approval_workflow", None)
        if wf is None:
            return None
        decided = [n for n in wf.nodes.select_related("approver").order_by("node_order")
                   if n.node_type == NodeType.FINAL and n.kind not in AUTOMATIC_KINDS
                   and n.decided_at is not None and n.status in (NodeStatus.APPROVED, NodeStatus.REJECTED)]
        if not decided:
            return None
        node = max(decided, key=lambda n: n.decided_at)
        actor = node.approver_actor_id or (node.approver.actor_id if node.approver else None)
        return str(actor) if actor else None

    def get_cited_deadly_sins(self, obj) -> list[str]:
        from apps.judgment.fail_reasons import cited_deadly_sins

        return cited_deadly_sins(obj) if obj.civilization == Civilization.EUROPEAN else []

    @extend_schema_field(JudgmentFlowProgressSerializer(allow_null=True))
    def get_flow_progress(self, obj):
        from apps.workflow.models import AUTOMATIC_KINDS

        wf = getattr(obj, "approval_workflow", None)  # 没有时反向一对一抛的也是 AttributeError
        if wf is None:
            return None
        steps = [n for n in wf.nodes.order_by("node_order") if n.kind not in AUTOMATIC_KINDS]
        at = wf.current_node_id
        if at is None:
            decided = [n for n in steps if n.decided_at is not None]
            at = max(decided, key=lambda n: n.decided_at).pk if decided else None
        disposition = self._own_disposition(obj)
        waiting = None
        if disposition is not None and not disposition.is_executed:
            waiting = weighing.unfinished_flow(disposition, flow_status=wf.status)
        # A finished flow reads 「第 n / 共 n 站」: a flow that skipped stations (五逆, a balanced PASS jumping to
        # the tenth court) last decides a node in the middle, and 「第 2 / 10 站 · 已完成」 reads as stuck.
        index = len(steps) if wf.status == "COMPLETED" else next(
            (i for i, n in enumerate(steps, 1) if n.pk == at), len(steps))
        return {"workflow": wf.pk, "status": wf.status,
                "index": index,
                "total": len(steps), "waiting": waiting}

    @extend_schema_field(AdmittedBalanceSerializer)
    def get_admitted_balance(self, obj):
        result = EvidenceAdmissionService.admitted_balance(obj)
        if is_viewer(self.context):  # the same floor as `merit_score` in `JudgmentSerializer.to_representation`
            result["merit"] = result["demerit"] = None
        return result


#: 判词(草稿与落印)最多多少字。
MAX_VERDICT_CHARS = 10000


class JudgmentDraftWriteSerializer(serializers.Serializer):
    """Input for `PATCH /judgment/{id}/draft/`. `version` is the
    `draft_version` the caller last saw; either content field may be omitted."""
    version = serializers.IntegerField(min_value=0)
    notes = serializers.CharField(required=False, allow_blank=True, max_length=MAX_VERDICT_CHARS)
    draft_verdict = serializers.ChoiceField(choices=Verdict.choices, required=False, allow_null=True)
    # 「戊 · 发落」的草稿。界域须是本案租户、本文明、未软删的(视图查);容量与裁决可去留给结案。
    draft_destination_realm_id = serializers.UUIDField(required=False, allow_null=True)
    draft_term_years = serializers.IntegerField(required=False, allow_null=True, min_value=1, max_value=MAX_TERM_YEARS)
    draft_eternal = serializers.BooleanField(required=False)


class JudgmentDraftSerializer(serializers.ModelSerializer):
    """The draft as stored: what a save returns, and what a 409 hands back."""

    draft_destination_realm_id = serializers.UUIDField(read_only=True, allow_null=True)

    class Meta:
        model = Judgment
        fields = [
            "notes", "draft_verdict", "draft_destination_realm_id", "draft_term_years", "draft_eternal",
            "draft_version", "draft_saved_at",
        ]
        read_only_fields = fields


class JudgmentDraftConflictSerializer(ProblemSerializer):
    """409 body of `draft/`. `code` is `draft_conflict` (someone saved first;
    `current` is what they saved) or `concluded` (`current` is null)."""
    code = serializers.ChoiceField(choices=["draft_conflict", "concluded"])
    current = JudgmentDraftSerializer(allow_null=True)


class JudgmentCitationWriteSerializer(serializers.Serializer):
    """Input for `POST /judgment/{id}/citations/`.

    Validates shape only. Whether the article exists, belongs to this tenant
    and belongs to this cosmology is `StatuteCitationService.resolve`'s
    business — it is the same question the `conclude` payload asks, and a
    check written here would cover exactly one of the two callers.
    """
    statute = serializers.UUIDField()
    note = serializers.CharField(required=False, allow_blank=True, default="")


class JudgmentConcludeSerializer(serializers.Serializer):
    verdict = serializers.ChoiceField(choices=["PASSED", "FAILED", "PURGATORY", "RETRY"])
    # 判词必填(用户 2026-12-31),但空的在结案事务里答 400 `note_required`(`services.py`),不在这里:
    # 这里拒的是没有 `code` 的字段错误,而且会抢在「已结案」「别人认领了」这些更要紧的拒绝前面。
    notes = serializers.CharField(required=False, allow_blank=True, default="", max_length=MAX_VERDICT_CHARS)
    # Absent = no workflow, except while a cross-realm judgment is open on the case (第四十三批): then the
    # conclusion generates one and the bench is merged into it; an explicit false is refused (400
    # `workflow_required`). Null rather than a False default so "not said" and "said no" stay apart.
    create_workflow = serializers.BooleanField(required=False, allow_null=True, default=None)
    # W-1: the station orders of this realm's flow the judge unticked; the final review is refused (400
    # `final_required`). Only read when a workflow is generated.
    skip_node_orders = serializers.ListField(
        child=serializers.IntegerField(min_value=1), required=False, default=list, max_length=100)
    # The grounds, filed with the verdict. Optional — a judgment concluded
    # without citing anything is still a judgment, and requiring articles here
    # would break every existing caller and every existing test. What it must
    # not be is a place to attach reasoning AFTER the fact; see
    # StatuteCitationService.assert_amendable.
    statute_ids = serializers.ListField(
        child=serializers.UUIDField(), required=False, default=list
    )
    # 加减项审判(kind=AMENDMENT)结案时对受刑计划的改动,形状同 `SentencePlanRequest.changes`:
    # {"add": [{"realm_code", "sentence_years", "reason"}], "remove": ["<node id>"]}。
    # 内容由 `apps/sentence_plan/requests.py::normalize_changes` 校验;其他 kind 带它答 400。
    plan_changes = serializers.DictField(required=False, allow_empty=True)
    # 审判台「戊 · 发落」:判官亲自选的目的地与刑期。三个都不给 = 自动分派,与以前一样。
    # 其余校验(本案租户、裁决可去、容量、永恒)在结案事务里做,见
    # apps/disposition/destination.py::resolve_placement。
    destination_realm_id = serializers.UUIDField(required=False, allow_null=True)
    term_years = serializers.IntegerField(
        required=False, allow_null=True, min_value=1, max_value=MAX_TERM_YEARS,
    )
    eternal = serializers.BooleanField(required=False, allow_null=True)
    # 刑期超过这扇门默认的 10 倍时必填(400 `long_term_reason_required`,用户 2027-01-01)。
    term_reason = serializers.CharField(required=False, allow_blank=True, default="", max_length=500)
    # 「不过」的理由(v4 D6)与希腊落印的两样(D8 / D7)。形状在这里校验;属不属于本文明、必不必填、与灵魂登记
    # 合不合,在结案事务里(apps/judgment/fail_reasons.py),拒绝带稳定的 `code`。
    fail_reasons = serializers.ListField(
        child=serializers.CharField(max_length=30), required=False, default=list, max_length=10)
    fail_reason_note = serializers.CharField(required=False, allow_blank=True, default="", max_length=500)
    greek_account = serializers.ChoiceField(choices=GreekAccount.choices, required=False, allow_blank=True,
                                            default="")
    greek_curability = serializers.ChoiceField(choices=GreekCurability.choices, required=False, allow_blank=True,
                                               default="")


class JudgmentDestinationOptionSerializer(serializers.ModelSerializer):
    """One realm the 「戊 · 发落」 picker may offer for a candidate verdict."""
    name = serializers.SerializerMethodField()
    occupancy = serializers.IntegerField(read_only=True)
    capacity = serializers.IntegerField(source="shown_capacity", read_only=True, allow_null=True)
    # 判官不写刑期时这扇门填的默认年数(2026-10-29,`disposition.default_terms`);永久或没有默认为 null。
    default_term_years = serializers.SerializerMethodField()
    # 裁决去得了、但灵魂的登记够不上的门缺哪一项(`disposition.destination.unmet_fact`);其余为空。
    blocked_reason = serializers.ChoiceField(
        choices=["needs_unbaptised", "needs_baptised", "needs_denied_immortality", "needs_neutral_life"],
        allow_blank=True, read_only=True)

    class Meta:
        model = Realm
        fields = ["id", "name", "realm_code", "kind", "capacity", "occupancy", "is_eternal", "default_term_years",
                  "blocked_reason"]
        read_only_fields = fields

    def get_default_term_years(self, obj) -> int | None:
        from apps.disposition.default_terms import default_term_years

        return default_term_years(obj.realm_code, is_eternal=obj.is_eternal)

    def get_name(self, obj) -> str:
        return obj.get_localized_name(locale_from_context(self.context))


class JudgmentDestinationsSerializer(serializers.Serializer):
    """`GET /judgment/{id}/destinations/?candidate_verdict=` — schema-only envelope.

    `default_realm_id` is where automatic routing would send the soul (null when
    that realm is not among the options, e.g. an unmapped tenant);
    `default_term_years` is the default term of that realm, written onto the disposition when the judge
    gives none (2026-10-29, `apps.disposition.default_terms`); null when eternal or without a default.
    `not_applicable` is the rest of the tenant's realms for this civilization —
    ones this verdict cannot reach, or a European gate whose fact the soul's
    record lacks (`blocked_reason`), listed so the picker can show them disabled
    with the reason; `conclude` refuses them (`realm_not_allowed`).
    """
    verdict = serializers.CharField()
    default_realm_id = serializers.UUIDField(allow_null=True)
    default_term_years = serializers.IntegerField(allow_null=True)
    options = JudgmentDestinationOptionSerializer(many=True)
    not_applicable = JudgmentDestinationOptionSerializer(many=True)


class JudgmentQueueCursorSerializer(serializers.Serializer):
    """The envelope `GET /api/v1/judgment/next/` returns.

    Schema-only, never instantiated. This is the response a judgment client
    hits most, and until this class existed it was documented as a bare
    `Judgment` — drf-spectacular's fallback to the viewset serializer, which is
    silent and was wrong. A generated client typed against that would have
    reached for `verdict` on an object whose top level is a cursor.

    Every field below is nullable or empty when the queue is exhausted: the
    view builds the payload with `judgment`/`soul`/`ledger` at `None` and the
    two lists empty, then fills them only once it has a case (see
    `JudgmentViewSet.next_pending`). `position` is additionally null when
    `remaining` is 0, because "the Nth of M" has no N when there is nothing
    left to rule on.

    The cross-app imports here are the same ones `views.py` already makes to
    build this payload; they are not a new dependency, and keeping the shape
    beside the other judgment serializers is what makes it possible to check
    that it still matches.
    """

    total = serializers.IntegerField()
    remaining = serializers.IntegerField()
    skipped = serializers.IntegerField()
    position = serializers.IntegerField(allow_null=True)
    judgment = JudgmentSerializer(allow_null=True)
    soul = SoulSerializer(allow_null=True)
    ledger = LedgerSummarySerializer(allow_null=True)
    prior_cycles = ReincarnationSerializer(many=True)
    realm_options = RealmLocalizedSerializer(many=True)


class JudgmentPrecedentSerializer(SoulFieldRulesMixin, serializers.Serializer):
    """One row of 「据 · 先例」 — see apps/judgment/precedents.py for the ranking.

    `balance` is withheld (null) for VIEWER, the rule SoulSerializer applies to
    `karmic_balance`. VIEWER holds no judgment.* codename and cannot reach this
    endpoint today; the withholding is here so that granting it the read later
    does not also grant it the scores."""
    id = serializers.UUIDField(read_only=True)
    soul = serializers.UUIDField(source="soul_id", read_only=True)
    soul_field_keys = {"name": "name"}  # P-11, as on the case
    name = serializers.CharField(source="soul.name", read_only=True)
    verdict =serializers.ChoiceField(choices=Verdict.choices, read_only=True)
    court = serializers.CharField(read_only=True)
    concluded_at = serializers.DateTimeField(read_only=True, allow_null=True)
    balance = serializers.SerializerMethodField()
    realm_code = serializers.SerializerMethodField()
    realm_name = serializers.SerializerMethodField()
    same_court = serializers.BooleanField(read_only=True)
    shared_statutes = serializers.IntegerField(read_only=True)

    def get_balance(self, obj) -> int | None:
        from apps.souls.serializers import is_viewer

        if is_viewer(self.context):
            return None
        return obj.balance

    @staticmethod
    def _realm(obj):
        disposition = getattr(obj, "disposition", None)
        return disposition.destination_realm if disposition is not None else None

    def get_realm_code(self, obj) -> str | None:
        realm = self._realm(obj)
        return realm.realm_code if realm is not None else None

    def get_realm_name(self, obj) -> str | None:
        realm = self._realm(obj)
        return realm.get_localized_name(locale_from_context(self.context)) if realm is not None else None
# ---------------------------------------------------------------------------
# 认领、暂缓、改派、队列分组(apps/judgment/claims.py)
# ---------------------------------------------------------------------------


class QueueGroup:
    """队列的四个组。互斥,并在未结案的案子上穷尽:暂缓优先,其余按认领人分。"""

    MINE = "mine"
    UNCLAIMED = "unclaimed"
    OTHERS = "others"
    DEFERRED = "deferred"
    CHOICES = [
        (MINE, "我认领"),
        (UNCLAIMED, "待认领"),
        (OTHERS, "他人认领"),
        (DEFERRED, "暂缓"),
    ]


class JudgmentReassignRequestSerializer(serializers.Serializer):
    """`POST /judgment/{id}/request-reassign/` 的输入。理由可省(网页不带);手机端必填后带上,
    随通知的 `params["reason"]` 存下,供审批人读。长度同 `JudgmentDeferSerializer`(列宽 500)。"""

    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, trim_whitespace=True)


class JudgmentRehearingRequestSerializer(serializers.Serializer):
    """`POST /judgment/{id}/request-rehearing/`:提请再审的理由,必填(列宽 500)。"""

    reason = serializers.CharField(max_length=500, allow_blank=False, trim_whitespace=True)


class JudgmentRehearingDecisionSerializer(serializers.Serializer):
    """`POST /judgment/{id}/decide-rehearing/`。驳回时的理由由 `rehearing.decide` 要(400 `reason_required`)。"""

    approve = serializers.BooleanField()
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, trim_whitespace=True)


class JudgmentDeferSerializer(serializers.Serializer):
    """`POST /judgment/{id}/defer/` 的输入。理由必填。

    `max_length` 等于列宽 500:PostgreSQL 强制 varchar(n)、SQLite 不管,不在这里拦,
    超长的理由在 SQLite 上绿、在生产上 500(CLAUDE.md 记过 `Statute.source` 这一回)。
    """

    reason = serializers.CharField(max_length=500, allow_blank=False, trim_whitespace=True)


class JudgmentReassignSerializer(serializers.Serializer):
    """`POST /judgment/{id}/reassign/` 的输入:改派给谁(User 主键),理由可省(官员端必填后带上,随通知给原认领人)。"""

    to = serializers.IntegerField(min_value=1)
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, trim_whitespace=True)


class JudgmentClaimReasonSerializer(serializers.Serializer):
    """`release/` 与 `undefer/` 的可选输入:替别人放回 / 撤销暂缓时的理由,随通知给原认领人(Design 第四十批 O-a)。"""

    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, trim_whitespace=True)


class AssignableOfficerSerializer(serializers.Serializer):
    """`GET /judgment/assignable-officers/` 的一行:改派弹层要的五样,别无其他 ——
    没有邮箱、电话。`display_name` 可能为空,客户端退回 `username`。"""

    id = serializers.IntegerField(read_only=True)
    display_name = serializers.CharField(read_only=True)
    username = serializers.CharField(read_only=True)
    role = serializers.CharField(read_only=True)
    #: 这位官员手上认领着、尚未结案的案子件数(本租户)。
    in_hand = serializers.IntegerField(read_only=True)


class JudgmentReassignRequestResultSerializer(serializers.Serializer):
    """`POST /judgment/{id}/request-reassign/` 的 200:通知了几位管理员。"""

    notified = serializers.IntegerField(read_only=True)


class JudgmentRateLimitedSerializer(ProblemSerializer):
    """429 `rate_limited`:`retry_after` 秒后可再请(也在 `Retry-After` 头里)。Schema only。"""

    retry_after = serializers.IntegerField()


class JudgmentBatchSerializer(serializers.Serializer):
    """`POST /judgment/batch/` 的输入。一个动作、至多 `BATCH_LIMIT` 个 id,全有或全无。"""

    operation = serializers.ChoiceField(choices=["claim", "reassign", "defer"])
    ids = serializers.ListField(
        child=serializers.UUIDField(), min_length=1, max_length=BATCH_LIMIT
    )
    to = serializers.IntegerField(min_value=1, required=False)
    reason = serializers.CharField(max_length=500, required=False, allow_blank=False, trim_whitespace=True)

    def validate(self, attrs):
        # 重复的 id 不是两件案子;去重后再数,免得「100 件」里有一半是同一件。
        attrs["ids"] = list(dict.fromkeys(attrs["ids"]))
        if attrs["operation"] == "reassign" and "to" not in attrs:
            raise serializers.ValidationError({"to": ["Required for reassign."]})
        if attrs["operation"] == "defer" and not attrs.get("reason"):
            raise serializers.ValidationError({"reason": ["Required for defer."]})
        return attrs


class JudgmentBatchResultSerializer(serializers.Serializer):
    """`POST /judgment/batch/` 成功时的响应。被拒时是 `JudgmentClaimRefusalSerializer`。"""

    operation = serializers.CharField()
    count = serializers.IntegerField()
    ids = serializers.ListField(child=serializers.UUIDField())


class JudgmentClaimRefusalSerializer(ProblemSerializer):
    """认领类动作被拒时的响应体(`ClaimRefusedError.as_payload`)。Schema only。

    `claimed_by` 只在 `already_claimed` / `not_claimant` / `claimed_by_other` 上有,
    `claimed_by_name` 只在 `claimed_by_other`(结案被拒)上有;`id` 只在批量里有,
    指出是哪一件让整批回滚;`missing` 只在批量的 404 上有。
    """

    claimed_by = serializers.IntegerField(required=False, allow_null=True)
    claimed_by_name = serializers.CharField(required=False)
    id = serializers.UUIDField(required=False)
    missing = serializers.ListField(child=serializers.UUIDField(), required=False)
    # `unferried`(希腊,未葬 / 无渡资滞留阿刻戎岸边):是哪一种,`Soul.FerryPassage`。
    ferry_passage = serializers.CharField(required=False)


class JudgmentCourtSerializer(serializers.Serializer):
    """`GET /judgment/courts/` 的一行:调用者租户里出现过的一个殿,和它眼下有几件未结案。

    殿是自由文本列,没有字典表;这份名单就是队列殿筛选的选项来源。`pending` 与
    `queue-counts/` 的 `total` 同一个谓词(未结案,含暂缓)。
    """

    court = serializers.CharField()
    pending = serializers.IntegerField()


class JudgmentQueueSourceCountsSerializer(serializers.Serializer):
    queue = serializers.IntegerField()
    city_god = serializers.IntegerField()
    cross = serializers.IntegerField()


class JudgmentElsewhereCountsSerializer(serializers.Serializer):
    """去处见 `apps/judgment/sources.py` 文件头的表。"""

    appeal = serializers.IntegerField(allow_null=True)
    city_god_review = serializers.IntegerField(allow_null=True)
    cross_judgment = serializers.IntegerField(allow_null=True)
    capture_due = serializers.IntegerField(allow_null=True)
    rebirth_application = serializers.IntegerField(allow_null=True)


class JudgmentQueueCountsSerializer(serializers.Serializer):
    """`GET /judgment/queue-counts/`:四个组各有几件未结案的案子。

    四个数互斥且相加等于 `total`(见 `QueueGroup`)。`court` 与 `search` 参数照样
    生效,所以标签上的数与当前筛选下的列表一致;`group` 参数被忽略 —— 数的就是各组。
    """

    mine = serializers.IntegerField()
    unclaimed = serializers.IntegerField()
    others = serializers.IntegerField()
    deferred = serializers.IntegerField()
    total = serializers.IntegerField()
    #: v4:已过期限(D10,待定中的不算)与退回重审(判了 RETRY 另开的一件)。与上面四组不互斥,不计入 `total` 的分解。
    overdue = serializers.IntegerField()
    returned = serializers.IntegerField()
    #: 「待认领」拆成能认领的与候着的(候至未到、到不了殿、过不了阿刻戎;`claims.held_q`),相加等于 `unclaimed`。
    claimable_count = serializers.IntegerField()
    held_count = serializers.IntegerField()
    #: 案卷台的三个来源(`apps/judgment/sources.py`),互斥,相加等于不带 `source` 时的 `total`。
    sources = JudgmentQueueSourceCountsSerializer()
    #: 别处等着办的(不是队列里的行,不随筛选走);null = 调用者不持对应读码。
    elsewhere = JudgmentElsewhereCountsSerializer()


class JudgmentHallStatsWeekSerializer(serializers.Serializer):
    week_start = serializers.DateField()
    concluded = serializers.IntegerField()
    previous_quarter = serializers.IntegerField()


class JudgmentHallStatsSerializer(serializers.Serializer):
    """`GET /judgment/hall-stats/`:v4 概览屏的数。每个数的定义见 `apps/judgment/hall_stats.py`。"""

    timezone = serializers.CharField()
    pending = serializers.IntegerField()
    overdue = serializers.IntegerField()
    concluded_this_month = serializers.IntegerField()
    month_done_pct = serializers.IntegerField(allow_null=True)
    avg_days = serializers.FloatField(allow_null=True)
    returned_this_month = serializers.IntegerField()
    weeks = JudgmentHallStatsWeekSerializer(many=True)


class JudgmentAnnualCivSerializer(serializers.Serializer):
    civilization = serializers.CharField()
    received = serializers.IntegerField()


class JudgmentAnnualLongestSerializer(serializers.Serializer):
    case_number = serializers.CharField()
    soul_name = serializers.CharField()
    days = serializers.IntegerField()


class JudgmentAnnualStatuteSerializer(serializers.Serializer):
    code = serializers.CharField()
    corpus = serializers.CharField()
    ordinal = serializers.IntegerField()
    corpus_size = serializers.IntegerField()
    display_title = serializers.CharField()
    citations = serializers.IntegerField()


class JudgmentAnnualSerializer(serializers.Serializer):
    """`GET /judgment/annual/`:v4 冥界年报的数。每个数的定义见 `apps/judgment/annual.py`。"""

    timezone = serializers.CharField()
    year = serializers.IntegerField()
    received = serializers.IntegerField()
    placed = serializers.IntegerField()
    by_civ = JudgmentAnnualCivSerializer(many=True)
    concluded = serializers.IntegerField()
    avg_days = serializers.FloatField(allow_null=True)
    longest = JudgmentAnnualLongestSerializer(allow_null=True)
    most_cited = JudgmentAnnualStatuteSerializer(allow_null=True)
    returned = serializers.IntegerField()
    returned_pct = serializers.FloatField(allow_null=True)
    last_year_returned_pct = serializers.FloatField(allow_null=True)
    monthly = serializers.ListField(child=serializers.IntegerField(), min_length=12, max_length=12)
    last_year_monthly = serializers.ListField(child=serializers.IntegerField(), min_length=12, max_length=12)


class JudgmentCommentSerializer(serializers.ModelSerializer):
    author_name = serializers.SerializerMethodField()

    class Meta:
        model = JudgmentComment
        fields = ["id", "author", "author_name", "body", "created_at"]
        read_only_fields = ["id", "author", "author_name", "created_at"]
        extra_kwargs = {"body": {"max_length": JudgmentComment.MAX_LENGTH, "trim_whitespace": True}}

    @extend_schema_field(serializers.CharField())
    def get_author_name(self, obj):
        user = obj.author
        return (user.display_name or user.username) if user else ""
