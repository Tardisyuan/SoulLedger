"""角色数据范围的接口(数据范围设计 B4,数据范围设计稿(不在仓库里)「接口(B4)」)。

GET     /perm/data-scope/resources/     可单独设置范围的业务 [{key, label}](label 按 Accept-Language,zh 中文、其余英文)
GET|PUT /perm/roles/<id>/data-scope/    {default:{scope,orgs}, default_configured, overrides:[{resource,scope,orgs}]}

读:持 system.settings(与权限页同一个码)。写:无殿且持 system.settings(`CanWriteGlobalSettings`)——
角色是各殿共用的。PUT 整份替换;ADMIN 角色拒改(它跳过范围,配了也不生效);DEFINE 机构不能空,机构可跨殿挑。
「从没配过」不存行;「配成全部」2026-11-12 起存一行 ALL(兼任时它让结果变成全部,没配的不贡献,
`data_scope.org_ids`,审计 P-12)。GET 的 `default` 两者都显示 ALL,`default_configured` 区分有没有那一行;
PUT 的 `default` 缺省或 null =「没配」,不存默认行(此前角色页总带着 default,改一项覆盖再保存就凭空多一行 ALL)。
覆盖不需要同样的标记:`overrides` 里列出的就是存了行的,没列出的就是跟随默认。
此前写入的「默认 ALL」没有存行,与「从没配」无从区分,所以**不做数据迁移补行**:那些角色按「没配」算,
管理员在角色页再保存一次「全部」就有了那一行。
"""
from django.db import transaction
from drf_spectacular.utils import extend_schema
from rest_framework import serializers, status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from apps.core.client_ip import get_client_ip
from apps.core.locale import locale_from_request
from apps.core.problems import ProblemSerializer, problem
from apps.events.realtime import push_permission_refresh
from apps.perm import data_scope
from apps.perm.matrix import ADMIN_ROLE_NAMES

from .models import Role, RoleDataScope
from .views import CanWriteGlobalSettings, HasSystemSettings

#: 注册表里每项业务的显示名 (zh, en)。`test_every_registered_resource_has_a_label` 守着不漏。
LABELS = {
    "soul": ("灵魂", "Souls"),
    "judgment": ("审判", "Judgments"),
    "disposition": ("处置", "Dispositions"),
    "reincarnation": ("轮回", "Reincarnations"),
    "soul_event": ("灵魂事件", "Soul events"),
    "capture": ("勾魂令", "Capture warrants"),
    "appeal": ("上诉", "Appeals"),
    "workflow": ("审批流程", "Approval workflows"),
    "user": ("用户", "Users"),
    "org": ("机构", "Organizations"),
}


def resource_keys():
    """注册表里的业务,按注册顺序去重。"""
    return list(dict.fromkeys(e.resource for e in data_scope.REGISTRY.values()))


#: 每项可单独设范围的业务;`settings.SPECTACULAR_SETTINGS` 把它钉成 `ResourceEnum`(资源列表的 `key` 与覆盖的 `resource` 同一组)。
RESOURCE_KEYS = resource_keys()

SCOPES = [c for c, _ in RoleDataScope.SCOPE_CHOICES]


class DataScopeResourceSerializer(serializers.Serializer):
    key = serializers.ChoiceField(choices=RESOURCE_KEYS)
    label = serializers.CharField()


class DataScopeRuleSerializer(serializers.Serializer):
    scope = serializers.ChoiceField(choices=RoleDataScope.SCOPE_CHOICES)
    orgs = serializers.ListField(child=serializers.IntegerField(), required=False, default=list, max_length=500)

    def validate(self, attrs):
        if attrs["scope"] != data_scope.DEFINE:
            attrs["orgs"] = []  # 只有 DEFINE 用得上机构
        elif not attrs["orgs"]:
            raise serializers.ValidationError(
                {"orgs": ["DEFINE needs at least one organization."]}, code="define_without_orgs")
        attrs["orgs"] = sorted(set(attrs["orgs"]))
        return attrs


class DataScopeOverrideSerializer(DataScopeRuleSerializer):
    resource = serializers.ChoiceField(choices=RESOURCE_KEYS)


class RoleDataScopeConfigSerializer(serializers.Serializer):
    #: 缺省或 null =「默认没配」:不存默认行,兼任时这个角色不放宽(`data_scope.org_ids`)。显式「全部」要发 {scope: ALL}。
    default = DataScopeRuleSerializer(required=False, allow_null=True)
    overrides = DataScopeOverrideSerializer(many=True, required=False, default=list)

    def validate(self, attrs):
        from apps.org.models import Organization

        keys = [o["resource"] for o in attrs["overrides"]]
        if len(keys) != len(set(keys)):
            raise serializers.ValidationError({"overrides": ["Each resource at most once."]}, code="duplicate_resource")
        attrs["default"] = attrs.get("default")
        rules = [r for r in (attrs["default"], *attrs["overrides"]) if r]
        wanted = {pk for rule in rules for pk in rule["orgs"]}
        missing = wanted - set(Organization.objects.filter(pk__in=wanted).values_list("pk", flat=True))
        if missing:
            raise serializers.ValidationError(
                {"orgs": [f"No such organization: {sorted(missing)}"]}, code="unknown_org")
        return attrs


