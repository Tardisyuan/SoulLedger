"""
Serializers for dispatch app.
"""
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.core.field_permissions import SoulFieldRulesMixin
from apps.core.tenant import request_tenant
from apps.core.tenant_fields import tenant_scoped
from apps.core.viewer import SEE_ALL, sees, viewer_tenant_id
from apps.dispatch.models import (
    CrossTenantJudgment,
    CrossTenantJudgmentParticipant,
    DispatchRecord,
    JudgmentStatus,
    ParticipantRole,
)
from apps.disposition.default_terms import MAX_TERM_YEARS
from apps.judgment.models import Judgment
from apps.workflow.serializers import CrossJudgmentWorkflowSummarySerializer

#: A proposal's reason is what the target tenant decides on. Counted in
#: characters (`len` of a str, not bytes), after trimming whitespace, so
#: twenty CJK characters pass and twenty spaces do not.
DISPATCH_REASON_MIN_CHARS = 20


class DispatchRecordSerializer(SoulFieldRulesMixin, serializers.ModelSerializer):
    """Serializer for DispatchRecord.

    `status` and `dispatched_by` are read-only on purpose. They used to be
    plain writable fields, which meant a PATCH under `dispatch.manage` (held
    by GUARDIAN, among others) could set status=EXECUTED directly — skipping
    the target-tenant check in DispatchRecordViewSet.execute() ("Only target
    tenant can approve dispatch"), the REJECTED -> EXECUTED guard in
    DispatchRecord.transition_to(), and the actual soul-tenant transfer in
    DispatchService.execute() — so the row would read EXECUTED for a soul
    that never moved. The same PATCH could reassign `dispatched_by` to forge
    who proposed the transfer. See
    backend/tests/test_perm_write_snapshot_outside_matrix.py, "THE DENIAL
    THAT CAN BE WALKED AROUND (dispatch)", for how this was characterized.
    Status now only moves through approve()/reject()/execute() on the view,
    which carry those checks; validate() below turns an attempted PATCH of
    either field into an explicit 400 instead of a silently-ignored no-op.

    `soul`, `source_tenant` and `target_tenant` are read-only for a separate
    reason, and the paragraph above is exactly why it was missed: that
    argument is about `status`, and it is correct about `status`. Locking
    down how a record's state moves does nothing about *which* record it is.
    The three parties are fixed at proposal and were plain writable fields,
    so a MODERATOR could seed a self-dispatch (source == target == own
    tenant, which is what keeps `obj.tenant` pointing at itself for
    TenantPermission), then PATCH `soul` to a foreign tenant's soul and
    `source_tenant` to that tenant, and approve/execute it. Both of those
    actions do check the tenant — they check `target_tenant`, which the
    attacker set. Measured 2026-08-29: a four-request chain moved a soul
    from tenant 1 to tenant 2 end to end, every response 2xx.

    `DispatchService.propose()` validates `soul.tenant_id == source_tenant.id`
    and is the only place that link is ever checked. PATCH does not go
    through it. That is the whole defect: the invariant lives in the create
    path and the update path was never told about it.
    """
    soul_field_keys = {"soul_name": "name"}  # the Soul field rules (SoulFieldRulesMixin, P-11)
    # allow_null:草稿可以还没选灵魂或目标文明(`DispatchStatus.DRAFT`)。
    soul_name = serializers.CharField(source="soul.name", read_only=True, allow_null=True)
    source_tenant_code = serializers.CharField(source="source_tenant.code", read_only=True)
    target_tenant_code = serializers.CharField(source="target_tenant.code", read_only=True, allow_null=True)
    dispatched_by_name = serializers.CharField(source="dispatched_by.username", read_only=True, allow_null=True)
    decided_by_name = serializers.CharField(source="decided_by.username", read_only=True, allow_null=True)

    class Meta:
        model = DispatchRecord
        fields = [
            "id",
            "source_tenant",
            "source_tenant_code",
            "target_tenant",
            "target_tenant_code",
            "soul",
            "soul_name",
            "target_realm",
            "dispatched_by",
            "dispatched_by_name",
            "status",
            "reason",
            "proposed_at",
            "decided_at",
            "decided_by",
            "decided_by_name",
            "decision_reason",
            "executed_at",
            "returned_at",
            "create_time",
            "update_time",
        ]
        # `reason` stays required and non-blank on the wire, as it was before
        # the model column gained `blank=True, default=""` for drafts.
        extra_kwargs = {"reason": {"required": True, "allow_blank": False}}
        read_only_fields = [
            "id",
            "status",
            "dispatched_by",
            # NOTE: `soul`, `source_tenant` and `target_tenant` are deliberately
            # NOT listed here, even though they must not change after creation.
            # They are the arguments `DispatchRecordViewSet.create()` reads out
            # of `validated_data` to hand to `DispatchService.propose()` --
            # marking them read-only strips them before create() ever sees
            # them, and every proposal 400s with "soul is required". (Measured:
            # doing exactly that turned test_create_dispatch_record and
            # test_dispatch_propose red.) They are fixed at proposal by
            # `validate()` below instead, which raises on update only -- the
            # same shape `status` uses two fields up.
            "proposed_at",
            "decided_at",
            "decided_by",
            "decision_reason",
            "executed_at",
            "returned_at",
            "create_time",
            "update_time",
        ]

    def to_representation(self, instance):
        """跨殿读只给对方殿名(决定 24):发起人、拍板人不是读者本殿的人时,读到的是 null(殿名在
        source/target_tenant_code 里)。按那个人自己的殿判,不按位置猜:驳回 / 执行是目标殿的人,
        撤回(cancel)写进 decided_by 的却是源殿的人。"""
        data = super().to_representation(instance)
        viewer = viewer_tenant_id(self.context.get("request"))
        if viewer is SEE_ALL:
            return data
        for field in ("dispatched_by", "decided_by"):
            person = getattr(instance, field)
            if person is not None and not sees(viewer, person.tenant_id):
                data.update({field: None, f"{field}_name": None})
        return data

    def validate(self, attrs):
        """Reject an attempt to move `status`/`dispatched_by` through CRUD.

        Both are in `read_only_fields` above, so DRF already strips them from
        `attrs` before this runs — silently, the way it silently ignores any
        other read-only field in the request body. That silence is fine for
        `id` or `proposed_at`; it is not fine here, because a client sending
        {"status": "EXECUTED"} needs to learn the request did NOT execute
        anything rather than receive a 200 that looks like success.
        `self.initial_data` still holds the raw payload, so check there.

        Only applies to updates: `create()` on the view never calls
        `.save()` on this serializer (it routes through
        `DispatchService.propose()` instead), so `self.instance` is always
        None for POST and there is nothing here to guard.
        """
        if self.instance is None:
            # The model lets `soul` / `target_tenant` be empty for a draft
            # (`DispatchStatus.DRAFT`); a proposal still needs both. Checked
            # here rather than with `required=True` on the fields so the
            # published response shape keeps them nullable — a draft read back
            # through this serializer has them null.
            missing = {f: "This field is required." for f in ("soul", "target_tenant") if attrs.get(f) is None}
            if missing:
                raise serializers.ValidationError(missing, code="required")
            _check_realm(attrs.get("target_tenant"), attrs.get("target_realm"))
        if self.instance is not None:
            # `target_realm` rides with the parties: it is where the target
            # tenant approved the soul to go, and approval is not re-asked.
            _party_fields = ("soul", "source_tenant", "target_tenant", "target_realm")
            blocked = [
                field
                for field in ("status", "dispatched_by") + _party_fields
                if field in self.initial_data
            ]
            if blocked:
                raise serializers.ValidationError({
                    field: (
                        "The parties to a dispatch are fixed when it is proposed. "
                        "Re-pointing one of them after the fact is how a record "
                        "whose target-tenant checks all pass can still move a "
                        "soul that never belonged to the source tenant."
                        if field in _party_fields
                        else "Not settable through this endpoint. `status` only moves "
                        "through the approve/reject/execute actions, which carry "
                        "the target-tenant and state-machine checks a plain field "
                        "write would skip; `dispatched_by` is set once by "
                        "DispatchService.propose() and is not reassignable."
                    )
                    for field in blocked
                })
        return attrs

    def validate_reason(self, value):
        """Proposals only. A PATCH of an existing record is left as it was,
        and `DispatchService.propose()` called by the sentence plan (the
        system proposing a leg) does not come through this serializer."""
        if self.instance is None:
            _check_reason_length(value)
        return value


