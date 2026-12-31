"""
REST views for Disposition app.
"""
from django.db.models import BooleanField, Case, Count, Max, OuterRef, Subquery, Value, When
from django_filters import rest_framework as filters
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.core.archive import DeletionNotAllowedError
from apps.core.exports import export_csv
from apps.core.idempotency import idempotent
from apps.core.mixins import TenantCreateMixin, TenantQuerySetMixin
from apps.core.pagination import TotalOrderPagination
from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import Refusal, problem
from apps.core.reason import ReasonSerializer, read_reason
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin, DataScopeViewSetMixin
from apps.disposition.expiry import term_end_sort_key
from apps.disposition.models import SECTION_FILTERS, Disposition, DispositionSection
from apps.disposition.serializers import DispositionExecuteSerializer, DispositionSerializer
from apps.disposition.services import DispositionService, plan_blocks_nodeless
from apps.reincarnation.models import Reincarnation
from apps.souls.models import Soul, SoulState
from apps.workflow.models import ApprovalWorkflow, judgment_deciding


def reborn_flag(dispositions):
    """Whether the soul was reborn after this disposition's life: a reincarnation of it with a larger `cycle_count`.
    The dispositions' souls first, then each soul's latest reincarnation from every leg, as a per-soul constant -- not
    `Exists(Reincarnation(soul=OuterRef("soul")))`, a match through a crossing key that a shard answers from control's
    copy, a mirror stage 5 deletes (PREP-stage5 M3; a soul's reincarnation may be in another civilization's shard).
    ponytail: reads the soul ids of every disposition the caller can see, one WHEN per reborn soul; a hall with
    hundreds of thousands wants the latest cycle denormalized onto the soul's dispositions."""
    from apps.core.shard_reads import with_fanout

    souls = set(dispositions.order_by().values_list("soul_id", flat=True))
    latest = (with_fanout(Reincarnation.objects.filter(soul_id__in=souls)).values("soul_id")
              .annotate(top=Max("cycle_count")).order_by()) if souls else []
    whens = [When(soul_id=row["soul_id"], cycle__lt=row["top"], then=Value(True)) for row in latest]
    return Case(*whens, default=Value(False), output_field=BooleanField()) if whens else Value(
        False, output_field=BooleanField())


class DispositionFilter(filters.FilterSet):
    """`section` 选页面的一段;`soul_reborn=false` 让「期满」段藏起已经转世的灵魂。

    `soul_reborn` 是普通过滤项,所以它也作用于分段计数(计数只忽略 `section`
    本身)—— 页面藏了哪些行,计数就不数哪些行。"""
    section = filters.ChoiceFilter(choices=DispositionSection.choices, method="filter_section")
    soul_reborn = filters.BooleanFilter(field_name="soul_reborn_flag")

    class Meta:
        model = Disposition
        fields = ["soul", "is_executed", "is_eternal", "memory_reset"]

    def filter_section(self, queryset, name, value):
        return queryset.filter(SECTION_FILTERS[value])


class DispositionPagination(TotalOrderPagination):
    """The project page envelope plus `section_counts`: how many rows each of the
    three sections holds under the same filters as this page, ignoring
    `section` itself. The /disposition page shows these instead of counting the
    rows it happens to have loaded."""

    def paginate_queryset(self, queryset, request, view=None):
        self.section_counts = view.section_counts() if view is not None else None
        return super().paginate_queryset(queryset, request, view)

    def get_paginated_response(self, data):
        response = super().get_paginated_response(data)
        response.data["section_counts"] = self.section_counts
        return response

    def get_paginated_response_schema(self, schema):
        schema = super().get_paginated_response_schema(schema)
        schema["properties"]["section_counts"] = {
            "type": "object",
            "properties": {s.value: {"type": "integer"} for s in DispositionSection},
            "required": [s.value for s in DispositionSection],
        }
        schema["required"] = [*schema.get("required", []), "section_counts"]
        return schema


