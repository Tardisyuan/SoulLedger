"""`/api/v1/officer-app/`:官员端 App 专用的几个接口。

决定本身不在这里 —— 审批节点走 `workflows/<id>/approve_node/`(带 `require_reason: true`),
缩短冷却走 `soul-accounts/cooldown-shortenings/<id>/approve|reject/`,调拨走
`dispatch/records/<id>/approve|reject/`。这里只给「轮到我的有哪些」「这一条还能不能处理」
「加签能选谁」和推送设备。
"""
from django.contrib.auth import get_user_model
from django.db import transaction
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, extend_schema
from rest_framework import status
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.permissions import BasePermission
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.authentication.signin_sessions import session_of
from apps.core.client_ip import get_client_ip
from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import problem
from apps.officer_app import push, todo
from apps.officer_app.serializers import (
    CosignAddSerializer,
    CosignerSerializer,
    CosignRefusalSerializer,
    OfficerPushTokenSerializer,
    OfficerPushUnregisterSerializer,
    OfficerStatsSerializer,
    SignerCandidateSerializer,
    TodoItemDetailSerializer,
    TodoSerializer,
)
from apps.perm.checker import check_permission
from apps.soul_accounts.authentication import OfficerJWTAuthentication
from apps.workflow import cosign

User = get_user_model()


class NotImpersonating(BasePermission):
    """代看令牌(只读 HTTP 用,见 apps/authentication/impersonation.py)不进官员 App。"""

    message = "代看令牌不能访问官员 App。"

    def has_permission(self, request, view):
        from apps.authentication.impersonation import is_impersonation

        return not is_impersonation(request.auth)


class OfficerAppBaseView(APIView):
    """只认官员令牌(灵魂令牌在认证层就被挡),并要求有租户。"""

    authentication_classes = [OfficerJWTAuthentication]
    permission_classes = [NotImpersonating, TenantPermission]


class TodoView(OfficerAppBaseView):
    @extend_schema(operation_id="officer_app_todo",
                   parameters=[OpenApiParameter("kind", str, enum=list(todo.KINDS), description="只要这一组(加载更多)"),
                               OpenApiParameter("offset", int, description="与 kind 同用:从第几条起,默认 0")],
                   responses=TodoSerializer)
    def get(self, request):
        """「待我处理」六组:审批节点 / 改派请求 / 缩短冷却申请 / 转生申请 / 待回书信 / 未分配的书信,每组计数 + 前 10 条。
        带 `kind`(与 `offset`)时只回那一组 `{count, items}`,从第 offset 条起的 10 条。"""
        kind = request.query_params.get("kind")
        if not kind:
            return Response(todo.build(request.user, request))
        if kind not in todo.KINDS:
            raise ValidationError({"kind": "unknown kind"})
        try:
            offset = max(0, int(request.query_params.get("offset", 0)))
        except ValueError:
            raise ValidationError({"offset": "not an integer"}) from None
        return Response(todo.build(request.user, request, kind=kind, offset=offset))


class StatsView(OfficerAppBaseView):
    @extend_schema(operation_id="officer_app_stats", responses=OfficerStatsSerializer)
    def get(self, request):
        """我的数:本月 / 累计结案、认领中、复核过的申诉(`apps/officer_app/stats.py`)。"""
        from apps.officer_app import stats

        return Response(stats.of(request.user))


class TodoItemView(OfficerAppBaseView):
    #: 读一条要的码名,与官员台同类接口一致(`soul_accounts/views.py` 的转生 / 冷却、`dispatch/views.py` 的调拨)。
    #: RBAC 严查 2026-10-29 M2:此前只有 TenantPermission,VIEWER / JUDGE 能读调拨理由、冷却陈述、审批历史。
    READ_CODENAME = {
        "approval": "workflow.read", "rebirth": "workflow.read",
        "cooldown": "workflow.read", "reassignment": "dispatch.read",
    }

    @extend_schema(operation_id="officer_app_todo_item",
                   responses={200: TodoItemDetailSerializer, 403: None, 404: None})
    def get(self, request, kind, item_id):
        """一条的详情:`actionable` 说我现在还能不能处理;已被处理时 `handled_by` 说是谁。"""
        codename = self.READ_CODENAME.get(kind)
        if codename is None:
            raise NotFound()
        if not check_permission(request.user, codename):
            raise PermissionDenied()
        data = todo.detail(request.user, kind, item_id, request)
        if data is None:
            raise NotFound()
        return Response(data)