def _check_reason_length(value):
    if len(value.strip()) < DISPATCH_REASON_MIN_CHARS:
        raise serializers.ValidationError(
            f"The reason must be at least {DISPATCH_REASON_MIN_CHARS} characters.",
            code="reason_too_short",
        )


def _check_realm(target_tenant, realm):
    """`DispatchService.check_target_realm`, keyed on the field so the form can put it under the select."""
    from apps.dispatch.services import DispatchService

    try:
        DispatchService.check_target_realm(target_tenant, realm)
    except ValueError as e:
        raise serializers.ValidationError({"target_realm": str(e)}, code="realm_not_in_target") from e


class DispatchDraftSerializer(serializers.ModelSerializer):
    """存草稿的请求体:四个字段全可省、全可空,只查界域属不属目标租户。

    完整性(灵魂、目标文明、至少 20 字的理由)**只在提交时**查 —— 见 `DispatchSubmitSerializer`。
    灵魂还要属发起人的租户:这不是完整性,是访问边界 —— 草稿会把灵魂的名字读回给发起人。
    """

    class Meta:
        model = DispatchRecord
        fields = ["soul", "target_tenant", "target_realm", "reason"]
        extra_kwargs = {
            "soul": {"required": False, "allow_null": True},
            "target_tenant": {"required": False, "allow_null": True},
            "target_realm": {"required": False, "allow_null": True},
            "reason": {"required": False, "allow_blank": True},
        }

    # The hall and the caller's data scope (refactor audit 2026-11-08): the hand-written check here compared halls only.
    validate_soul = tenant_scoped("soul")

    def validate(self, attrs):
        # The draft on the row plus this body: a body that only changes the
        # target tenant can still leave a realm of the old one behind.
        current = self.context.get("draft")
        target = attrs["target_tenant"] if "target_tenant" in attrs else getattr(current, "target_tenant", None)
        realm = attrs["target_realm"] if "target_realm" in attrs else getattr(current, "target_realm", None)
        _check_realm(target, realm)
        return attrs