# TenantCreateMixin was absent, so POST wrote `tenant = NULL` and the row was
# invisible to its own tenant afterwards (`scope_to_tenant` filters `tenant=X`;
# NULL matches none). The serializer has no `tenant` field and the model has no
# `save()` override, so nothing else was going to fill it in.
class DispositionViewSet(CodenameViewSetMixin, TenantQuerySetMixin, DataScopeViewSetMixin, TenantCreateMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    Disposition CRUD + execute action.
    Tenant-isolated via TenantPermission.
    """
    # CodenamePermission is what finally enforces the codenames below; before
    # it, PermissionMiddleware never saw self.action and they gated nothing.
    # The binary shape below is what makes the change here uneven: `read` is
    # held by four of five roles so only VIEWER loses the list, while `execute`
    # is held by two, so JUDGE and GUARDIAN lose the writes they had. That is
    # the declared policy, not a side effect of attaching this class.
    permission_classes = [TenantPermission, CodenamePermission]
    # BINARY: read / execute. ROLE_PERMISSIONS defines exactly those two —
    # read for ADMIN, JUDGE and GUARDIAN; execute for ADMIN (MODERATOR held both
    # until 2026-11-07) — and there is no disposition.manage. The viewset is a
    # ModelViewSet, so the mixin was also generating disposition.create,
    # .update and .delete, which exist nowhere and are held by nobody.
    #
    # Those three writes map to disposition.execute, this module's only write
    # verb. Carrying out a disposition and authoring one are the same
    # privilege here in practice, and no third codename can be introduced
    # without seeding and granting it.
    permission_codename = "disposition"
    extra_permissions = {
        'execute': ['disposition.execute'],
        'release': ['disposition.execute'],
        'export': ['disposition.export'],
        'create': ['disposition.execute'],
        'update': ['disposition.execute'],
        'partial_update': ['disposition.execute'],
        'destroy': ['disposition.execute'],
        'archive': ['disposition.execute'],
        'unarchive': ['disposition.execute'],
    }
    queryset = Disposition.objects.select_related(
        "soul", "soul__tenant", "destination_realm", "tenant", "judgment"
    ).annotate(
        # 原审的审批流程走到哪了(serializer 的 `flow_waiting`):一个子查询,不是每行一次。没有流程为 null。
        judgment_flow_status=Subquery(
            judgment_deciding(ApprovalWorkflow.objects.filter(judgment_id=OuterRef("judgment_id"))).values("status")[:1]
        ),
    ).alias(
        # 期满日的排序键(`?ordering=term_end`):SQL 里算,分页之外的行也排得对。
        # 永久 / 没有期满日的排最后。规则与序列化器的 `term_end` 同源,见 `expiry.term_end_sort_key`。
        term_end=term_end_sort_key(),
    )
    serializer_class = DispositionSerializer
    filterset_class = DispositionFilter
    pagination_class = DispositionPagination
    # 暂居只读例外(apps/core/tenant.py)。
    residence_read_actions = ("list", "retrieve")
    ordering_fields = ["created_at", "executed_at", "term_end"]

    def filter_queryset(self, queryset):
        queryset = super().filter_queryset(queryset)
        # 同一天期满的平局:按建档先后、再按主键 —— 分页不因平局在两页之间跳行。
        if "term_end" in self.request.query_params.get("ordering", ""):
            queryset = queryset.order_by(*queryset.query.order_by, "created_at", "pk")
        return queryset

    def get_queryset(self):
        """Archived dispositions are off the list unless asked for.

        `ArchivableMixin`'s docstring says "an archived record is removed from
        normal lists". That was true of Soul (`apps/souls/views.py` filters it)
        and **false here**: `TenantManager` filters `is_deleted` only, and this
        queryset filtered nothing, so `archive()` on a Disposition changed a
        flag and nothing else. Measured 2026-08-29 —
        `d.archive(reason="test")`, then `Disposition.objects.filter(pk=d.pk)`
        still returned it.

        `?show_archived=1` to see them, matching the `show_deleted` switch the
        Soul viewset already has: archiving is reversible and the rows are
        meant to stay readable, which is the whole difference between it and a
        delete.
        """
        qs = super().get_queryset()
        show_archived = self.request.query_params.get(
            "show_archived", ""
        ).lower() in ("1", "true", "yes")
        # 详情与取消归档要找得到已归档的处置(链接打开时详情页显示横条)。
        if not show_archived and getattr(self, 'action', None) not in ('retrieve', 'unarchive'):
            qs = qs.filter(is_archived=False)
        # 这一世之后是否已经转世(serializer 的 get_soul_reborn、`?soul_reborn=`),不是每行一次。
        return qs.annotate(soul_reborn_flag=reborn_flag(qs))

    def create_tenant(self, serializer):
        """Filed in the soul's hall, not the request's (rbac-be1 M4; same as `JudgmentService.open_case`)."""
        return serializer.validated_data["soul"].tenant

    def perform_create(self, serializer):
        """A manual disposition with a destination realm moves the soul there (行程拓扑).

        Same verb and same transaction as `DispositionService.create_from_judgment`:
        `SoulPathService.enter` closes the open station and opens the realm
        (产品负责人 2026-09-25). Not for a disposition filed under an AMENDMENT or
        REOPEN judgment: those are heard while the soul serves a sentence plan,
        and where it stands is the plan's to move. No realm writes nothing.
        """
        from django.db import transaction

        from apps.judgment.models import JudgmentKind
        from apps.realms.path import SoulPathService

        with transaction.atomic():
            # 手建的处置只在它执行得了的时候才收(走查 2027-01-01 2-小6、3-小11):此前给已安息、审判中、
            # 或正在走受刑计划的灵魂也建得出来,永远执行不了,还挡住转世。
            soul = Soul.lock(serializer.validated_data["soul"].pk)
            if soul.current_state != SoulState.DISPOSED:
                raise Refusal("Only a soul already sentenced takes a disposition by hand", "soul_not_disposed",
                              status=409, soul_state=soul.current_state)
            judgment = serializer.validated_data.get("judgment")
            if (judgment is None or judgment.kind == JudgmentKind.ORIGINAL) and plan_blocks_nodeless(soul):
                raise Refusal("The soul's sentence plan is in progress; this disposition is not on it",
                              "plan_in_progress", status=409)
            super().perform_create(serializer)
            disposition = serializer.instance
            if disposition.destination_realm_id is None:
                return
            if disposition.judgment is not None and disposition.judgment.kind != JudgmentKind.ORIGINAL:
                return
            SoulPathService.enter(disposition.soul, disposition.destination_realm, tenant_id=disposition.tenant_id)

    def section_counts(self) -> dict:
        """Per-section totals under this request's filters, minus `section`.

        One aggregate query. The filterset is rebuilt without `section` rather
        than counting the page's own queryset, which `section` has already cut
        down to one section."""
        params = self.request.query_params.copy()
        params.pop("section", None)
        qs = DispositionFilter(params, queryset=self.get_queryset(), request=self.request).qs
        counts = qs.aggregate(**{
            section.value: Count("pk", filter=q) for section, q in SECTION_FILTERS.items()
        })
        return {key: counts[key] or 0 for key in counts}

    @extend_schema(request=DispositionExecuteSerializer, responses={200: DispositionSerializer})
    @action(detail=True, methods=["post"])
    @idempotent
    def execute(self, request, pk=None):
        """
        Execute a disposition: mark executed, transition soul to REINCARNATING.
        POST /disposition/{id}/execute/
        """
        disposition = self.get_object()

        serializer = DispositionExecuteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        # THE `is_executed` CHECK HAS TO HAPPEN UNDER THE LOCK.
        #
        # It used to be an unlocked read at the top of this method. Two threads
        # both read `is_executed=False` and both went on to execute. Measured on
        # a PostgreSQL 16 clone:
        #
        #     P3 results = {'b': 'executed', 'a': 'executed'}   state = SETTLED
        #     P3 events  = ['REINCARNATION_TRIGGERED', 'REINCARNATION_TRIGGERED',
        #                   'STATE_CHANGED', 'SOUL_CREATED']
        #
        # The state machine held (one STATE_CHANGED), **but this guard stopped
        # nothing**: two executions, two events, `executed_at` written twice.
        # A guard that reads before the row is locked answers a question about
        # the past.
        #
        # AND THE EXECUTION HAS TO HAPPEN UNDER IT TOO (BD-15). The block used to
        # end at `disposition = locked`, so the service ran with the lock
        # released: a second executor passed the check above before the first
        # wrote `is_executed`, and only `transition_to`'s soul-row lock stopped
        # a double execution — reported as 409 instead of "Already executed".
        # Measured on postgres:16: {'b': 200, 'a': 409}; now {'a': 200, 'b': 400}.
        from django.db import transaction

        with transaction.atomic():
            # Soul row first, then the disposition: the order every other writer takes (cancelling a plan locks
            # the soul, then its nodes, then the disposition it pardons). Disposition-first deadlocked against it
            # on PostgreSQL (test_cancelling_a_plan_while_it_advances_leaves_nothing_dispatching, 2026-11-01).
            Soul.lock(disposition.soul_id)
            locked = (
                Disposition.objects.select_for_update()
                .filter(pk=disposition.pk)
                .first()
            )
            if locked is None:
                return problem(status.HTTP_404_NOT_FOUND)
            if locked.is_executed:
                return problem(status.HTTP_400_BAD_REQUEST, None, "Already executed")
            disposition = locked
            # 原审的审批流程还没走完(或被驳回)就不执行(用户 2026-10-29;埃及是称心流程,docs/02 §5)。
            from apps.judgment.weighing import unfinished_flow

            waiting = unfinished_flow(disposition)
            if waiting is not None:
                return problem(status.HTTP_409_CONFLICT, waiting, "The approval flow has not completed")
            from apps.sentence_plan.services import SentencePlanService

            # 挂在受刑计划节点上的处置:转生 / 终局由计划完成时的 `advance` 做
            # (docs/ARCHITECTURE-sentence-plan.md §3.3,原来在这里的那次调用挪过去了)。
            on_plan = SentencePlanService.node_for_disposition(disposition) is not None
            if not on_plan and plan_blocks_nodeless(disposition.soul):
                # 手建的处置不越过进行中的受刑计划(F-DISP-03);服务层同一条,这里给出能读的码。
                return problem(status.HTTP_409_CONFLICT, "plan_in_progress",
                               "The soul's sentence plan is in progress; this disposition is not on it")
            executed = DispositionService.execute(disposition)
            from apps.disposition.expiry import serving

            # 刑期没满的不在这里推转世:执行即开始服刑,期满(每日检查 / `release`)才往下走(用户 2026-10-29)。
            if executed and not on_plan and not serving(disposition):
                # Souls whose cosmology has a next life go on to be reborn. The
                # call is unconditional on cosmology on purpose:
                # `ReincarnationService.execute` answers False for the terminal
                # ones rather than this view holding a second copy of that
                # list. It used to write REINCARNATION_TRIGGERED for every soul
                # including those -- see its docstring.
                #
                # INSIDE THE BLOCK, for BD-15's reason one call further down.
                # It ran after the block ended, with the soul already committed
                # as REINCARNATING and unlocked, so `/reincarnation/reborn/`
                # could complete the rebirth in the gap. Measured on
                # postgres:16: events [COMPLETED, TRIGGERED], {'a': 200,
                # 'b': 201} -- "triggered" logged for a soul already ALIVE.
                # Now the rebirth waits on the soul row and the trigger comes
                # first.
                from apps.reincarnation.services import ReincarnationService

                ReincarnationService.execute(disposition)

        if not executed:
            # `execute` now returns False, and writes nothing, when the soul is
            # not in a state the disposition can act on. It used to return True
            # unconditionally after having already saved `is_executed` -- the
            # record said "executed" while the soul had not moved, and this
            # view answered 200.
            lost = disposition.soul.current_state == SoulState.LOST
            return problem(status.HTTP_409_CONFLICT, "soul_lost" if lost else "soul_not_disposed",
                           f"当前状态 {disposition.soul.current_state} 不允许执行该处置；"
                        f"处置未被标记为已执行",
                           soul_state=disposition.soul.current_state)

        return Response(DispositionSerializer(disposition, context=self.get_serializer_context()).data)

    @extend_schema(request=None, responses={200: DispositionSerializer, 409: OpenApiTypes.OBJECT})
    @action(detail=True, methods=["post"])
    @idempotent
    def release(self, request, pk=None):
        """期满释放:刑期已满、每日检查还没跑到的处置,官员手动记期满(用户 2026-10-29)。

        celery beat 没部署,每日期满检查不会自己跑 —— 这是刑满之后灵魂往下走(下一站、或候转世)的人手入口。
        与每日检查同一条判定(`expiry.releasable`)、同一个写入(`expiry.expire_one`:`expired_at`、
        `DISPOSITION_EXPIRED`、欧洲炼狱升天堂、受刑中的那一站结束并推进),同一个事务。权限同「执行」。
        409 `not_serving`:没执行、永久刑、已记期满,或没有期满日;409 `term_not_ended`:期满日还没到;
        409 `soul_lost`:灵魂失踪中,召回后再释放。"""
        from django.db import transaction
        from django.utils import timezone

        from apps.disposition.expiry import expire_one, releasable, serving, soul_is_lost

        disposition = self.get_object()
        with transaction.atomic():
            # The soul first, then the disposition (2026-10-29): the order an appeal's amendment takes (soul →
            # plan → nodes → dispositions). Disposition-first here could deadlock against it.
            Soul.lock(disposition.soul_id)
            locked = (
                Disposition.objects.select_for_update(of=("self",))
                .select_related("soul", "destination_realm").filter(pk=disposition.pk).first()
            )
            if locked is None:
                return problem(status.HTTP_404_NOT_FOUND)
            if not releasable(locked):
                if locked.is_executed and soul_is_lost(locked.soul):
                    # 失踪期间刑期不走,召回时顺延;召回后再释放(走查 2027-01-01 严重 3)。
                    return problem(status.HTTP_409_CONFLICT, "soul_lost",
                                   "The soul is missing; its term is on hold until it is recalled")
                code = "term_not_ended" if serving(locked) else "not_serving"
                return problem(status.HTTP_409_CONFLICT, code, "This disposition cannot be released")
            expire_one(locked, timezone.now(), actor=request.user.username)
        locked.refresh_from_db()
        return Response(DispositionSerializer(locked, context=self.get_serializer_context()).data)

    def destroy(self, request, *args, **kwargs):
        """Soft-delete a disposition, or refuse with a clear reason when
        it's tied to a concluded verdict (Stage 4 §4.7: archivable instead —
        in practice this is true of every Disposition, since one is only
        ever created once its Judgment has concluded)."""
        disposition = self.get_object()
        reason = read_reason(request)
        try:
            disposition.delete_or_raise(user=request.user, reason=reason)
        except DeletionNotAllowedError as exc:
            return problem(status.HTTP_409_CONFLICT, None, str(exc), archivable=exc.archivable)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(responses={(200, "text/csv"): OpenApiTypes.BINARY, 400: OpenApiTypes.OBJECT})
    @action(detail=False, methods=["get"], url_path="export", pagination_class=None)
    def export(self, request):
        """导出当前筛选下的处置 CSV:与列表同一租户划界、同一筛选(`section`、`soul_reborn`、
        `show_archived`……)、同一权限(disposition.read)。列取自列表序列化器,所以字段权限照常生效。"""
        return export_csv(
            request,
            qs=self.filter_queryset(self.get_queryset()),
            serializer_class=DispositionSerializer,
            columns=[
                ("Disposition ID", "id"), ("Soul", "soul_name", "name"), ("Section", "section"),
                ("Verdict", "verdict"), ("Realm", "realm_name"), ("Sentence Years", "sentence_years"),
                ("Eternal", "is_eternal"), ("Memory Reset", "memory_reset"), ("Executed", "is_executed"),
                ("Term Start", "term_start"), ("Executed At", "executed_at"), ("Term End", "term_end"),
                ("Expired At", "expired_at"), ("Notes", "notes"), ("Created At", "created_at"),
            ],
            filename="dispositions_export.csv",
            resource="disposition",
        )

    @extend_schema(request=ReasonSerializer, responses={200: DispositionSerializer, 400: OpenApiTypes.OBJECT})
    @action(detail=True, methods=["post"])
    def archive(self, request, pk=None):
        """Archive a disposition tied to a concluded verdict. See
        Disposition.can_delete.

        400 `reason_required` without a reason; 409 `disposition_not_served` while it is unexecuted or its term is
        still running (走查 2027-01-01 中 22): an archived disposition can no longer be executed, so filing away a
        pending one left the soul with nowhere to go."""
        disposition = self.get_object()
        reason = read_reason(request)
        if not reason.strip():
            return problem(status.HTTP_400_BAD_REQUEST, "reason_required", "Archiving a disposition needs a reason")
        if disposition.can_delete:
            return problem(status.HTTP_400_BAD_REQUEST, None,
                           "This disposition has no concluded verdict; delete it instead of archiving.")
        from apps.disposition.expiry import serving

        if not disposition.is_executed or serving(disposition):
            return problem(status.HTTP_409_CONFLICT, "disposition_not_served",
                           "Only a disposition already served can be archived")
        disposition.archive(user=request.user, reason=reason)
        return Response(DispositionSerializer(disposition, context=self.get_serializer_context()).data)

    @extend_schema(request=None, responses=DispositionSerializer)
    @action(detail=True, methods=["post"])
    def unarchive(self, request, pk=None):
        """Undo archive(): the disposition returns to the lists."""
        disposition = self.get_object()
        disposition.unarchive()
        return Response(DispositionSerializer(disposition, context=self.get_serializer_context()).data)
