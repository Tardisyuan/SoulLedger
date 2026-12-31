"""官员侧:`/api/v1/soul-accounts/`。

权限码:`soul_account.read`(列表、账号链、待交付列表)、`soul_account.manage`(开通、
重置、查看一次明文、标记交付、重试发送);转生申请的「是否跨文明」用 `workflow.approve`
并要求调用者正是初审节点指定的审批人。租户隔离全部经 `scope_to_tenant(field="soul__home_tenant")`:
账号、初始密码与转生申请属于灵魂的**原属**租户(2026-09-17:跨文明调拨是暂居)。灵魂暂居他乡时,
原属租户照常管理它的账号、审批它的转生申请;暂居租户看不到这三样。
四个列表(账号、待交付凭据、转生申请、缩短冷却)再按调用者能看到的灵魂收窄(审计 P-10,用户 2026-11-11,
`DataScopeFilter.through_soul`);详情、计数与按 id 的动作经 `get_queryset` / `get_object` 走同一个 queryset。
"""
from django.db import transaction
from django.db.models import Case, DateTimeField, DurationField, ExpressionWrapper, F, IntegerField, Q, Value, When
from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, extend_schema
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import problem
from apps.core.shard_reads import CONTROL_ALIAS, cut_over, with_fanout, write_cut
from apps.core.tenant import may_act_for_hall, scope_to_tenant
from apps.core.viewsets import CodenameViewSetMixin
from apps.perm.filters import DataScopeFilter
from apps.soul_accounts import mfa, rebirth
from apps.soul_accounts import services as svc
from apps.soul_accounts.models import (
    AccountOrigin,
    CooldownShorteningRequest,
    CooldownShorteningStatus,
    InitialCredential,
    RebirthApplication,
    SoulAccount,
)
from apps.soul_accounts.serializers import (
    BatchResetRequestSerializer,
    BatchResetResponseSerializer,
    CooldownShorteningApproveSerializer,
    CooldownShorteningCountsSerializer,
    CooldownShorteningRejectSerializer,
    CrossCivilizationDecisionSerializer,
    InitialCredentialSerializer,
    OfficerCooldownShorteningSerializer,
    OfficerRebirthApplicationSerializer,
    ProvisionRequestSerializer,
    ResetRequestSerializer,
    RevealedCredentialSerializer,
    SoulAccountSerializer,
    SoulCredentialSlipSerializer,
    SoulErrorSerializer,
    SoulMfaResetRequestSerializer,
)


def scoped_accounts(souls, *, pk=None, soul=None):
    """The accounts of `souls` -- the caller's queryset of the souls it may see (`scope_to_tenant` on `home_tenant`,
    and its data scope where it applies) -- narrowed to account `pk` / soul `soul` when given. Not joined to the soul
    on control: control holds a mirror of a write-cut civilization's souls that lags the shard by up to a sync
    (sharding stage 4), so a soul created a minute ago is not there yet and the join answered 404. The souls are read
    where the router reads them (their masters, or the hall's shard), the accounts on control by those souls' ids;
    `soul` is prefetched the same way."""
    from django.core.exceptions import ValidationError

    accounts = SoulAccount.objects.all()
    try:
        if pk is not None:
            accounts = accounts.filter(pk=pk)
        if soul:
            accounts = accounts.filter(soul_id=soul)
        # ponytail: an unnarrowed list reads every account's soul id (one IN list); page by soul if halls grow huge.
        wanted = list(accounts.values_list("soul_id", flat=True))
    except (ValidationError, ValueError):  # a malformed id names no account
        wanted = []
    visible = list(souls.filter(pk__in=wanted).values_list("pk", flat=True))
    return (SoulAccount.objects.filter(soul_id__in=visible)
            .select_related("user", "mfa").prefetch_related("soul").order_by("soul_id", "cycle"))


def _hall_souls(request):
    """Souls whose home is the caller's hall (`Soul.objects`: not in the recycle bin)."""
    from apps.souls.models import Soul

    return scope_to_tenant(Soul.objects.all(), request, field="home_tenant")


def _apply_contacts(soul, data):
    svc.apply_contacts(soul, data.get("contact_email", ""), data.get("contact_phone", ""))