class DispatchSubmitSerializer(DispatchDraftSerializer):
    """提交草稿:草稿上已有的值加上请求体,合起来必须是一份完整的提案。

    视图把草稿当前的四个值垫在请求体下面再交给它,所以「必填」说的是合起来之后。
    """

    class Meta(DispatchDraftSerializer.Meta):
        extra_kwargs = {
            "soul": {"required": True, "allow_null": False},
            "target_tenant": {"required": True, "allow_null": False},
            "target_realm": {"required": False, "allow_null": True},
            "reason": {"required": True, "allow_blank": False},
        }

    def validate_reason(self, value):
        _check_reason_length(value)
        return value


class DispatchRecordListSerializer(SoulFieldRulesMixin, serializers.ModelSerializer):
    """Lightweight serializer for listing dispatch records."""
    soul_field_keys = {"soul_name": "name"}  # the Soul field rules (SoulFieldRulesMixin, P-11)
    # allow_null:草稿可以还没选灵魂或目标文明(`DispatchStatus.DRAFT`)。
    soul_name = serializers.CharField(source="soul.name", read_only=True, allow_null=True)
    source_tenant_code = serializers.CharField(source="source_tenant.code", read_only=True)
    target_tenant_code = serializers.CharField(source="target_tenant.code", read_only=True, allow_null=True)

    class Meta:
        model = DispatchRecord
        fields = [
            "id",
            "source_tenant",
            "source_tenant_code",
            "target_tenant",
            "target_tenant_code",
            "soul",
            "soul_name",
            "target_realm",
            "status",
            "proposed_at",
            "executed_at",
            "returned_at",
        ]