class SignerCandidatesView(OfficerAppBaseView):
    """加签候选人。**只限本殿**(2026-10-09 用户决定:跨殿加签留给官员台)。"""

    permission_classes = [*OfficerAppBaseView.permission_classes, CodenamePermission]

    def get_required_permissions(self):
        return ["workflow.approve"]

    @extend_schema(operation_id="officer_app_signer_candidates",
                   parameters=[OpenApiParameter("q", str, description="用户名或显示名包含"),
                               OpenApiParameter("kind", str, description="给哪一条待办加签(approval / rebirth),与 id 同给"),
                               OpenApiParameter("id", str, description="待办的 id:已在加签名单、或本来就能批这一站的人不列")],
                   responses=SignerCandidateSerializer(many=True))
    def get(self, request):
        tenant_id = request.user.tenant_id
        if tenant_id is None:
            return Response([])
        rows = (User.objects.filter(tenant_id=tenant_id, is_active=True).exclude(role="SOUL")
                .exclude(pk=request.user.pk).order_by("display_name", "username"))
        q = (request.query_params.get("q") or "").strip()
        if q:
            from django.db.models import Q

            rows = rows.filter(Q(username__icontains=q) | Q(display_name__icontains=q))
        # Only people `cosign.add` would accept (hold workflow.approve): a role without it -- 书吏 and
        # the like, a custom role -- is not offered a row that can only end in `not_eligible`.
        people = [u for u in rows if check_permission(u, "workflow.approve")]
        kind, item_id = request.query_params.get("kind"), request.query_params.get("id")
        if kind and item_id:
            workflow = todo.workflow_for(todo.scope_of(request.user, request), kind, item_id)
            if workflow is None:
                raise NotFound()
            if (node := workflow.current_node) is not None:
                people = [u for u in people if not cosign.already_signs(node, u)]
        people = people[:50]
        return Response([{"id": u.pk, "name": u.display_name or u.username, "username": u.username,
                          "role": u.role} for u in people])


class CosignView(OfficerAppBaseView):
    """加签:当前节点的指定审批人,把本殿一位同僚加为联署人(`apps/workflow/cosign.py` 写明规则)。

    403 `not_allowed`:这一条现在不能加签(不是你的节点、节点已被处理、会签节点…)——App 据此置灰;
    400 `not_eligible`:这个人不能被加(不在本殿 / 无审批权 / 已停用…);400 `duplicate`:已是联署人,
    或本来就能单独决定这个节点。留痕:一条审计;被加的人收到通知与官员端推送。
    """

    permission_classes = [*OfficerAppBaseView.permission_classes, CodenamePermission]

    def get_required_permissions(self):
        return ["workflow.approve"]

    @extend_schema(operation_id="officer_app_cosign_add", request=CosignAddSerializer,
                   responses={201: CosignerSerializer, 400: CosignRefusalSerializer,
                              403: CosignRefusalSerializer, 404: None})
    def post(self, request, kind, item_id):
        from apps.audit.models import AuditAction
        from apps.audit.signals import write_audit_row
        from apps.events.services import EventService
        from apps.workflow.models import ApprovalNode

        body = CosignAddSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        scope = todo.scope_of(request.user, request)
        workflow = todo.workflow_for(scope, kind, item_id)
        if workflow is None or workflow.current_node_id is None:
            raise NotFound()
        candidate = User.objects.filter(pk=body.validated_data["user_id"]).first()
        try:
            with transaction.atomic():
                node = ApprovalNode.objects.select_for_update().get(pk=workflow.current_node_id)
                if candidate is None:
                    raise cosign.CosignRefusedError(cosign.NOT_ELIGIBLE, "unknown user")
                entry = cosign.add(node, request.user, candidate)
                node.save(update_fields=["cosigners_json"])
                write_audit_row(
                    tenant=workflow.tenant, user=request.user, action=AuditAction.EXECUTE,
                    resource="workflow.cosign", resource_id=str(workflow.id),
                    description=f"加签:{node.node_name} — {entry['user_name']}"[:500],
                    changes={"node": str(node.id), "node_name": node.node_name, "cosigner_id": candidate.pk,
                             "cosigner": entry["user_name"]},
                    ip_address=get_client_ip(request),
                    user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
                )
        except cosign.CosignRefusedError as refused:
            denied = refused.code == cosign.NOT_ALLOWED
            return problem(status.HTTP_403_FORBIDDEN if denied else status.HTTP_400_BAD_REQUEST, refused.code,
                           refused.detail)
        EventService.notify_workflow_assigned(candidate, workflow)
        push.notify_users([candidate], target={"kind": kind, "id": str(item_id)})
        return Response({k: entry[k] for k in ("user_id", "user_name", "added_at", "signed_at")},
                        status=status.HTTP_201_CREATED)