def refuse_unless_home_hall(request, soul):
    """初始密码与两步验证只由灵魂的原属殿办;殿里没有在任殿管理员时由系统管理员代办,审计写明(用户 2027-01-01)。"""
    if not may_act_for_hall(request.user, soul.home_tenant_id):
        raise svc.SoulAccountError("只有本殿官员能办理;殿里没有殿管理员时由系统管理员代办。", "not_home_hall", 403)


class SoulAccountViewSet(CodenameViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """账号链:`GET /soul-accounts/accounts/?soul=<uuid>` 按 cycle 升序给出该灵魂各世账号。"""

    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "soul_account"
    extra_permissions = {
        "list": ["soul_account.read"],
        "retrieve": ["soul_account.read"],
        "provision": ["soul_account.manage"],
        "reset_credential": ["soul_account.manage"],
        "batch_reset_credential": ["soul_account.manage"],
    }
    serializer_class = SoulAccountSerializer
    queryset = SoulAccount.objects.all()
    filterset_fields = ["soul", "cycle"]

    def get_queryset(self):
        # 回收站里的灵魂不上官员列表(只隐藏,账号与凭据的状态不动;恢复后原样回来)。
        from apps.souls.models import Soul

        souls = scope_to_tenant(Soul.objects.all(), self.request, field="home_tenant")
        return scoped_accounts(DataScopeFilter.through_soul(self.request, souls, soul_path=""),
                               pk=self.kwargs.get("pk"), soul=self.request.query_params.get("soul"))

    @extend_schema(request=ProvisionRequestSerializer,
                   responses={201: SoulAccountSerializer, 200: SoulAccountSerializer, 404: SoulErrorSerializer,
                              409: SoulErrorSerializer})
    @action(detail=False, methods=["post"])
    def provision(self, request):
        """手动开通。本世已有账号时幂等返回 200,不重发密码、**不改联系方式**;要新密码用 reset_credential。

        灵魂按调用者的数据范围选(F-ACCT-01):此前只按殿,受限官员可给范围外的灵魂开号,
        或把它已有账号的登录邮箱换成自己的再走邮箱重置接管;事务提交后 `get_queryset` 才按范围找不到它,答 500。"""
        from apps.souls.models import Soul

        body = ProvisionRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        souls = DataScopeFilter.filter_queryset(
            request, scope_to_tenant(Soul.objects.all(), request, field="home_tenant"), Soul)
        soul = souls.filter(pk=body.validated_data["soul_id"]).first()
        if soul is None:
            return problem(404, "not_found", "灵魂不存在。")
        with transaction.atomic():
            locked = Soul.lock(soul.pk)
            if not SoulAccount.objects.filter(soul=locked, cycle=locked.life_index).exists():
                _apply_contacts(soul, body.validated_data)
            account, created = svc.provision_account(
                soul, AccountOrigin.OFFICER, actor=request.user, request=request)
        account = scoped_accounts(DataScopeFilter.through_soul(request, _hall_souls(request), soul_path=""),
                                  pk=account.pk).get()
        return Response(SoulAccountSerializer(account).data, status=201 if created else 200)

    @extend_schema(request=ResetRequestSerializer,
                   responses={200: InitialCredentialSerializer, 409: SoulErrorSerializer})
    @action(detail=True, methods=["post"], url_path="reset-credential")
    def reset_credential(self, request, pk=None):
        account = self.get_object()
        refuse_unless_home_hall(request, account.soul)
        body = ResetRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        with transaction.atomic():
            _apply_contacts(account.soul, body.validated_data)
            credential = svc.reset_credential(account, actor=request.user, request=request)
        credential.refresh_from_db()
        return Response(InitialCredentialSerializer(credential).data)

    @extend_schema(request=BatchResetRequestSerializer, responses={200: BatchResetResponseSerializer})
    @action(detail=False, methods=["post"], url_path="batch-reset-credential")
    def batch_reset_credential(self, request):
        """批量重置过期的初始密码(4-D2)。每个账号各自一个事务,一个不成不影响别的;逐个答结果,**不含密码**。"""
        body = BatchResetRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        wanted = list(dict.fromkeys(body.validated_data["accounts"]))
        found = {a.pk: a for a in self.get_queryset().filter(pk__in=wanted)}
        results = []
        for pk in wanted:
            account, code = found.get(pk), None
            if account is None:
                results.append({"account": pk, "soul_name": None, "code": "not_found"})
                continue
            try:
                refuse_unless_home_hall(request, account.soul)
                svc.reset_credential(account, actor=request.user, request=request, only_expired=True)
            except svc.SoulAccountError as exc:
                code = exc.code
            results.append({"account": pk, "soul_name": account.soul.name, "code": code})
        return Response(BatchResetResponseSerializer({"results": results}).data)


class SoulAccountMfaResetView(APIView):
    """`POST /soul-accounts/accounts/{id}/reset-mfa/`:官员替灵魂关闭两步验证。

    码名 `souls.mfa_reset`(默认只 ADMIN,其它角色由管理员授予),不是 soul_account.manage。
    **只关不开**;理由必填并写进审计行;只有灵魂的**原属殿**的官员能做,殿里没有在任殿管理员时
    由上级管理员代办(用户 2027-01-01);关闭后灵魂收到一条通知。"""

    permission_classes = [TenantPermission, CodenamePermission]

    def get_required_permissions(self):
        return ["souls.mfa_reset"]

    @extend_schema(request=SoulMfaResetRequestSerializer,
                   responses={200: SoulAccountSerializer, 400: OpenApiResponse(description="字段校验失败"),
                              403: SoulErrorSerializer, 404: OpenApiResponse(description="账号不存在或不在本殿"),
                              409: SoulErrorSerializer})
    def post(self, request, pk):
        accounts = scoped_accounts(_hall_souls(request), pk=pk)
        account = get_object_or_404(accounts, pk=pk)
        refuse_unless_home_hall(request, account.soul)
        body = SoulMfaResetRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        mfa.reset_by_officer(account, actor=request.user, reason=body.validated_data["reason"], request=request)
        return Response(SoulAccountSerializer(accounts.get(pk=account.pk)).data)


class InitialCredentialViewSet(CodenameViewSetMixin, mixins.ListModelMixin, mixins.RetrieveModelMixin,
                               viewsets.GenericViewSet):
    """待交付:`GET /soul-accounts/credentials/?status=PENDING`。"""

    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "soul_account"
    extra_permissions = {
        "list": ["soul_account.read"],
        "retrieve": ["soul_account.read"],
        "reveal": ["soul_account.manage"],
        "mark_delivered": ["soul_account.manage"],
        "retry": ["soul_account.manage"],
        "print_slip": ["soul_account.manage"],
    }
    serializer_class = InitialCredentialSerializer
    queryset = InitialCredential.objects.all()
    filterset_fields = ["status", "soul", "account"]

    def get_object(self):
        credential = super().get_object()
        if self.action != "retrieve":
            refuse_unless_home_hall(self.request, credential.soul)
        return credential

    def filter_queryset(self, queryset):
        queryset = super().filter_queryset(queryset)
        if self.action == "list" and self.request.query_params.get("reset_due") == "true":
            return svc.undelivered_initial_passwords(queryset, until=timezone.now())
        return queryset

    @extend_schema(parameters=[OpenApiParameter(
        "reset_due", OpenApiTypes.BOOL, description="只要初始密码已过期、灵魂还没改过密码的(可批量重置的那些)。")])
    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)

    def get_queryset(self):
        changed = svc.expire_due_credentials() + svc.release_stalled_credentials()
        # 回收站里的灵魂不上待交付列表,也看不了明文、打不了交付单(只隐藏,凭据状态不动;恢复后原样回来)。
        # Every leg (stage 3): a credential lives with its soul's current hall, and the home hall lists it --
        # another civilization's, while the soul resides there.
        qs = with_fanout(InitialCredential.objects.filter(soul__is_deleted=False).select_related(
            "soul", "account__user", "revealed_by", "delivered_by"))
        lagging = set(cut_over()) - set(write_cut())
        if lagging and (changed or with_fanout(svc.credentials_awaiting_housekeeping()).exists()):
            # The sweeps write a row on its master: control for a civilization read from its shard but not yet
            # written there (stage 3), whose shard has their result only after the next sync. Until then the list
            # reads the rows where they were written, not the shard's stale QUEUED / open ones. Once every read-cut
            # civilization writes to its shard the shards are the masters and the list reads them: control's copy
            # is a mirror stage 5 deletes (PREP-stage5 M9).
            qs = qs.using(CONTROL_ALIAS)
        return DataScopeFilter.through_soul(self.request, scope_to_tenant(qs, self.request, field="soul__home_tenant"))

    @extend_schema(request=None, responses={200: RevealedCredentialSerializer, 409: SoulErrorSerializer,
                                            410: SoulErrorSerializer})
    @action(detail=True, methods=["post"])
    def reveal(self, request, pk=None):
        credential = self.get_object()
        credential, password = svc.reveal_credential(credential.pk, actor=request.user, request=request)
        response = Response({"soul_code": credential.soul.soul_code, "password": password,
                             "expires_at": credential.expires_at})
        response["Cache-Control"] = "no-store"
        return response

    @extend_schema(request=None, responses={200: SoulCredentialSlipSerializer, 409: SoulErrorSerializer})
    @action(detail=True, methods=["post"], url_path="print-slip")
    def print_slip(self, request, pk=None):
        """交付单要印的内容(灵魂名、编号、殿、有效期、官员、打印时间)+ 一条 `credentials.print_slip` 审计。
        **绝不含密码,不改状态**;待交付 / 已查看 / 已交付可打,过期与作废 409。"""
        credential = self.get_object()
        slip = svc.print_slip(credential.pk, actor=request.user, request=request)
        response = Response(SoulCredentialSlipSerializer(slip).data)
        response["Cache-Control"] = "no-store"
        return response

    @extend_schema(request=None, responses={200: InitialCredentialSerializer, 409: SoulErrorSerializer})
    @action(detail=True, methods=["post"], url_path="mark-delivered")
    def mark_delivered(self, request, pk=None):
        credential = self.get_object()
        credential = svc.mark_delivered(credential.pk, actor=request.user, request=request)
        return Response(InitialCredentialSerializer(credential).data)

    @extend_schema(request=None, responses={200: InitialCredentialSerializer, 409: SoulErrorSerializer})
    @action(detail=True, methods=["post"])
    def retry(self, request, pk=None):
        credential = self.get_object()
        credential = svc.retry_credential(credential.pk, actor=request.user, request=request)
        return Response(InitialCredentialSerializer(credential).data)


