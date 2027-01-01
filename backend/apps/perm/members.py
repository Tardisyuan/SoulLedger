"""角色侧管理成员(用户 2026-10-29 决定第 6 条,对照 Snowy 的 ownUser / grantUser)。

GET  /perm/roles/<id>/members/  持这个角色的人(主角色与兼任都算),分页、搜索。
POST /perm/roles/<id>/members/  一批人授为主角色或兼任,或移除兼任。

规则不在这里另写一份:每个人都过 `assign_roles` 那一套(`role_assignment_refusal`:角色存在、ADMIN 不兼任、
不授高于自己的、绑殿 ADMIN 不任命 ADMIN;换了角色就办不下去的在途的事要先到用户页移交、最后一名在任殿管理员不能降级
(同一批里的几位管理员不能互相顶替),这两样整批 409)。被改的人收到通知。批里有另一位 ADMIN 时,先过 `_admin_target_refusal`(只许无殿 ADMIN 且带
自己的两步验证码,与 `assign_roles` 同一条;审计 2026-11-11 P-01),被拒整批不动。人从 `scope_to_tenant` 后的用户里找,所以绑殿 ADMIN 只碰得到本殿,
别殿的 id 与不存在的一样答 `not_found`。任何一人被拒,整批不动 —— 拒绝清单逐人列出。
审计:每个被改的人一条通用 UPDATE 行(User 的 post_save 信号,事务提交时写,带 role / extra_roles 的前后值),
与 assign_roles 相同;没有变化的人不 save,也就不写行。
"""
from django.db import transaction
from django.db.models import Q
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers, status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from apps.authentication.account_notices import tell_roles
from apps.authentication.serializers import OpenWorkSerializer, UserManagementSerializer
from apps.authentication.user_admin import (
    _admin_target_refusal,
    _is_last_hall_admin,
    _work_lost_by_role,
    role_assignment_refusal,
)
from apps.core.pagination import TotalOrderPagination
from apps.core.permissions import IsAdminPermission
from apps.core.problems import ProblemSerializer, problem
from apps.core.tenant import ADMIN_ROLES
from apps.events.realtime import push_permission_refresh

from .models import Role

MAX_BATCH = 200


class RoleMembersChangeSerializer(serializers.Serializer):
    # `mfa_method` / `mfa_code` ride in the body undeclared, read by `_admin_target_refusal` when the batch
    # names another ADMIN (P-01). Not declared here so the committed OpenAPI document does not change.

    action = serializers.ChoiceField(choices=["add", "remove"])
    #: primary = 主角色(替换原主角色);extra = 兼任。主角色不能直接移除 —— 先给他授别的主角色。
    kind = serializers.ChoiceField(choices=["primary", "extra"])
    user_ids = serializers.ListField(child=serializers.IntegerField(), min_length=1, max_length=MAX_BATCH)


class RoleMemberRefusalSerializer(serializers.Serializer):
    user_id = serializers.IntegerField()
    username = serializers.CharField(allow_blank=True)
    code = serializers.CharField()
    detail = serializers.CharField()
    #: 只随 `officer_has_open_work`:新角色办不了的在途件数。
    open_work = OpenWorkSerializer(required=False)


class RoleMembersChangeResultSerializer(serializers.Serializer):
    changed = serializers.IntegerField()
    unchanged = serializers.IntegerField()


class RoleMembersRefusedSerializer(ProblemSerializer):
    refusals = RoleMemberRefusalSerializer(many=True)


class RoleMembersPageSerializer(serializers.Serializer):
    count = serializers.IntegerField()
    next = serializers.URLField(allow_null=True)
    previous = serializers.URLField(allow_null=True)
    results = UserManagementSerializer(many=True)


class _Page(TotalOrderPagination):
    page_size_query_param = "page_size"
    max_page_size = 100


def _users(request):
    from apps.authentication.models import User
    from apps.core.tenant import scope_to_tenant

    # The organization is a SHARD row: prefetched where it is, not joined on control, whose copy of a write-cut
    # civilization's organizations is a mirror stage 5 deletes (PREP-stage5 M8).
    qs = User.objects.select_related("tenant", "mfa").prefetch_related("organization").exclude(role="SOUL")
    return scope_to_tenant(qs, request)


def _holders(request, name):
    # JSON `contains` is not on SQLite; the text match narrows it, the exact check below decides.
    # ponytail: filtered in Python before paging — fine for hundreds of holders, push into SQL past that.
    qs = _users(request).filter(Q(role=name) | Q(extra_roles__icontains=f'"{name}"'))
    search = request.query_params.get("search", "").strip()
    if search:
        qs = qs.filter(
            Q(username__icontains=search) | Q(email__icontains=search)
            | Q(display_name__icontains=search) | Q(first_name__icontains=search) | Q(last_name__icontains=search)
        )
    rows = [u for u in qs.order_by("username") if u.role == name or name in (u.extra_roles or [])]
    return sorted(rows, key=lambda u: u.role != name)  # main-role holders first, stable by username


