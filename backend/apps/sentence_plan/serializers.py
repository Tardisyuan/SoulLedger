"""计划本身只读;写经服务层(结案、处置执行、请求、撤销)。下面四个输入序列化器只校验形状,
内容(N2、只能删 PENDING、Q5……)由 `apps/sentence_plan/requests.py` 校验 —— 同一条规则还有
AMENDMENT 审判结案那条路径要守,写在序列化器里就只守住一边。"""
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.core.field_permissions import SoulFieldRulesMixin
from apps.core.shard_reads import with_fanout
from apps.core.tenant import request_tenant
from apps.core.viewer import sees, viewer_tenant_id
from apps.disposition.models import Disposition
from apps.sentence_plan.models import (
    SentenceNode,
    SentenceNodeStatus,
    SentencePlan,
    SentencePlanRequest,
    SentenceRequestKind,
    SentenceRequestStatus,
)
from apps.sentence_plan.requests import awaited_judge, can_decide
from apps.sentence_plan.services import last_refusal
from apps.sentence_plan.soul_view import origin_greek_account


class SentencePlanRequestCreateSerializer(serializers.Serializer):
    kind = serializers.ChoiceField(choices=SentenceRequestKind.choices)
    #: {"add": [{"realm_code", "sentence_years", "reason"}], "remove": ["<node id>"]};REOPEN 不带。
    changes = serializers.DictField(required=False, allow_empty=True)
    reason = serializers.CharField(required=False, allow_blank=True, default="")


class SentencePlanRequestDecideSerializer(serializers.Serializer):
    decision = serializers.ChoiceField(choices=["ACCEPT", "REJECT"])
    reason = serializers.CharField(required=False, allow_blank=True, default="")


class SentencePlanCancelSerializer(serializers.Serializer):
    reason = serializers.CharField(allow_blank=False)


class SentenceLastRefusalSerializer(serializers.Serializer):
    """调拨上一次为什么没成(`services.last_refusal`)。"""

    #: NOT_STARTED:系统没能发起调拨(例如还有一条手动调拨在途、执行地闭殿),没有调拨记录,`reason` 为空。
    status = serializers.ChoiceField(choices=["REJECTED", "CANCELLED", "NOT_STARTED"])
    reason = serializers.CharField(allow_null=True)
    at = serializers.DateTimeField()
    #: 这一站已经重新发起过几次(`SENTENCE_NODE_REDISPATCHED` 事件数,不是模型字段)。
    redispatched = serializers.IntegerField()


class SentenceNodeSerializer(serializers.ModelSerializer):
    #: 非空 = 这一站的调拨被拒或取消过、现在退回了 PENDING,官员可以重新发起(不含灵魂端:soul_view 是白名单)。
    last_refusal = serializers.SerializerMethodField()
    #: 站到了(ACTIVE)而处置还没执行:页面写「待执行」,不写「受刑中」。
    awaiting_execution = serializers.SerializerMethodField()

    def get_awaiting_execution(self, obj) -> bool:
        return obj.status == SentenceNodeStatus.ACTIVE and obj.disposition_id in self._unexecuted()

    def _unexecuted(self):
        """这一次响应里各站的未执行处置,一次查完。外地站的处置在另一个主库,所以每个库都问(`with_fanout`)。"""
        if "unexecuted_dispositions" not in self.context:
            shown = self.root.instance
            plans = shown if isinstance(shown, (list, tuple)) else [shown]
            ids = {n.disposition_id for p in plans for n in p.nodes.all()
                   if n.status == SentenceNodeStatus.ACTIVE and n.disposition_id}
            self.context["unexecuted_dispositions"] = set(with_fanout(
                Disposition.objects.filter(pk__in=ids, is_executed=False)).values_list("pk", flat=True)) if ids else set()
        return self.context["unexecuted_dispositions"]

    @extend_schema_field(SentenceLastRefusalSerializer(allow_null=True))
    def get_last_refusal(self, obj):
        return last_refusal(obj)

    class Meta:
        model = SentenceNode
        fields = [
            "id", "order", "tenant_code", "is_home", "status",
            "realm_code", "sentence_years", "is_eternal", "memory_reset",
            "disposition_id", "dispatch_record_id", "added_by_judgment_id",
            "added_by_request_id", "removed_by_request_id",
            "reason", "activated_at", "completed_at", "last_refusal", "awaiting_execution",
        ]
        read_only_fields = fields


