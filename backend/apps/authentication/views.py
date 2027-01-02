"""
Auth views: register, login, logout, profile.
"""
import logging
import math
import secrets
import threading
import time

from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import transaction
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, PolymorphicProxySerializer, extend_schema
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import (
    action,
    api_view,
    authentication_classes,
    permission_classes,
    throttle_classes,
)
from rest_framework.exceptions import AuthenticationFailed, ErrorDetail
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.fields import empty
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework_simplejwt.exceptions import TokenError
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework_simplejwt.views import TokenObtainPairView, TokenRefreshView

User = get_user_model()
logger = logging.getLogger(__name__)

from apps.audit.models import AuditAction
from apps.audit.signals import create_batch_audit_log
from apps.authentication.models import UserRole, is_assignable_role
from apps.authentication.throttles import RefreshThrottle
from apps.core.cache import claim_try
from apps.core.cache import count_in_window as _count
from apps.core.csv_safe import csv_safe
from apps.core.exports import record_export
from apps.core.permissions import CodenamePermission, IsAdminPermission, IsGlobalAdminPermission, TenantPermission
from apps.core.problems import Problem, ProblemSerializer, problem
from apps.core.reason import read_reason
from apps.core.schema import DetailResponseSerializer
from apps.core.tenant import (
    ADMIN_ROLES,
    is_admin,
    is_civilization_admin,
    is_hall_less_admin,
    is_tenant_exempt,
    reaches_hall,
    scope_to_tenant,
    user_civilization_halls,
)
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin
from apps.events.realtime import push_permission_refresh
from apps.judgment import handover
from apps.notifications import categories as notification_categories
from apps.perm.filters import DataScopeFilter
from apps.scheduler.jobs import enqueue

from . import account_notices, login_budget, mfa, officer_invite, refresh_cookie, signin_sessions
from .login_budget import LOGIN_WINDOW_SECONDS
from .login_identity import failed_login_subject, username_taken
from .models import LoginLog, MfaRememberedDevice
from .officer_reset import _audit, mask_email
from .passwords import (
    RoleMinimumLengthValidator,
    end_push_registrations,
    end_sessions,
    reason_errors,
    set_officer_password,
    weak_password_reasons,
)
from .serializers import (
    AssignRolesSerializer,
    ChangePasswordRefusalSerializer,
    ChangePasswordResponseSerializer,
    ChangePasswordSerializer,
    CustomTokenObtainPairSerializer,
    HallChoiceResponseSerializer,
    LoginFailedResponseSerializer,
    LoginLockedResponseSerializer,
    LoginLogSerializer,
    LoginResponseSerializer,
    LogoutRequestSerializer,
    MfaRequiredResponseSerializer,
    MigrateCivilizationSerializer,
    MigrateOpenWorkSerializer,
    OfficerHasOpenWorkSerializer,
    OfficerInviteSerializer,
    OfficerTokenObtainPairSerializer,
    PasswordHelpRequestSerializer,
    PasswordResetDoneSerializer,
    PasswordResetRefusalSerializer,
    PasswordResetResultSerializer,
    PublicCivilizationSerializer,
    ResetPasswordSerializer,
    SecondFactorProofSerializer,
    SetNewPasswordSerializer,
    TokenRefreshSerializer,
    UserBatchDeactivateResultSerializer,
    UserBatchRequestSerializer,
    UserBatchUpdateResultSerializer,
    UserCreateSerializer,
    UserDeactivateSerializer,
    UserImportResultSerializer,
    UserManagementSerializer,
    UserMfaResetSerializer,
    UserPreferencesSerializer,
    UserRoleSerializer,
    UserSerializer,
    UserUpdateSerializer,
    default_officer_organization,
    email_already_registered,
    may_assign_role,
    may_manage_user,
    reissue_for_device,
)
from .user_admin import (  # noqa: F401  re-exported: perm.members, soul_accounts.contact_email, tests
    MAX_RESET_CODE_ATTEMPTS,
    MAX_RESET_REQUESTS_PER_ADDRESS,
    RESET_REQUEST_WINDOW_SECONDS,
    _admin_target_refusal,
    _end_everything,
    _last_hall_admin_refusal,
    _open_work,
    _open_work_refusal,
    _org_subtree,
    _role_change_refusal,
    _self_refusal,
    _target_refusal,
    role_assignment_refusal,
)


def _handover_to(request):
    """`PATCH /users/{id}/` 正文里的 `handover_to`(接手人的 id)。不是整数就当没带:409 会再问一次。"""
    value = str(request.data.get('handover_to') or '')
    return int(value) if value.isdigit() else None


def _hall_inactive_refusal():
    """停用的殿不收新的(5-U1):不能往里建人、邀请、导入。"""
    return problem(status.HTTP_409_CONFLICT, 'hall_inactive', 'This hall is closed and takes no new officers.')


# ---------------------------------------------------------------------------
# User Management ViewSet (Tenant Admin)
# ---------------------------------------------------------------------------