# `DispatchProposeSerializer` was deleted 2026-08-31.
#
# It declared `soul = serializers.IntegerField()` while `Soul`'s primary key is
# a UUID, and it was used by **nothing** — `DispatchRecordViewSet.get_serializer_class`
# returns only the list/detail pair, and a repo-wide grep found no other
# reference. Harmless as code; not harmless as documentation, because it read
# like the propose endpoint's contract and the next person to touch that
# endpoint would have made the endpoint match it.
#
# The real propose path is `DispatchService.propose`, called from
# `DispatchRecordViewSet.create`.

class DispatchTargetHallSerializer(serializers.Serializer):
    """A row of `GET /dispatch/records/target-halls/`: a hall a dispatch may name (`dispatch_enabled` false = listed,
    not selectable)."""

    tenant_id = serializers.IntegerField(source="pk")
    tenant_code = serializers.CharField(source="code")
    tenant_name = serializers.CharField(source="display_name")
    tenant_name_en = serializers.CharField(source="display_name_en")
    dispatch_enabled = serializers.BooleanField()


class DispatchRejectSerializer(serializers.Serializer):
    """驳回移交。理由必填:发起殿只凭它知道为什么(走查 2026-12-30)。"""
    reason = serializers.CharField(max_length=1000)


class DispatchCancelSerializer(serializers.Serializer):
    """发起方在对方批准前取消移交。理由必填(不设 20 字下限:驳回也没有,这里只要求说得清为什么)。"""
    reason = serializers.CharField(max_length=1000)


class DispatchReturnSerializer(serializers.Serializer):
    """手动结束暂居。理由必填:这是一次越过「处置执行完毕」的决定,审计里要说得清为什么。"""
    reason = serializers.CharField(max_length=1000)
    #: 强制召回:暂居殿未结的审判都过了那座殿的期限时,作废它们并让灵魂回来(409 `open_judgment` 的 `can_force` 说能不能)。
    force = serializers.BooleanField(required=False, default=False)


class CrossTenantJudgmentParticipantSerializer(serializers.ModelSerializer):
    """Serializer for CrossTenantJudgmentParticipant."""
    participant_tenant_code = serializers.CharField(source="participant_tenant.code", read_only=True)
    # 显示名在代码之外另给,不取代它:代码是可回溯的原始标识(§4.6),显示名是给人读的。
    # 此前页面拿不到名字,只能印 `participant_tenant` —— 一个租户主键。
    participant_tenant_display_name_en = serializers.CharField(source="participant_tenant.display_name_en", read_only=True)
    participant_tenant_display_name = serializers.CharField(
        source="participant_tenant.display_name", read_only=True
    )
    # The seat's snapshot of its actor's names (the actor may live in another civilization's shard).
    participant_actor_name = serializers.CharField(read_only=True, allow_null=True)
    participant_actor_name_en = serializers.CharField(read_only=True, allow_null=True)

    class Meta:
        model = CrossTenantJudgmentParticipant
        fields = [
            "id",
            "judgment",
            "participant_tenant",
            "participant_tenant_code",
            "participant_tenant_display_name",
            "participant_tenant_display_name_en",
            "participant_actor",
            "participant_actor_name",
            "participant_actor_name_en",
            "role",
            "joined_at",
            # 这一方在受刑计划里的那一站(docs/ARCHITECTURE-sentence-plan.md §2.2)。
            # 只经 `sentence/` 动作写(服务端抄 realm 的 is_eternal / memory_reset),不经 PATCH。
            "node_order",
            "sentence_realm_code",
            "sentence_years",
            "sentence_is_eternal",
            "sentence_memory_reset",
            "sentence_notes",
            "sentence_submitted_at",
        ]
        read_only_fields = [
            "id", "joined_at",
            "node_order", "sentence_realm_code", "sentence_years", "sentence_is_eternal",
            "sentence_memory_reset", "sentence_notes", "sentence_submitted_at",
        ]

    def to_representation(self, seat):
        """决定 24(用户 2026-10-29):别殿那一席的量刑备注不给 —— 殿名、站、年数照给。召集殿与全局 ADMIN
        看全部(与受刑计划同口径:备注就是计划里那一站的 reason,召集殿在计划上本来看得到)。"""
        data = super().to_representation(seat)
        viewer = viewer_tenant_id(self.context.get("request"))
        if not sees(viewer, seat.participant_tenant_id, seat.judgment.initiating_tenant_id):
            data["sentence_notes"] = ""
        return data