class SentencePlanRequestSerializer(serializers.ModelSerializer):
    # 不给 `decided_by`:审批人不公开,只显示角色(设计稿 Q10;与转生申请同一规则)。`awaiting` 也只说角色。
    #: 当前用户此刻能不能决定它(`requests.can_decide`);页面按它给按钮,不自己拼条件。
    can_decide = serializers.SerializerMethodField()
    #: 等谁决定:原审判官,或(他不在职、不再有审判权、没有记录、就是提出的人时)原属殿的管理员。已决定 / 撤回的为 null。
    awaiting = serializers.SerializerMethodField()

    def get_can_decide(self, obj) -> bool:
        user = getattr(self.context.get("request"), "user", None)
        return bool(user and user.is_authenticated) and can_decide(user, obj)

    @extend_schema_field(serializers.ChoiceField(choices=["ORIGINAL_JUDGE", "HALL_ADMIN"], allow_null=True))
    def get_awaiting(self, obj):
        if obj.status != SentenceRequestStatus.PENDING:
            return None
        return "ORIGINAL_JUDGE" if awaited_judge(obj.plan, obj) is not None else "HALL_ADMIN"

    class Meta:
        model = SentencePlanRequest
        fields = [
            "id", "from_tenant_code", "kind", "status", "changes",
            "requested_by_judgment_id", "reason", "decision_reason", "decided_at", "create_time",
            "can_decide", "awaiting",
        ]
        read_only_fields = fields


class SentencePlanSerializer(SoulFieldRulesMixin, serializers.ModelSerializer):
    soul_field_keys = {"soul_name": "name"}  # the Soul field rules (SoulFieldRulesMixin, P-11)
    soul_name =serializers.CharField(source="soul.name", read_only=True)
    tenant_code = serializers.CharField(source="tenant.code", read_only=True, allow_null=True)
    nodes = SentenceNodeSerializer(many=True, read_only=True)
    requests = SentencePlanRequestSerializer(many=True, read_only=True)
    #: 希腊的案子按哪篇文书判的(GORGIAS / REPUBLIC,原审判的 `greek_account`);别的文明为空串。界面据此选词。
    greek_account = serializers.SerializerMethodField()

    @extend_schema_field(serializers.CharField(allow_blank=True))
    def get_greek_account(self, plan) -> str:
        return origin_greek_account(plan)

    class Meta:
        model = SentencePlan
        fields = [
            "id", "soul", "soul_name", "tenant", "tenant_code", "cycle", "status",
            "origin_judgment_id", "cross_judgment_id", "completed_at", "cancel_reason",
            "nodes", "requests", "greek_account", "create_time", "update_time",
        ]
        read_only_fields = fields

    def to_representation(self, plan):
        """跨殿读只给自己那一站 + 对方殿名(决定 24):节点方读计划时,别殿那一站的理由、别殿提的请求的
        理由与答复都不给;站的殿名、年数、状态照给(路线本身是它要知道的)。原属殿与全局 ADMIN 看全部。"""
        data = super().to_representation(plan)
        request = self.context.get("request")
        viewer = viewer_tenant_id(request)
        if sees(viewer, plan.tenant_id):
            return data
        code = getattr(request_tenant(request), "code", None)
        for node in data["nodes"]:
            if node["tenant_code"] != code:
                node["reason"] = ""
                if node["last_refusal"]:
                    node["last_refusal"] = {**node["last_refusal"], "reason": None}
        for req in data["requests"]:
            if req["from_tenant_code"] != code:
                req.update(reason="", decision_reason="")
        return data
