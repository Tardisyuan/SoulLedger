"""
REST views for dispatch app.
"""
from django.db import IntegrityError, transaction
from django.db.models import Prefetch
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.actors.models import Actor
from apps.core.exports import export_csv
from apps.core.idempotency import idempotent
from apps.core.locale import in_request_language
from apps.core.permissions import CodenamePermission
from apps.core.problems import Problem, ProblemSerializer, problem
from apps.core.request_local import clear_current_user, set_current_request, set_current_user
from apps.core.shard_reads import with_fanout
from apps.core.tenant import (
    civilization_halls,
    is_civilization_admin,
    is_hall_less_admin,
    is_tenant_exempt,
    reaches_hall,
    request_civilization,
    request_tenant,
)
from apps.core.tenant_fields import same_tenant_or_404_message
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin, DataScopeViewSetMixin
from apps.dispatch.filters import CrossTenantJudgmentFilter, DispatchFilter
from apps.dispatch.models import (
    CrossTenantJudgment,
    CrossTenantJudgmentParticipant,
    DispatchRecord,
    DispatchStatus,
    JudgmentStatus,
    ParticipantRole,
)
from apps.dispatch.permissions import CrossJudgmentPartyPermission, DispatchPartyPermission
from apps.dispatch.serializers import (
    CrossTenantJudgmentCancelSerializer,
    CrossTenantJudgmentConcludeSerializer,
    CrossTenantJudgmentListSerializer,
    CrossTenantJudgmentOrderSerializer,
    CrossTenantJudgmentParticipateSerializer,
    CrossTenantJudgmentSentenceSerializer,
    CrossTenantJudgmentSerializer,
    DispatchCancelSerializer,
    DispatchDraftSerializer,
    DispatchRecordListSerializer,
    DispatchRecordSerializer,
    DispatchRejectSerializer,
    DispatchReturnSerializer,
    DispatchSubmitSerializer,
    DispatchTargetHallSerializer,
    SeatableActorSerializer,
)
from apps.dispatch.services import (
    CrossTenantJudgmentService,
    DispatchFrozenError,
    DispatchNotCancellableError,
    DispatchService,
    OrderLockedError,
    ResidenceReturnBlockedError,
    WorkflowRunningError,
)
from apps.perm.filters import DataScopeFilter
from apps.realms.serializers import RealmLocalizedSerializer
from apps.tenants.models import Tenant


def _problems(*codes):
    """`{code: ProblemSerializer}` for an action's `responses=`: every refusal here is a problem body."""
    return dict.fromkeys(codes, ProblemSerializer)


def _refused(exc):
    """ValueError → 400 的响应体。带 `code` 的(`TargetHallClosedError`)一并写出,前端照 code 翻译。
    异常带 `http_status` 的(`SoulHasPendingJudgmentError` 是 409)用它。"""
    return problem(getattr(exc, "http_status", status.HTTP_400_BAD_REQUEST), getattr(exc, "code", None), str(exc))


def hide_others_drafts(qs, user):
    """草稿只给发起人看(ADMIN 例外)。别人的草稿从列表、历史、详情与每个详情动作里消失 ——
    `get_object` 读的就是这里,所以对别人的草稿一律 404,不是 403(不承认它存在)。

    `~Q(dispatched_by=user)` 在可空外键上把 `dispatched_by IS NULL` 也算进「不是我的」:
    发起人账号删了的草稿,除 ADMIN 之外谁都看不见。
    """
    from django.db.models import Q

    if is_tenant_exempt(user):
        return qs
    return qs.exclude(Q(status=DispatchStatus.DRAFT) & ~Q(dispatched_by=user))


#: `_not_target_or_403`'s verbs, as the Chinese refusal says them.
_TARGET_ONLY_ZH = {
    "approve": "批准这份调拨", "reject": "驳回这份调拨", "execute": "执行这份调拨", "withdraw approval of": "撤回这份调拨的批准",
}