class CrossTenantJudgmentSerializer(serializers.ModelSerializer):
    """Serializer for CrossTenantJudgment.

    `status` and `conclusion_type` are read-only for the same reason as
    DispatchRecordSerializer's `status`/`dispatched_by` above. Today every
    action on CrossTenantJudgmentViewSet — CRUD and the `participate`/
    `conclude` actions alike — maps to the single codename
    `cross_judgment.create` (see the viewset), so there is no *narrower*
    codename for a PATCH to walk around and this was never a permission
    bypass the way dispatch's was. But `conclude()`
    (CrossTenantJudgmentService.conclude) does more than write these two
    fields: it also sets `concluded_at` and notifies every participant. A
    PATCH that set status=CONCLUDED directly left `concluded_at` null and
    nobody notified — the same "record lies" failure dispatch had, just not
    (yet) also a permission bypass. Closed here too, so it can't become one
    the moment `conclude` gets its own narrower codename.
    """
    initiating_tenant_code = serializers.CharField(source="initiating_tenant.code", read_only=True)
    # 同上:官员页「发起方」此前印的是 `initiating_tenant`(主键)。
    initiating_tenant_display_name = serializers.CharField(source="initiating_tenant.display_name", read_only=True)
    initiating_tenant_display_name_en = serializers.CharField(source="initiating_tenant.display_name_en", read_only=True)
    participants = CrossTenantJudgmentParticipantSerializer(many=True, read_only=True)
    # 这场联审为哪份原属审判定受刑计划(docs/ARCHITECTURE-sentence-plan.md §2.1,Q12)。
    # 只在 `create` 时给一次,之后不可改:参与方按它填节点,换审判等于换灵魂。
    # 不给 = 存量那种不挂灵魂的会议,行为不变。
    judgment = serializers.PrimaryKeyRelatedField(
        queryset=Judgment.all_objects.filter(is_deleted=False),
        required=False, allow_null=True,
    )
    # 结束 / 取消(第四十批 W-a)。`ended_by_name`:页头「已结束 · 结论 · 日期 · 名字」;
    # `can_end`:这位请求者能不能结束 / 取消(`CrossTenantJudgmentService.can_end`),页面据此给入口。
    ended_by_name = serializers.SerializerMethodField()
    can_end = serializers.SerializerMethodField()
    # 第四十三批 W-4:原审判结案时生成的审批流程(顶部那一条进度);有了它「各域顺序」就锁定(`order` 答 409
    # `order_locked`;入席只在流程还在走时收,新域排最后,2026-10-18)。没挂审判、或还没生成流程时 null / false。
    workflow = serializers.SerializerMethodField()
    order_locked = serializers.SerializerMethodField()

    class Meta:
        model = CrossTenantJudgment
        fields = [
            "id",
            "title",
            "description",
            "initiating_tenant",
            "initiating_tenant_code",
            "initiating_tenant_display_name",
            "initiating_tenant_display_name_en",
            "status",
            "concluded_at",
            "conclusion_type",
            "conclusion_note",
            "cancel_reason",
            "ended_by_name",
            "can_end",
            "judgment",
            "participants",
            "workflow",
            "order_locked",
            "create_time",
            "update_time",
        ]
        read_only_fields = [
            "id",
            "status",
            "conclusion_type",
            "concluded_at",
            "conclusion_note",
            "cancel_reason",
            # Who opened the judgment is decided by who is making the request,
            # not by what they put in the body. It was writable, and
            # `perform_create` only pinned `tenant` -- so a JUDGE in tenant B
            # could POST {"initiating_tenant": <A>} and get a 201, planting a
            # row that shows up in tenant A's list (get_queryset filters on
            # `initiating_tenant`, not `tenant`) with create_user NULL, that A
            # cannot open and B cannot see. Neither party could delete it.
            # Measured 2026-08-29. PATCH could re-point an honest one the same
            # way, losing it into another tenant.
            "initiating_tenant",
            "create_time",
            "update_time",
        ]

    def validate(self, attrs):
        """Reject an attempt to move `status`/`conclusion_type` through CRUD.

        Mirrors DispatchRecordSerializer.validate() — see there for why an
        explicit 400 beats DRF's default silent-ignore of read-only fields.
        Only applies to updates; `perform_create` on the view calls
        `serializer.save(tenant=...)` directly rather than setting `status`,
        so `self.instance` is None for POST and there is nothing to guard.
        """
        if self.instance is not None:
            blocked = [
                field
                for field in ("status", "conclusion_type", "initiating_tenant", "judgment")
                if field in self.initial_data
            ]
            if blocked:
                raise serializers.ValidationError({
                    field: (
                        "The initiating tenant is taken from the request, not the "
                        "body. Setting it here is how a row lands in another "
                        "tenant's list that neither side can open or remove."
                        if field == "initiating_tenant"
                        else "The judgment is fixed when the cross-tenant judgment is "
                        "opened; participants have filled their nodes against it."
                        if field == "judgment"
                        else "Not settable through this endpoint. Use the participate/"
                        "conclude actions, which also set `concluded_at` and "
                        "notify participants — a plain field write would skip both."
                    )
                    for field in blocked
                })
        return attrs

    def _workflow(self, obj):
        from apps.workflow.models import ApprovalWorkflow

        if obj.judgment_id is None:
            return None
        cache = self.context.setdefault("_cross_workflow", {})
        if obj.pk not in cache:
            cache[obj.pk] = ApprovalWorkflow.objects.filter(judgment_id=obj.judgment_id).first()
        return cache[obj.pk]

    @extend_schema_field(CrossJudgmentWorkflowSummarySerializer(allow_null=True))
    def get_workflow(self, obj):
        from apps.workflow import segments

        workflow = self._workflow(obj)
        return segments.cross_summary(workflow, self.context.get("request")) if workflow is not None else None

    @extend_schema_field(serializers.BooleanField())
    def get_order_locked(self, obj):
        return self._workflow(obj) is not None

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_ended_by_name(self, obj):
        user = obj.ended_by
        if user is None:
            return None
        return user.display_name or user.username

    @extend_schema_field(serializers.BooleanField())
    def get_can_end(self, obj):
        from apps.dispatch.services import CrossTenantJudgmentService

        request = self.context.get("request")
        if request is None or obj.status not in (JudgmentStatus.PROPOSED, JudgmentStatus.ACTIVE):
            return False
        return CrossTenantJudgmentService.can_end(obj, request.user, getattr(request, "tenant", None))

    def validate_judgment(self, value):
        """挂的必须是发起方**自己的、还没结案的原审判**,且灵魂的原属就是发起方。

        发起方取自请求(同 `perform_create`),不取自 body。别的租户的审判一律答
        「本租户没有这份审判」,不区分「不存在」与「不是你的」。
        """
        if value is None:
            return value
        from apps.judgment.models import JudgmentKind

        request = self.context.get("request")
        tenant = request_tenant(request)
        soul = value.soul
        home_id = soul.home_tenant_id or soul.tenant_id
        if tenant is None or value.tenant_id != tenant.pk or home_id != tenant.pk:
            raise serializers.ValidationError("No such judgment in your tenant.")
        if value.is_concluded:
            raise serializers.ValidationError("This judgment is already concluded.")
        if value.kind != JudgmentKind.ORIGINAL:
            raise serializers.ValidationError("Only an original judgment opens a sentence plan.")
        # 含软删的行:OneToOne 的唯一约束不看 is_deleted。
        if CrossTenantJudgment._base_manager.filter(judgment=value).exists():
            raise serializers.ValidationError("This judgment already has a cross-tenant judgment.")
        return value