def _change(user, name, action, kind):
    """(new_role, extras) the request asks for, or a refusal code."""
    extras = list(user.extra_roles or [])
    if action == "add" and kind == "primary":
        return name, extras, None
    if action == "add":
        return user.role, extras + [name], None
    if kind == "primary":
        return None, None, "primary_needs_replacement"
    return user.role, [r for r in extras if r != name], None


@extend_schema(
    methods=["GET"],
    parameters=[
        OpenApiParameter("search", str, description="username / email / name, contains"),
        OpenApiParameter("page", int),
        OpenApiParameter("page_size", int),
    ],
    responses={200: RoleMembersPageSerializer, 404: ProblemSerializer},
)
@extend_schema(
    methods=["POST"],
    request=RoleMembersChangeSerializer,
    responses={
        200: RoleMembersChangeResultSerializer,
        400: RoleMembersRefusedSerializer,
        403: RoleMembersRefusedSerializer,
        404: ProblemSerializer,
        409: RoleMembersRefusedSerializer,
    },
)
@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated, IsAdminPermission])
def role_members(request, pk):
    role = Role.objects.filter(pk=pk).first()
    if role is None:
        return problem(status.HTTP_404_NOT_FOUND, None, "Role not found")
    name = role.name

    if request.method == "GET":
        paginator = _Page()
        page = paginator.paginate_queryset(_holders(request, name), request)
        return paginator.get_paginated_response(UserManagementSerializer(page, many=True).data)

    body = RoleMembersChangeSerializer(data=request.data)
    body.is_valid(raise_exception=True)
    action, kind = body.validated_data["action"], body.validated_data["kind"]
    ids = list(dict.fromkeys(body.validated_data["user_ids"]))

    # Another ADMIN in the batch: the rule every other way of changing an ADMIN applies (P-01). Checked once,
    # outside the transaction, so one code covers the batch and a wrong code's counter is not rolled back.
    admin_target = _users(request).filter(pk__in=ids, role__in=ADMIN_ROLES).exclude(pk=request.user.pk).first()
    if admin_target is not None:
        refused = _admin_target_refusal(request, admin_target)
        if refused:
            return refused

    with transaction.atomic():
        found = {u.pk: u for u in _users(request).select_for_update(of=("self",)).filter(pk__in=ids)}
        refusals, plans, http = [], [], status.HTTP_400_BAD_REQUEST
        for uid in ids:
            user = found.get(uid)
            if user is None:
                refusals.append({"user_id": uid, "username": "", "code": "not_found", "detail": "No such user here"})
                continue
            new_role, extras, code = _change(user, name, action, kind)
            if code:
                refusals.append({"user_id": uid, "username": user.username, "code": code,
                                 "detail": "Give this user another main role instead"})
                continue
            extras, refusal = role_assignment_refusal(request.user, user, new_role, extras)
            if refusal:
                if refusal[1] == status.HTTP_403_FORBIDDEN:
                    http = status.HTTP_403_FORBIDDEN
                refusals.append({"user_id": uid, "username": user.username,
                                 "code": "forbidden" if refusal[1] == status.HTTP_403_FORBIDDEN else "invalid",
                                 "detail": refusal[0]})
                continue
            lost = _work_lost_by_role(user, new_role, extras)
            if lost or (new_role != "ADMIN" and _is_last_hall_admin(user, leaving=ids)):
                http = status.HTTP_409_CONFLICT
                refusals.append({"user_id": uid, "username": user.username,
                                 "code": "officer_has_open_work" if lost else "last_hall_admin",
                                 "detail": "Hand over the open work on the users page first" if lost
                                 else "The hall would have no administrator in service",
                                 **({"open_work": lost} if lost else {})})
                continue
            plans.append((user, new_role, extras))
        if refusals:
            return problem(http, "refused", refusals=refusals)
        changed = 0
        for user, new_role, extras in plans:
            if user.role == new_role and list(user.extra_roles or []) == extras:
                continue
            user.role, user.extra_roles = new_role, extras
            user.save(update_fields=["role", "extra_roles"])  # audit: the generic UPDATE row, on commit
            # Their open sockets re-resolve after commit (decision 10); the HTTP checks change at once.
            push_permission_refresh(user.pk)
            tell_roles(user, actor=request.user)
            changed += 1
    return Response({"changed": changed, "unchanged": len(plans) - changed})