class CosignRemoveView(OfficerAppBaseView):
    """撤销加签(流程走查 2026-11-12 F-JUDG-05):把一位还没签的联署人从当前节点撤下。指定审批人或本殿 ADMIN 可撤;
    已签的不撤。联署人停用、调走、失权或加错人时，节点不再被一份永远等不来的签名卡住。

    403 `not_allowed`:不是你的节点 / 节点已被处理;404 `not_found`:这一节点上没有这位未签的联署人。留痕:一条审计。
    """

    permission_classes = [*OfficerAppBaseView.permission_classes, CodenamePermission]

    def get_required_permissions(self):
        return ["workflow.approve"]

    @extend_schema(operation_id="officer_app_cosign_remove", request=None,
                   responses={204: None, 403: CosignRefusalSerializer, 404: CosignRefusalSerializer})
    def delete(self, request, kind, item_id, user_id):
        from apps.audit.models import AuditAction
        from apps.audit.signals import write_audit_row
        from apps.workflow.models import ApprovalNode

        scope = todo.scope_of(request.user, request)
        workflow = todo.workflow_for(scope, kind, item_id)
        if workflow is None or workflow.current_node_id is None:
            raise NotFound()
        try:
            with transaction.atomic():
                node = ApprovalNode.objects.select_for_update().get(pk=workflow.current_node_id)
                entry = cosign.remove(node, request.user, user_id)
                node.save(update_fields=["cosigners_json"])
                write_audit_row(
                    tenant=workflow.tenant, user=request.user, action=AuditAction.EXECUTE,
                    resource="workflow.cosign_remove", resource_id=str(workflow.id),
                    description=f"撤销加签:{node.node_name} — {entry.get('user_name', '')}"[:500],
                    changes={"node": str(node.id), "node_name": node.node_name, "cosigner_id": entry.get("user_id"),
                             "cosigner": entry.get("user_name", "")},
                    ip_address=get_client_ip(request),
                    user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
                )
        except cosign.CosignRefusedError as refused:
            code = status.HTTP_404_NOT_FOUND if refused.code == cosign.NOT_FOUND else status.HTTP_403_FORBIDDEN
            return problem(code, refused.code, refused.detail)
        return Response(status=status.HTTP_204_NO_CONTENT)


class PushTokenView(OfficerAppBaseView):
    @extend_schema(operation_id="officer_app_push_register", request=OfficerPushTokenSerializer,
                   responses={200: None, 201: None, 400: OpenApiResponse(description="token 格式不对")})
    def post(self, request):
        body = OfficerPushTokenSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        _, created = push.register_device(request.user, session=session_of(request.auth), **body.validated_data)
        return Response(status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)


class PushTokenUnregisterView(OfficerAppBaseView):
    @extend_schema(operation_id="officer_app_push_unregister", request=OfficerPushUnregisterSerializer,
                   responses={204: None})
    def post(self, request):
        """204 与 token 是否存在、属于谁无关。"""
        body = OfficerPushUnregisterSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        push.unregister_device(request.user, body.validated_data["token"])
        return Response(status=status.HTTP_204_NO_CONTENT)