class CrossTenantJudgmentListSerializer(serializers.ModelSerializer):
    """Lightweight serializer for listing cross-tenant judgments."""
    initiating_tenant_code = serializers.CharField(source="initiating_tenant.code", read_only=True)
    # 同上:官员页「发起方」此前印的是 `initiating_tenant`(主键)。
    initiating_tenant_display_name = serializers.CharField(source="initiating_tenant.display_name", read_only=True)
    initiating_tenant_display_name_en = serializers.CharField(source="initiating_tenant.display_name_en", read_only=True)

    class Meta:
        model = CrossTenantJudgment
        fields = [
            "id",
            "title",
            "initiating_tenant",
            "initiating_tenant_code",
            "initiating_tenant_display_name",
            "initiating_tenant_display_name_en",
            "status",
            "concluded_at",
            "conclusion_type",
            # 开案时间(只读,模型的 `create_time`):总簿「跨界往来」给未了结的标「某日起」。
            "create_time",
        ]


class CrossTenantJudgmentParticipateSerializer(serializers.Serializer):
    """Serializer for participating in a cross-tenant judgment.

    The seat's tenant by numeric id **or** by code, exactly one. `/tenants/` shows a
    non-ADMIN caller only its own row, so the id of the tenant to be seated is not
    something a JUDGE can look up; the code is (the four civilizations' codes are
    public config, `TENANT_CIVILIZATION`). Added 2026-09-20 for the web seat form.
    """
    participant_tenant = serializers.IntegerField(required=False)
    participant_tenant_code = serializers.CharField(required=False, max_length=50)
    # Actor 的主键是 UUID。这里曾是 IntegerField,于是任何神祇都选不上(见视图)。
    # 必须是被邀文明里可担任席位的神祇(`CrossTenantJudgmentService.seatable_actors`)。
    participant_actor = serializers.UUIDField(required=False, allow_null=True)
    # The participant model's own choices (2026-12-27): a hand-written copy of the same three made the schema
    # publish a second, auto-named enum for them.
    role = serializers.ChoiceField(choices=ParticipantRole.choices, default=ParticipantRole.ADVISOR)
    # 这一方在受刑计划里排第几站(原属恒为 1,所以从 2 起)。只对挂了审判的联审有意义;
    # 规则在 `CrossTenantJudgmentService.add_participant`。
    node_order = serializers.IntegerField(required=False, allow_null=True, min_value=2)

    def validate(self, attrs):
        if ("participant_tenant" in attrs) == ("participant_tenant_code" in attrs):
            raise serializers.ValidationError(
                "Give exactly one of participant_tenant (id) or participant_tenant_code."
            )
        return attrs