class OfficerRebirthApplicationViewSet(CodenameViewSetMixin, viewsets.ReadOnlyModelViewSet):
    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "workflow"
    extra_permissions = {
        "list": ["workflow.read"],
        "retrieve": ["workflow.read"],
        "cross_civilization": ["workflow.approve"],
    }
    serializer_class = OfficerRebirthApplicationSerializer
    queryset = RebirthApplication.objects.all()
    filterset_fields = ["status", "soul"]

    def get_queryset(self):
        qs = RebirthApplication.objects.select_related(
            "soul__tenant", "soul__home_tenant", "workflow__current_node", "appeal_workflow__current_node"
        )
        qs = scope_to_tenant(qs, self.request, field="soul__home_tenant")
        if self.action == "cross_civilization":
            # 只有初审节点指定的审批人能写(`cross_civilization_refusal`),而「待我审批」本来就不受数据范围限制
            # (`data_scope._awaiting_me`):范围外的灵魂照样派到他这一站。这里再套范围,他在官员端批准初审就
            # 先撞 404,整个批准中止(F-OFF-02,2026-11-12)。殿级隔离仍在。
            return qs
        return DataScopeFilter.through_soul(self.request, qs)

    @extend_schema(request=CrossCivilizationDecisionSerializer,
                   responses={200: OfficerRebirthApplicationSerializer, 400: SoulErrorSerializer,
                              403: SoulErrorSerializer, 409: SoulErrorSerializer})
    @action(detail=True, methods=["post"], url_path="cross-civilization")
    def cross_civilization(self, request, pk=None):
        application = self.get_object()
        body = CrossCivilizationDecisionSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        application = rebirth.decide_cross_civilization(
            application.pk, request.user, body.validated_data["cross_civilization"],
            body.validated_data["target_tenant"])
        return Response(OfficerRebirthApplicationSerializer(application, context={"request": request}).data,
                        status=status.HTTP_200_OK)