class RoleDataScopeConfigResponseSerializer(serializers.Serializer):
    default = DataScopeRuleSerializer(help_text="没配时显示 ALL;看 default_configured 区分。")
    default_configured = serializers.BooleanField(help_text="有没有默认范围那一行。false = 没配,兼任时不放宽。")
    overrides = DataScopeOverrideSerializer(many=True, help_text="列出的都是存了行的;没列出的业务跟随默认。")


def role_config(role):
    """角色当前的配置。`default_configured` 让「没配」与「显式全部」不同形,审计的前后比较靠它看见那一行的增减。"""
    default = {"scope": data_scope.ALL, "orgs": []}
    configured = False
    overrides = []
    rows = list(RoleDataScope.objects.filter(role=role).order_by("resource"))
    orgs = data_scope.org_ids_of(rows)
    for row in rows:
        rule = {"scope": row.scope, "orgs": orgs[row.pk]}
        if row.resource:
            overrides.append({"resource": row.resource, **rule})
        else:
            default, configured = rule, True
    return {"default": default, "default_configured": configured, "overrides": overrides}


def replace_role_config(role, config):
    """整份替换。给了默认范围就存一行,ALL 也存(显式「全部」≠ 没配,P-12,2026-11-12);
    `default` 为 None(请求里缺省或 null)= 没配,不存。调用方负责事务。"""
    RoleDataScope.objects.filter(role=role).delete()
    default = config.get("default")
    rules = ([("", default)] if default else []) + [(o["resource"], o) for o in config["overrides"]]
    for resource, rule in rules:
        row = RoleDataScope.objects.create(role=role, resource=resource, scope=rule["scope"])
        if rule["orgs"]:
            row.orgs.set(rule["orgs"])


def copy_role_rows(source, role):
    """复制角色:逐行照抄。不经 `role_config` → `replace_role_config`,那样会把源角色的「没配」写成一行 ALL。"""
    rows = list(RoleDataScope.objects.filter(role=source))
    orgs = data_scope.org_ids_of(rows)
    for row in rows:
        copy = RoleDataScope.objects.create(role=role, resource=row.resource, scope=row.scope)
        if orgs[row.pk]:
            copy.orgs.set(orgs[row.pk])


@extend_schema(request=None, responses={200: DataScopeResourceSerializer(many=True)})
@api_view(["GET"])
@permission_classes([IsAuthenticated, HasSystemSettings])
def data_scope_resources(request):
    zh = locale_from_request(request).lower().startswith("zh")
    return Response([{"key": k, "label": LABELS[k][0 if zh else 1]} for k in resource_keys()])


@extend_schema(methods=["GET"], request=None,
               responses={200: RoleDataScopeConfigResponseSerializer, 404: ProblemSerializer})
@extend_schema(
    methods=["PUT"], request=RoleDataScopeConfigSerializer,
    responses={200: RoleDataScopeConfigResponseSerializer, 400: ProblemSerializer, 404: ProblemSerializer},
)
@api_view(["GET", "PUT"])
@permission_classes([IsAuthenticated, HasSystemSettings])
def role_data_scope(request, pk):
    if request.method == "PUT" and not CanWriteGlobalSettings().has_permission(request, None):
        return problem(status.HTTP_403_FORBIDDEN, None, "Only a hall-less administrator may change data scopes.")
    role = Role.objects.filter(pk=pk).first()
    if role is None:
        return problem(status.HTTP_404_NOT_FOUND, None, "Role not found")
    if request.method == "GET":
        return Response(role_config(role))

    if role.name in ADMIN_ROLE_NAMES:
        return problem(status.HTTP_400_BAD_REQUEST, "admin_role",
                       "ADMIN always sees everything; its data scope is fixed.")
    serializer = RoleDataScopeConfigSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    from apps.audit.models import AuditAction
    from apps.audit.signals import write_audit_row

    with transaction.atomic():
        before = role_config(role)
        replace_role_config(role, serializer.validated_data)
        after = role_config(role)
        # `default_configured` 在比较里:只多 / 少一行默认 ALL 的保存(没配 ↔ 全部)显示一样,权限不一样,也要记。
        if after != before:
            write_audit_row(
                tenant=getattr(request, "tenant", None),
                user=request.user,
                action=AuditAction.PERMISSION_CHANGE,
                resource="role",
                resource_id=str(role.pk),
                changes={"data_scope": {"old": before, "new": after}},
                description=f"Data scope of role {role.name} changed"[:500],
                ip_address=get_client_ip(request),
                user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
            )
    # 范围的求解只缓存在请求上(data_scope.request_cache),没有跨请求的缓存要失效;服务器端下一个请求即生效。
    # 已开的实时连接按新范围重算(各连接自己判断;B5 的 consumer 在刷新时重取范围)。
    push_permission_refresh()
    return Response(after)