class CrossTenantJudgmentSentenceSerializer(serializers.Serializer):
    """参与方填自己文明那一站的处置内容(docs/ARCHITECTURE-sentence-plan.md §2.1)。

    `is_eternal` / `memory_reset` 不收:服务端抄自 realm,与 `create_from_judgment` 同一抄法。
    """
    participant = serializers.UUIDField()
    realm_code = serializers.CharField(max_length=50)
    sentence_years = serializers.IntegerField(required=False, allow_null=True, min_value=1, max_value=MAX_TERM_YEARS)
    notes = serializers.CharField(required=False, allow_blank=True, default="", max_length=5000)


class CrossTenantJudgmentOrderSerializer(serializers.Serializer):
    """发起方重排各站:全部带节点席位的 id,按新顺序;服务端依次给 2、3……(`reorder_nodes`)。"""
    participants = serializers.ListField(child=serializers.UUIDField(), allow_empty=False)


class CrossTenantJudgmentConcludeSerializer(serializers.Serializer):
    """Serializer for concluding a cross-tenant judgment."""
    conclusion_type = serializers.ChoiceField(choices=["PASS", "FAIL"])
    # 网页弹层必填;接口上可省(存量调用方只送结论)。
    note = serializers.CharField(required=False, allow_blank=True, max_length=1000, trim_whitespace=True)


class CrossTenantJudgmentCancelSerializer(serializers.Serializer):
    """取消会审:理由必填。"""
    reason = serializers.CharField(max_length=1000, trim_whitespace=True)


class SeatableActorSerializer(serializers.Serializer):
    """`seatable-actors/` 的只读最小字段集:入席表单只需要认得出是谁;顾问席混着几种神祇,
    所以带上 `role`(ActorRole)。"""
    id = serializers.UUIDField(read_only=True)
    role = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    name_zh = serializers.CharField(read_only=True)
    name_en = serializers.CharField(read_only=True)
    name_egy = serializers.CharField(read_only=True)