class OfficerCooldownShorteningViewSet(CodenameViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """缩短冷却申请:与转生申请同一把权限(看 `workflow.read`,决定 `workflow.approve`),同一种租户隔离。"""

    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "workflow"
    extra_permissions = {
        "list": ["workflow.read"],
        "retrieve": ["workflow.read"],
        "counts": ["workflow.read"],
        "approve": ["workflow.approve"],
        "reject": ["workflow.approve"],
    }
    serializer_class = OfficerCooldownShorteningSerializer
    queryset = CooldownShorteningRequest.objects.all()
    filterset_fields = ["status", "soul"]

    def get_queryset(self):
        qs = CooldownShorteningRequest.objects.select_related(
            "soul__home_tenant", "application__soul__home_tenant", "decided_by"
        )
        qs = DataScopeFilter.through_soul(self.request, scope_to_tenant(qs, self.request, field="soul__home_tenant"))
        if self.action != "list":
            return qs
        live_end = Case(When(sort_group=0, then=F("sort_end")), default=None, output_field=DateTimeField())
        return self._grouped(qs).annotate(sort_live_end=live_end).order_by("sort_group", "sort_live_end", "-created_at")

    @staticmethod
    def _grouped(qs):
        """A11 默认顺序,在库里排好,分页才对:待决且冷却未结束的在前、按剩余从少到多;
        待决但冷却已结束的其次;已决定的最后、保持最近提交在前。

        待决的申请不可能已有批准的缩短,所以它的冷却截止 = 终局驳回时刻 + 本殿冷却天数
        (`rebirth._cooldown_end` 的第一项)。天数在 `Tenant.settings` 的 JSON 里、因殿而异,
        这里按本页范围内的殿各发一个 `When`,不依赖 JSON 到整数的方言转换(SQLite 与 PostgreSQL 一致)。
        """
        from datetime import timedelta

        from apps.tenants.models import Tenant

        # The halls by id: a subquery over the requests (a shard's rows) would compile on control and find none.
        tenants = Tenant.objects.filter(pk__in=set(qs.order_by().values_list("soul__home_tenant", flat=True)))
        days = Case(
            *[When(soul__home_tenant=t.pk, then=Value(timedelta(days=rebirth.cooldown_days(t)))) for t in tenants],
            default=Value(timedelta(days=rebirth.DEFAULT_COOLDOWN_DAYS)), output_field=DurationField(),
        )
        end = ExpressionWrapper(F("application__decided_at") + days, output_field=DateTimeField())
        pending = Q(status=CooldownShorteningStatus.PENDING)
        group = Case(
            When(pending & Q(sort_end__gt=timezone.now()), then=Value(0)),
            When(pending, then=Value(1)),
            default=Value(2), output_field=IntegerField(),
        )
        return qs.annotate(sort_end=end).annotate(sort_group=group)

    @extend_schema(responses={200: CooldownShorteningCountsSerializer})
    @action(detail=False, methods=["get"])
    def counts(self, request):
        """筛选签与页签的计数:本租户范围内各状态的申请数(不受分页与筛选影响)。冷却已结束的待决行批不了,
        不算待决定 —— 与官员端待办、角标同一口径(`officer_app/todo.py`,F-OFF-01);列表里仍在,写着「冷却已结束」。"""
        from django.db.models import Count

        rows = self._grouped(self.get_queryset()).exclude(sort_group=1).order_by().values("status").annotate(n=Count("pk"))
        found = {r["status"]: r["n"] for r in rows}
        return Response({s: found.get(s, 0) for s in ("PENDING", "APPROVED", "REJECTED")})

    def _decide(self, request, body, **kwargs):
        row = self.get_object()
        body.is_valid(raise_exception=True)
        row = rebirth.decide_cooldown_shortening(row.pk, request.user, request=request, **kwargs,
                                                 **body.validated_data)
        return Response(OfficerCooldownShorteningSerializer(row).data)

    @extend_schema(request=CooldownShorteningApproveSerializer,
                   responses={200: OfficerCooldownShorteningSerializer, 400: SoulErrorSerializer,
                              409: SoulErrorSerializer})
    @action(detail=True, methods=["post"])
    def approve(self, request, pk=None):
        return self._decide(request, CooldownShorteningApproveSerializer(data=request.data), approve=True)

    @extend_schema(request=CooldownShorteningRejectSerializer,
                   responses={200: OfficerCooldownShorteningSerializer, 400: SoulErrorSerializer,
                              409: SoulErrorSerializer})
    @action(detail=True, methods=["post"])
    def reject(self, request, pk=None):
        return self._decide(request, CooldownShorteningRejectSerializer(data=request.data), approve=False)