class UserViewSet(AuditUserViewSetMixin, CodenameViewSetMixin, viewsets.ModelViewSet):
    """
    用户管理 API

    仅 ADMIN 角色可访问，支持完整的 CRUD 操作以及激活/停用/重置密码等操作。

    Endpoints:
        GET    /api/v1/users/           - 获取用户列表
        POST   /api/v1/users/           - 创建新用户
        GET    /api/v1/users/{id}/      - 获取用户详情
        PATCH  /api/v1/users/{id}/      - 更新用户
        DELETE /api/v1/users/{id}/      - 删除用户
        POST   /api/v1/users/{id}/activate/     - 激活用户
        POST   /api/v1/users/{id}/deactivate/   - 停用用户
        POST   /api/v1/users/{id}/reset_password/ - 重置密码
    """
    # By codename since 2026-10-29 (user item 2): the web page gates on `user.manage`, and so does this.
    # ADMIN holds it by the checker's short-circuit; MODERATOR may never hold it (ROLE_FORBIDDEN_CODENAMES);
    # anyone else granted it manages users of their own hall only (`scope_to_tenant` below), never an ADMIN
    # (`get_queryset`), and assigns nothing above their own rank (`may_assign_role`).
    permission_classes = [TenantPermission, CodenamePermission]
    # BINARY, not CRUD. `user.manage` is the only user codename that exists —
    # it is in DEFAULT_PERMISSIONS and held by ADMIN — and this viewset
    # behaves that way: the one codename gates reads and writes alike.
    #
    # The declarations this replaces (user.read, user.create, user.update,
    # user.delete, user.activate, user.deactivate, user.reset_password,
    # user.assign_roles) were eight codenames that existed nowhere and were
    # held by nobody — a CRUD shape asserted against a policy that never had
    # one. Splitting user.manage into eight real codenames means a seeding
    # migration and eight grant decisions; binding to the codename that exists
    # reproduces today's ADMIN-only reality exactly and defers that split.
    #
    # Every action is listed explicitly, standard CRUD included, because the
    # mixin would otherwise fall back to ACTION_PERM_MAP and resurrect
    # user.read / user.create / user.update / user.delete.
    #
    # NOTE for whoever splits this later: migration 0015's docstring records
    # why MODERATOR was withheld user.manage — at the time this viewset carried
    # no tenant scoping, so the codename spanned every tenant and put no bound
    # on the role being assigned. Both have since been fixed: a
    # non-hall-less holder sees only their own hall's users (`get_queryset`,
    # `scope_to_tenant`) and assigns nothing above their own rank
    # (`may_assign_role`). MODERATOR is still barred from it by
    # ROLE_FORBIDDEN_CODENAMES; a finer-grained family has to keep both bounds.
    permission_codename = "user"
    extra_permissions = {
        'list': ['user.manage'],
        'retrieve': ['user.manage'],
        'create': ['user.manage'],
        'update': ['user.manage'],
        'partial_update': ['user.manage'],
        'destroy': ['user.manage'],
        'activate': ['user.manage'],
        'deactivate': ['user.manage'],
        'reset_password': ['user.manage'],
        'batch_activate': ['user.manage'],
        'batch_deactivate': ['user.manage'],
        'own_roles': ['user.manage'],
        'assign_roles': ['user.manage'],
        'export_csv': ['user.manage'],
        'import_csv': ['user.manage'],
        'reset_mfa': ['user.manage'],
        'invite': ['user.manage'],
        'migrate_civilization': ['user.manage'],
        'migrate_civilization_open_work': ['user.manage'],
    }

    def get_serializer_class(self):
        if self.action == 'create':
            return UserCreateSerializer
        if self.action in ['update', 'partial_update']:
            return UserUpdateSerializer
        return UserManagementSerializer

    #: 类级 queryset,给 `tests/test_tenant_scoping_contract.py` 用。
    #:
    #: 这个视图按 action 选 queryset 与 serializer,所以两者都没有类级默认值 ——
    #: 而那份契约靠它们解析「这个视图服务哪个模型」。解析不出来时它 **skip**,
    #: 于是这个视图的租户隔离**从未被那份契约检查过**:实测把下面
    #: `get_queryset()` 里的 `scope_to_tenant` 换成恒等函数,契约 34 条全绿。
    #:
    #: 运行时行为不变:DRF 定义了 `get_queryset()` 就不会读这个属性。
    queryset = User.objects.all()

    def get_queryset(self):
        # 灵魂账号不归用户管理:它们的开通 / 重置走 `/api/v1/soul-accounts/`,
        # 那里有 72 小时、首登改密、只发一次三道保护;这里的 reset_password 会
        # 把明文直接交给官员,绕过全部三道。
        qs = User.objects.select_related('tenant', 'mfa').exclude(role='SOUL')

        # The hall-less ADMIN is the only global user (apps/core/tenant.py; an ADMIN
        # bound to a hall is scoped to it, 2026-10-29); every other role is tenant-scoped and must never see another
        # tenant's users. This mirrors the ADMIN bypass used by
        # TenantQuerySetMixin/DataScopeViewSetMixin everywhere else in the
        # codebase — previously this method filtered ADMIN by tenant too
        # (unlike every other viewset) while UserCreateSerializer let ADMIN
        # create a user in ANY tenant, so an ADMIN-created user outside the
        # creator's own tenant became invisible and unmanageable through
        # this API ("can create, can't manage"). Bypassing tenant filtering
        # for ADMIN here removes that asymmetry.
        #
        # Since 2026-10-29 the HTTP gate is the `user.manage` codename, so a
        # non-ADMIN holder reaches this method: this filter is what keeps them
        # in their own hall. (Scoping itself lives in apps/core/tenant.py.)
        qs = scope_to_tenant(qs, self.request)
        # A non-ADMIN holder of `user.manage` never sees — so never edits, resets, deactivates or deletes — an
        # ADMIN account (2026-10-29: the codename is grantable now; ADMIN-on-ADMIN rules live with ADMIN).
        if not is_admin(self.request.user):
            qs = qs.exclude(role__in=ADMIN_ROLES)
        # 数据范围(B5):按人的机构收窄,本人恒可见;范围外的人列表里没有,按 id 访问 404。
        qs = DataScopeFilter.filter_queryset(self.request, qs, User)

        # Apply query params if present
        params = self.request.query_params

        # Search by username, email or display name (the name every page shows)
        search = params.get('search', '').strip()
        if search:
            qs = (qs.filter(username__icontains=search) | qs.filter(email__icontains=search)
                  | qs.filter(display_name__icontains=search))

        # One account by its exact username: the password-help notification's
        # 「去用户页」 lands on `/users?username=<u>` (第三类 F 组 2.6).
        username = params.get('username', '').strip()
        if username:
            qs = qs.filter(username=username)

        # One organization's people and its sub-organizations' (the org page's 「查看人员」, the user page's
        # org tree; Snowy-style 含下级, 2026-10-29). Users are tenant-scoped above, so the walk need not be.
        organization = params.get('organization', '').strip()
        if organization.isdigit():
            qs = qs.filter(organization_id__in=_org_subtree(int(organization)))

        # Filter by role
        role = params.get('role', '').strip()
        if role:
            qs = qs.filter(role=role)

        # 两步验证筛选签(A12):enabled / disabled;`missing` = 角色被要求而没开(ADMIN 始终被要求,
        # 其余角色读本殿设置里的 mfa_required_roles)。
        mfa_filter = params.get('mfa', '').strip()
        if mfa_filter == 'enabled':
            qs = qs.filter(mfa__confirmed_at__isnull=False)
        elif mfa_filter == 'disabled':
            qs = qs.filter(mfa__confirmed_at__isnull=True)
        elif mfa_filter == 'missing':
            from django.db.models import Q

            from apps.authentication.mfa import MFA_REQUIRED_ROLES_SETTING
            from apps.tenants.models import Tenant

            required = Q(role__in=ADMIN_ROLES)
            for tenant in Tenant.objects.exclude(settings={}):
                roles = (tenant.settings or {}).get(MFA_REQUIRED_ROLES_SETTING) or []
                if roles:
                    required |= Q(tenant=tenant, role__in=roles)
            qs = qs.filter(required, mfa__confirmed_at__isnull=True)

        # Filter by is_active
        is_active = params.get('is_active', '').strip()
        if is_active in ('true', '1'):
            qs = qs.filter(is_active=True)
        elif is_active in ('false', '0'):
            qs = qs.filter(is_active=False)

        # Ordering
        ordering = params.get('ordering', '-create_time').strip()
        allowed_orders = ['username', '-username', 'email', '-email',
                          'create_time', '-create_time', 'role', '-role']
        if ordering in allowed_orders:
            qs = qs.order_by(ordering)

        return qs

    def update(self, request, *args, **kwargs):
        """改用户。对另一位管理员:只许没绑殿的 ADMIN + 自己的两步验证码(改邮箱再走邮箱重置 = 接管,所以任何字段都算)。
        `is_active=false` 与 `POST deactivate/` 同一套(第 9 条 / M-2):不能停用自己;手上有在途的事 → 409
        `officer_has_open_work`(交接要走 deactivate 的 `handover_to`);停用后退出全部设备。
        改主角色与 `assign_roles/` 同一套(`_role_change_refusal`),带 `handover_to` 就先移交。"""
        target = self.get_object()
        refused = _target_refusal(request, target)
        if refused:
            return refused
        if target.is_active and 'is_active' in request.data:
            try:
                deactivating = serializers.BooleanField().to_internal_value(request.data['is_active']) is False
            except DRFValidationError:
                deactivating = False  # 序列化器自己会答 400
            if deactivating:
                if target.pk == request.user.pk:
                    return _self_refusal('cannot_deactivate_self', 'You cannot deactivate your own account.')
                work = _open_work(target)
                if work:
                    return _open_work_refusal({str(target.pk): work})
        else:
            deactivating = False
        new_role = request.data.get('role') or target.role
        if not isinstance(new_role, str):
            new_role = target.role  # 序列化器自己会答 400
        if new_role == target.role and not deactivating:
            return super().update(request, *args, **kwargs)
        # 门、移交与保存同一个事务:资料没通过校验(抛 400),前面的移交也一起回滚。
        with transaction.atomic():
            refused = _last_hall_admin_refusal(target) if deactivating else None
            if refused is None and new_role != target.role:
                extras = [r for r in target.extra_roles or [] if r != new_role]
                refused = _role_change_refusal(request, target, new_role, extras, _handover_to(request))
            return refused or super().update(request, *args, **kwargs)

    def perform_update(self, serializer):
        before = serializer.instance
        was_active, old_roles = before.is_active, (before.role, list(before.extra_roles or []), before.organization_id)
        with transaction.atomic():
            super().perform_update(serializer)
            user = serializer.instance
            if was_active and not user.is_active:
                _end_everything(user)
                account_notices.letter(user, 'deactivated', actor=self.request.user)
            elif user.is_active and not was_active:
                account_notices.tell(user, 'account_reactivated', actor=self.request.user)
            if (user.role, list(user.extra_roles or [])) != old_roles[:2]:
                account_notices.tell_roles(user, actor=self.request.user)
            if user.organization_id != old_roles[2] and user.organization is not None:
                account_notices.tell(user, 'account_organization_changed', actor=self.request.user,
                                     organization=user.organization.name, organization_en=user.organization.name_en)
        # 换机构也推:已开连接按新机构重算数据范围(B5)。
        if (user.role, list(user.extra_roles or []), user.organization_id) != old_roles:
            push_permission_refresh(user.pk)

    def destroy(self, request, *args, **kwargs):
        """删除 = 软删进回收站(5-U8),可以恢复;与停用同一套(第 9 条 / M-2):不能删自己;对管理员同 `update` 的规则;
        手上有在途的事 → 409;本殿最后一名在任管理员 → 409;删后退出全部设备。理由(`reason`)选填,回收站里看得到。
        删除时一并停用:恢复回来是停用的,要再点一次启用(对管理员,启用那一步要两步验证码)。"""
        target = self.get_object()
        if target.pk == request.user.pk:
            return _self_refusal('cannot_delete_self', 'You cannot delete your own account.')
        refused = _target_refusal(request, target)
        if refused:
            return refused
        work = _open_work(target)
        if work:
            return _open_work_refusal({str(target.pk): work})
        reason = read_reason(request)
        with transaction.atomic():
            refused = _last_hall_admin_refusal(target)
            if refused:
                return refused
            was_active, target.is_active = target.is_active, False
            target.save(update_fields=['is_active'])
            _end_everything(target)
            target.soft_delete(user=request.user, reason=reason)
            if was_active:
                account_notices.letter(target, 'deleted', actor=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(request=UserMfaResetSerializer, responses={200: DetailResponseSerializer, 400: OpenApiTypes.OBJECT, 409: ProblemSerializer})
    @action(detail=True, methods=['post'], url_path='reset-mfa')
    def reset_mfa(self, request, pk=None):
        """管理员重置两步验证(A12):验证器、恢复码、「不再询问」设备令牌全清,该用户所有刷新令牌吊销。
        理由必填,进审计。只对已开启的账号有意义(未开启答 409)。"""
        user = self.get_object()
        serializer = UserMfaResetSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        refused = _target_refusal(request, user)
        if refused:
            return refused
        if not mfa.is_enabled(user):
            return problem(status.HTTP_409_CONFLICT, "not_enabled", "该账号未开启两步验证")
        with transaction.atomic():
            mfa.admin_reset(user, actor=request.user, reason=serializer.validated_data["reason"], request=request)
            account_notices.tell(user, 'account_mfa_reset', actor=request.user)
        return Response({"detail": "两步验证已重置"})

    @extend_schema(responses={200: MigrateOpenWorkSerializer, 403: ProblemSerializer, 404: ProblemSerializer})
    @action(detail=True, methods=['get'], url_path='migrate-civilization/open-work',
            permission_classes=[TenantPermission, IsGlobalAdminPermission])
    def migrate_civilization_open_work(self, request, pk=None):
        """迁移文明对话框打开时、从「去看」回来时查一次:手上没办完的事,按对话框的四行计数(为 0 也给)。"""
        from .civilization_move import grouped, open_work

        user = User.objects.filter(pk=pk).first() if str(pk).isdigit() else None
        if user is None:
            return problem(status.HTTP_404_NOT_FOUND, 'not_found', 'No such account.')
        work = open_work(user)
        rows = grouped(work)
        return Response({'claimed': rows['claimed'], 'approvals': rows['approvals'], 'dispatch': rows['dispatch'],
                         'cross': rows['cross'], 'kinds': work})

    @extend_schema(request=MigrateCivilizationSerializer,
                   responses={200: UserManagementSerializer, 400: ProblemSerializer, 403: ProblemSerializer,
                              409: ProblemSerializer})
    @action(detail=True, methods=['post'], url_path='migrate-civilization',
            permission_classes=[TenantPermission, IsGlobalAdminPermission])
    def migrate_civilization(self, request, pk=None):
        """SYSTEM_ADMIN 把账号迁到另一个文明(2026-11-16):殿、机构、文明一次改;灵魂账号、手上有在途事务的拒绝;
        之后退出全部设备,审计记谁、从哪到哪、理由。条件见 `apps/authentication/civilization_move.py`。"""
        from .civilization_move import migrate

        user = User.objects.select_related('tenant').filter(pk=pk).first() if str(pk).isdigit() else None
        if user is None:
            return problem(status.HTTP_404_NOT_FOUND, 'not_found', 'No such account.')
        body = MigrateCivilizationSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        refused = _target_refusal(request, user)
        if refused:
            return refused
        data = body.validated_data
        with transaction.atomic():
            refused = _last_hall_admin_refusal(user)
            if refused:
                return refused
            migrate(user, civilization=data['civilization'], hall=data.get('tenant'),
                    organization=data.get('organization'), reason=data['reason'], actor=request.user, request=request)
            if user.tenant_id:
                names = user.tenant.hall_names
                account_notices.tell(user, 'account_hall_moved', actor=request.user, tenant=names['zh-Hans'],
                                     tenant_en=names['en'], tenant_egy=names['egy'])
        return Response(UserManagementSerializer(user).data)

    @extend_schema(request=SecondFactorProofSerializer,
                   responses={200: UserManagementSerializer, 400: OpenApiTypes.OBJECT, 403: ProblemSerializer,
                              404: ProblemSerializer, 429: OpenApiTypes.OBJECT})
    @action(detail=True, methods=['post'])
    def activate(self, request, pk=None):
        """激活指定用户。与停用同一条规则(`_target_refusal`,审计 2026-11-11 P-06):对另一位 ADMIN 只许无殿 ADMIN
        带自己的两步验证码,否则绑殿 ADMIN 能把全局管理员停用的同殿 ADMIN 重新启用。"""
        user = self.get_object()
        refused = _target_refusal(request, user)
        if refused:
            return refused
        was_active = user.is_active
        with transaction.atomic():
            user.is_active = True
            user.save(update_fields=['is_active'])
            if not was_active:
                account_notices.tell(user, 'account_reactivated', actor=request.user)
        return Response(UserManagementSerializer(user).data)

    @extend_schema(request=UserDeactivateSerializer,
                   responses={200: UserManagementSerializer, 400: OpenApiTypes.OBJECT, 409: OfficerHasOpenWorkSerializer})
    @action(detail=True, methods=['post'])
    def deactivate(self, request, pk=None):
        """停用指定用户。

        手上还有在途的事(认领中的审判、复核中的申诉、城隍名下、经办的书信 —— 与交接预览同一套计数)的官员:
        不带 `handover_to` 是 409 `officer_has_open_work` 附件数;带上本殿一位在职官员,则交接与停用在同一个事务里,
        交接的审计行也在里面 —— 任何一步失败,两件都不发生(2026-10-27 用户决定,检查业务 #10)。
        """
        user = self.get_object()
        body = UserDeactivateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        if user.pk == request.user.pk:
            return _self_refusal('cannot_deactivate_self', 'You cannot deactivate your own account.')
        refused = _target_refusal(request, user)
        if refused:
            return refused
        to = body.validated_data.get('handover_to')
        with transaction.atomic():
            # 先于锁这一行:它按 pk 锁本殿全部管理员,反过来两人互相停用会死锁。
            refused = _last_hall_admin_refusal(user)
            if refused:
                return refused
            # 计数在锁住这一行之后、同一个事务里做:检查与停用之间不留空档。
            # ponytail: 认领不锁官员行,与之并发的一次认领仍可能落在刚停用的人名下;
            # 交接不看 is_active,管理员之后照样能移交。要彻底就让认领也锁认领人行。
            user = User.objects.select_for_update().get(pk=user.pk, tenant_id=user.tenant_id)
            if to is None:
                work = _open_work(user)
                if work:
                    return _open_work_refusal({str(user.pk): work})
            if to is not None:
                target = User.objects.filter(pk=to, tenant_id=user.tenant_id).first()  # 别殿的人与不存在的人同一个 400
                handover.commit(user, target, user.tenant_id, actor=request.user, request=request)
            was_active, user.is_active = user.is_active, False
            user.save(update_fields=['is_active'])
            _end_everything(user)
            if was_active:
                account_notices.letter(user, 'deactivated', actor=request.user)
        return Response(UserManagementSerializer(user).data)

    @extend_schema(request=SecondFactorProofSerializer,
                   responses={200: PasswordResetResultSerializer, 400: OpenApiTypes.OBJECT, 403: ProblemSerializer,
                              429: OpenApiTypes.OBJECT})
    @action(detail=True, methods=['post'])
    def reset_password(self, request, pk=None):
        """重置密码(第 8 条):旧密码当场作废、所有设备退出,返回 24 小时、只能用一次的设置链接,由管理员转交本人。
        不再返回明文密码。对另一位管理员:只许没绑殿的 ADMIN,并带自己的两步验证码(`_admin_target_refusal`)。"""
        user = self.get_object()
        refused = _target_refusal(request, user)
        if refused:
            return refused
        link, seconds = officer_invite.issue_setup_link(user, actor=request.user, request=request)
        return Response({'link': link, 'expires_in': seconds})

    def _batch_targets(self, user_ids):
        """The users a batch toggle may touch (BP-17).

        Was `User.objects.filter(id__in=ids, tenant=request.tenant)`: for an
        ADMIN with no tenant claim that is `tenant IS NULL` — the other ADMINs
        and the caller, and none of the tenant users actually selected. Now the
        ids go through `get_queryset()` (the scope `/users/{id}/deactivate/`
        uses), and a batch never includes an ADMIN account or the caller;
        toggling an ADMIN stays a deliberate single-user action.
        """
        qs = (
            User.objects.filter(pk__in=self.get_queryset().filter(id__in=user_ids).values('pk'))
            .exclude(role__in=ADMIN_ROLES)
            .exclude(pk=self.request.user.pk)
        )
        # Nor anyone holding a codename the caller lacks (P-05); ADMIN holds everything, so only non-ADMIN
        # callers pay for the look. ponytail: one checker pass per selected user, fine for a page of them.
        if not is_admin(self.request.user):
            qs = qs.exclude(pk__in=[u.pk for u in qs if not may_manage_user(self.request.user, u)])
        return qs

    def _batch_set_active(self, request, active):
        body = UserBatchRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        user_ids = body.validated_data['user_ids']
        # `.update()` fires no signals, so the audit row is written by hand
        # (one BATCH_UPDATE row naming every user), from the same list the
        # update runs on.
        held = []
        allowed = self._batch_targets(user_ids)
        skipped = self._batch_skipped(user_ids, allowed, active)
        with transaction.atomic():
            if active:
                targets = list(allowed.filter(is_active=False))
            else:
                # 批量不做交接(接手人是逐个选的):手上没事的人停用;有事的人留着、连同件数列出来,
                # 让管理员逐个停用并移交(2026-10-27 用户决定)。计数在锁住这些行之后做,同单个停用。
                targets = []
                for u in allowed.filter(is_active=True).select_for_update().order_by('pk'):
                    work = _open_work(u)
                    if work:
                        held.append({'id': str(u.pk), 'username': u.username, 'open_work': work})
                    else:
                        targets.append(u)
            updated = User.objects.filter(pk__in=[u.pk for u in targets]).update(is_active=active)
            if targets:
                create_batch_audit_log(AuditAction.BATCH_UPDATE, targets, {'is_active': active})
            if not active:
                for target in targets:
                    _end_everything(target)
                    account_notices.letter(target, 'deactivated', actor=request.user)
            else:
                for target in targets:
                    target.is_active = True  # `.update()` 不动手里的实例
                    account_notices.tell(target, 'account_reactivated', actor=request.user)
        if active:
            return Response({'updated': updated, 'skipped': skipped})
        return Response({'updated': updated, 'held': held, 'skipped': skipped})

    def _batch_skipped(self, user_ids, allowed, active):
        """选中了而这一批不会动的人,逐个说原因(5-小14)。别殿的、不存在的 id 只有编号,不透露是谁。"""
        may = set(allowed.values_list('pk', flat=True))
        seen = {u.pk: u for u in self.get_queryset().filter(id__in=user_ids)}
        out = []
        for pk in dict.fromkeys(user_ids):
            user = seen.get(pk)
            if user is None:
                why = 'not_found'
            elif pk == self.request.user.pk:
                why = 'self'
            elif user.role in ADMIN_ROLES:
                why = 'admin_account'
            elif pk not in may:
                why = 'target_outranks_caller'
            elif user.is_active == active:
                why = 'already_active' if active else 'already_inactive'
            else:
                continue
            out.append({'id': str(pk), 'username': user.username if user else '', 'reason': why})
        return out

    @extend_schema(request=UserBatchRequestSerializer,
                   responses={200: UserBatchUpdateResultSerializer, 400: ProblemSerializer})
    @action(detail=False, methods=['post'])
    def batch_activate(self, request):
        """批量激活用户"""
        return self._batch_set_active(request, True)

    @extend_schema(request=UserBatchRequestSerializer,
                   responses={200: UserBatchDeactivateResultSerializer, 400: ProblemSerializer})
    @action(detail=False, methods=['post'])
    def batch_deactivate(self, request):
        """批量停用用户"""
        return self._batch_set_active(request, False)

    @extend_schema(responses=UserRoleSerializer)
    @action(detail=True, methods=['get'])
    def own_roles(self, request, pk=None):
        """获取用户的角色"""
        user = self.get_object()
        return Response({'role': user.role, 'extra_roles': user.extra_roles})

    @extend_schema(request=AssignRolesSerializer, responses=UserManagementSerializer)
    @action(detail=True, methods=['post'])
    def assign_roles(self, request, pk=None):
        """分配角色给用户:主角色 `role`、兼任角色 `extra_roles`(权限取并集)。换了角色就办不下去的在途的事:不带
        `handover_to` 是 409 `officer_has_open_work`,带上本殿一位在职官员则移交与改角色同一个事务(5-M1);
        本殿最后一名在任管理员不能降级(409 `last_hall_admin`)。本人收到通知。"""
        user = self.get_object()
        body = AssignRolesSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        refused = _target_refusal(request, user)
        if refused:
            return refused
        if 'role' not in data and 'extra_roles' not in data:
            return problem(status.HTTP_400_BAD_REQUEST, None, 'role or extra_roles is required')
        new_role = data.get('role', user.role)
        extras, refusal = role_assignment_refusal(
            request.user, user, new_role, data.get('extra_roles', user.extra_roles or []))
        if refusal:
            return problem(refusal[1], None, refusal[0])
        changed = new_role != user.role or extras != list(user.extra_roles or [])
        with transaction.atomic():
            refused = _role_change_refusal(request, user, new_role, extras, data.get('handover_to'))
            if refused:
                return refused
            # The generic UPDATE audit row carries the role / extra_roles diff.
            user.role = new_role
            user.extra_roles = extras
            user.save(update_fields=['role', 'extra_roles'])
            if changed:
                account_notices.tell_roles(user, actor=request.user)
        # 已开的实时连接按新角色重算权限(第 10 条 / M-1):不断开,推一次 permission.refresh。
        push_permission_refresh(user.pk)
        return Response(UserManagementSerializer(user).data)

    @extend_schema(request=OfficerInviteSerializer, responses={201: UserManagementSerializer, 200: UserManagementSerializer,
                                                                400: ProblemSerializer})
    @action(detail=False, methods=['post'])
    def invite(self, request):
        """邮件邀请官员(`officer_invite.py`):建一个还没有密码的账号,发 7 天有效的一次性设密码链接。
        同一殿里对还没接受的邮箱再邀请一次 = 重发(200);新建 201。"""
        from apps.tenants.models import Tenant

        body = OfficerInviteSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        tenant = getattr(request, 'tenant', None)
        # 指定殿只给没绑殿的全局管理员用;绑殿的 ADMIN 只能邀请进本殿(2026-10-29),别殿的 code 与不存在的同样答。
        if data.get('tenant') and not (tenant is not None and data['tenant'] == tenant.code):
            tenant = Tenant.objects.filter(code=data['tenant']).first() if is_hall_less_admin(request.user) else None
            if tenant is not None and not reaches_hall(request.user, tenant.pk):  # 别文明的殿:同不存在
                tenant = None
        if tenant is None:
            return problem(status.HTTP_400_BAD_REQUEST, 'no_tenant', 'No tenant found')
        if not tenant.is_active:
            return _hall_inactive_refusal()
        user, created = officer_invite.invite(
            data['email'], data['role'], tenant, actor=request.user, username=data.get('username', ''),
            display_name=data.get('display_name', ''), request=request)
        return Response(UserManagementSerializer(user).data,
                        status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

    @extend_schema(
        responses={
            (200, "text/csv"): OpenApiResponse(
                response=OpenApiTypes.BINARY,
                description="A CSV attachment, not JSON. Documented as such "
                "because a generated client that expects a user object here "
                "will try to parse a spreadsheet.",
            )
        }
    )
    @action(detail=False, methods=['get'])
    def export_csv(self, request):
        """导出用户列表为CSV文件"""
        from apps.core.exports import csv_file, refuse_if_too_many
        from apps.core.pagination import total_order

        qs = total_order(self.get_queryset())
        refuse_if_too_many(qs)
        response, write = csv_file(
            request, columns=['Username', 'Email', 'Role', 'Active', 'Tenant', 'Created At'], filename='users.csv',
            resource='user',
        )
        rows = 0
        for user in qs:
            rows += 1
            write([
                # `csv_safe` on every free-text cell (apps/core/csv_safe.py).
                # `username` came from whoever created the account (the public
                # `/auth/register/` is gone since 2026-10-27, but older rows remain) — and `email` by whoever edits their own profile,
                # while this file is opened by an administrator on their own
                # machine. The ledger export has neutralised formula cells
                # since 2026-08-29; this one was written without that guard
                # and nothing pointed the two at a shared rule (DB-02).
                csv_safe(user.username),
                csv_safe(user.email),
                csv_safe(user.role),
                user.is_active,
                csv_safe(user.tenant.code if user.tenant else ''),
                user.create_time.isoformat() if hasattr(user, 'create_time') else '',
            ])
        record_export(request, resource='user', rows=rows)
        return response

    @extend_schema(
        parameters=[OpenApiParameter('dry_run', str, OpenApiParameter.QUERY, required=False,
                                     description='`1` / `true` / `yes`: check the rows, write nothing.')],
        request={'multipart/form-data': {
            'type': 'object',
            'properties': {'file': {'type': 'string', 'format': 'binary'}, 'dry_run': {'type': 'string'}},
            'required': ['file'],
        }},
        responses={200: UserImportResultSerializer, 400: ProblemSerializer},
    )
    @action(detail=False, methods=['post'])
    def import_csv(self, request):
        """从CSV文件批量导入用户"""
        import csv
        import io

        from django.core.exceptions import ValidationError
        from django.core.validators import validate_email

        file = request.FILES.get('file')
        if not file:
            return problem(status.HTTP_400_BAD_REQUEST, None, 'No file uploaded')

        # Check file extension
        if not file.name.endswith('.csv'):
            return problem(status.HTTP_400_BAD_REQUEST, None, 'File must be a .csv')

        tenant = getattr(request, 'tenant', None)
        if not tenant:
            return problem(status.HTTP_400_BAD_REQUEST, None, 'No tenant found')
        if not tenant.is_active:
            return _hall_inactive_refusal()

        # The soul import's limits (2 MB / 1000 rows): each row here costs a password hash and
        # several queries inside this request, so an unbounded file was an unbounded request.
        from apps.souls.importer import MAX_BYTES, MAX_ROWS

        if file.size > MAX_BYTES:
            return problem(status.HTTP_400_BAD_REQUEST, 'file_too_large', 'File is too large', max_bytes=MAX_BYTES)
        # `utf-8-sig`: the downloadable template starts with a BOM so Excel opens it as UTF-8.
        try:
            decoded_file = file.read().decode('utf-8-sig')
        except UnicodeDecodeError:
            return problem(status.HTTP_400_BAD_REQUEST, 'bad_encoding', 'File is not UTF-8')
        reader = csv.DictReader(io.StringIO(decoded_file))
        if not reader.fieldnames:
            return problem(status.HTTP_400_BAD_REQUEST, 'empty_file', 'File is empty')
        if 'username' not in reader.fieldnames:
            return problem(status.HTTP_400_BAD_REQUEST, 'missing_columns', 'Missing column: username',
                           columns=['username'])
        all_rows = list(reader)
        if len(all_rows) > MAX_ROWS:
            return problem(status.HTTP_400_BAD_REQUEST, 'too_many_rows', f'More than {MAX_ROWS} rows',
                           max_rows=MAX_ROWS)
        # `dry_run=1`: the same row checks, nothing written -- the web import
        # dialog's preview step (batch 34 W-5), shaped like the soul import's.
        dry_run = str(request.query_params.get('dry_run') or request.data.get('dry_run', '')).lower() in ('1', 'true', 'yes')
        created = 0
        invited = 0
        errors = []
        rows = []
        seen_usernames, seen_emails = set(), set()

        for i, row in enumerate(all_rows):
            n = i + 2
            username = (row.get('username') or '').strip()
            email = (row.get('email') or '').strip()
            display_name = (row.get('display_name') or '').strip()
            role = (row.get('role') or 'VIEWER').strip().upper()
            password = (row.get('password') or '').strip()
            problems = []  # (field, code, message)
            try:
                if not username:
                    problems.append(('username', 'username_required', 'username is required'))
                if email:
                    try:
                        validate_email(email)
                    except ValidationError:
                        problems.append(('email', 'email_invalid', f"invalid email '{email}'"))
                if not problems and not is_assignable_role(role):
                    problems.append(('role', 'role_invalid', f"invalid role '{role}'"))
                if not problems and (
                    username.lower() in seen_usernames
                    # Usernames are unique across the whole table, other halls and soft-deleted officers included:
                    # the preview must refuse what the commit would (2026-10-27).
                    or username_taken(username)
                ):
                    problems.append(('username', 'username_taken', f"username '{username}' already exists"))
                # Same rule as every other write path (BP-04). A row earlier in
                # this file counts too: dry-run writes nothing, so the database
                # alone cannot see the first of two rows carrying one address.
                if not problems and email and (
                    email.lower() in seen_emails or email_already_registered(email)
                ):
                    problems.append(('email', 'email_taken', f"email '{email}' already belongs to another account"))
                # 不写密码而写了邮箱:不设初始密码,发邀请信让本人设(2026-10-25,`officer_invite.py`)。
                invite_row = not password and bool(email)
                if not problems and not password and not email:
                    problems.append(('password', 'password_required', 'password is required'))
                if not problems and not may_assign_role(request.user, role):
                    problems.append(('role', 'role_forbidden', f"you may not assign role '{role}'"))
                if not problems and not invite_row:
                    try:
                        RoleMinimumLengthValidator().validate(password, User(username=username, role=role))
                    except ValidationError as exc:
                        problems.append(('password', 'password_weak', ' '.join(exc.messages)))
                if not problems:
                    seen_usernames.add(username.lower())
                    if email:
                        seen_emails.add(email.lower())
                    if not dry_run and invite_row:
                        with transaction.atomic():
                            invitee = officer_invite.create_invitee(
                                email, role, tenant, username=username, display_name=display_name)
                            officer_invite.stamp_and_send(invitee, actor=request.user)
                        invited += 1
                    elif not dry_run:
                        User.objects.create_user(
                            username=username,
                            email=email,
                            password=password,
                            role=role,
                            tenant=tenant,
                            display_name=display_name,
                            must_change_password=True,  # an admin chose it: the officer picks their own at first login
                            organization=default_officer_organization(tenant, role, None),
                        )
                        created += 1
            except Exception as e:
                problems.append(('', 'unknown', str(e)))
            for _field, _code, message in problems:
                errors.append(f"Row {n}: {message}")
            if dry_run:
                rows.append({
                    'row': n,
                    'status': 'error' if problems else 'ok',
                    'values': {'username': username, 'display_name': display_name},
                    'delivery': 'invite' if invite_row else 'password',
                    'errors': [{'field': f, 'code': c} for f, c, _m in problems],
                })

        if dry_run:
            bad = sum(1 for r in rows if r['status'] == 'error')
            return Response({
                'total': len(rows),
                'ok_count': len(rows) - bad,
                'error_count': bad,
                'rows': rows,
            })
        return Response({
            'created': created + invited,
            'invited': invited,
            'errors': errors[:50],
        })


# ---------------------------------------------------------------------------
# Login Logs ViewSet (Tenant Admin)
# ---------------------------------------------------------------------------


class LoginLogViewSet(CodenameViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """
    登录日志 API

    仅 ADMIN 角色可访问，只读的登录日志查询接口。

    Endpoints:
        GET /api/v1/login-logs/        - 获取登录日志列表
        GET /api/v1/login-logs/{id}/   - 获取登录日志详情
    """
    permission_classes = [TenantPermission, IsAdminPermission]
    # EXEMPT. No `login_log.*` codename exists in DEFAULT_PERMISSIONS or
    # ROLE_PERMISSIONS, and none was ever seeded; the old "login_log"
    # declaration produced `login_log.read`, held by nobody. Unlike users,
    # there is no adjacent codename to fold this into — `user.manage` is about
    # editing users, not reading their sign-in history, and reusing it would
    # quietly make "may administer users" mean "may read the audit trail".
    # A real `login_log.read` needs seeding and granting; queued, not invented.
    # ADMIN-only access is unaffected: IsAdminPermission above is what actually
    # returns 403 here today, and it keeps doing so.
    permission_codename = None
    serializer_class = LoginLogSerializer
    # The console's login-log tab filters on these. Before 2026-10-04 the
    # viewset declared none, so `?status=FAILED` was silently ignored by
    # DjangoFilterBackend and the one test that "covered" it passed on an
    # empty result set.
    filterset_fields = ["status"]
    search_fields = ["username"]
    ordering_fields = ["timestamp"]
    ordering = ["-timestamp"]

    def get_queryset(self):
        qs = LoginLog.objects.select_related('user').all()
        user = self.request.user
        if not is_admin(user):
            return qs.none()
        if is_tenant_exempt(user):
            return qs
        if is_civilization_admin(user):  # §7.5: its civilization's halls' users
            from django.contrib.auth import get_user_model
            return qs.filter(user_id__in=get_user_model().objects.filter(
                tenant__in=user_civilization_halls(user)).values('id'))
        # An ADMIN bound to a hall: that hall's users only, nothing when no hall resolves (fail closed).
        tenant = getattr(self.request, 'tenant', None)
        if tenant is None:
            return qs.none()
        from django.contrib.auth import get_user_model
        tenant_user_ids = get_user_model().objects.filter(tenant=tenant).values_list('id', flat=True)
        return qs.filter(user_id__in=tenant_user_ids)


#: How many of their own sign-ins the profile page shows (`my_logins_view`).
MY_LOGINS_SHOWN = 20

#: The login brute-force limiter counts per client IP (`login_budget.py`)
#: and per username, across all IPs (same window). The IP counter alone let
#: many addresses guess one officer's password at 5 tries each; the soul login
#: (`soul_accounts/me_views.py`) has had both layers since 2026-09-17.
LOGIN_MAX_ATTEMPTS_PER_USERNAME = 20
#: What reaching that count costs: a delay, not a 15-minute lock (user 2026-11-15). The
#: first trip waits 1 minute, the second 5, every later one 15. A lock on the username
#: let anyone who knew an officer's name keep them out of their own account; a delay
#: still caps guessing (20 tries, then 1 + 5 + 15 + 15 ... minutes) while the officer
#: is out at most a minute the first time. Trips are remembered for
#: `LOGIN_USERNAME_STRIKE_SECONDS` after the last one, then the ladder starts over.
#: A browser holding the account's MFA 「不再询问」 token skips this layer (`_trusted_device`).
LOGIN_USERNAME_DELAYS = (60, 300, 900)
LOGIN_USERNAME_STRIKE_SECONDS = 3600


def _username_rate_key(username):
    """Hashed, as in `soul_accounts.me_views._rate_keys`: key names show up in Redis MONITOR / backups.

    Lower-cased because the login lookup ignores case (`login_identity.login_account`): "Alice" and
    "alice" are one account and share one counter, so changing case buys an attacker no fresh tries.
    """
    import hashlib

    digest = hashlib.sha256(str(username).strip().lower().encode()).hexdigest()[:32]
    return f"login_rate:user:{digest}"


def _trusted_device(request, username) -> bool:
    """The browser holds a live MFA 「30 天内不再询问」 token for the account this name points at.

    Such a device is exempt from the username layer, not the IP layer: the token was
    issued after a password AND a second factor, so it is the owner, not someone
    borrowing the name. Matching is case-insensitive like `_username_rate_key`, and on
    the e-mail too, the other identifier. Nothing here reaches the response, so it says
    nothing about whether the account exists.
    """
    from django.db.models import Q
    from django.utils import timezone

    raw = request.COOKIES.get(mfa.DEVICE_COOKIE)
    name = str(username).strip()
    if not raw or not name:
        return False
    return MfaRememberedDevice.objects.filter(
        Q(user__username__iexact=name) | Q(user__email__iexact=name),
        token_hash=mfa._hash_device(raw), expires_at__gt=timezone.now(),
    ).exists()


def _get_client_ip(request):
    """Delegates to the one validated implementation.

    This keys the login brute-force limiter (5 attempts / 15 minutes). It used
    to return `X-Forwarded-For`'s first entry unchecked, so rotating that
    header reset the counter and the limiter counted nothing. See
    apps/core/client_ip.py.
    """
    from apps.core.client_ip import get_client_ip

    return get_client_ip(request)


def _password_tries_spent(ip):
    """Takes one try for a signed-in officer's current password -> the 429, or None: check it, then
    `login_budget.wrong` / `right`."""
    retry_after = login_budget.take(cache, ip)
    if retry_after is None:
        return None
    return problem(status.HTTP_429_TOO_MANY_REQUESTS, "login_locked", "密码尝试过于频繁,请稍后再试", retry_after=retry_after,
                   headers={"Retry-After": str(retry_after)})


class LoginView(TokenObtainPairView):
    """
    POST /api/v1/auth/login/
    Returns access + refresh tokens with tenant info.
    Logs login success/failure to LoginLog.
    """
    serializer_class = CustomTokenObtainPairSerializer
    permission_classes = [AllowAny]

    @extend_schema(
        request=CustomTokenObtainPairSerializer,
        responses={
            # Two 200 shapes: tokens, or `mfa_required` + a pending token for /auth/mfa/verify/.
            200: PolymorphicProxySerializer(
                component_name="LoginOutcome",
                serializers=[LoginResponseSerializer, MfaRequiredResponseSerializer],
                resource_type_field_name=None,
            ),
            # simplejwt's AuthenticationFailed: {"detail": "No active account ..."}
            401: LoginFailedResponseSerializer,
            429: LoginLockedResponseSerializer,
        },
    )
    def post(self, request, *args, **kwargs):
        # Set request context for audit logging before any database operations
        from apps.core.request_local import set_current_request
        set_current_request(request)

        # Login rate limiting: max 5 attempts per 15 minutes per IP (`login_budget.py`)
        ip_address = _get_client_ip(request)
        from django.core.cache import cache
        username = request.data.get('username', '')
        user_key = _username_rate_key(username)
        user_until_key = f"{user_key}:until"
        strike_key = f"{user_key}:strikes"
        #: This name's share of this address's count: what a right password gives back (`login_budget.right`).
        pair_key = f"{user_key}:ip:{ip_address}"
        trusted = _trusted_device(request, username)

        def _locked(retry_after):
            return problem(status.HTTP_429_TOO_MANY_REQUESTS, "login_locked", "登录尝试过于频繁，请稍后再试",
                           retry_after=retry_after, headers={"Retry-After": str(retry_after)})

        retry_after = login_budget.take(cache, ip_address)
        if retry_after is not None:
            return _locked(retry_after)
        user_n = None
        if not trusted:
            # The username layer: refused while its delay runs. Same 429 and code as the IP
            # layer, and keyed on the name whether or not an account has it, so the answer
            # never says which names exist.
            until = cache.get(user_until_key)
            if not (until and until > time.time()):
                user_n = claim_try(cache, user_key, LOGIN_MAX_ATTEMPTS_PER_USERNAME, LOGIN_WINDOW_SECONDS)
            if user_n is None:
                login_budget.right(cache, ip_address)  # refused, not checked: this address spent nothing
                return _locked(login_budget.seconds_until(cache, user_until_key)
                               if cache.get(user_until_key) else LOGIN_USERNAME_DELAYS[0])
        _count(cache, pair_key, LOGIN_WINDOW_SECONDS)

        def _count_failure():
            remaining = login_budget.wrong(cache, ip_address)
            if user_n is not None:
                if user_n == LOGIN_MAX_ATTEMPTS_PER_USERNAME:
                    # One trip: this rung's delay starts, and the count starts over behind it.
                    strikes = _count(cache, strike_key, LOGIN_USERNAME_STRIKE_SECONDS)
                    delay = LOGIN_USERNAME_DELAYS[min(strikes, len(LOGIN_USERNAME_DELAYS)) - 1]
                    cache.set(user_until_key, time.time() + delay, timeout=delay)
                    cache.delete(user_key)
                remaining = min(remaining, LOGIN_MAX_ATTEMPTS_PER_USERNAME - user_n)
            return max(0, remaining)

        def _clear_after_success():
            login_budget.right(cache, ip_address, cache.get(pair_key, 1))
            cache.delete_many([user_key, strike_key, pair_key])

        # Capture request metadata before authentication
        user_agent = request.META.get('HTTP_USER_AGENT', '')[:500]

        try:
            response = super().post(request, *args, **kwargs)
            if response.status_code == 200 and response.data.get("mfa_required"):
                # 密码对了,还要验码:计数清掉(第二步有自己的锁),登录日志等验码通过再写。
                _clear_after_success()
            elif response.status_code == 200:
                # Login success - clear what this name spent
                _clear_after_success()
                user = response.data.get('user', {})
                user_id = user.get('id')
                LoginLog.objects.create(
                    user_id=user_id,
                    username=username,
                    status='SUCCESS',
                    ip_address=ip_address,
                    user_agent=user_agent,
                )
                refresh_cookie.move_to_cookie(request, response)
            else:
                # Login failed (but returned response) - increment rate counter
                _count_failure()
                user_id, shown = failed_login_subject(username)
                LoginLog.objects.create(
                    user_id=user_id,
                    username=shown,
                    status='FAILED',
                    ip_address=ip_address,
                    user_agent=user_agent,
                    failure_reason=f"status_{response.status_code}",
                )
            return response
        except Exception as e:
            # Login failed due to exception - increment rate counter
            remaining = _count_failure()
            disabled = isinstance(e, AuthenticationFailed) and e.get_codes() == "account_disabled"
            if isinstance(e, AuthenticationFailed):
                reason = "account_disabled" if disabled else "bad_credentials"
            elif isinstance(e, Problem):
                reason = e.problem_code
            else:
                # Only the class name of anything unexpected: its message can carry SQL, paths or the
                # submitted values, and LoginLog is readable from the admin UI.
                reason = type(e).__name__
            user_id, shown = failed_login_subject(username)
            LoginLog.objects.create(
                user_id=user_id,
                username=shown,
                status='FAILED',
                ip_address=ip_address,
                user_agent=user_agent,
                failure_reason=reason[:200],
            )
            if isinstance(e, AuthenticationFailed):
                # Wrong credentials: the same `detail` as before, plus how many
                # tries this address has left before the 429 above.
                e.detail = {"detail": e.detail, "remaining_attempts": remaining,
                            **({"code": "account_disabled"} if disabled else {})}
            raise


class OfficerLoginView(LoginView):
    """
    POST /api/v1/auth/officer-login/
    The officer app's login: username + password, no hall chosen. Same throttling and
    LoginLog as `LoginView` (it is that view); the serializer finds the hall. See
    `OfficerTokenObtainPairSerializer` for the 409 `hall_required` case.
    """
    serializer_class = OfficerTokenObtainPairSerializer

    @extend_schema(
        request=OfficerTokenObtainPairSerializer,
        responses={
            # Same two 200 shapes as /auth/login/: tokens, or `mfa_required` + pending token
            # (then POST /auth/mfa/verify/).
            200: PolymorphicProxySerializer(
                component_name="LoginOutcome",
                serializers=[LoginResponseSerializer, MfaRequiredResponseSerializer],
                resource_type_field_name=None,
            ),
            401: LoginFailedResponseSerializer,
            409: HallChoiceResponseSerializer,
            429: LoginLockedResponseSerializer,
        },
    )
    def post(self, request, *args, **kwargs):
        return super().post(request, *args, **kwargs)


class RefreshView(TokenRefreshView):
    """
    POST /api/v1/auth/refresh/
    Returns new access token from refresh token.

    On this app's `RefreshToken`, so a rotated 「保持登录 30 天」 token is
    issued for 30 days again rather than for SimpleJWT's default 7.
    """
    permission_classes = [AllowAny]
    throttle_classes = [RefreshThrottle]
    serializer_class = TokenRefreshSerializer

    def post(self, request, *args, **kwargs):
        """App 在正文里带 `refresh`;网页不带,用 httpOnly cookie(`refresh_cookie.py`,核 Origin),新令牌写回 cookie。"""
        from rest_framework_simplejwt.exceptions import InvalidToken

        if request.data.get("refresh"):
            return refresh_cookie.move_to_cookie(request, super().post(request, *args, **kwargs))
        raw, refusal = refresh_cookie.from_cookie(request)
        if refusal:
            return problem(status.HTTP_403_FORBIDDEN, refusal, "Origin not allowed")
        serializer = self.get_serializer(data={"refresh": raw} if raw else {})
        try:
            serializer.is_valid(raise_exception=True)
        except TokenError as exc:
            raise InvalidToken(exc.args[0]) from exc
        return refresh_cookie.move_to_cookie(request, Response(serializer.validated_data, status=status.HTTP_200_OK))


@extend_schema(
    request=LogoutRequestSerializer,
    responses={
        200: DetailResponseSerializer,
        # Same key, not `error`: the except branch answers
        # {"detail": "Invalid token"}.
        400: DetailResponseSerializer,
    },
)
@api_view(["POST"])
@permission_classes([IsAuthenticated])
def logout_view(request):
    """
    POST /api/v1/auth/logout/
    Blacklist the refresh token: the one in the body (apps), or the web's httpOnly cookie (cleared in the answer).
    The token must be the caller's own (L-6): someone else's is refused and stays valid.
    """
    refresh_token = request.data.get("refresh")
    from_cookie = False
    if not refresh_token:
        refresh_token, refusal = refresh_cookie.from_cookie(request)
        if refusal:
            return problem(status.HTTP_403_FORBIDDEN, refusal, "Origin not allowed")
        from_cookie = bool(refresh_token)
    try:
        from . import signin_sessions

        # Nothing sent, or a JSON number / object: there is no session to end, and a 200 would say one was.
        if not isinstance(refresh_token, str):
            raise TokenError("not a token")
        token = RefreshToken(refresh_token)
        if str(token.payload.get("user_id")) != str(request.user.pk):
            raise TokenError("not this user's token")
        token.blacklist()
        signin_sessions.sign_out(token)
        response = Response({"detail": "Logged out successfully"}, status=status.HTTP_200_OK)
    # Only a bad token is the caller's 400; anything else (database, sign_out) is ours and surfaces as a 500
    # instead of reading "Invalid token" while the refresh token stays valid (cq-backend 第 10 条).
    except TokenError:
        response = problem(status.HTTP_400_BAD_REQUEST, None, "Invalid token")
    return refresh_cookie.clear(response) if from_cookie or refresh_cookie.wants_cookie(request) else response


@extend_schema(
    methods=["GET"],
    request=None,
    responses={200: UserSerializer},
)
@extend_schema(
    methods=["PATCH"],
    request=UserSerializer,
    responses={200: UserSerializer, 400: OpenApiTypes.OBJECT, 429: LoginLockedResponseSerializer},
)
@api_view(["GET", "PATCH"])
@permission_classes([IsAuthenticated])
def profile_view(request):
    """
    GET /api/v1/auth/profile/ — get current user
    PATCH /api/v1/auth/profile/ — update current user. Changing `email` needs `current_password`
    (400 on that field, 429 `login_locked` after too many wrong ones); the old address is told.
    """
    if request.method == "GET":
        return Response(UserSerializer(request.user, context={"request": request}).data)
    elif request.method == "PATCH":
        # `context={"request": request}` is not decoration: `validate_organization`
        # scopes the FK against the caller's tenant and has no other way to
        # learn who is calling. Without it the serializer refuses **every**
        # organization change with "cannot determine the current tenant" --
        # which reads like the guard working and is the guard failing closed on
        # the legitimate case too. `change_password` sixteen lines below already
        # passed context; this one did not.
        user, old_email = request.user, request.user.email
        # The e-mail is where a reset link goes: changing it asks for the password, as the soul side does.
        new_email = request.data.get("email")
        changes_email = new_email is not None and str(new_email).strip().lower() != (old_email or "").lower()
        if changes_email:
            password = request.data.get("current_password")
            if not password:
                raise DRFValidationError({"current_password": [ErrorDetail("改邮箱要输入当前密码", code="required")]})
            ip = _get_client_ip(request)
            locked = _password_tries_spent(ip)
            if locked is not None:
                return locked
            if not user.check_password(str(password)):
                login_budget.wrong(cache, ip)
                raise DRFValidationError({"current_password": [ErrorDetail("当前密码不正确", code="wrong_password")]})
            login_budget.right(cache, ip)
        serializer = UserSerializer(user, data=request.data, partial=True, context={"request": request})
        serializer.is_valid(raise_exception=True)
        with transaction.atomic():
            serializer.save()
            if changes_email:
                _audit(user, "官员修改邮箱", request=request, changes={"email_changed_by_self": True})
                if old_email:
                    # To the OLD address: if this was not its owner, that is the one place they still read.
                    enqueue("authentication.send_account_letter", user_id=user.pk, kind="email_changed",
                            to=old_email, address=mask_email(user.email))
        return Response(serializer.data)


@extend_schema(request=None, responses={200: LoginLogSerializer(many=True)})
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def my_logins_view(request):
    """
    GET /api/v1/auth/profile/logins/
    The caller's own last sign-ins, failed ones included, newest first (DECISIONS 5-U6). Anyone can see here that
    somebody else tried their password; the hall's login log is for administrators only.
    """
    rows = LoginLog.objects.filter(user=request.user).order_by("-timestamp")[:MY_LOGINS_SHOWN]
    return Response(LoginLogSerializer(rows, many=True).data)


@extend_schema(
    request=ChangePasswordSerializer,
    responses={200: ChangePasswordResponseSerializer, 400: ChangePasswordRefusalSerializer},
)
@api_view(["POST"])
@permission_classes([IsAuthenticated])
def change_password(request):
    """
    POST /api/v1/auth/change-password/
    Change password — requires old password verification. Every OTHER device is signed out
    at once (refresh tokens blacklisted, `session_version` bumped so their access tokens stop
    working too). This device keeps its login: send its `refresh` token and the response
    carries a new `access` / `refresh` pair to swap in. No `refresh` -> this device is signed
    out as well and the response has no tokens.
    """
    # A wrong current password spends the SAME budget as a wrong login password (`login_budget.py`):
    # a stolen session must not get unlimited guesses at the password here.
    ip = _get_client_ip(request)
    locked = _password_tries_spent(ip)
    if locked is not None:
        return locked
    serializer = ChangePasswordSerializer(data=request.data, context={"request": request})
    try:
        serializer.is_valid(raise_exception=True)
    except DRFValidationError as exc:
        if "old_password" in exc.detail:
            login_budget.wrong(cache, ip)
        else:
            login_budget.right(cache, ip)
        raise
    login_budget.right(cache, ip)

    user = request.user
    current = None
    raw = serializer.validated_data.get("refresh")
    if not raw and refresh_cookie.wants_cookie(request):
        raw, _refusal = refresh_cookie.from_cookie(request)  # Origin 不对 = 没带:这台也退出
    if raw:
        try:
            current = RefreshToken(raw)
        except TokenError:
            current = None
        if current is None or str(current.payload.get("user_id")) != str(user.pk):
            raise DRFValidationError({"refresh": ["刷新令牌无效"]})

    # 这台设备的登录设备行留着(其余在 `end_sessions` 里标成已退出);没带刷新令牌 = 这台也退出。
    keep = None
    if current is not None:
        keep = signin_sessions.session_of(current) or signin_sessions.start(user, request, officer_app=bool(
            current.payload.get("officer_app")))
    with transaction.atomic():
        set_officer_password(user, serializer.validated_data["new_password"])
        end_sessions(user, keep_session=keep)
        end_push_registrations(user, keep_token=serializer.validated_data.get("token", ""))
        _audit(user, "官员修改密码,其他设备已退出", request=request,
               changes={"password_changed": True, "sessions_revoked": True})

    body = {"detail": "密码修改成功"}
    if current is not None:
        body.update(reissue_for_device(user, current, keep))
    return refresh_cookie.move_to_cookie(request, Response(body))


def _reset_refusal(error, code, http_status, retry_after=None, **extra):
    """A refusal of the email-reset endpoints: a problem with its `code`, plus
    `retry_after` when throttled. Clients branch on `code`; see
    `PasswordResetRefusalSerializer` for the full set."""
    headers = None
    if retry_after is not None:
        extra["retry_after"] = retry_after
        headers = {"Retry-After": str(retry_after)}
    return problem(http_status, code, error, headers=headers, **extra)


def _rate_limited(retry_after):
    return _reset_refusal(
        "请求过于频繁，请稍后再试", "rate_limited", status.HTTP_429_TOO_MANY_REQUESTS, retry_after
    )


def _throttle_wait(request, throttles):
    """Whole seconds until every refusing throttle would admit `request`, or
    None when none refuses. All are consulted, as DRF's `check_throttles` does.

    The two reset views declare `@throttle_classes([])` and call this instead,
    so the default anonymous throttle's 429 carries `code` and `retry_after`
    too rather than DRF's bare `{detail}`."""
    waits = [t.wait() or 1 for t in throttles if not t.allow_request(request, None)]
    return max(1, math.ceil(max(waits))) if waits else None


#: The only role that may reset its own password by email (2026-09 product
#: decision). Officers have their own email flow (a one-hour link, verified
#: addresses only: `officer_reset.py`, 2026-10-09) and `password_help_request`.
SELF_RESET_ROLE = UserRole.SOUL


def _run_reset_code_mail(token):
    from django.db import close_old_connections

    from .tasks import send_reset_code_mail

    try:
        send_reset_code_mail.run(token)
    except Exception:
        logger.error("password reset mail could not be sent", exc_info=False)
    finally:
        close_old_connections()


@extend_schema(
    request=ResetPasswordSerializer,
    responses={
        # 200 for an address with no account too — the view returns the same
        # body deliberately, so the document must not promise a 404 that
        # would tell an enumerator the difference.
        200: DetailResponseSerializer,
        429: PasswordResetRefusalSerializer,
    },
)
@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([])
def reset_password_request(request):
    """
    POST /api/v1/auth/reset-password/
    Forgot password — generate 6-digit code and send to email.
    Stores code in Redis cache with 5-minute TTL.
    """
    from django.core.cache import cache

    from apps.core.throttling import AnonRateThrottle

    from .throttles import PasswordResetThrottle

    # BOTH limits run BEFORE the lookup, and both refuse identically.
    #
    # The address counter used to sit *below* the `matches != 1` early return,
    # so only a registered address was ever counted: ask four times and a
    # registered address answered 429 while an unregistered one answered 200
    # forever. The limiter was a registration oracle — for exactly the question
    # the comment below says this endpoint refuses to answer (BP-03).
    #
    # The per-IP half is new. An address counter bounds how often one mailbox
    # is flooded; it does nothing about one client walking a list of addresses,
    # which is the enumeration itself. `PasswordResetThrottle` is keyed by
    # `apps/core/client_ip.py`, so rotating `X-Forwarded-For` does not reset it.
    #
    # Every 429 here says when to come back (`retry_after`). That number is a
    # function of this client's and this address's request history only —
    # both counters run before the lookup — so it discloses nothing either.
    wait = _throttle_wait(request, [AnonRateThrottle(), PasswordResetThrottle()])
    if wait is not None:
        return _rate_limited(wait)

    serializer = ResetPasswordSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)

    # Case-folded once, here and in `set_new_password`: the rate buckets, the code's own key
    # and the lookup all agree, so `Soul@Example.com` neither dodges a limit nor silently
    # gets no mail (the lookup below is `iexact`, as the unique index on `User.email` is).
    email = serializer.validated_data["email"].strip().lower()
    rate_limit_key = f"pwd_reset_rate:{email.strip().lower()}"
    # When that window ends, as an epoch second — the counter's own TTL is not
    # readable through Django's cache API (as in `LoginView.post`).
    until_key = f"pwd_reset_rate_until:{email.strip().lower()}"
    attempts = cache.get(rate_limit_key, 0)
    if attempts >= MAX_RESET_REQUESTS_PER_ADDRESS:
        until = cache.get(until_key)
        return _rate_limited(
            max(1, math.ceil(until - time.time())) if until else RESET_REQUEST_WINDOW_SECONDS
        )
    _count(cache, rate_limit_key, RESET_REQUEST_WINDOW_SECONDS)
    cache.set(until_key, time.time() + RESET_REQUEST_WINDOW_SECONDS, timeout=RESET_REQUEST_WINDOW_SECONDS)

    # Check if user exists (but always return success for security)
    #
    # `.filter()[:2]`, not `.get()`. Since authentication 0016 `User.email`
    # is unique among live rows (case-insensitively), and `User.objects` sees only
    # live rows, so more than one match should no longer happen; exactly-one is
    # kept because a `.get()` that ever did meet two would be an uncaught 500.
    # The one row is kept (not just counted) because the mail's language is
    # chosen from it — see `apps/authentication/mail.py::mail_locale`.
    #
    # A soul's address gets here only through `sync_login_email`
    # (apps/soul_accounts/services.py), which copies the soul's contact email to
    # its current account and skips an address another account already holds. A
    # family sharing one contact address therefore resets through the first
    # account that got it; the others are flagged `email_not_synced` for the hall.
    #
    # Zero and many are both answered with the same success sentence as one: this
    # endpoint deliberately does not disclose whether an address is registered,
    # and "your address is ambiguous" would disclose it.
    #
    # SOUL ACCOUNTS ONLY. This six-digit code is the souls' path; officers reset
    # through `/auth/officer-reset/request/` (a link, verified addresses only)
    # or page their administrator via `/auth/password-help/`. An officer's
    # address is therefore treated exactly like an unregistered one here — same statements, same body —
    # so this endpoint does not become an "is this an officer?" oracle either.
    matches = list(User.objects.filter(email__iexact=email, role=SELF_RESET_ROLE, is_active=True)[:2])
    # A code is stored for EVERY address, registered or not (secure 6 digits, 5-minute TTL).
    # `set_new_password` answers "expired" when no code is live and "wrong" when one is, and
    # counts guesses against it; storing a code only for registered addresses made those two
    # answers an account-existence oracle. An address with no single account gets a code
    # nobody was ever sent, so every later answer is the same as for a real one.
    code = f"{secrets.randbelow(900000) + 100000:06d}"
    cache.set(f"pwd_reset:{email}", code, timeout=300)
    # BP-12: the code goes to the mailbox only — never the log, never the response, never the broker.
    # perf-audit A4 (2026-10-30): SMTP used to run here, up to 10 s, and only for a registered address — the
    # slower answer was itself the oracle the identical bodies exist to hide. Now every address takes the same
    # statements: one outbox entry under a random token, one enqueue of that token. The worker reads the code from
    # the cache and sends it, or, for an entry with no user, sends nothing.
    from .tasks import RESET_OUTBOX_SECONDS, reset_outbox_key, send_reset_code_mail

    token = secrets.token_urlsafe(16)
    cache.set(reset_outbox_key(token), {"user_id": matches[0].pk if len(matches) == 1 else None, "email": email},
              timeout=RESET_OUTBOX_SECONDS)
    try:
        send_reset_code_mail.delay(token)
    except Exception:
        # Broker down: off the request thread, for every address alike (same as officer-reset/request/).
        threading.Thread(target=_run_reset_code_mail, args=(token,), daemon=True).start()

    return Response({"detail": "验证码已发送到邮箱"})


@extend_schema(
    request=SetNewPasswordSerializer,
    responses={
        200: PasswordResetDoneSerializer,
        400: PasswordResetRefusalSerializer,
        404: PasswordResetRefusalSerializer,
        409: PasswordResetRefusalSerializer,
        429: PasswordResetRefusalSerializer,
    },
)
@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([])
def set_new_password(request):
    """
    POST /api/v1/auth/set-new-password/
    Set new password via email + verification code from Redis.

    Every refusal carries a stable `code` (`PASSWORD_RESET_REFUSAL_CODES`);
    the `error` sentence is for people and may change. A field-validation 400
    is DRF's `{field: [...]}` shape instead.
    """
    from apps.core.throttling import AnonRateThrottle

    wait = _throttle_wait(request, [AnonRateThrottle()])
    if wait is not None:
        return _rate_limited(wait)

    serializer = SetNewPasswordSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)

    email = serializer.validated_data["email"].strip().lower()
    code = serializer.validated_data["code"]
    new_password = serializer.validated_data["new_password"]

    # Verify code from Redis
    cached_code = cache.get(f"pwd_reset:{email}")

    if cached_code is None:
        return _reset_refusal("验证码已过期,请重新获取", "reset_code_expired", status.HTTP_400_BAD_REQUEST)

    # Cap the number of GUESSES, not just the number of codes sent.
    #
    # `reset_password_request` above limits sending to 3 per 5 minutes per
    # address. Nothing limited *checking*: a wrong code returned 400 and left
    # the code live for its full 5-minute TTL, so the only ceiling on guessing
    # was `AnonRateThrottle` (60/min) — which, until IS-01, DRF keyed on the
    # client's own `X-Forwarded-For`, so rotating one header reset it. The code
    # is six digits; an unmetered guesser is the whole attack. (That throttle
    # now keys on `apps/core/client_ip.py`; this counter is still the limit
    # that matters, because it is per address rather than per client.)
    #
    # On the last allowed failure the CODE IS DELETED, not merely rejected.
    # Counting alone would leave a live code and let the attacker wait out the
    # counter; deleting forces a new request, which is itself rate-limited.
    #
    # The counter is bumped BEFORE the code is compared, atomically. Reading it, comparing, then writing `tries + 1` let N parallel
    # guesses all read the same value and spend one try between them.
    attempts_key = f"pwd_reset_tries:{email}"
    tries = _count(cache, attempts_key, 300, sliding=False)  # 300 s is the code's own TTL: the counter must outlive it
    if tries > MAX_RESET_CODE_ATTEMPTS:
        cache.delete(f"pwd_reset:{email}")
        cache.delete(attempts_key)
        # No `retry_after`: there is nothing to wait for. The code is gone and
        # only a new one (`reset-password`, itself limited) helps.
        return _reset_refusal(
            "验证码错误次数过多,请重新获取", "reset_code_attempts_exceeded", status.HTTP_429_TOO_MANY_REQUESTS
        )

    def wrong():
        # How many more checks this code will take: the App says 「还可以再试 N 次」.
        # Zero means the next submission, right or wrong, is `reset_code_attempts_exceeded`.
        return _reset_refusal(
            "验证码错误", "reset_code_wrong", status.HTTP_400_BAD_REQUEST,
            attempts_left=MAX_RESET_CODE_ATTEMPTS - tries,
        )

    if not secrets.compare_digest(str(cached_code), code):
        return wrong()

    # Correct code: the counter has no further job, and leaving it would let a
    # previous run's failures shorten the next legitimate reset.
    cache.delete(attempts_key)

    # Get user
    #
    # A code exists for addresses with no single live soul account too (see
    # `reset_password_request`), but nobody was ever sent it, so reaching here with one is a
    # lucky guess at a six-digit number. It is answered as an ordinary wrong code — "no such
    # account" / "ambiguous address" would turn that guess into the oracle the fake code closes.
    #
    # Restricted to soul accounts like `reset_password_request`: a code that
    # somehow exists for an officer's address (one issued before this rule,
    # or planted by anything else that writes the key) must not change an
    # officer's password.
    users = list(User.objects.filter(email__iexact=email, role=SELF_RESET_ROLE, is_active=True)[:2])
    if len(users) != 1:
        return wrong()
    user = users[0]

    # Validate password strength
    reasons = weak_password_reasons(new_password, user)
    if reasons:
        return _reset_refusal(
            " ".join(r["message"] for r in reasons), "weak_password", status.HTTP_400_BAD_REQUEST,
            errors=reason_errors(reasons),
        )

    # Set new password — through the same path as a soul changing its initial
    # password, so the reset also ends the initial-password lifecycle: not
    # forced to change it again, and an initial password that had already
    # lapsed no longer makes `soul_accounts.services.authenticate` refuse the new one.
    # 「其他设备上的登录已全部退出」: every refresh token this account holds is
    # blacklisted there. An access token already issued lives out its lifetime
    # (`ACCESS_TOKEN_LIFETIME`, 30 minutes by default) and cannot be renewed.
    from apps.authentication.passwords import end_sessions
    from apps.soul_accounts.models import SoulAccount
    from apps.soul_accounts.services import mark_login_email_verified, set_password_chosen_by_soul

    mark_login_email_verified(user, email)  # the code reached this address: it may now sign in with it
    account = SoulAccount.objects.filter(user=user).first()  # no soul join: control's mirror of it lags the shard (soul_accounts.views.scoped_accounts)
    if account is not None:
        account.user = user
        set_password_chosen_by_soul(account, new_password)
    else:  # a SOUL-role user with no soul account (none are created that way now)
        user.set_password(new_password)
        user.save(update_fields=["password"])
        end_sessions(user)

    # Invalidate the code
    cache.delete(f"pwd_reset:{email}")

    # S2: the number goes back with the success; the App fills the sign-in page (`PasswordResetDoneSerializer`).
    body = {"detail": "密码重置成功"}
    if account is not None:
        body["soul_code"] = account.soul.soul_code
    return Response(body)


#: The one body `password_help_request` ever answers 200 with. A module
#: constant so the tests compare against the thing itself.
PASSWORD_HELP_ACCEPTED = {"detail": "请求已受理"}


@extend_schema(
    request=None,
    responses={200: PublicCivilizationSerializer(many=True)},
)
@api_view(["GET"])
@authentication_classes([])
@permission_classes([AllowAny])
def civilizations_view(request):
    """
    GET /api/v1/auth/civilizations/
    The login page's civilization rows: active tenants that speak for a
    civilization, in the order the civilizations are declared.

    Public (the page is shown before anyone signs in) and therefore minimal —
    see `PublicCivilizationSerializer`. No authentication at all, so a stale
    access token left in the tab cannot turn the login page's list into a 401.
    """
    from apps.souls.models import TENANT_CIVILIZATION, Civilization
    from apps.tenants.models import Tenant

    order = {value: i for i, value in enumerate(Civilization.values)}
    tenants = Tenant.objects.filter(is_active=True, code__in=TENANT_CIVILIZATION).only("code")
    rows = sorted(
        ({"code": t.code, "civilization": TENANT_CIVILIZATION[t.code].value} for t in tenants),
        key=lambda row: order[row["civilization"]],
    )
    return Response(PublicCivilizationSerializer(rows, many=True).data)


@extend_schema(
    request=PasswordHelpRequestSerializer,
    responses={
        # One 200 body for every username — existing, unknown, inactive, a
        # soul account. See the view.
        200: DetailResponseSerializer,
        400: OpenApiTypes.OBJECT,
        429: ProblemSerializer,
    },
)
@api_view(["POST"])
@authentication_classes([])
@permission_classes([AllowAny])
def password_help_request(request):
    """
    POST /api/v1/auth/password-help/
    「忘记密码」 on a console whose accounts an administrator opens: the
    officers of the account's tenant who hold user.manage (ADMIN by default) get an in-app
    notification and an audit row is written. No code, no link, no mail — the
    recipient resets the password through user management as they would anyway.

    NO USER ENUMERATION, BY CONSTRUCTION. This view never reads the user
    table. The per-IP limit is counted before anything else and refuses
    every username identically; then the username is handed to
    `tasks.notify_password_help`, which does the lookup in the worker, and
    the same body goes back. Known and unknown usernames take the same path
    through this function, statement for statement.
    """
    from apps.core.client_ip import get_client_ip

    from .throttles import PasswordHelpThrottle

    too_frequent = problem(status.HTTP_429_TOO_MANY_REQUESTS, None, "请求过于频繁，请稍后再试")
    if not PasswordHelpThrottle().allow_request(request, None):
        return too_frequent

    serializer = PasswordHelpRequestSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    username = serializer.validated_data["username"]

    # NO PER-USERNAME LIMIT (removed 2026-09-25, product owner's decision).
    # There was one — 3 per hour per username, counted here — and it was a
    # denial of service aimed at somebody else: anyone could send three
    # requests naming a colleague and that colleague's own 「忘记密码」 then
    # answered 429 for an hour. The per-IP throttle above bounds how many
    # usernames one client can try, which is what an enumerator needs; a
    # username counter bounded only the account's real owner.

    # One row for every username alike, and the worker reads the user table (apps/scheduler/jobs.py). With the broker
    # down the row waits for the sweep, so nothing the page says was delivered is dropped.
    enqueue("authentication.notify_password_help", username=username, ip_address=get_client_ip(request),
            user_agent=request.META.get("HTTP_USER_AGENT", "")[:500])

    return Response(PASSWORD_HELP_ACCEPTED)


@extend_schema(
    methods=["GET"],
    request=None,
    responses={200: UserPreferencesSerializer},
)
@extend_schema(
    methods=["PATCH"],
    request=UserPreferencesSerializer,
    responses={200: UserPreferencesSerializer, 400: OpenApiTypes.OBJECT},
)
@api_view(["GET", "PATCH"])
@permission_classes([IsAuthenticated])
def preferences_view(request):
    """
    GET   /api/v1/auth/profile/preferences/ — the caller's own preferences
    PATCH /api/v1/auth/profile/preferences/ — merge into them

    Always `request.user`. There is no id in the path or the body to address
    anyone else by, and an unknown key (a `user`, say) is a 400 rather than
    ignored — see `UserPreferencesSerializer`.
    """
    user = request.user
    if request.method == "PATCH":
        serializer = UserPreferencesSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        before = user.preferences or {}
        changes = dict(serializer.validated_data)
        if "notifications" in changes:
            changes["notifications"] = notification_categories.merge(user, changes["notifications"])
        user.preferences = {**before, **changes}
        user.save(update_fields=["preferences"])
    return Response(UserPreferencesSerializer(_preferences_with_defaults(user)).data)


def _preferences_with_defaults(user):
    """Every declared key present — the field's default where unset, else null — so a client reads one shape."""
    stored = user.preferences or {}
    out = {
        name: stored.get(name, None if field.default is empty else field.default)
        for name, field in UserPreferencesSerializer().fields.items()
    }
    out["notifications"] = notification_categories.resolved(user)  # the whole table, locked cells on
    return out