class DispatchRecordViewSet(CodenameViewSetMixin, DataScopeViewSetMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    DispatchRecord CRUD + actions.
    """
    # CodenamePermission is what finally enforces the codenames below; before
    # it, PermissionMiddleware never saw self.action and they gated nothing.
    #
    # This is the largest move in the tranche, and it is JUDGE that carries it.
    # JUDGE holds no dispatch codename at all — not read, not manage, not any
    # of the three approval actions — so both viewsets close to it entirely,
    # the list included. VIEWER likewise. dispatch.manage is held by ADMIN and
    # GUARDIAN; dispatch.approve/.reject/.execute by ADMIN only, so GUARDIAN
    # keeps proposing and editing and loses the three decisions. (MODERATOR held
    # all of dispatch.* until 2026-11-07, when it became the circle moderator.)
    #
    # The two read moves (GET on this viewset and on CrossTenantJudgmentViewSet,
    # 200 -> 403 for JUDGE and VIEWER) are recorded in
    # apps/perm/test_matrix_snapshot.py::READ_MATRIX, not in the write
    # instrument — which is why the write instrument's prediction of 34 was
    # exact and still not the whole tranche. Note that adopting the unused
    # cross_judgment.* family, flagged as an open decision on the viewset
    # below, would reverse the JUDGE half of both read rows.
    #
    # CLOSED: those three denials WERE walkable around. `status` used to be
    # writable on DispatchRecordSerializer and partial_update maps to
    # dispatch.manage, so GUARDIAN could reach APPROVED, REJECTED and EXECUTED
    # through PATCH, and the record it left was FALSE rather than merely
    # unauthorized: the soul's tenant FK never moved, so a dispatch could read
    # EXECUTED for a soul that never changed hands. PATCH also skipped the
    # "only the target tenant may decide" guard below, which is not a
    # codename at all, and skipped the status state machine entirely.
    #
    # DispatchRecordSerializer now marks `status` and `dispatched_by`
    # read-only and its validate() turns an attempted PATCH of either into an
    # explicit 400 — see its docstring. Status moves only through the actions
    # (submit / approve / reject / execute / cancel / return-home) and the
    # services behind them (sentence-plan dispatch, the cross-civilization
    # saga in apps/dispatch/transfer.py), all by `DispatchRecord.transition_to`;
    # the target-tenant check is the actions' own. (Corrected 2026-11-20: this
    # said approve/reject/execute were the only write path.)
    #
    # See backend/tests/test_perm_write_snapshot_outside_matrix.py, "THE
    # DENIAL THAT CAN BE WALKED AROUND (dispatch)", for how this was
    # characterized before the fix, and its replacement assertions after.
    permission_classes = [DispatchPartyPermission, CodenamePermission]
    # BINARY read / manage, plus the three named approval actions. The dict
    # defines dispatch.read and dispatch.manage as the pair, then
    # dispatch.approve / .reject / .execute on top; it has never had a
    # create/update/delete family, so those three generated codenames existed
    # nowhere. They map to dispatch.manage — the codename that was defined to
    # mean "may alter dispatch records" — leaving approve/reject/execute as
    # the separate privileges they were meant to be.
    permission_codename = "dispatch"
    extra_permissions = {
        'proposed': ['dispatch.read'],
        'history': ['dispatch.read'],
        'export': ['dispatch.export'],
        'approve': ['dispatch.approve'],
        'reject': ['dispatch.reject'],
        'execute': ['dispatch.execute'],
        'return_home': ['dispatch.return'],
        # 草稿与界域选项都属于「发起」,与 create 同一权限。
        'create_draft': ['dispatch.manage'],
        'draft': ['dispatch.manage'],
        'submit': ['dispatch.manage'],
        # 发起方在对方批准前取消:与发起(create)同一权限。
        'cancel': ['dispatch.manage'],
        # 目标殿撤回自己的批准(F-DISP-01):与驳回同一权限。
        'withdraw_approval': ['dispatch.reject'],
        'realm_options': ['dispatch.manage'],
        'target_halls': ['dispatch.manage'],
        'create': ['dispatch.manage'],
        'update': ['dispatch.manage'],
        'partial_update': ['dispatch.manage'],
        'destroy': ['dispatch.manage'],
    }
    queryset = DispatchRecord.objects.select_related(
        "source_tenant", "target_tenant", "soul", "dispatched_by", "decided_by"
    ).all()
    filterset_class = DispatchFilter
    search_fields = DispatchFilter.search_fields
    ordering_fields = DispatchFilter.ordering_fields
    serializer_class = DispatchRecordSerializer

    def get_queryset(self):
        """Fresh queryset each call — avoids TenantManager stale class-attr filter.
        _base_manager is the *unfiltered* manager (all_objects is declared first
        on this model precisely so it takes that role), so reaching for it to
        dodge the contextvar issue also drops the soft-delete filter — deleted
        dispatch records kept appearing in the list. Exclude them explicitly
        rather than going back to `objects`, which would reintroduce the
        contextvar problem this override exists to solve.

        Using _base_manager also means this bypasses DataScopeViewSetMixin's
        tenant filtering entirely (this viewset only lists DataScopeViewSetMixin
        among its bases for the mixin's other behavior — get_queryset is fully
        overridden here), so tenant scoping has to be reapplied explicitly: a
        non-ADMIN could otherwise list every tenant's dispatch records via plain
        GET. A DispatchRecord is inherently cross-tenant (a soul mid-transfer),
        so "the caller's tenant is involved" means either side of the transfer —
        source or target — matching the "only source/target tenant" checks the
        approve/reject/execute actions below already enforce at the object
        level. ADMIN keeps the unfiltered view, consistent with every other
        list in this codebase.
        """
        from django.db.models import Q

        # Every leg once civilizations are cut over (stage 3): a record lives with its source hall, and the
        # target hall -- another civilization's -- lists it too.
        qs = with_fanout(DispatchRecord._base_manager.filter(is_deleted=False).select_related(
            "source_tenant", "target_tenant", "soul", "dispatched_by", "decided_by"
        ))
        user = self.request.user
        if is_tenant_exempt(user):
            return qs
        if is_civilization_admin(user):  # §7.5: either party in its civilization; others' drafts hidden as for a hall
            halls = civilization_halls(request_civilization(self.request))
            return hide_others_drafts(qs.filter(Q(source_tenant__in=halls) | Q(target_tenant__in=halls)), user)
        tenant = getattr(self.request, "tenant", None)
        if not tenant:
            return qs.none()
        # The data scope too (BD-10): the mixin this viewset lists never
        # runs, because this method replaces it rather than calling super().
        qs = qs.filter(Q(source_tenant=tenant) | Q(target_tenant=tenant))
        qs = hide_others_drafts(qs, user)
        return DataScopeFilter.filter_queryset(self.request, qs, DispatchRecord)

    def get_serializer_class(self):
        if self.action == "list":
            return DispatchRecordListSerializer
        return DispatchRecordSerializer

    @idempotent
    def create(self, request, *args, **kwargs):
        """
        Route creation through DispatchService.propose() instead of the
        default ModelViewSet.create() -> serializer.save() path, so the
        business checks it runs (soul belongs to source_tenant, no active
        dispatch for the soul) are enforced before hitting the DB, and its
        side effects (dispatched_by/status/tenant set correctly, target-tenant
        notification, SoulEvent log) actually happen. dispatched_by and status
        are ignored if present in the request body — propose() always sets
        dispatched_by=request.user and status=PROPOSED, so they can't be
        spoofed via payload.

        The app-level "no active dispatch" check in propose() can't fully
        replace the DB's unique_active_dispatch constraint (models.py:86-91):
        two concurrent requests for the same soul can both pass the app-level
        check before either commits, so the DB constraint is still the source
        of truth. IntegrityError from that race is caught here and turned
        into the same 400 response as the ordinary duplicate case.
        """
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        validated = serializer.validated_data

        # BD-02: the source tenant is the requester's, not whatever the body
        # says. `propose()` checks that the soul belongs to `source_tenant`,
        # and that was the only check — so a MODERATOR could name another
        # tenant as source, its soul as the soul, and itself as target, then
        # approve and execute as the target. Three requests, every one 2xx,
        # and the soul was theirs. A transfer is proposed by the tenant that
        # holds the soul; ADMIN keeps the global exemption. 403 like the party
        # checks on approve/reject/execute below, which this is one of.
        source = validated.get("source_tenant")
        if is_civilization_admin(request.user):  # §7.5: the soul's hall is one of its civilization's
            if source is None or not reaches_hall(request.user, source.pk):
                return problem(status.HTTP_403_FORBIDDEN, None,
                               "Only the tenant that holds the soul may propose its dispatch")
        elif not is_tenant_exempt(request.user):
            requester_tenant = request_tenant(request)
            if requester_tenant is None or source is None or source.pk != requester_tenant.pk:
                return problem(status.HTTP_403_FORBIDDEN, None,
                               "Only the tenant that holds the soul may propose its dispatch")
            # The draft / submit path's `validate_soul = tenant_scoped("soul")`, here after the party check so a
            # foreign hall's soul still answers 403 above (audit 2026-11-11 A1-03): a caller narrowed to one
            # organisation could propose any soul of the hall directly, though its draft was refused.
            try:
                same_tenant_or_404_message(validated.get("soul"), self.get_serializer_context(), "soul")
            except serializers.ValidationError as exc:
                raise serializers.ValidationError({"soul": exc.detail}) from exc

        # Q3(受刑计划进行中不许手动调拨)与灵魂状态在 `propose` 的灵魂行锁内判断(用户 2026-11-01),
        # 拒绝经 `_refused` 答 400 + `code`(`sentence_plan_active` / `soul_not_in_underworld`)。

        set_current_user(request.user)
        set_current_request(request)
        try:
            dispatch_record = DispatchService.propose(
                validated.get("source_tenant"),
                validated.get("target_tenant"),
                validated.get("soul"),
                request.user,
                validated.get("reason", ""),
                target_realm=validated.get("target_realm"),
            )
        except ValueError as e:
            return _refused(e)
        except IntegrityError:
            return problem(status.HTTP_400_BAD_REQUEST, None, "An active dispatch already exists for this soul")
        finally:
            clear_current_user()

        output_serializer = DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context())
        headers = self.get_success_headers(output_serializer.data)
        return Response(output_serializer.data, status=status.HTTP_201_CREATED, headers=headers)

    def destroy(self, request, *args, **kwargs):
        """只有草稿能删(= 放弃)。其余状态答 409 `not_a_draft`:此前 PROPOSED / APPROVED / EXECUTED 的记录
        DELETE 也是 204 并被删掉(2026-10-11 复现),绕过了状态机 —— 一条已批准 / 已执行的移交不该能这样消失;
        要结束一次移交,走 `cancel` / `reject` / `return-home`。"""
        instance = self.get_object()
        # Asked again under the row lock (审计 2026-11-20 §4 #12): `submit` moves DRAFT → PROPOSED under that lock,
        # and a delete that read DRAFT before it committed soft-deleted a proposal.
        with transaction.atomic():
            instance = DispatchService.lock_record(instance)
            if instance.status != DispatchStatus.DRAFT or instance.is_deleted:
                return problem(status.HTTP_409_CONFLICT, "not_a_draft",
                               f"Only a draft can be deleted; this dispatch is {instance.status}")
            self.perform_destroy(instance)
        return Response(status=status.HTTP_204_NO_CONTENT)

    # CRUD 更新只剩 `reason` 能改(其余字段 `validate()` 拦),而理由是发起方写的:
    # 目标方能进 `get_object()` 是为了批 / 驳 / 执行,不是为了改对方的理由(此前目标方 PATCH 也是 200)。
    # `partial_update` 经由这里。ADMIN 照 `create` 豁免。注释而非 docstring:见上。
    def update(self, request, *args, **kwargs):
        record = self.get_object()
        if not reaches_hall(request.user, record.source_tenant_id):
            tenant = self._requester_tenant(request)
            if tenant is None or record.source_tenant_id != tenant.pk:
                return problem(status.HTTP_403_FORBIDDEN, None, in_request_language(
                    "只有发起殿能改这份调拨。", "Only the hall that proposed this dispatch can edit it."))
        # 目标殿据以批准的理由,批准 / 执行之后不能再改(RBAC 严查 2026-10-29 L2)。ADMIN 也一样。
        if record.status not in (DispatchStatus.DRAFT, DispatchStatus.PROPOSED):
            return problem(status.HTTP_409_CONFLICT, "reason_locked",
                           f"The reason can no longer be edited; this dispatch is {record.status}")
        return super().update(request, *args, **kwargs)

    def perform_destroy(self, instance):
        """放弃草稿 = 软删并记下是谁(`deleted_by`),进回收站(`apps/dispatch/apps.py` 注册了
        `dispatch_draft`),ADMIN 可从那里恢复。"""
        instance.soft_delete(user=self.request.user)

    @staticmethod
    def _not_target_or_403(request, record, verb):
        """批准 / 驳回 / 执行只给目标殿。无殿 ADMIN 视为满足(决定 25,与 `cancel`、`create` 一致)。"""
        only_target = in_request_language(
            f"只有目标殿能{_TARGET_ONLY_ZH[verb]}。", f"Only the target hall can {verb} this dispatch.",
        )
        # 绑殿 ADMIN 不算:它在别殿的提案上仍是第三方,不能借 ADMIN 身份替目标殿拍板。
        if reaches_hall(request.user, record.target_tenant_id):  # SYSTEM_ADMIN; civilization ADMIN of the target
            return None
        if is_hall_less_admin(request.user):
            return problem(403, None, only_target)
        tenant = getattr(request, "tenant", None)
        if record.source_tenant != tenant and record.target_tenant != tenant:
            return problem(403, None, in_request_language(
                "这份调拨与你的殿无关。", "This dispatch does not involve your hall."))
        if record.target_tenant != tenant:
            return problem(403, None, only_target)
        return None

    def _requester_tenant(self, request):
        return request_tenant(request)

    def _own_draft_or_error(self, request, record):
        """草稿只由发起人改、提交。ADMIN 看得见别人的草稿,但不替人改。"""
        if record.status != DispatchStatus.DRAFT:
            return problem(status.HTTP_409_CONFLICT, None, f"This dispatch is {record.status}, not a draft")
        if record.dispatched_by_id != request.user.pk:
            return problem(status.HTTP_403_FORBIDDEN, None,
                           "Only the person who saved a draft may change or submit it")
        return None

    @extend_schema(request=DispatchDraftSerializer, responses={201: DispatchRecordSerializer})
    @action(detail=False, methods=["post"], url_path="drafts")
    def create_draft(self, request):
        """存草稿(新建)。四个字段全可省;不进审批流、不通知任何人。来源是发起人自己的租户。"""
        tenant = self._requester_tenant(request)
        if tenant is None:
            return problem(status.HTTP_400_BAD_REQUEST, None, "No tenant context")
        body = DispatchDraftSerializer(data=request.data, context={"request": request})
        body.is_valid(raise_exception=True)
        set_current_user(request.user)
        set_current_request(request)
        try:
            record = DispatchService.save_draft(
                None, source_tenant=tenant, dispatcher=request.user, **body.validated_data,
            )
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))
        finally:
            clear_current_user()
        return Response(DispatchRecordSerializer(record, context=self.get_serializer_context()).data, status=status.HTTP_201_CREATED)

    @extend_schema(request=DispatchDraftSerializer, responses=DispatchRecordSerializer)
    @action(detail=True, methods=["patch"])
    def draft(self, request, pk=None):
        """存草稿(改)。只改请求体里给了的字段;仍是草稿。"""
        record = self.get_object()
        refused = self._own_draft_or_error(request, record)
        if refused is not None:
            return refused
        body = DispatchDraftSerializer(data=request.data, context={"request": request, "draft": record})
        body.is_valid(raise_exception=True)
        set_current_user(request.user)
        set_current_request(request)
        try:
            record = DispatchService.save_draft(
                record, source_tenant=record.source_tenant, dispatcher=request.user, **body.validated_data,
            )
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))
        finally:
            clear_current_user()
        return Response(DispatchRecordSerializer(record, context=self.get_serializer_context()).data)

    @extend_schema(request=DispatchDraftSerializer, responses=DispatchRecordSerializer)
    @action(detail=True, methods=["post"])
    def submit(self, request, pk=None):
        """草稿提交审批:DRAFT → PROPOSED。请求体可带最后一次的表单内容(同存草稿的四个字段),
        先写上再校验;合起来要和直接发起(`create`)一样完整 —— 灵魂、目标文明、至少 20 字的理由。
        """
        record = self.get_object()
        refused = self._own_draft_or_error(request, record)
        if refused is not None:
            return refused
        merged = {
            "soul": record.soul_id,
            "target_tenant": record.target_tenant_id,
            "target_realm": record.target_realm_id,
            "reason": record.reason,
            **{k: request.data[k] for k in DispatchService.DRAFT_FIELDS if k in request.data},
        }
        body = DispatchSubmitSerializer(data=merged, context={"request": request, "draft": record})
        body.is_valid(raise_exception=True)

        set_current_user(request.user)
        set_current_request(request)
        try:
            record = DispatchService.submit(record, request.user, **body.validated_data)
        except ValueError as e:
            return _refused(e)
        except IntegrityError:
            return problem(status.HTTP_400_BAD_REQUEST, None, "An active dispatch already exists for this soul")
        finally:
            clear_current_user()
        return Response(DispatchRecordSerializer(record, context=self.get_serializer_context()).data)

    @extend_schema(responses=DispatchTargetHallSerializer(many=True))
    @action(detail=False, methods=["get"], url_path="target-halls", pagination_class=None, filter_backends=[])
    def target_halls(self, request):
        """发起移交时能选的殿:所有在用的殿,本殿在内(页面标「来源」),关了调拨的也列(页面写明不收)。

        与 `realm_options` 一样跨租户只读:只有名称、文明与收不收调拨。此前页面拿总簿概览当列表,官员在那里只看得到
        本殿,谁也发不出调拨(走查 S3)。
        """
        halls = Tenant.objects.filter(is_active=True).order_by("pk")
        return Response(DispatchTargetHallSerializer(halls, many=True).data)

    @extend_schema(
        parameters=[
            OpenApiParameter("target_tenant_code", str, OpenApiParameter.QUERY, required=True,
                             description="The target civilization's tenant code."),
        ],
        responses=RealmLocalizedSerializer(many=True),
    )
    @action(detail=False, methods=["get"], url_path="realm-options", pagination_class=None, filter_backends=[])
    def realm_options(self, request):
        """目标文明里可作为移交目的地的界域(`DispatchService.eligible_realms`),供「目标界域」下拉。

        这是 `RealmViewSet` 之外唯一一处跨租户读界域的地方:只读、只给目标租户那一个文明的、
        `eligible_realms` 判定过的行。`display_name` 按 Accept-Language。
        """
        tenant = Tenant.objects.filter(code=request.query_params.get("target_tenant_code") or "").first()
        if tenant is None:
            return problem(status.HTTP_404_NOT_FOUND, None, "Tenant not found")
        realms = DispatchService.eligible_realms(tenant)
        return Response(RealmLocalizedSerializer(realms, many=True, context={"request": request}).data)

    @staticmethod
    def _proposed_queryset(tenant):
        return with_fanout(DispatchRecord._base_manager.filter(  # proposals to this hall, from any civilization
            target_tenant=tenant,
            status=DispatchStatus.PROPOSED,
            is_deleted=False,
        ).select_related("source_tenant", "soul", "dispatched_by").order_by("proposed_at"))

    @staticmethod
    def _history_queryset(tenant, user):
        return hide_others_drafts(DispatchRecord._base_manager.filter(
            source_tenant=tenant,
            is_deleted=False,
        ), user).select_related("target_tenant", "soul").order_by("-proposed_at")

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "section", str, enum=["proposed", "history"], required=False,
                description="proposed = 待我审批 (the approval inbox), history = 我方发起的; omit for everything `list` returns",
            ),
        ],
        responses={(200, "text/csv"): OpenApiTypes.BINARY, 400: OpenApiTypes.OBJECT},
    )
    @action(detail=False, methods=["get"], url_path="export", pagination_class=None)
    def export(self, request):
        """导出当前列表(或 `?section=` 那一段)的 CSV:同一租户划界、同一筛选、同一权限(dispatch.read)。
        草稿仍只给发起人。列取自列表序列化器。"""
        section = request.query_params.get("section")
        if section in ("proposed", "history"):
            tenant = getattr(request, "tenant", None)
            if not tenant:
                return problem(status.HTTP_400_BAD_REQUEST, None, "No tenant context")
            qs = (
                self._proposed_queryset(tenant) if section == "proposed"
                else self._history_queryset(tenant, request.user)
            )
        elif section:
            raise serializers.ValidationError({"section": ["proposed or history."]})
        else:
            qs = self.get_queryset()
        return export_csv(
            request,
            qs=self.filter_queryset(qs),
            serializer_class=DispatchRecordListSerializer,
            columns=[
                ("Dispatch ID", "id"), ("Soul", "soul_name", "name"), ("From", "source_tenant_code"),
                ("To", "target_tenant_code"), ("Target Realm", "target_realm"), ("Status", "status"),
                ("Proposed At", "proposed_at"), ("Executed At", "executed_at"), ("Returned At", "returned_at"),
            ],
            filename="dispatch_export.csv",
            resource="dispatch",
        )

    @extend_schema(responses=DispatchRecordListSerializer(many=True))
    @action(detail=False, methods=["get"])
    def proposed(self, request):
        """
        Get pending proposals for the current tenant (as target).

        This is the approval inbox. `list` deliberately returns both sides of a
        transfer — you want to see your own outgoing proposals — but `approve`
        refuses anyone who is not the target, so a client that builds its
        approval queue from `list?status=PROPOSED` shows rows whose Approve
        button can only ever 403. Which is what `frontend/app/dispatch` did
        until it was pointed here. The predicate belongs on the server: a
        client should not have to know its own tenant code to ask "what is
        waiting on me".

        FIFO on `proposed_at`, against the model's default `-proposed_at`. Two
        reasons, the second of which is not optional: this is a work queue and
        the oldest proposal has waited longest (the same argument
        `JudgmentViewSet._pending_queue` records); and the queryset had no
        ordering at all, which under pagination means rows can repeat or vanish
        between pages.
        """
        tenant = getattr(request, "tenant", None)
        if not tenant:
            return problem(status.HTTP_400_BAD_REQUEST, None, "No tenant context")

        # _base_manager (unfiltered) dodges the contextvar issue but also
        # drops the soft-delete filter — exclude deleted records explicitly.
        # 与列表同一套筛选(`DispatchFilter`):页面的筛选栏对两张表都生效。
        proposals = self.filter_queryset(self._proposed_queryset(tenant))

        page = self.paginate_queryset(proposals)
        if page is not None:
            return self.get_paginated_response(
                DispatchRecordListSerializer(page, many=True, context=self.get_serializer_context()).data
            )
        return Response(DispatchRecordListSerializer(proposals, many=True, context=self.get_serializer_context()).data)

    @extend_schema(responses=DispatchRecordListSerializer(many=True))
    @action(detail=False, methods=["get"])
    def history(self, request):
        """
        Get dispatch history for the current tenant.

        Paginated for the same reason as its sibling above, and mainly so the
        two are the same: a history list grows without bound, and two actions
        on one viewset returning the same serializer through different
        envelopes is the kind of asymmetry a client author discovers at
        runtime.
        """
        tenant = getattr(request, "tenant", None)
        if not tenant:
            return problem(status.HTTP_400_BAD_REQUEST, None, "No tenant context")

        # _base_manager (unfiltered) dodges the contextvar issue but also
        # drops the soft-delete filter — exclude deleted records explicitly.
        history = self.filter_queryset(self._history_queryset(tenant, request.user))

        page = self.paginate_queryset(history)
        if page is not None:
            return self.get_paginated_response(
                DispatchRecordListSerializer(page, many=True, context=self.get_serializer_context()).data
            )
        return Response(DispatchRecordListSerializer(history, many=True, context=self.get_serializer_context()).data)

    @extend_schema(request=None, responses={200: DispatchRecordSerializer, **_problems(400, 403, 404, 409, 422, 423)})
    @action(detail=True, methods=["post"])
    @idempotent
    def approve(self, request, pk=None):
        """
        Approve a proposed dispatch.
        """
        dispatch_record = self.get_object()
        # S-M2: Verify tenant is involved in this dispatch
        refused = self._not_target_or_403(request, dispatch_record, "approve")
        if refused is not None:
            return refused
        approver = request.user

        try:
            dispatch_record = DispatchService.approve(dispatch_record, approver)
            return Response(DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context()).data)
        except ValueError as e:
            return _refused(e)

    @extend_schema(request=DispatchRejectSerializer,
                   responses={200: DispatchRecordSerializer, **_problems(400, 403, 404)})
    @action(detail=True, methods=["post"])
    def reject(self, request, pk=None):
        """
        Reject a proposed dispatch.
        """
        dispatch_record = self.get_object()
        # 只有目标殿能驳回(与 approve / execute 同一条)。RBAC 严查 2026-10-29 M4:此前发起殿也能
        # 驳回自己的提案,记录写成 REJECTED、通知只回发起殿,目标殿的待批里它悄悄消失。撤回走 `cancel`。
        refused = self._not_target_or_403(request, dispatch_record, "reject")
        if refused is not None:
            return refused
        serializer = DispatchRejectSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        rejector = request.user
        reason = serializer.validated_data.get("reason", "")

        try:
            dispatch_record = DispatchService.reject(dispatch_record, rejector, reason)
            return Response(DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context()).data)
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))

    @extend_schema(request=DispatchCancelSerializer, responses=DispatchRecordSerializer)
    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        """
        The sending hall withdraws a proposal the target has not yet approved (PROPOSED only).

        Only the hall that proposed it (ADMIN excepted, as on `create`): the target party reaches the
        record but gets 403, a third tenant never sees it (404). 409 `not_cancellable` once the target
        has approved, rejected or the record is anything but PROPOSED — the state machine still lets
        APPROVED be cancelled (a cancelled sentence plan needs that), this endpoint does not.
        """
        dispatch_record = self.get_object()
        if not reaches_hall(request.user, dispatch_record.source_tenant_id):
            tenant = self._requester_tenant(request)
            if tenant is None or tenant.pk != dispatch_record.source_tenant_id:
                return problem(status.HTTP_403_FORBIDDEN, None, "Only the sending tenant may cancel this dispatch")
        body = DispatchCancelSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            dispatch_record = DispatchService.cancel_proposed(
                dispatch_record, request.user, body.validated_data["reason"],
            )
        except DispatchNotCancellableError as exc:
            return problem(status.HTTP_409_CONFLICT, exc.code, str(exc), dispatch_status=exc.status)
        return Response(DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context()).data)

    @extend_schema(request=DispatchCancelSerializer, responses=DispatchRecordSerializer)
    @action(detail=True, methods=["post"], url_path="withdraw-approval")
    def withdraw_approval(self, request, pk=None):
        """目标殿撤回自己的批准(APPROVED → CANCELLED,理由必填;F-DISP-01)。只给目标殿;不在 APPROVED 答 409。"""
        dispatch_record = self.get_object()
        refused = self._not_target_or_403(request, dispatch_record, "withdraw approval of")
        if refused is not None:
            return refused
        body = DispatchCancelSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            dispatch_record = DispatchService.withdraw_approval(dispatch_record, request.user,
                                                                body.validated_data["reason"])
        except DispatchNotCancellableError as exc:
            return problem(status.HTTP_409_CONFLICT, exc.code, str(exc), dispatch_status=exc.status)
        return Response(DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context()).data)

    @extend_schema(request=None, responses={200: DispatchRecordSerializer, **_problems(400, 403, 404, 409, 422, 423)})
    @action(detail=True, methods=["post"])
    @idempotent
    def execute(self, request, pk=None):
        """
        Execute an approved dispatch: the soul starts residing in the target
        tenant. Not a change of citizenship — it returns home automatically when
        its disposition there is executed, or through `return-home`.
        """
        dispatch_record = self.get_object()
        # S-C1: Verify executor is from target tenant
        refused = self._not_target_or_403(request, dispatch_record, "execute")
        if refused is not None:
            return refused
        executor = request.user

        try:
            dispatch_record = DispatchService.execute(dispatch_record, executor)
            return Response(DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context()).data)
        except ValueError as e:
            return _refused(e)

    @extend_schema(request=DispatchReturnSerializer, responses=DispatchRecordSerializer)
    @action(detail=True, methods=["post"], url_path="return-home")
    def return_home(self, request, pk=None):
        """
        End a residence early: the soul goes back to its home tenant.

        Only the soul's home tenant (or ADMIN) may do this. The residence tenant
        cannot send a soul home on its own say-so — that is what executing its
        disposition does — and a third tenant never sees the record at all.

        An open judgment there refuses it (409 `open_judgment`). Once every one of them is past that hall's judgment
        deadline the answer carries `can_force: true`, and `force: true` voids them and brings the soul home.
        """
        dispatch_record = self.get_object()
        soul = dispatch_record.soul
        if not reaches_hall(request.user, soul.home_tenant_id):
            requester_tenant = request_tenant(request)
            if requester_tenant is None or requester_tenant.pk != soul.home_tenant_id:
                return problem(status.HTTP_403_FORBIDDEN, None, "Only the soul's home tenant may end its residence")
        if dispatch_record.status != DispatchStatus.EXECUTED or soul.tenant_id != dispatch_record.target_tenant_id:
            return problem(status.HTTP_409_CONFLICT, None, "This dispatch is not an ongoing residence")
        body = DispatchReturnSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            DispatchService.end_residence(
                soul, actor=request.user, trigger=DispatchService.RETURN_MANUAL,
                reason=body.validated_data["reason"], force=body.validated_data["force"],
            )
        except ResidenceReturnBlockedError as blocked:
            return problem(status.HTTP_409_CONFLICT, blocked.code, str(blocked),
                           open_judgment_ids=blocked.judgment_ids, can_force=blocked.can_force)
        except ValueError as e:
            return problem(status.HTTP_409_CONFLICT, None, str(e))
        dispatch_record.refresh_from_db()
        return Response(DispatchRecordSerializer(dispatch_record, context=self.get_serializer_context()).data)


def _participants_with_names():
    """The participant serializer reads `participant_tenant.code`; a bare `prefetch_related("participants")` paid
    one query per seat for it (PQ-01). The actor's names are the seat's own snapshot (stage 4 part C): no join to an
    actor that may live in another civilization's shard."""
    return Prefetch(
        "participants",
        queryset=CrossTenantJudgmentParticipant.objects.select_related("participant_tenant"),
    )


def _seated_in(halls, lookup="participant_tenant__in"):
    """A `Q` on the bench: one of its seats is a hall of `halls`. With civilizations cut over (stage 3) the seat
    ids are read separately, not joined: a seat is a row of its own hall and the bench one of the initiating
    hall's, so on a civilization's shard the join would lose every bench another civilization opened."""
    from django.conf import settings
    from django.db.models import Q

    if not settings.SHARDED:
        return Q(**{f"participants__{lookup}": halls})
    return Q(pk__in=list(with_fanout(CrossTenantJudgmentParticipant._base_manager.filter(
        **{lookup: halls}).order_by()).values_list("judgment_id", flat=True)))


class CrossTenantJudgmentViewSet(AuditUserViewSetMixin, CodenameViewSetMixin,
                                 DataScopeViewSetMixin, viewsets.ModelViewSet):
    """
    CrossTenantJudgment CRUD + actions.
    """
    # CodenamePermission, on the cross_judgment family rather than dispatch.
    #
    # DECIDED (was an open decision through tranche 3): cross-tenant judgment
    # is a judgment activity — the same civilization that hears a soul's own
    # case should hear its cross-tenant one — so it moves to JUDGE rather than
    # staying with GUARDIAN's operational dispatch role. cross_judgment.read
    # and cross_judgment.create are held by the same roles (ADMIN and JUDGE;
    # MODERATOR too until 2026-11-07 — see apps/perm/models.py), so this is a clean binary
    # swap: GUARDIAN loses cross-tenant judgments entirely, JUDGE gains full
    # access (view, participate, conclude), matching how it already reads and
    # decides on ordinary judgments. Both reads and writes moved together —
    # deliberately not split — because participate/conclude are the judgment
    # itself, not an administrative action layered on top of one.
    #
    # There is no cross_judgment.update/delete/participate/conclude codename,
    # only read/create, so every write action maps to create — the same shape
    # DispatchRecordViewSet uses for dispatch.manage. Because read and every
    # write share one codename here (as they did on dispatch.manage before),
    # this viewset cannot exhibit the narrow-action/wide-CRUD PERMISSION
    # bypass found on its sibling — there is no narrower codename for PATCH to
    # route around today. But CrossTenantJudgmentSerializer used to leave
    # `status` and `conclusion_type` writable too, and a PATCH reaching them
    # skipped `concluded_at` and the participant notifications `conclude()`
    # sends — the same "record lies" failure dispatch had, just not (yet)
    # also a permission bypass. Closed the same way (read-only + explicit
    # validate()), so it can't become one the moment `conclude` gets its own
    # narrower codename. See CrossTenantJudgmentSerializer's docstring.
    permission_classes = [CrossJudgmentPartyPermission, CodenamePermission]
    permission_codename = "cross_judgment"
    extra_permissions = {
        'export': ['cross_judgment.export'],
        'participate': ['cross_judgment.create'],
        'activate': ['cross_judgment.create'],
        'conclude': ['cross_judgment.create'],
        'cancel': ['cross_judgment.create'],
        'sentence': ['cross_judgment.create'],
        'seatable_actors': ['cross_judgment.create'],
        'order': ['cross_judgment.create'],
        'create': ['cross_judgment.create'],
        'update': ['cross_judgment.create'],
        'partial_update': ['cross_judgment.create'],
        'destroy': ['cross_judgment.create'],
    }
    queryset = CrossTenantJudgment.objects.select_related(
        "initiating_tenant"
    ).prefetch_related(_participants_with_names()).all()
    serializer_class = CrossTenantJudgmentSerializer
    # 行的范围由 `get_queryset` 的 Q 展开定(发起方或参与方);筛选只在那之内再分(状态 / 我方发起或参与 / 标题)。
    filterset_class = CrossTenantJudgmentFilter
    ordering_fields = ["create_time", "status"]
    # pagination_class = None  # Removed: paginate to prevent large payloads

    def get_serializer_class(self):
        if self.action == "list":
            return CrossTenantJudgmentListSerializer
        return CrossTenantJudgmentSerializer

    @extend_schema(responses={(200, "text/csv"): OpenApiTypes.BINARY, 400: OpenApiTypes.OBJECT})
    @action(detail=False, methods=["get"], url_path="export", pagination_class=None)
    def export(self, request):
        """导出本殿看得见的跨殿审判 CSV:行取自 `get_queryset()`(发起方或参与方),
        列只取列表序列化器给本殿的那些 —— 参与方名单、描述、判词细节不在文件里。"""
        return export_csv(
            request,
            qs=self.filter_queryset(self.get_queryset()),
            serializer_class=CrossTenantJudgmentListSerializer,
            columns=[
                ("Case ID", "id"), ("Title", "title"), ("Initiating Hall", "initiating_tenant_code"),
                ("Status", "status"),
                ("Concluded At", "concluded_at"), ("Conclusion", "conclusion_type"),
            ],
            filename="cross_judgments_export.csv",
            resource="cross_judgment",
        )

    def get_queryset(self):
        # Design decision: CrossTenantJudgment records are accessible to both
        # the initiating tenant and participating tenants. DataScopeViewSetMixin
        # applies tenant isolation via qs.filter(tenant=tenant) as a baseline.
        # We then expand the queryset via Q-filter to include records where the
        # current tenant is either the initiator or a participant. This is
        # intentional for cross-tenant records that need broader access.
        from django.db.models import Q
        # Fresh queryset each call — avoids TenantManager stale class-attr filter.
        # _base_manager is the *unfiltered* manager (all_objects is declared
        # first on this model precisely so it takes that role), so reaching
        # for it to dodge the contextvar issue also drops the soft-delete
        # filter — exclude deleted records explicitly rather than going back
        # to `objects`, which would reintroduce the contextvar problem this
        # override exists to solve.
        #
        # Using _base_manager also means this bypasses DataScopeViewSetMixin's
        # tenant filtering entirely (this viewset only lists DataScopeViewSetMixin
        # among its bases for the mixin's other behavior — get_queryset is fully
        # overridden here), so the ADMIN bypass has to be reapplied explicitly
        # too — matching DispatchRecordViewSet.get_queryset above and every
        # other ADMIN-bypass in this codebase. Without it, ADMIN was being
        # scoped down to only judgments touching ADMIN's own tenant, same as
        # every non-ADMIN caller.
        # Every leg (stage 3): a joint bench lives with its initiating hall; its seats with theirs.
        qs = with_fanout(CrossTenantJudgment._base_manager.filter(is_deleted=False).select_related(
            "initiating_tenant"
        ).prefetch_related(_participants_with_names()))
        user = self.request.user
        if is_tenant_exempt(user):
            return qs
        if is_civilization_admin(user):
            halls = civilization_halls(request_civilization(self.request))
            return qs.filter(Q(initiating_tenant__in=halls) | _seated_in(halls)).distinct()
        tenant = getattr(self.request, "tenant", None)
        if tenant:
            # `.distinct()`: the right-hand `Q` joins `participants`, and a row
            # comes back **once per matching participant**. `add_participant`
            # enforces no uniqueness, so a tenant added twice to the same
            # judgment sees that judgment twice — in the page body and in the
            # paginated `count`, which is the number the UI prints.
            qs = qs.filter(
                Q(initiating_tenant=tenant) | _seated_in(tenant, "participant_tenant")
            ).distinct()
            # 数据范围也要过(rbac-scope 第 9 条):同文件 DispatchRecord 补过,这里覆写后一直没补。
            return DataScopeFilter.filter_queryset(self.request, qs, CrossTenantJudgment)
        return qs.none()

    def perform_create(self, serializer):
        """Stamp both tenant columns from the requester, never from the body.

        `initiating_tenant` used to be a plain writable field while this method
        pinned only `tenant`. Since `get_queryset` filters on
        `initiating_tenant` and object permissions compare `tenant`, a caller
        could set the two to different tenants and land a row in someone
        else's list that that tenant could not open and the creator could not
        see. Both columns now come from the same place, so they cannot
        disagree.

        The fallback to `request.user.tenant` matters: `request.tenant` is set
        by TenantMiddleware from the token's `tenant_code` claim, and any
        caller that reaches a view without passing through the middleware
        (DRF's `force_authenticate`, used by a good deal of this suite) has it
        as None. Reading the user's own tenant column is the same answer by a
        route that cannot be skipped.
        """
        from apps.dispatch.services import refuse_if_frozen

        try:
            refuse_if_frozen()
        except DispatchFrozenError as e:
            raise Problem(e.http_status, e.code, str(e)) from None
        tenant = request_tenant(self.request)
        if tenant is None:
            raise serializers.ValidationError({
                "initiating_tenant": (
                    "No tenant on the request or the user. A cross-tenant "
                    "judgment has to be opened by some tenant."
                )
            })
        serializer.save(tenant=tenant, initiating_tenant=tenant)

    def _initiator_or_403(self, request, judgment):
        """The initiating tenant seats the bench and convenes it; nobody else.

        A participant used to be able to add participants too (BD-06). It is
        invited; it does not extend the invitation. No ADMIN bypass here, as
        there was none on the check this replaces: an ADMIN acts for the
        tenant on its token (`test_uninvolved_tenant_cannot_participate` pins
        an ADMIN of a third tenant at 403). Returns a Response to send, or None.
        """
        own = request_tenant(request)
        if not own:
            return problem(status.HTTP_403_FORBIDDEN, None, "Tenant context required")
        if judgment.initiating_tenant_id != own.pk:
            return problem(status.HTTP_403_FORBIDDEN, None, "Only the initiating tenant may do this")
        return None

    # 改标题 / 描述只归发起方:`CrossJudgmentPartyPermission` 放参与方进 `get_object()` 是为了看与入席,
    # 不是为了改别人发起的案子(此前受邀方 PUT/PATCH 也是 200)。`partial_update` 经由这里。
    # (注释而非 docstring:drf-spectacular 会把 docstring 写进已提交的 schema。)
    def update(self, request, *args, **kwargs):
        refused = self._initiator_or_403(request, self.get_object())
        return refused if refused is not None else super().update(request, *args, **kwargs)

    # 删除同上,只归发起方(此前受邀方 DELETE 也是 204),而且只删还没有殿入席、没开庭的;其余答 409,走 `cancel`。
    def destroy(self, request, *args, **kwargs):
        judgment = self.get_object()
        refused = self._initiator_or_403(request, judgment)
        if refused is not None:
            return refused
        with transaction.atomic():
            if not CrossTenantJudgmentService.may_discard(judgment):
                return problem(status.HTTP_409_CONFLICT, "bench_in_use",
                               "Halls are seated on this bench; cancel it with a reason instead of deleting it")
            return super().destroy(request, *args, **kwargs)

    @extend_schema(request=CrossTenantJudgmentParticipateSerializer,
                   responses={200: CrossTenantJudgmentSerializer, **_problems(400, 403, 404, 409, 423)})
    @action(detail=True, methods=["post"])
    def participate(self, request, pk=None):
        """
        Seat a participant on a cross-tenant judgment (initiating tenant only,
        while PROPOSED). Does not activate — see `activate`.
        """
        judgment = self.get_object()
        refused = self._initiator_or_403(request, judgment)
        if refused is not None:
            return refused
        serializer = CrossTenantJudgmentParticipateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        actor_id = serializer.validated_data.get("participant_actor")
        role = serializer.validated_data["role"]

        if "participant_tenant_code" in serializer.validated_data:
            tenant = Tenant.objects.filter(code=serializer.validated_data["participant_tenant_code"]).first()
        else:
            tenant = Tenant.objects.filter(id=serializer.validated_data["participant_tenant"]).first()
        if not tenant:
            return problem(status.HTTP_404_NOT_FOUND, None, "Tenant not found")

        # 席位上的神祇属**被邀文明**(2026-09-20 用户决定)。此前这里按**发起方**租户找,
        # 且字段是整数而 Actor 主键是 UUID —— 永远找不到,静默落成 None。现在找不到或不可担任
        # 席位就 400(`add_participant` 里判),什么都不写。
        actor = None
        if actor_id:
            actor = Actor.all_objects.filter(pk=actor_id, is_deleted=False).first()
            if actor is None:
                return problem(status.HTTP_400_BAD_REQUEST, None, "Actor not found")

        try:
            CrossTenantJudgmentService.add_participant(
                judgment, tenant, actor, role,
                node_order=serializer.validated_data.get("node_order"),
            )
            judgment.refresh_from_db()
            return Response(CrossTenantJudgmentSerializer(judgment, context={"request": request}).data)
        except OrderLockedError as e:
            return problem(status.HTTP_409_CONFLICT, e.code, str(e))
        except DispatchFrozenError as e:
            return _refused(e)  # 423 dispatch_frozen
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))

    @extend_schema(
        parameters=[
            OpenApiParameter("tenant_code", str, OpenApiParameter.QUERY, required=True,
                             description="The civilization being invited."),
            OpenApiParameter("role", str, OpenApiParameter.QUERY, required=True,
                             enum=["ADVISOR", "CO_JUDGE", "CHAIRMAN"],
                             description="The seat: CO_JUDGE / CHAIRMAN take JUDGE actors only; ADVISOR any role."),
        ],
        responses=SeatableActorSerializer(many=True),
    )
    @action(detail=True, methods=["get"], url_path="seatable-actors", pagination_class=None)
    def seatable_actors(self, request, pk=None):
        """被邀文明里可担任席位的神祇,供发起方入席时选(2026-09-20 用户决定)。

        只给能入席的人:`cross_judgment.create`、发起方租户、联审 PROPOSED;被邀的不能是发起方自己。
        只读、字段最小(id 与名字)。**不放宽 `ActorViewSet` 的租户过滤** —— 跨租户读神祇只在这里,
        且只读这一个被邀租户的、`seatable_actors` 判定过的那些行。
        """
        judgment = self.get_object()
        refused = self._initiator_or_403(request, judgment)
        if refused is not None:
            return refused
        if judgment.status != JudgmentStatus.PROPOSED:
            return problem(status.HTTP_400_BAD_REQUEST, None, "Seats are chosen only before the bench is convened")
        tenant = Tenant.objects.filter(code=request.query_params.get("tenant_code") or "").first()
        if tenant is None:
            return problem(status.HTTP_404_NOT_FOUND, None, "Tenant not found")
        if tenant.pk == judgment.initiating_tenant_id:
            return problem(status.HTTP_400_BAD_REQUEST, None, "The initiating tenant does not seat itself")
        seat_role = request.query_params.get("role") or ""
        if seat_role not in ParticipantRole.values:
            return problem(status.HTTP_400_BAD_REQUEST, None, "role must be ADVISOR, CO_JUDGE or CHAIRMAN")
        actors = CrossTenantJudgmentService.seatable_actors(tenant, seat_role)
        return Response(SeatableActorSerializer(actors, many=True).data)

    @extend_schema(request=CrossTenantJudgmentSentenceSerializer, responses=CrossTenantJudgmentSerializer)
    @action(detail=True, methods=["post"])
    def sentence(self, request, pk=None):
        """参与方填**自己文明**那一站的处置内容(docs/ARCHITECTURE-sentence-plan.md §2.1,Q1/Q12)。

        只有该席位所属租户能填,ADMIN 也按令牌上的租户算 —— 与 `_initiator_or_403` 同一立场:
        各文明定自己的节点,别人不能代填。
        """
        judgment = self.get_object()
        serializer = CrossTenantJudgmentSentenceSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        participant = judgment.participants.select_related("participant_tenant").filter(
            pk=data["participant"], is_deleted=False,
        ).first()
        if participant is None:
            return problem(status.HTTP_404_NOT_FOUND, None, "Participant not found")
        own = request_tenant(request)
        if own is None or participant.participant_tenant_id != own.pk:
            return problem(status.HTTP_403_FORBIDDEN, None,
                           "Only the participant's own tenant may submit its sentence")
        try:
            CrossTenantJudgmentService.submit_sentence(
                participant, data["realm_code"], data.get("sentence_years"), data["notes"], request.user,
            )
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))
        judgment.refresh_from_db()
        return Response(CrossTenantJudgmentSerializer(judgment, context={"request": request}).data)

    @extend_schema(request=CrossTenantJudgmentOrderSerializer, responses=CrossTenantJudgmentSerializer)
    @action(detail=True, methods=["post"])
    def order(self, request, pk=None):
        """发起方重排各站顺序(PROPOSED 时;原属恒为 1,参与方从 2 起)。永久刑期只能排最后(Q5)。"""
        judgment = self.get_object()
        refused = self._initiator_or_403(request, judgment)
        if refused is not None:
            return refused
        serializer = CrossTenantJudgmentOrderSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            CrossTenantJudgmentService.reorder_nodes(judgment, serializer.validated_data["participants"])
        except OrderLockedError as e:
            # 第四十三批:审批流程已按这个顺序建了各域的段。
            return problem(status.HTTP_409_CONFLICT, e.code, str(e))
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))
        judgment = self.get_queryset().get(pk=judgment.pk)
        return Response(CrossTenantJudgmentSerializer(judgment, context={"request": request}).data)

    @extend_schema(request=None, responses=CrossTenantJudgmentSerializer)
    @action(detail=True, methods=["post"])
    def activate(self, request, pk=None):
        """
        Convene the judgment: PROPOSED -> ACTIVE. Initiating tenant only, and
        only once at least one participant is seated (BD-06). Activation used
        to be a side effect of the first `participate`, which capped the bench
        at one.
        """
        judgment = self.get_object()
        refused = self._initiator_or_403(request, judgment)
        if refused is not None:
            return refused
        try:
            judgment = CrossTenantJudgmentService.activate(judgment)
            return Response(CrossTenantJudgmentSerializer(judgment, context={"request": request}).data)
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))

    @extend_schema(request=CrossTenantJudgmentConcludeSerializer,
                   responses={200: CrossTenantJudgmentSerializer, **_problems(400, 403, 404, 409)})
    @action(detail=True, methods=["post"])
    def conclude(self, request, pk=None):
        """
        Conclude a cross-tenant judgment.
        """
        judgment = self.get_object()

        # 结束与取消同一道:召集人,或发起殿持 workflow.update 的人(默认殿管理员)。参与方入席表态,不替召集人收场。
        if not CrossTenantJudgmentService.can_end(judgment, request.user, getattr(request, "tenant", None)):
            return problem(status.HTTP_403_FORBIDDEN, None, "Only the convener or this hall's admin may conclude")

        serializer = CrossTenantJudgmentConcludeSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        conclusion_type = serializer.validated_data["conclusion_type"]

        try:
            judgment = CrossTenantJudgmentService.conclude(
                judgment, conclusion_type, request.user, note=serializer.validated_data.get("note", ""),
            )
            return Response(CrossTenantJudgmentSerializer(judgment, context={"request": request}).data)
        except WorkflowRunningError as e:
            # 2026-10-18:挂着的审批流程还在走,审判随流程结束;要提前收场用「取消」。
            return problem(status.HTTP_409_CONFLICT, e.code, str(e))
        except ValueError as e:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(e))

    @extend_schema(request=CrossTenantJudgmentCancelSerializer, responses=CrossTenantJudgmentSerializer)
    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        """取消会审(第四十批 W-a):理由必填;召集人或发起殿的管理员(`CrossTenantJudgmentService.can_end`)。

        PROPOSED / ACTIVE → CANCELLED,不会有结论;席上各站保留、只读。原审判随后照常结案
        (`check_cross_judgment` 不再挡)。已结束 / 已取消答 409。
        """
        judgment = self.get_object()
        if not CrossTenantJudgmentService.can_end(judgment, request.user, getattr(request, "tenant", None)):
            return problem(status.HTTP_403_FORBIDDEN, None, "Only the convener or this hall's admin may cancel")
        serializer = CrossTenantJudgmentCancelSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            judgment = CrossTenantJudgmentService.cancel(judgment, serializer.validated_data["reason"], request.user)
        except ValueError as e:
            return problem(status.HTTP_409_CONFLICT, "not_cancellable", str(e))
        return Response(CrossTenantJudgmentSerializer(judgment, context={"request": request}).data)
