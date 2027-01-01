"""
REST views for Judgment app.
"""
import uuid

from django.db.models import Case, Count, IntegerField, Q, Value, When
from django_filters.rest_framework import DjangoFilterBackend
from django_filters.utils import translate_validation
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import APIException, ValidationError
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.archive import DeletionNotAllowedError
from apps.core.client_ip import get_client_ip
from apps.core.exports import export_csv
from apps.core.idempotency import idempotent
from apps.core.mixins import TenantCreateMixin, TenantQuerySetMixin
from apps.core.permissions import CodenamePermission, TenantPermission, no_permission
from apps.core.problem_codes import ProblemCode
from apps.core.problems import problem
from apps.core.reason import ReasonSerializer, read_reason, require_reason
from apps.core.request_local import clear_current_user, set_current_request, set_current_user
from apps.core.shard_search import ShardOrderingFilter, ShardSearchFilter
from apps.core.tenant import request_tenant, scope_to_tenant
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin, DataScopeViewSetMixin
from apps.disposition.destination import destinations_for, heresy_circle
from apps.disposition.services import DispositionService
from apps.judgment import attachments as _attachments  # noqa: F401  (注册 post_delete 收文件的接收器)
from apps.judgment import claims, rehearing, script_variants, sources, verdict_pdf, weighing
from apps.judgment.ai_views import JudgmentAIActionsMixin
from apps.judgment.attachment_views import CaseAttachmentActionsMixin
from apps.judgment.confession_views import NegativeConfessionActionsMixin
from apps.judgment.fail_reasons import as_reasoned
from apps.judgment.models import Judgment, JudgmentComment, JudgmentKind, Statute, Verdict
from apps.judgment.precedents import DEFAULT_LIMIT as DEFAULT_PRECEDENTS
from apps.judgment.precedents import MAX_LIMIT as MAX_PRECEDENTS
from apps.judgment.precedents import precedents_for
from apps.judgment.queue import (  # noqa: F401  re-exported: dossier, officer assistant, tests
    PENDING,
    RETURNED,
    JudgmentFilter,
    citing_judgments,
    group_q,
    queue_counts_of,
    source_counts_of,
    visible_judgments,
)
from apps.judgment.serializers import (
    AssignableOfficerSerializer,
    EvidenceRulingResultSerializer,
    EvidenceRulingWriteSerializer,
    JudgmentAnnualSerializer,
    JudgmentBatchResultSerializer,
    JudgmentBatchSerializer,
    JudgmentCitationSerializer,
    JudgmentCitationWriteSerializer,
    JudgmentClaimReasonSerializer,
    JudgmentClaimRefusalSerializer,
    JudgmentCommentSerializer,
    JudgmentConcludeSerializer,
    JudgmentCourtSerializer,
    JudgmentDeferSerializer,
    JudgmentDestinationOptionSerializer,
    JudgmentDestinationsSerializer,
    JudgmentDetailSerializer,
    JudgmentDraftConflictSerializer,
    JudgmentDraftSerializer,
    JudgmentDraftWriteSerializer,
    JudgmentExportSerializer,
    JudgmentHallStatsSerializer,
    JudgmentListSerializer,
    JudgmentPrecedentSerializer,
    JudgmentQueueCountsSerializer,
    JudgmentQueueCursorSerializer,
    JudgmentRateLimitedSerializer,
    JudgmentReassignRequestResultSerializer,
    JudgmentReassignRequestSerializer,
    JudgmentReassignSerializer,
    JudgmentRehearingDecisionSerializer,
    JudgmentRehearingRequestSerializer,
    JudgmentSerializer,
    StatuteSerializer,
)
from apps.judgment.services import (
    CitationRefusedError,
    DraftConflictError,
    EvidenceAdmissionService,
    EvidenceRefusedError,
    JudgmentDraftService,
    JudgmentFrozenError,
    JudgmentNotConcludableError,
    JudgmentService,
    OpenCaseRefusedError,
    StatuteCitationService,
    enter_judgment_realm,
)
from apps.judgment.weighing import WeighingRefusedError
from apps.ledger.services import LedgerService
from apps.perm.checker import check_permission
from apps.realms.models import Realm
from apps.realms.serializers import RealmLocalizedSerializer
from apps.reincarnation.serializers import ReincarnationSerializer
from apps.sentence_plan.services import SentencePlanService
from apps.souls.serializers import SoulSerializer

#: Upper bound on how many ids a caller may ask us to skip in one request.
#: The skip set is session state the *client* holds (see `next_pending`), so
#: it arrives on every poll and would otherwise grow without limit into the
#: `NOT IN (...)` clause. 200 is well past any single sitting at a queue.
QUEUE_SKIP_LIMIT = 200


class NotesOnOpenCaseError(APIException):
    """`notes` on an open case goes through the draft endpoint (see `perform_update`)."""
    status_code = status.HTTP_409_CONFLICT
    default_code = "use_draft_endpoint"

    def __init__(self):
        super().__init__({
            "detail": "The verdict text of an open case is saved through PATCH /judgment/{id}/draft/.",
            "code": "use_draft_endpoint",
        })


#: `comments` answers a bare array; a judgment with more 评议 than this shows the oldest.
COMMENTS_CAP = 500


class JudgmentViewSet(JudgmentAIActionsMixin, NegativeConfessionActionsMixin, CaseAttachmentActionsMixin, CodenameViewSetMixin, TenantQuerySetMixin, DataScopeViewSetMixin, TenantCreateMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    Judgment CRUD + conclude action.
    Tenant-isolated via TenantPermission.
    """
    # CodenamePermission is what finally enforces the codenames below. Until it
    # was added they were declarative only: PermissionMiddleware never saw
    # self.action, so any role reaching this viewset with a tenant could open a
    # judgment proceeding against a soul — and perform_create then walks that
    # soul ALIVE -> JUDGING, so the write landed on two tables. GUARDIAN and
    # VIEWER hold no judgment.* codename at all and are now refused both the
    # list and the create. See apps/core/permissions.py for why middleware
    # could not do this.
    permission_classes = [TenantPermission, CodenamePermission]
    # The judgment family is read / create / execute — those three exist and
    # are granted; there is no judgment.update or judgment.delete anywhere, yet
    # this is a ModelViewSet and the mixin was generating both.
    #
    # They map to judgment.execute. The choice between judgment.execute and
    # judgment.create is not a guess and cannot go wrong: both are held by
    # the same roles by default ({ADMIN, JUDGE}; MODERATOR held both until 2026-11-07), so no role's access differs between
    # them. execute is the closer fit — amending or withdrawing a filed
    # judgment is an act on the case, and conclude already maps here.
    permission_codename = "judgment"
    extra_permissions = {
        'conclude': ['judgment.execute'],
        # Reading the head of the triage queue is a read. It deliberately does
        # NOT require judgment.execute: an operator who may look at the queue
        # but not rule on it still gets the screen, and the verdict button is
        # then the thing they cannot use — CodenameViewSetMixin's default for
        # an unmapped action would have generated `judgment.next_pending`,
        # which no role holds and no migration seeds, so the queue would have
        # 403'd for everyone including ADMIN.
        'next_pending': ['judgment.read'],
        # 上一件:与 next_pending 同一个队列、同一个读。
        'previous_pending': ['judgment.read'],
        # 「戊 · 发落」的候选目的地:只读,给判官挑;真正落判仍要 conclude 的 judgment.execute。
        'destinations': ['judgment.read'],
        # 判决文书 PDF:与详情同一个读(用户 2026-11-07)。
        'verdict_document_pdf': ['judgment.read'],
        'update': ['judgment.execute'],
        'partial_update': ['judgment.execute'],
        'destroy': ['judgment.execute'],
        'archive': ['judgment.execute'],
        'unarchive': ['judgment.execute'],
        # Reading the grounds is a read; entering or withdrawing one is an act
        # on the case, the same call `conclude` maps to. GET and POST share one
        # route (DRF `mapping`) but NOT one codename — declaring both on a
        # single action would make the cumulative check in CodenamePermission
        # demand judgment.execute in order to *read* the grounds, which is the
        # opposite of the split next_pending exists to preserve.
        'citations': ['judgment.read'],
        # 「据 · 先例」是读:给判官看的参考,不改任何东西。
        'precedents': ['judgment.read'],
        # 评议:能读这件案子的人就能看、能写 —— 它不改案子。
        'comments': ['judgment.read'],
        'add_comment': ['judgment.read'],
        # 案卷附件:看与取签名地址是读;上传、删除是对案子动手(删除另外只许上传人、结案前,
        # 规则在 attachments.ensure_can_delete,服务端重判)。
        'attachments': ['judgment.read'],
        'attachment_link': ['judgment.read'],
        'add_attachment': ['judgment.execute'],
        'delete_attachment': ['judgment.execute'],
        'cite_statute': ['judgment.execute'],
        'uncite': ['judgment.execute'],
        # Ruling evidence in or out and saving the verdict draft are part of
        # deciding the case, so they need exactly what `conclude` needs: the
        # officer who may conclude may do these, and nobody else. Same
        # codename, same tenant scoping through `get_object`.
        'rule_evidence': ['judgment.execute'],
        # 42 条否定告白(埃及称心):看是读,逐条记录是对案子动手,与采信证据同一码名。
        'negative_confessions': ['judgment.read'],
        'record_negative_confession': ['judgment.execute'],
        'save_draft': ['judgment.execute'],
        # AI 建议援引 / 判词草稿(ai_views.py):只产出建议,采纳仍走 cite_statute / save_draft,所以同一码名。
        'statute_suggestions': ['judgment.execute'],
        'verdict_draft': ['judgment.execute'],
        # 认领 / 释放 / 暂缓 / 撤销暂缓是办案人对自己手上的案子做的事,与结案同一码名。
        # 替别人释放或暂缓不另立码名:动作体里要求 `judgment.assign`(见 `_may_override`)。
        'claim': ['judgment.execute'],
        'release': ['judgment.execute'],
        'defer': ['judgment.execute'],
        'undefer': ['judgment.execute'],
        # 改派是分配别人的工作,比办案更严:`judgment.assign`,默认只 ADMIN(2026-11-07 起 MODERATOR 不再持有)
        # 持有。JUDGE 有 `judgment.execute` 而没有它 —— 审判官之间不能互相派活。
        'reassign': ['judgment.assign'],
        # 跨域取消让原审流程中止、处置被永久扣住时,持改派码的人(默认殿管理员)重开一案(rbac-be1,2026-10-29)。
        'reopen_cancelled': ['judgment.assign'],
        # 落印的判官撤回自己这一印(第一位审批人动手之前,2026-11-14):与结案同一码名;是不是他落的印在动作体里查。
        'withdraw_conclusion': ['judgment.execute'],
        # 改派弹层的名单:谁能被改派到这些案子上。问的人就是能改派的人。
        'assignable_officers': ['judgment.assign'],
        # 「请管理员改派」:名单空了时请 ADMIN 来改派。能办这件案子的人就能为它求助。
        'request_reassign': ['judgment.execute'],
        # 再审第三次起:判官提请,持改派码的人(默认殿管理员)同意或驳回(用户 2027-01-01)。
        'request_rehearing': ['judgment.execute'],
        'decide_rehearing': ['judgment.assign'],
        # 批量:与单件同一码名。`operation=reassign` 在动作体里再要 `judgment.assign` ——
        # 这里是静态表,看不见请求体。
        'batch': ['judgment.execute'],
        'queue_counts': ['judgment.read'],
        # v4 概览屏的数:与队列同一个读。
        'hall_stats': ['judgment.read'],
        'annual': ['judgment.read'],
        # 殿筛选的选项:与队列同一个读。
        'courts': ['judgment.read'],
        # 列表的 CSV:自己的码(用户 2026-10-29 第 3 条;此前与列表同一个读)。
        'export': ['judgment.export'],
    }
    queryset = (
        Judgment.objects
        .select_related(
            "soul", "soul__tenant", "tenant", "judge", "claimed_by", "deferred_by", "reassign_requested_by", "realm",
            "approval_workflow", "city_god", "owner_org",
        )
        .all()
    )
    serializer_class = JudgmentSerializer
    filterset_class = JudgmentFilter
    # 按灵魂名(包含)、id(灵魂的或案子的,精确)或案号(前缀)搜。`=` 是 iexact,对 UUID 列
    # 不经 `get_prep_value`,所以一个不是 UUID 的词只是匹配不到,不会 500。`^` 是 istartswith:
    # 案号打一半也找得到(官员端查询边打边搜,2026-11-15 便利审计 D4)。
    search_fields = ["soul__name", "=soul__id", "=id", "^case_number"]
    # 暂居只读例外(apps/core/tenant.py)。不含 `next_pending`:那是待办队列,
    # 原属租户对暂居地的案子什么都做不了。
    residence_read_actions = ("list", "retrieve", "citations", "verdict_document_pdf")
    ordering_fields = ["created_at", "concluded_at"]

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action == "retrieve":
            # The grounds only where they are answered (perf-audit A3): the list serializer has no `citations`.
            qs = qs.prefetch_related("evidence_admissions", "citations__statute", "citations__statute__source_actor")
        return qs

    def paginate_queryset(self, queryset):
        # 每行的 `source`:这一页一条查询(`sources.attach`),不在 SQL 里逐行子查询,也不逐行再查。
        page = super().paginate_queryset(queryset)
        if page is not None and self.action == "list":
            sources.attach(page)
            claims.attach_heresy_trials(page)
        return page

    @extend_schema(responses={(200, "text/csv"): OpenApiTypes.BINARY, 400: OpenApiTypes.OBJECT})
    @action(detail=False, methods=["get"], url_path="export", pagination_class=None)
    def export(self, request):
        """导出当前筛选下的案卷 CSV:与列表同一租户划界、同一筛选与搜索、同一权限(judgment.read)。
        列取自列表序列化器,所以字段权限照常生效;证据、判词细节、评议不在文件里。"""
        return export_csv(
            request,
            qs=self.filter_queryset(self.get_queryset()),
            serializer_class=JudgmentExportSerializer,
            columns=[
                ("Case ID", "id"), ("Case Number", "case_number"), ("Soul", "soul_name", "name"),
                ("Civilization", "civilization"), ("Judge", "judge_name"), ("Court", "court"),
                ("Verdict", "verdict"), ("Final", "is_final"), ("Created At", "created_at"),
                ("Concluded At", "concluded_at"),
            ],
            filename="judgments_export.csv",
            resource="judgment",
        )

    def get_serializer_class(self):
        # Detail only: the admitted balance walks the soul's ledger.
        if self.action == "retrieve":
            return JudgmentDetailSerializer
        if self.action == "list":
            return JudgmentListSerializer
        return super().get_serializer_class()

    def perform_create(self, serializer):
        # The case is filed under the soul's hall (rbac-be1 M4: a hall-less ADMIN once filed it under NULL) with `create_user` — what
        # TenantCreateMixin.perform_create wrote; skipping it once filed every case under tenant NULL (2026-09-07).
        # G7 (docs/ARCHITECTURE-sentence-plan.md §8): the hall check and the one-open-case check run again under
        # the soul row lock, so a concurrent return home (`end_residence`) cannot slip between them and the insert.
        # The rules themselves live in `JudgmentService.open_case` (cq-backend 第 8 条, 2026-10-30): the reopen
        # path of a sentence plan opens its case through the same function.
        from rest_framework.exceptions import ValidationError

        from apps.core.tenant import is_hall_less_admin

        user = self.request.user
        in_tenant = reach_of = None
        # A hall-less admin names no hall: SYSTEM_ADMIN any soul, a civilization ADMIN one of its civilization's
        # (`validate_soul = tenant_scoped("soul")` checked the reach; `open_case` checks it again under the lock).
        if is_hall_less_admin(user):
            reach_of = user
        else:
            in_tenant = request_tenant(self.request)
            if in_tenant is None:
                raise ValidationError({"soul": ["No such soul in this tenant."]})
        fields = {k: v for k, v in serializer.validated_data.items() if k != "soul"}
        try:
            serializer.instance = JudgmentService.open_case(
                serializer.validated_data["soul"], actor=user, in_tenant=in_tenant, reach_of=reach_of, create_user=user,
                **fields,
            )
        except OpenCaseRefusedError as exc:
            raise ValidationError({"soul": [str(exc)]}) from None

    def perform_update(self, serializer):
        """Moving an open case to another court moves the soul there too (行程拓扑).

        `notes` is also the verdict draft (see `Judgment.draft_version`). On an
        OPEN case it is written only through `PATCH /judgment/{id}/draft/`
        (产品负责人 2026-09-25): the plain PATCH/PUT carrying `notes` is a 409
        `use_draft_endpoint` and writes nothing, because it has no version to
        check and would overwrite an autosave. On a concluded case they are the
        verdict's text and frozen (`JudgmentSerializer._validate_fixed_after_creation`).
        """
        from django.db import transaction

        instance = serializer.instance
        claims.assert_may_edit(instance, self.request, "update")
        if "notes" in serializer.validated_data and not instance.is_concluded:
            raise NotesOnOpenCaseError()

        with transaction.atomic():
            realm_before = serializer.instance.realm_id
            super().perform_update(serializer)
            judgment = serializer.instance
            if judgment.realm_id != realm_before:
                enter_judgment_realm(judgment.soul, judgment)

    def destroy(self, request, *args, **kwargs):
        """Soft-delete a pending judgment, or refuse with a clear reason
        once it carries a verdict (Stage 4 §4.7: archivable instead)."""
        judgment = self.get_object()
        claims.assert_may_edit(judgment, request, "delete")
        reason = require_reason(request)  # 回收站里写着为什么删
        if SentencePlanService.open_cross_judgment(judgment) is not None:
            # 联审还开着:删了案子,那场联审就没有案子可审。先结束或取消联审。
            return problem(status.HTTP_409_CONFLICT, "cross_judgment_open",
                           "A cross-realm judgment is open on this case; end or cancel it first.")
        try:
            judgment.delete_or_raise(user=request.user, reason=reason)
        except DeletionNotAllowedError as exc:
            return problem(status.HTTP_409_CONFLICT, None, str(exc), archivable=exc.archivable)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(request=ReasonSerializer, responses={200: JudgmentSerializer, 400: OpenApiTypes.OBJECT})
    @action(detail=True, methods=["post"])
    def archive(self, request, pk=None):
        """Archive a judgment that carries a verdict and so cannot be
        deleted. See Judgment.can_delete."""
        judgment = self.get_object()
        reason = read_reason(request)
        if judgment.can_delete:
            return problem(status.HTTP_400_BAD_REQUEST, None,
                           "This judgment has no verdict; delete it instead of archiving.")
        judgment.archive(user=request.user, reason=reason)
        return Response(JudgmentSerializer(judgment).data)

    @extend_schema(request=None, responses=JudgmentSerializer)
    @action(detail=True, methods=["post"])
    def unarchive(self, request, pk=None):
        """Undo archive(): the judgment returns to the lists."""
        judgment = self.get_object()
        judgment.unarchive()
        return Response(JudgmentSerializer(judgment).data)

    def _pending_queue(self):
        """Every judgment awaiting a verdict that this caller may see, oldest first.

        Built on `self.get_queryset()` rather than on `Judgment.objects`, so
        the tenant isolation is exactly the one every other action on this
        viewset gets: DataScopeViewSetMixin.get_queryset() runs
        `apps.core.tenant.scope_to_tenant` (plus the row-level DataScope
        rules) and fails closed. Nothing below the viewset would scope this —
        TenantManager only applies `is_deleted=False`.

        FIFO on `created_at`, not the model's default `-created_at`: a queue a
        user works through must not reshuffle under them when someone else
        opens a new proceeding, and the oldest pending case is the one that has
        been waiting longest.
        """
        queue = self.get_queryset().filter(PENDING)
        # 暂缓的案子默认不在队列里 —— 暂缓的意思就是「现在别递给我」。
        # `?include_deferred=true` 显式要回它们(去「暂缓」组里处理某一件时)。
        if self.request.query_params.get("include_deferred", "").lower() not in ("1", "true", "yes"):
            queue = queue.filter(deferred_at__isnull=True)
        # `id` breaks created_at ties so `next/` and `previous/` walk one total order.
        return queue.order_by("created_at", "id")

    def _cursor_order(self, queue):
        """The one total order `next/` and `previous/` walk: the caller's own
        claimed cases (group `mine`) first, then everything else in the existing
        FIFO order (`created_at`, ties by `id`) — 产品负责人 2026-09-25."""
        return queue.annotate(
            not_mine_rank=Case(
                When(claimed_by=self.request.user, then=Value(0)), default=Value(1), output_field=IntegerField(),
            )
        ).order_by("not_mine_rank", "created_at", "id")

    def _before(self, judgment) -> Q:
        """Rows strictly before `judgment` in `_cursor_order` (needs its annotation)."""
        rank = 0 if judgment.claimed_by_id == self.request.user.pk else 1
        return (
            Q(not_mine_rank__lt=rank)
            | Q(not_mine_rank=rank, created_at__lt=judgment.created_at)
            | Q(not_mine_rank=rank, created_at=judgment.created_at, id__lt=judgment.id)
        )

    @staticmethod
    def _requested_skips(request):
        """The client's session-local skip set, from `?skip=` (repeatable, and
        comma-separated within one value).

        Skipping is deliberately NOT persisted. "Defer this one" is a statement
        about the operator's sitting, not about the case: nothing on the
        judgment changes, no audit row is written, and the item is back in the
        queue for the next person (or for the same person after a reload).
        Holding that state on the server would make it a data change, which is
        precisely what §4.2's "skip or defer" must not be.

        Unparseable ids are dropped rather than 400'd — the parameter is an
        optimisation of the caller's own view, and a stale or truncated entry
        should show the item again, never fail the request that renders it.
        """
        raw: list[str] = []
        for value in request.query_params.getlist("skip"):
            raw.extend(part.strip() for part in value.split(","))
        seen: list[uuid.UUID] = []
        for part in raw:
            if not part:
                continue
            try:
                seen.append(uuid.UUID(part))
            except (ValueError, AttributeError, TypeError):
                continue
            if len(seen) >= QUEUE_SKIP_LIMIT:
                break
        return seen

    @extend_schema(
        responses=JudgmentQueueCursorSerializer,
        parameters=[
            OpenApiParameter(
                "after", OpenApiTypes.UUID, OpenApiParameter.QUERY,
                description="The case the caller is on; the answer is the pending case just after it (「下一件」). "
                "Overrides `at`.",
            ),
            OpenApiParameter(
                "include_deferred",
                OpenApiTypes.BOOL,
                OpenApiParameter.QUERY,
                description="Also hand out deferred (暂缓) cases. Off by default.",
            ),
        ],
    )
    @action(detail=False, methods=["get"], url_path="next")
    def next_pending(self, request):
        """The next case to rule on, with everything needed to rule on it.

        `GET /api/v1/judgment/next/?skip=<id>&skip=<id>,<id>`

        BRIEF §4.2 decided a queue/triage mode over multi-select: each verdict
        is a judgement call, so the cost to remove is the cost of moving
        *between* items. The paginated list this app already had cannot do
        that — it answers "which judgments exist", not "what do I decide next
        and what do I need in front of me to decide it". Hence one response
        carrying the whole decision surface instead of the five round-trips
        (judgment, soul, ledger, prior cycles, realms) the detail page makes:

          judgment      — the proceeding itself (JudgmentSerializer)
          soul          — identity, dates, state, karmic_balance (SoulSerializer)
          ledger        — the merit/demerit reading, decayed, from
                          LedgerService.get_ledger_summary — the same body
                          /souls/{id}/karma/ returns
          prior_cycles  — previous reincarnations, newest first
          realm_options — the realms this soul's civilization can send it to

        Every one of those is an existing serializer/service called as-is;
        nothing here re-implements a read that already exists elsewhere.

        Order. The caller's own claimed cases (「我认领」) come first, oldest
        first; then the rest of the queue in FIFO order. `previous/` walks the
        same order backwards. Deferred cases stay out either way.

        Progress. `total` is how many cases are pending in scope right now,
        `remaining` how many of those the caller has not skipped, and
        `position` = total - remaining + 1, i.e. "the Nth of M". These are
        counts of live rows, so `total` falls by one each time a verdict lands
        — the client should latch the first `total` it sees if it wants a
        denominator that stays put for the sitting.

        An empty queue is a 200 with `judgment: null`, not a 404. "You are
        done" is a successful, renderable answer and the counts still matter
        (they say whether the queue was empty or merely skipped dry); a 404
        would drive the client's error boundary instead.
        """
        queue = self._pending_queue()
        total = queue.count()

        skips = self._requested_skips(request)
        remaining_qs = self._cursor_order(queue.exclude(id__in=skips) if skips else queue)
        remaining = remaining_qs.count()

        payload = {
            "total": total,
            "remaining": remaining,
            # What the caller actually skipped *within this scope* — not
            # len(skips), which would count ids that are already concluded,
            # deleted, or another tenant's.
            "skipped": total - remaining,
            "position": total - remaining + 1 if remaining else None,
            "judgment": None,
            "soul": None,
            "ledger": None,
            "prior_cycles": [],
            "realm_options": [],
        }

        # `?at=<id>` — enter the queue on a named case (the "open in the
        # judgment queue" link on a soul's lifecycle spine). It is a preference,
        # not a filter: an id that is concluded, deleted, skipped or another
        # tenant's simply falls through to the head of the queue rather than
        # 404ing, because the caller's intent ("work this queue, starting
        # here") is still satisfiable and the alternative is a dead end on a
        # link that was valid when the page rendered.
        cursor = remaining_qs.select_related("soul", "soul__tenant", "soul__owner_org")
        if "after" in request.query_params:
            return self._after_response(payload, remaining_qs, cursor, total, remaining)
        at = request.query_params.get("at")
        judgment = None
        if at:
            try:
                judgment = cursor.filter(id=uuid.UUID(at)).first()
            except (ValueError, AttributeError, TypeError):
                judgment = None
            if judgment is not None:
                # Jumping the queue means `position` is no longer "the first
                # one left"; report where this case actually sits so N-of-M
                # stays true rather than convenient.
                ahead = remaining_qs.filter(self._before(judgment)).count()
                payload["position"] = total - remaining + ahead + 1
        if judgment is None:
            judgment = cursor.first()
        return self._cursor_response(payload, judgment)

    def _after_response(self, payload, remaining_qs, cursor, total, remaining):
        """`next/?after=<id>` — 「下一件」 from the desk: the pending case just after `after`
        in the same order `previous/` walks backwards. `?skip=X` alone cannot answer this:
        it hands out the head of the queue, which is only X's successor when X is the head.

        `after` is looked up in the caller's scope in any state (so 「下一件」 still works
        from a case just concluded), the same as `previous/?at=`; missing, malformed or
        not visible answers the empty cursor rather than 404.
        """
        payload["position"] = None
        try:
            anchor = self.get_queryset().filter(id=uuid.UUID(self.request.query_params.get("after", ""))).first()
        except (ValueError, AttributeError, TypeError):
            anchor = None
        judgment = None
        if anchor is not None:
            judgment = cursor.exclude(self._before(anchor)).exclude(id=anchor.id).first()
        if judgment is not None:
            ahead = remaining_qs.filter(self._before(judgment)).count()
            payload["position"] = total - remaining + ahead + 1
        return self._cursor_response(payload, judgment)

    def _cursor_response(self, payload, judgment):
        """Fill the cursor envelope with `judgment`'s decision surface (or leave it empty)."""
        if judgment is None:
            return Response(payload)

        request = self.request
        soul = judgment.soul
        context = self.get_serializer_context()
        payload["judgment"] = JudgmentSerializer(judgment, context=context).data
        payload["soul"] = SoulSerializer(soul, context=context).data
        payload["ledger"] = LedgerService.get_ledger_summary(soul)
        payload["prior_cycles"] = ReincarnationSerializer(
            soul.reincarnations.all().order_by("-cycle_count"),
            many=True,
            context=context,
        ).data
        # Realms are reference data but they are tenant-owned rows (RealmViewSet
        # scopes them the same way), so the options offered here go through the
        # same helper rather than being handed out unfiltered.
        from apps.realms.models import RETIRED_REALM_CODES

        realms = scope_to_tenant(
            Realm.objects.filter(civilization=soul.civilization).exclude(realm_code__in=RETIRED_REALM_CODES),
            request,
        )
        payload["realm_options"] = RealmLocalizedSerializer(
            realms.order_by("tier", "realm_code"), many=True, context=context
        ).data
        return Response(payload)

    @extend_schema(
        responses=JudgmentQueueCursorSerializer,
        parameters=[
            OpenApiParameter(
                "at", OpenApiTypes.UUID, OpenApiParameter.QUERY,
                description="The case the caller is on; the answer is the pending case just before it.",
            ),
            OpenApiParameter(
                "include_deferred",
                OpenApiTypes.BOOL,
                OpenApiParameter.QUERY,
                description="Also hand out deferred (暂缓) cases. Off by default.",
            ),
        ],
    )
    @action(detail=False, methods=["get"], url_path="previous")
    def previous_pending(self, request):
        """The pending case just before `?at=<id>` in queue order — 「上一件」.

        Same queue and order as `next/`: the same tenant/DataScope scoping, the
        caller's claimed cases first, then FIFO on `created_at` (ties by `id`),
        deferred cases left out unless
        `include_deferred`, `?skip=` honoured. `at` itself is looked up in the
        caller's scope in any state, so 「上一件」 still works from a case that
        has just been concluded. `at` missing, malformed, or not visible to the
        caller has no "before", and answers the empty cursor (`judgment: null`)
        rather than 404 — the same renderable "nothing there" `next/` gives.

        Not symmetric in one respect, deliberately: `next/?at=X` answers X
        itself (enter the queue on X), `previous/?at=X` answers the case before
        X. Moving forward from X is `next/?after=X`.
        """
        queue = self._pending_queue()
        total = queue.count()
        skips = self._requested_skips(request)
        remaining_qs = self._cursor_order(queue.exclude(id__in=skips) if skips else queue)
        remaining = remaining_qs.count()
        payload = {
            "total": total,
            "remaining": remaining,
            "skipped": total - remaining,
            "position": None,
            "judgment": None,
            "soul": None,
            "ledger": None,
            "prior_cycles": [],
            "realm_options": [],
        }
        try:
            anchor = self.get_queryset().filter(id=uuid.UUID(request.query_params.get("at", ""))).first()
        except (ValueError, AttributeError, TypeError):
            anchor = None
        judgment = None
        if anchor is not None:
            judgment = (
                remaining_qs.select_related("soul", "soul__tenant", "soul__owner_org")
                .filter(self._before(anchor))
                .order_by("-not_mine_rank", "-created_at", "-id")
                .first()
            )
        if judgment is not None:
            ahead = remaining_qs.filter(self._before(judgment)).count()
            payload["position"] = total - remaining + ahead + 1
        return self._cursor_response(payload, judgment)

    @extend_schema(
        operation_id="v1_judgment_verdict_document_pdf_retrieve",
        parameters=[
            OpenApiParameter(
                "locale", OpenApiTypes.STR, OpenApiParameter.QUERY, enum=list(verdict_pdf.LOCALES),
                description="The language of the document (the reader's interface language); default zh-Hans.",
            ),
        ],
        responses={
            (200, "application/pdf"): OpenApiTypes.BINARY,
            404: OpenApiTypes.OBJECT,
            409: OpenApiTypes.OBJECT,
            503: OpenApiTypes.OBJECT,
        },
    )
    @action(detail=True, methods=["get"], url_path="verdict-document.pdf", pagination_class=None, filter_backends=[])
    def verdict_document_pdf(self, request, pk=None):
        """判决文书的 PDF(用户 2026-11-07;渲染路径见 apps/judgment/verdict_pdf.py)。

        `GET /api/v1/judgment/{id}/verdict-document.pdf/?locale=en`

        与详情同一个 `get_object`、同一个码名(`judgment.read`)、同一个序列化器,所以能看详情的人就能下载,
        文书上的字与网页上那张卡出自同一份数据。没结案 409 `judgment_not_concluded`;结了但没有文书
        (裁决是重审 RETRY,或文明不在四文明里)404 `no_verdict_document`;渲染服务没配或不在 503
        (`verdict_pdf_not_configured` / `verdict_pdf_unavailable`)。文件名是案号。
        """
        from django.http import HttpResponse
        from django.utils.http import content_disposition_header

        judgment = self.get_object()
        if not judgment.is_final:
            return problem(status.HTTP_409_CONFLICT, "judgment_not_concluded", "The judgment is not concluded.")
        if not verdict_pdf.has_document(judgment):
            return problem(status.HTTP_404_NOT_FOUND, "no_verdict_document", "This judgment has no verdict document.")
        context = self.get_serializer_context()
        soul = None
        # 生卒年在网页上来自灵魂详情(`soul.read`);没有这个码的人,网页写「未记录」,PDF 也一样。
        if check_permission(request.user, "soul.read"):
            data = SoulSerializer(judgment.soul, context=context).data
            soul = {"birth_date": data.get("birth_date"), "death_date": data.get("death_date")}
        payload = {"judgment": dict(JudgmentDetailSerializer(judgment, context=context).data), "soul": soul}
        try:
            pdf = verdict_pdf.render(payload, request.query_params.get("locale", ""))
        except verdict_pdf.RendererUnavailableError as exc:
            return problem(status.HTTP_503_SERVICE_UNAVAILABLE, exc.code, "The PDF renderer is unavailable.")
        response = HttpResponse(pdf, content_type="application/pdf")
        response["Content-Disposition"] = content_disposition_header(
            True, f"{judgment.case_number or judgment.pk}.pdf")
        return response

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "candidate_verdict", OpenApiTypes.STR, OpenApiParameter.QUERY, required=True,
                enum=[v.value for v in Verdict],
                description="The candidate verdict; only realms it can route to are listed.",
            ),
            OpenApiParameter(
                "fail_reason", OpenApiTypes.STR, OpenApiParameter.QUERY,
                description="The reason picked for a FAILED verdict (`fail_reasons` of conclude): a Diyu offence or "
                            "DENIED_IMMORTALITY decides the default realm and its default term.",
            ),
        ],
        responses=JudgmentDestinationsSerializer,
    )
    @action(detail=True, methods=["get"], url_path="destinations")
    def destinations(self, request, pk=None):
        """「戊 · 发落」's picker: where this case may be sent under `?candidate_verdict=`.

        The options are the realms of this judgment's tenant and civilization
        that the automatic routing can reach for that verdict — the same set
        `conclude` accepts as `destination_realm_id` (see
        apps/disposition/destination.py). Not an original judgment (amendment,
        reopen) → no options, since those conclude without a disposition.

        `default_realm_id` is where `conclude` sends the soul with no choice
        made: the automatic routing on the ledger *without* this case's
        non-admitted evidence (`DispositionService._route_to_realm`), so the
        picker's default is the conclusion's.
        """
        judgment = self.get_object()
        # Not `?verdict=`: that name is a JudgmentFilter field, and `get_object`
        # runs the filters — a pending case filtered by verdict=FAILED is a 404.
        verdict = request.query_params.get("candidate_verdict", "")
        if verdict not in Verdict.values:
            return problem(status.HTTP_400_BAD_REQUEST, "invalid_verdict",
                           f"candidate_verdict must be one of {', '.join(Verdict.values)}")
        options = []
        not_applicable = []
        default_realm_id = None
        default_term = None
        if judgment.kind == JudgmentKind.ORIGINAL:
            options, not_applicable = destinations_for(judgment, verdict)
            reasons = [request.query_params.get("fail_reason", "")] if verdict == Verdict.FAILED else []
            default = heresy_circle(judgment, verdict, reasons) or DispositionService.route_realm(
                judgment.soul, verdict, judgment.judgment_method, judgment=as_reasoned(judgment, reasons))
            if default is not None and any(r.pk == default.pk for r in options):
                default_realm_id = default.pk
                from apps.disposition.default_terms import default_term_years

                default_term = default_term_years(default.realm_code, is_eternal=default.is_eternal)
        return Response({
            "verdict": verdict,
            "default_realm_id": default_realm_id,
            "default_term_years": default_term,
            "options": JudgmentDestinationOptionSerializer(
                options, many=True, context=self.get_serializer_context()).data,
            "not_applicable": JudgmentDestinationOptionSerializer(
                not_applicable, many=True, context=self.get_serializer_context()).data,
        })

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "limit", OpenApiTypes.INT, OpenApiParameter.QUERY,
                description=f"How many precedents (default {DEFAULT_PRECEDENTS}, at most {MAX_PRECEDENTS}).",
            ),
        ],
        responses=JudgmentPrecedentSerializer(many=True),
    )
    @action(
        detail=True, methods=["get"], url_path="precedents",
        # A bare ranked list: no page envelope, and the list's filters
        # (verdict, civilization, ...) do not apply — the ranking picks.
        pagination_class=None, filter_backends=[],
    )
    def precedents(self, request, pk=None):
        """Concluded judgments like this one — the judgment desk's 「据 · 先例」.

        `GET /api/v1/judgment/{id}/precedents/?limit=5`

        Same tenant and civilization as this judgment, ranked by same court,
        then closest balance **bucketed by 10** (`floor(balance / 10)`, so two
        precedents 2 and 8 away tie), then shared cited statutes — which is
        what breaks a tie inside a bucket — then newest conclusion. `balance`
        is the one frozen at conclusion (`concluded_balance`), or the soul's
        current balance for a case concluded before that column. The ranking
        and what is excluded are written down in apps/judgment/precedents.py.
        A bare array, not a page: it is a short ranked list, not a collection
        to walk.
        """
        judgment = self.get_object()
        try:
            limit = int(request.query_params.get("limit", DEFAULT_PRECEDENTS))
        except (TypeError, ValueError):
            raise ValidationError({"limit": ["Must be an integer."]}) from None
        limit = max(1, min(limit, MAX_PRECEDENTS))
        rows = precedents_for(judgment, limit=limit)
        return Response(
            JudgmentPrecedentSerializer(rows, many=True, context=self.get_serializer_context()).data
        )

    # ------------------------------------------------------------------
    # Claim / release / reassign / defer (apps/judgment/claims.py)
    # ------------------------------------------------------------------

    def _may_override(self) -> bool:
        """能替别人释放、暂缓、改派 —— 即持有 `judgment.assign`。"""
        return check_permission(self.request.user, "judgment.assign")

    def _claim_response(self, run):
        """跑一个认领类动作;拒绝转成带 `code` 的响应,成功返回案子本身。

        `get_object()` 在前:它走 DataScopeViewSetMixin 的租户范围,别的租户的案子
        在这里就是 404,根本到不了行锁。
        """
        judgment = self.get_object()
        updated = run(judgment.pk)
        return Response(JudgmentSerializer(
            self.get_queryset().get(pk=updated.pk), context=self.get_serializer_context()
        ).data)

    _CLAIM_RESPONSES = {200: JudgmentSerializer, 403: JudgmentClaimRefusalSerializer, 409: JudgmentClaimRefusalSerializer}

    @extend_schema(request=None, responses=_CLAIM_RESPONSES)
    @action(detail=True, methods=["post"])
    @idempotent
    def claim(self, request, pk=None):
        """认领这件案子。已被别人认领 → 409 `already_claimed`;重复认领自己的 → 200,不写。"""
        return self._claim_response(lambda pk: claims.claim(pk, request.user))

    @extend_schema(request=JudgmentClaimReasonSerializer, responses=_CLAIM_RESPONSES)
    @action(detail=True, methods=["post"])
    def release(self, request, pk=None):
        """释放认领。别人的认领只有持 `judgment.assign` 的人能释放(否则 403 `not_claimant`)。
        `{"reason": "…"}` 可省;替别人放回时原认领人收到通知,理由随通知走。"""
        override = self._may_override()
        reason = self._reason(request)
        return self._claim_response(lambda pk: claims.release(pk, request.user, may_override=override, reason=reason))

    @extend_schema(
        request=JudgmentReassignSerializer,
        responses={**_CLAIM_RESPONSES, 400: JudgmentClaimRefusalSerializer},
    )
    @action(detail=True, methods=["post"])
    def reassign(self, request, pk=None):
        """改派给同一租户里能办案的另一位官员。`{"to": <user id>, "reason": "…"}`(理由可省)。
        原认领人(不是调用者本人时)收到通知。"""
        serializer = JudgmentReassignSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        target = self._assignee(serializer.validated_data["to"])
        reason = serializer.validated_data.get("reason", "")
        return self._claim_response(lambda pk: claims.reassign(pk, target, actor=request.user, reason=reason))

    @extend_schema(request=JudgmentDeferSerializer,
                   responses={**_CLAIM_RESPONSES, 400: JudgmentClaimRefusalSerializer})
    @action(detail=True, methods=["post"])
    def defer(self, request, pk=None):
        """暂缓(v4 叫「待定」)。`{"reason": "…"}` 必填(用户 2026-11-06 D5:仍必填,按住圆钮后弹理由框)。
        暂缓的案子默认不再出现在 `next/`,期限停表(`apps/judgment/deadline.py`)。

        没给理由或只有空白:400 `{"error", "code": "defer_reason_required"}` —— 理由框据此提示,不必解析
        DRF 的字段错误。别的形状错误(超过 500 字等)仍是 DRF 的字段错误。"""
        serializer = JudgmentDeferSerializer(data=request.data)
        if not serializer.is_valid():
            if {e.code for e in serializer.errors.get("reason", [])} & {"required", "blank", "null"}:
                return problem(status.HTTP_400_BAD_REQUEST, "defer_reason_required",
                               "A reason is required to put a case on hold.")
            raise ValidationError(serializer.errors)
        reason = serializer.validated_data["reason"]
        override = self._may_override()
        return self._claim_response(
            lambda pk: claims.defer(pk, request.user, reason, may_override=override)
        )

    @extend_schema(request=JudgmentClaimReasonSerializer, responses=_CLAIM_RESPONSES)
    @action(detail=True, methods=["post"])
    def undefer(self, request, pk=None):
        """撤销暂缓,案子回到它按认领人所属的组。`{"reason": "…"}` 可省;替别人撤销时原认领人收到通知。"""
        override = self._may_override()
        reason = self._reason(request)
        return self._claim_response(lambda pk: claims.undefer(pk, request.user, may_override=override, reason=reason))

    @extend_schema(request=JudgmentRehearingRequestSerializer, responses=_CLAIM_RESPONSES)
    @action(detail=True, methods=["post"], url_path="request-rehearing")
    def request_rehearing(self, request, pk=None):
        """再审第三次起,认领的判官写理由提请殿管理员同意。`{"reason": "…"}` 必填。

        409 `rehearing_needs_no_consent`(还用不着同意)· `wavering_used`(埃及)· `request_pending` · `not_claimed`;
        403 `not_claimant`。提请人驳回后可以再提。"""
        body = JudgmentRehearingRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        return self._claim_response(
            lambda pk: rehearing.request(pk, request.user, body.validated_data["reason"]))

    @extend_schema(request=JudgmentRehearingDecisionSerializer,
                   responses={**_CLAIM_RESPONSES, 400: JudgmentClaimRefusalSerializer})
    @action(detail=True, methods=["post"], url_path="decide-rehearing")
    def decide_rehearing(self, request, pk=None):
        """殿管理员同意或驳回再审的提请。`{"approve": true|false, "reason": "…"}`,驳回要写理由(400 `reason_required`);
        没有等着答复的提请 409 `request_closed`。同意后由判官自己落印。"""
        body = JudgmentRehearingDecisionSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        return self._claim_response(lambda pk: rehearing.decide(
            pk, request.user, approve=body.validated_data["approve"], reason=body.validated_data.get("reason", "")))

    @staticmethod
    def _reason(request) -> str:
        body = JudgmentClaimReasonSerializer(data=request.data or {})
        body.is_valid(raise_exception=True)
        return body.validated_data.get("reason", "")

    @extend_schema(
        responses={
            200: AssignableOfficerSerializer(many=True),
            400: OpenApiTypes.OBJECT,
            404: JudgmentClaimRefusalSerializer,
        },
        parameters=[
            OpenApiParameter(
                "judgment", OpenApiTypes.UUID, OpenApiParameter.QUERY, required=True, many=True,
                description="The case(s) about to be reassigned. Repeat for a batch (at most 100).",
            ),
        ],
    )
    # 不分页、不挂列表的过滤器:这里答的是人,不是案子,`court` / `search` 这些对它没有意义。
    @action(
        detail=False, methods=["get"], url_path="assignable-officers",
        pagination_class=None, filter_backends=[],
    )
    def assignable_officers(self, request):
        """改派弹层的名单:能被改派到这些案子上的官员 —— 与 `reassign` 校验对象用的是同一个
        `claims.is_assignable`,名单里的人改派必收,不在名单里的必拒。

        租户取自案子,不取自调用者:ADMIN 没有租户,案子有。案子要在 `self.get_queryset()`
        里 —— 与批量同一条范围,不在就整体 404 并列出 `missing`。一批跨了租户时没有人能
        接下全部,答空名单(批量改派也会逐件拒)。

        不分页、不搜索:一个租户的官员是几十人的量级,弹层要一次拿全;上了几百人再加 `search`。
        """
        from apps.authentication.models import User

        raw = request.query_params.getlist("judgment")
        ids = []
        for value in raw:
            try:
                ids.append(uuid.UUID(value))
            except ValueError:
                raise ValidationError({"judgment": [f"Not a UUID: {value!r}."]}) from None
        if not ids or len(set(ids)) > claims.BATCH_LIMIT:
            raise ValidationError({"judgment": [f"Give 1 to {claims.BATCH_LIMIT} judgment ids."]})

        tenants = dict(self.get_queryset().filter(pk__in=ids).values_list("pk", "tenant_id"))
        missing = [str(pk) for pk in ids if pk not in tenants]
        if missing:
            return problem(status.HTTP_404_NOT_FOUND, "not_found", "Some judgments were not found.", missing=missing)
        tenant_ids = set(tenants.values())
        if len(tenant_ids) != 1:
            return Response([])
        # 调用者自己的租户范围再收一道:非 ADMIN 只可能看见自己租户的人。
        users = scope_to_tenant(User.objects.all(), request)
        tenant_id = tenant_ids.pop()
        officers = claims.assignable_officers(users, tenant_id)
        # 数据范围(B3a):名单只列看得到这批每一件的人 —— 与 `reassign` 里的 `claims.assert_sees` 同一条。
        from apps.perm.data_scope import q_for

        rows = Judgment._base_manager.filter(pk__in=ids)
        officers = [o for o in officers
                    if (q := q_for(o, Judgment)) is None or rows.filter(q).count() == len(tenants)]
        # 「在手」:每人手上认领着、还没结案的件数,与队列同一个 PENDING。一条聚合,不逐人查。
        in_hand = dict(
            Judgment.objects.filter(PENDING, tenant_id=tenant_id, claimed_by__in=officers)
            .order_by()
            .values_list("claimed_by")
            .annotate(n=Count("pk"))
        )
        for officer in officers:
            officer.in_hand = in_hand.get(officer.pk, 0)
        return Response(AssignableOfficerSerializer(officers, many=True).data)

    @extend_schema(
        request=JudgmentReassignRequestSerializer,
        responses={200: JudgmentReassignRequestResultSerializer, 429: JudgmentRateLimitedSerializer},
    )
    @action(detail=True, methods=["post"], url_path="request-reassign")
    def request_reassign(self, request, pk=None):
        """「请管理员改派」:改派名单空了(本殿没有别人能接),请案子所在租户的 ADMIN 来改派。

        `judgment.execute` 与 `get_object()` 的租户范围:能办这件案子的人才能为它求助。
        同一人对同一件案子 10 分钟一次,多了 429 `rate_limited` 带 `retry_after`。
        通知走 `claims.request_reassign`(既有的官员通知路径)。
        """
        import math
        import time

        from django.core.cache import cache

        judgment = self.get_object()
        body = JudgmentReassignRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        key = f"judgment_reassign_request:{judgment.pk}:{request.user.pk}"
        until = time.time() + claims.REASSIGN_REQUEST_WINDOW_SECONDS
        # `add` is atomic: two clicks at once cannot both pass. The value is when the
        # window ends, because the cache API cannot read a key's remaining TTL.
        if not cache.add(key, until, timeout=claims.REASSIGN_REQUEST_WINDOW_SECONDS):
            held = cache.get(key)
            retry_after = max(1, math.ceil(held - time.time())) if held else claims.REASSIGN_REQUEST_WINDOW_SECONDS
            return problem(status.HTTP_429_TOO_MANY_REQUESTS, "rate_limited",
                           "Already asked for this case; try again later.", retry_after=retry_after,
                           headers={"Retry-After": str(retry_after)})
        notified = claims.request_reassign(judgment, request.user, reason=body.validated_data.get("reason", ""))
        return Response({"notified": len(notified)})

    @staticmethod
    def _assignee(user_id):
        """改派对象。找不到就是 None,由 `claims.assert_assignable` 答 400 —— 与「在别的
        租户」同一句话,不在这里提前答出不同的状态码。"""
        from apps.authentication.models import User

        return User.objects.filter(pk=user_id).first()

    @extend_schema(
        request=JudgmentBatchSerializer,
        responses={
            200: JudgmentBatchResultSerializer,
            400: JudgmentClaimRefusalSerializer,
            403: JudgmentClaimRefusalSerializer,
            404: JudgmentClaimRefusalSerializer,
            409: JudgmentClaimRefusalSerializer,
        },
    )
    @action(detail=False, methods=["post"])
    def batch(self, request):
        """一次认领 / 改派 / 暂缓至多 100 件。**全有或全无。**

        `POST /judgment/batch/` `{"operation": "claim"|"reassign"|"defer", "ids": [...],
        "to": <user id>, "reason": "…"}`

        范围:每个 id 都必须在 `self.get_queryset()` 里 —— 与单件动作的 `get_object()`
        同一条租户范围。有任何一个不在(别的租户、已删除、不存在),整批 404,并在
        `missing` 里列出是哪些;不做「能做的先做」,因为那会让一次越权的请求改掉一部分。

        拒绝:任何一件被拒(已被别人认领、已结案…),整个事务回滚,响应带那件的 `id`。
        """
        serializer = JudgmentBatchSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        operation, ids = data["operation"], data["ids"]
        override = self._may_override()
        if operation == "reassign" and not override:
            return problem(status.HTTP_403_FORBIDDEN, "permission_denied", no_permission())

        visible = set(self.get_queryset().filter(pk__in=ids).values_list("pk", flat=True))
        missing = [str(pk) for pk in ids if pk not in visible]
        if missing:
            return problem(status.HTTP_404_NOT_FOUND, "not_found", "Some judgments were not found.", missing=missing)

        target = self._assignee(data["to"]) if operation == "reassign" else None
        done = claims.batch(
            ids, operation, request.user,
            target=target, reason=data.get("reason", ""), may_override=override,
        )
        return Response({"operation": operation, "count": len(done), "ids": [str(j.pk) for j in done]})

    @extend_schema(
        responses=JudgmentQueueCountsSerializer,
        parameters=[
            OpenApiParameter("court", OpenApiTypes.STR, OpenApiParameter.QUERY, description="殿, exact."),
            OpenApiParameter(
                "search", OpenApiTypes.STR, OpenApiParameter.QUERY,
                description="Soul name (contains) or soul / judgment id (exact).",
            ),
            OpenApiParameter(
                "source", OpenApiTypes.STR, OpenApiParameter.QUERY, enum=sources.VALUES,
                description="Narrows the group counts to one desk source; `sources` itself ignores it.",
            ),
        ],
    )
    @action(detail=False, methods=["get"], url_path="queue-counts")
    def queue_counts(self, request):
        """四个组各几件,一条查询;加案卷台的三个来源(`sources`)与别处的数(`elsewhere`)。

        `court` 与 `search` 与列表同样生效(标签上的数跟着当前筛选走);`group` 被忽略。
        `source` 收窄四个组与 total,但 `sources` 不随它变(来源标签上的数是选中之前的)。
        `elsewhere` 不是队列里的行,不随任何筛选走(`apps/judgment/sources.py`)。
        范围与列表相同:`self.get_queryset()`,即 DataScopeViewSetMixin 的租户范围。
        """
        params = request.query_params.copy()
        params.pop("group", None)

        def filtered(params):
            filterset = JudgmentFilter(params, queryset=self.get_queryset().filter(PENDING), request=request)
            if not filterset.is_valid():
                raise translate_validation(filterset.errors)
            return ShardSearchFilter().filter_queryset(request, filterset.qs, self)

        counts = queue_counts_of(filtered(params), request.user)
        if "source" in params:
            params.pop("source")
            counts["sources"] = source_counts_of(filtered(params))
        counts["elsewhere"] = sources.elsewhere_counts(request)
        return Response(counts)

    @extend_schema(
        responses=JudgmentHallStatsSerializer,
        parameters=[OpenApiParameter("civilization", str, description="只数这一文明的案子(与列表的 `civilization` 同义)")],
    )
    # 不分页、不挂列表的过滤器:概览是整个殿的数,不随队列的筛选走。唯一的例外是 `?civilization=`(总簿按文明分列)。
    @action(detail=False, methods=["get"], url_path="hall-stats", pagination_class=None, filter_backends=[])
    def hall_stats(self, request):
        """本殿概览(v4 `overview.*`):未结 / 已过期限、本月已结与百分比、平均用时、退回重审、近 12 周结案。
        范围与列表相同(`self.get_queryset()`);时间按殿的时区。定义见 `apps/judgment/hall_stats.py`。
        `?civilization=` 在这个范围里再按文明收窄,校验与列表的 `JudgmentFilter` 同一份(值不合法 400)。"""
        from apps.judgment import hall_stats

        queryset = self.get_queryset()
        civilization = request.query_params.get("civilization")
        if civilization is not None:
            filterset = JudgmentFilter({"civilization": civilization}, queryset=queryset, request=request)
            if not filterset.is_valid():
                raise translate_validation(filterset.errors)
            queryset = filterset.qs
        return Response(hall_stats.overview(queryset, PENDING, getattr(request, "tenant", None),
                                            narrowed=civilization is not None))

    @extend_schema(
        responses=JudgmentAnnualSerializer,
        parameters=[OpenApiParameter("year", int, description="公历年,默认殿的时区里的今年(1900–2999)")],
    )
    # 不分页、不挂列表的过滤器:年报与概览一样是整个殿的数。
    @action(detail=False, methods=["get"], url_path="annual", pagination_class=None, filter_backends=[])
    def annual(self, request):
        """冥界年报(v4 `annual.*`):收了多少灵魂、几个有了去处、按文明、最久的一件、引用最多的条文、退回重审率、
        每月结案(本年与上一年)。范围与列表相同;年按殿的时区。定义见 `apps/judgment/annual.py`。"""
        from apps.core.locale import locale_from_request
        from apps.judgment import annual

        raw = request.query_params.get("year")
        year = None
        if raw not in (None, ""):
            if not raw.isdigit() or not 1900 <= int(raw) <= 2999:
                raise ValidationError({"year": "a year between 1900 and 2999"}, code="invalid_year")
            year = int(raw)
        return Response(annual.report(self.get_queryset(), getattr(request, "tenant", None), year=year,
                                      locale=locale_from_request(request)))

    @extend_schema(responses=JudgmentCourtSerializer(many=True))
    # 不分页、不挂列表的过滤器:这是筛选条的选项,不随当前筛选收窄 —— 否则选了一个殿,
    # 下拉里就只剩那一个。
    @action(detail=False, methods=["get"], url_path="courts", pagination_class=None, filter_backends=[])
    def courts(self, request):
        """队列殿筛选的选项:调用者范围内出现过的每一个殿(非空),各带未结案件数。

        此前选项取自当前已加载的几页行,翻不到的殿就选不到。范围是 `self.get_queryset()`
        —— DataScopeViewSetMixin 经 `scope_to_tenant` 收到调用者的租户,与列表同一条。
        已结案件的殿也列出(`pending` 为 0):殿是场所,不因眼下没有案子而消失。
        """
        rows = (
            self.get_queryset()
            .exclude(court="")
            .order_by()
            .values("court")
            .annotate(pending=Count("pk", filter=PENDING))
            .order_by("court")
        )
        return Response(JudgmentCourtSerializer(rows, many=True).data)

    # ------------------------------------------------------------------
    # Cited grounds
    # ------------------------------------------------------------------

    @extend_schema(responses=JudgmentCitationSerializer(many=True))
    @action(
        detail=True,
        methods=["get"],
        url_path="citations",
        # The grounds of one judgment are a handful of rows and are returned
        # whole. Said explicitly because drf-spectacular documents any
        # `many=True` response on a paginated viewset as a page envelope,
        # and this action returns a bare array.
        pagination_class=None,
    )
    def citations(self, request, pk=None):
        """The articles this verdict rests on, in their corpus's own order.

        `GET /api/v1/judgment/{id}/citations/`

        Reached through `self.get_object()`, so the judgment is tenant-scoped
        by the same DataScopeViewSetMixin path as every other action here;
        citations hang off it and inherit that scope rather than being queried
        (and separately scoped) on their own.
        """
        judgment = self.get_object()
        return Response(
            JudgmentCitationSerializer(
                judgment.citations.select_related("statute", "statute__source_actor"),
                many=True,
                context=self.get_serializer_context(),
            ).data
        )

    @extend_schema(responses=JudgmentCommentSerializer(many=True))
    @action(detail=True, methods=["get"], url_path="comments", pagination_class=None)
    def comments(self, request, pk=None):
        """评议, oldest first. `GET /api/v1/judgment/{id}/comments/` (tenant-scoped through `get_object`)."""
        judgment = self.get_object()
        # Bare array, so capped rather than paginated: the oldest COMMENTS_CAP.
        rows = judgment.comments.select_related("author")[:COMMENTS_CAP]
        return Response(JudgmentCommentSerializer(rows, many=True).data)

    @extend_schema(request=JudgmentCommentSerializer, responses={201: JudgmentCommentSerializer})
    @comments.mapping.post
    @idempotent
    def add_comment(self, request, pk=None):
        """Leave a comment. `POST /api/v1/judgment/{id}/comments/` `{"body": "..."}` (1..2000 chars)."""
        from apps.audit.models import AuditAction
        from apps.audit.signals import write_audit_row

        judgment = self.get_object()
        serializer = JudgmentCommentSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        comment = JudgmentComment.objects.create(
            judgment=judgment, author=request.user, tenant_id=judgment.tenant_id,
            body=serializer.validated_data["body"],
        )
        write_audit_row(
            tenant=judgment.tenant, user=request.user, action=AuditAction.CREATE,
            resource="judgment.comment", resource_id=str(judgment.id),
            description=f"评议:{judgment.case_number}"[:500],
            changes={"comment": str(comment.id), "length": len(comment.body)},
            ip_address=get_client_ip(request),
            user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
        )
        return Response(JudgmentCommentSerializer(comment).data, status=status.HTTP_201_CREATED)

    @extend_schema(
        request=JudgmentCitationWriteSerializer,
        responses={201: JudgmentCitationSerializer},
    )
    @citations.mapping.post
    def cite_statute(self, request, pk=None):
        """Record one article as a ground of this judgment.

        `POST /api/v1/judgment/{id}/citations/` `{"statute": "<uuid>", "note": ""}`

        409, not 400, on a refusal about the judgment's *state* ("already
        concluded") — that is the same distinction `destroy` draws for an
        archivable judgment: the request is well-formed and the caller is
        allowed, the record is simply past the point where it accepts this.
        A refusal about the statute itself stays a 400.
        """
        judgment = self.get_object()
        serializer = JudgmentCitationWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        claims.assert_may_edit(judgment, request, "cite")
        if judgment.is_open and judgment.claimed_by_id is None:
            # 没人办的案子不收引用(用户 2027-01-01):调拨把「有引用」读成「有人在办」。
            return problem(status.HTTP_409_CONFLICT, "not_claimed", "Claim this case before citing on it.")
        try:
            StatuteCitationService.assert_amendable(judgment)
        except CitationRefusedError as exc:
            return problem(status.HTTP_409_CONFLICT, None, str(exc))
        try:
            citation = StatuteCitationService.cite(
                judgment,
                serializer.validated_data["statute"],
                serializer.validated_data.get("note", ""),
            )
        except CitationRefusedError as exc:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(exc))
        return Response(
            JudgmentCitationSerializer(citation, context=self.get_serializer_context()).data,
            status=status.HTTP_201_CREATED,
        )

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "statute_id",
                OpenApiTypes.UUID,
                OpenApiParameter.PATH,
                description=(
                    "The Statute to withdraw as a ground. Not inferable: the "
                    "generator resolves path parameters against the viewset's "
                    "model, and `Judgment` has no `statute_id` — the citation "
                    "is a row in between. Defaults to `string` without this."
                ),
            )
        ]
    )
    @action(
        detail=True,
        methods=["delete"],
        url_path=r"citations/(?P<statute_id>[^/.]+)",
    )
    def uncite(self, request, pk=None, statute_id=None):
        """Withdraw a ground from a judgment that has not been concluded."""
        judgment = self.get_object()
        claims.assert_may_edit(judgment, request, "uncite")
        try:
            StatuteCitationService.assert_amendable(judgment)
        except CitationRefusedError as exc:
            return problem(status.HTTP_409_CONFLICT, None, str(exc))
        try:
            removed = StatuteCitationService.uncite(judgment, statute_id)
        except CitationRefusedError as exc:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(exc))
        if not removed:
            return problem(status.HTTP_404_NOT_FOUND, None, "This judgment does not cite that statute.")
        return Response(status=status.HTTP_204_NO_CONTENT)

    # ------------------------------------------------------------------
    # Evidence admission and the verdict draft
    # ------------------------------------------------------------------

    @extend_schema(
        request=EvidenceRulingWriteSerializer,
        responses={200: EvidenceRulingResultSerializer},
        parameters=[
            OpenApiParameter(
                "record_id",
                OpenApiTypes.UUID,
                OpenApiParameter.PATH,
                description="The ledger record (SoulRecord) being ruled on.",
            )
        ],
    )
    @action(detail=True, methods=["put"], url_path=r"evidence/(?P<record_id>[^/.]+)")
    def rule_evidence(self, request, pk=None, record_id=None):
        """Admit or not admit one ledger record as evidence in this case.

        `PUT /api/v1/judgment/{id}/evidence/{record_id}/`
        `{"admitted": false, "reason": "..."}` — a reason is required when not
        admitting. PUT because the ruling is a state, and repeating it is a
        no-op. 409 once the case is concluded; 400 for a record that is not
        evidence in this case (another soul's, another life's, another
        tenant's, or a non-scoring entry).
        """
        judgment = self.get_object()
        serializer = EvidenceRulingWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        claims.assert_may_edit(judgment, request, "evidence")
        # A custom action is not `perform_*`, so AuditUserViewSetMixin does
        # not set the author for it; without this the row's create_user is None.
        set_current_user(request.user)
        set_current_request(request)
        try:
            admission = EvidenceAdmissionService.rule(
                judgment, record_id,
                serializer.validated_data["admitted"], serializer.validated_data.get("reason", ""),
            )
        except JudgmentFrozenError as exc:
            return problem(status.HTTP_409_CONFLICT, "concluded", str(exc))
        except EvidenceRefusedError as exc:
            return problem(status.HTTP_400_BAD_REQUEST, None, str(exc))
        finally:
            clear_current_user()
        return Response(EvidenceRulingResultSerializer({
            "admission": admission,
            "admitted_balance": EvidenceAdmissionService.admitted_balance(judgment),
        }).data)

    @extend_schema(
        request=JudgmentDraftWriteSerializer,
        responses={200: JudgmentDraftSerializer, 400: OpenApiTypes.OBJECT, 409: JudgmentDraftConflictSerializer},
    )
    @action(detail=True, methods=["patch"], url_path="draft")
    def save_draft(self, request, pk=None):
        """Autosave the verdict text (`notes`), the chosen verdict, and the
        「戊 · 发落」 choice (`draft_destination_realm_id` / `draft_term_years` /
        `draft_eternal`; cleared when the case is concluded).

        `PATCH /api/v1/judgment/{id}/draft/` `{"version": 3, "notes": "...",
        "draft_verdict": "FAILED"}` — `version` is the `draft_version` the
        caller last saw. 200 returns the stored draft with the new version and
        `draft_saved_at`; a save that changes nothing is a 200 no-op, so a
        retry is safe. 409 `draft_conflict` when someone saved first (the
        body carries what they saved), 409 `concluded` once the verdict is in.
        """
        judgment = self.get_object()
        serializer = JudgmentDraftWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        claims.assert_may_edit(judgment, request, "draft")
        data = dict(serializer.validated_data)
        version = data.pop("version")
        realm_id = data.get("draft_destination_realm_id")
        # 草稿的界域也只能是结案时会收的那一类:本案租户、本文明、未软删。别的租户的界域与
        # 不存在的同一个回答(与 `resolve_placement` 的 realm_not_found 一样,不透露它存在)。
        if realm_id is not None and not Realm.objects.filter(
            pk=realm_id, tenant_id=judgment.tenant_id, civilization=judgment.soul.civilization,
        ).exists():
            raise ValidationError({"draft_destination_realm_id": ["No such realm in this judgment's tenant."]})
        set_current_user(request.user)
        set_current_request(request)
        try:
            saved = JudgmentDraftService.save(judgment, version, data)
        except JudgmentFrozenError as exc:
            return problem(status.HTTP_409_CONFLICT, "concluded", str(exc), current=None)
        except DraftConflictError as exc:
            return problem(status.HTTP_409_CONFLICT, "draft_conflict", str(exc),
                           current=JudgmentDraftSerializer(exc.judgment).data)
        finally:
            clear_current_user()
        return Response(JudgmentDraftSerializer(saved).data)

    @extend_schema(request=None, responses={201: JudgmentSerializer, 409: JudgmentClaimRefusalSerializer})
    @action(detail=True, methods=["post"], url_path="reopen-cancelled")
    def reopen_cancelled(self, request, pk=None):
        """Reopen a concluded original case whose approval flow a cancelled cross-realm judgment ended.

        Such a disposition is held at `approval_cancelled` with no way forward: the flow did not pass, so it does
        not execute, and nobody refused it, so it did not reopen. `judgment.assign` (the hall lead) withdraws the
        conclusion exactly as a refused flow does (`weighing.reweigh_after_rejection`) and a new case is opened;
        201 answers that case. 409 `not_cancelled` when the case's own flow did not end CANCELLED; 409
        `cannot_reopen` when the soul was already placed (then reopen or appeal as before).
        """
        from django.db import transaction

        from apps.workflow.models import ApprovalWorkflow, ApprovalWorkflowStatus

        judgment = self.get_object()
        with transaction.atomic():
            flow = ApprovalWorkflow._base_manager.select_for_update(of=("self",)).filter(judgment=judgment).first()
            if flow is None or not flow.decides_judgment or flow.status != ApprovalWorkflowStatus.CANCELLED:
                return problem(status.HTTP_409_CONFLICT, "not_cancelled",
                               "This case's approval flow was not cancelled.")
            try:
                retrial = weighing.reweigh_after_rejection(flow, because="CANCELLED")
            except WeighingRefusedError as exc:
                return problem(exc.status, exc.code, str(exc), **exc.extra)
            if retrial is None:
                return problem(status.HTTP_409_CONFLICT, "cannot_reopen",
                               "The soul has already been placed; reopen or appeal instead.")
            claims.tell_holder(retrial, judgment.concluded_by_id, request.user, "judgment_case_reopened_for_you")
        return Response(JudgmentSerializer(retrial, context=self.get_serializer_context()).data,
                        status=status.HTTP_201_CREATED)

    @extend_schema(request=ReasonSerializer, responses={201: JudgmentSerializer, 403: JudgmentClaimRefusalSerializer,
                                                        409: JudgmentClaimRefusalSerializer})
    @action(detail=True, methods=["post"], url_path="withdraw-conclusion")
    def withdraw_conclusion(self, request, pk=None):
        """The officer who sealed an original case takes the seal back before any approver acted (2026-11-14).

        `weighing.withdraw_conclusion`: the approval flow ends CANCELLED, the disposition and plan are voided, the soul
        is back in JUDGING and a new case is opened, claimed by the caller; 201 answers that case. `reason` is required
        (400 `reason_required`) and kept in the event. An early death marked in error is the hall lead's to take back
        (`judgment.assign`), until the soul is sent on. The window and the
        refusals are `weighing.withdrawal_refusal`'s: 403 `not_your_seal`; 409 `not_withdrawable`, `no_pending_flow`,
        `cross_judgment_merged`, `approval_started`, `cannot_withdraw`. The case is reached through `get_object()`, so
        another hall's case is a 404 like any other.
        """
        judgment = self.get_object()
        reason = read_reason(request).strip()
        if not reason:
            return problem(status.HTTP_400_BAD_REQUEST, "reason_required", "Say why the seal is taken back.")
        retrial = weighing.withdraw_conclusion(judgment, request.user, reason)
        return Response(JudgmentSerializer(retrial, context=self.get_serializer_context()).data,
                        status=status.HTTP_201_CREATED)

    @extend_schema(
        request=JudgmentConcludeSerializer,
        responses={200: JudgmentSerializer, 409: JudgmentClaimRefusalSerializer},
    )
    @action(detail=True, methods=["post"])
    @idempotent
    def conclude(self, request, pk=None):
        """
        Conclude a judgment with a verdict.
        Calls Judgment.conclude() which creates disposition and transitions soul to DISPOSED.
        Optionally creates an ApprovalWorkflow if create_workflow=true.

        `statute_ids` files the grounds with the verdict, in one transaction —
        an unciteable article aborts the whole conclusion rather than leaving a
        concluded judgment whose stated basis never landed.

        `destination_realm_id` / `term_years` / `eternal` (审判台「戊 · 发落」)
        are optional; none given = the automatic routing, unchanged. Refusals
        carry a `code`: realm_not_found, realm_not_allowed (with
        `blocked_reason` when the soul's record lacks the gate's fact), term_conflict,
        term_not_applicable, eternal_not_allowed, destination_not_applicable,
        long_term_reason_required (over ten times the realm's default without `term_reason`). There is
        no undo window: the conclusion is written when this call returns.

        `fail_reasons` / `fail_reason_note` (v4 D6): a FAILED original case needs
        a reason from its hall's set (`apps/judgment/fail_reasons.py`); Egypt's
        are listed by the scale and cannot be chosen. Greek PASSED / FAILED need
        `greek_account` (GORGIAS / REPUBLIC, D8) and a Greek FAILED needs
        `greek_curability` (CURABLE / INCURABLE, D7); INCURABLE is Tartarus for
        ever, and a different door, a term or `eternal: false` is refused
        (`incurable_is_eternal_in_tartarus`). All refusals 400 with a `code`.

        `notes` (判词) may not be blank: 400 `note_required`, after every other refusal.

        A weighed (Egyptian) case is sealed only once its 42 denials have all been heard: 409 `denials_unheard`.
        Hearing a case again is limited: 409 `wavering_used` (Egypt, once), 403 `retry_needs_lead` (elsewhere, the
        third time on, until the hall lead agreed to it -- `request-rehearing` -- or holds the seal). The new case is claimed for the officer who had this one.
        """
        judgment = self.get_object()
        if judgment.is_final:
            # 409 `already_concluded`, the same answer the in-lock recheck gives a racing second conclusion
            # (`services.py`); it was a code-less 400, so a client could not tell "already sealed" from "bad body".
            return problem(status.HTTP_409_CONFLICT, ProblemCode.ALREADY_CONCLUDED,
                           "This judgment has already been concluded.")

        serializer = JudgmentConcludeSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        verdict = serializer.validated_data["verdict"]
        notes = serializer.validated_data.get("notes", "")
        create_workflow = serializer.validated_data.get("create_workflow")
        statute_ids = serializer.validated_data.get("statute_ids") or []
        plan_changes = serializer.validated_data.get("plan_changes") or None

        # The fail-reason, claim, weighing, destination, plan-change, cross-judgment and node-pick refusals are
        # `Refusal`s raised inside the conclusion's transaction: nothing is written, and the exception handler
        # answers each with its own status, code and facts (`apps/core/problems.py`).
        try:
            judgment.conclude(
                verdict, notes, create_workflow=create_workflow, statute_ids=statute_ids,
                plan_changes=plan_changes,
                destination_realm_id=serializer.validated_data.get("destination_realm_id"),
                term_years=serializer.validated_data.get("term_years"),
                eternal=serializer.validated_data.get("eternal"),
                term_reason=serializer.validated_data.get("term_reason", ""),
                by=request.user,
                skip_node_orders=serializer.validated_data.get("skip_node_orders") or (),
                fail_reasons=serializer.validated_data.get("fail_reasons") or (),
                fail_reason_note=serializer.validated_data.get("fail_reason_note", ""),
                greek_account=serializer.validated_data.get("greek_account", ""),
                greek_curability=serializer.validated_data.get("greek_curability", ""),
                require_fail_reason=True,  # 只有结案接口要求理由(v4 D6);进程内的服务调用不要求
                require_notes=True,  # 判词必填(2026-12-31),同上
                require_all_heard=True,  # 42 条否定告白听完才落印(2027-01-01),同上
            )
        except CitationRefusedError as exc:
            if exc.code:  # `statute_retired` (F-JUDG-13): 409 with the retired articles named
                return problem(exc.status, exc.code, str(exc), **exc.extra)
            return problem(status.HTTP_400_BAD_REQUEST, None, str(exc))
        except JudgmentNotConcludableError as exc:
            # The soul cannot make the move a conclusion requires — it is not
            # under judgment. This used to be **silent**: `transition_to`'s
            # answer was dropped, so the endpoint answered 200 with a judgment
            # marked final, a disposition created, and a soul still ALIVE.
            # 400, not 500: the caller asked for something the case's state
            # does not allow, and the message says which state it is in.
            return problem(status.HTTP_400_BAD_REQUEST, None, str(exc))
        judgment.refresh_from_db()
        return Response(
            JudgmentSerializer(judgment, context=self.get_serializer_context()).data
        )


class StatuteSearchFilter(ShardSearchFilter):
    """`?search=` over the articles in either Chinese script (apps/judgment/script_variants.py): the 功過格 is kept in
    traditional characters, the rest in simplified, and a reader types one of them."""

    def get_search_terms(self, request):
        return [script_variants.pattern(term) for term in super().get_search_terms(request)]

    def construct_search(self, field_name, queryset):
        return f"{field_name}__iregex"


class StatuteViewSet(CodenameViewSetMixin, TenantQuerySetMixin, DataScopeViewSetMixin,
                     viewsets.ReadOnlyModelViewSet):
    """The articles a verdict can be founded on — read-only reference data.

    Read-only on purpose. These rows are seeded from documents whose provenance
    is recorded on every row (`source`, `source_notes`); an API that let an
    operator type a new "冥律 article" would produce exactly the fabricated
    statutes this feature was specified not to have. Corrections go through
    `manage.py seed_mythology --update`, next to the text they came from.

    `permission_codename = "judgment"` rather than a new `statute.*` family:
    reading the rulebook is part of reading a case, the codename is already
    defined and granted, and inventing `statute.read` would seed an orphan no
    role holds (apps/perm/test_codename_coverage.py catches exactly that).

    Whoever keeps the ledger (`ledger.manage`) reads the articles too: a deed is filed under one, and a guardian who
    cannot open the book cannot name it (walk 2026-12-31, 中23). The articles only: how often cases cite them is 0.
    """
    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "judgment"
    queryset = Statute.objects.select_related("source_actor", "tenant").all()
    serializer_class = StatuteSerializer
    filterset_fields = ["civilization", "corpus", "polarity", "code"]
    filter_backends = [DjangoFilterBackend, StatuteSearchFilter, ShardOrderingFilter]
    search_fields = ["code", "title_zh", "title_en", "text_zh", "text_en"]
    ordering_fields = ["ordinal", "code", "citation_count"]

    def _reads_cases(self) -> bool:
        return check_permission(self.request.user, "judgment.read")

    def get_required_permissions(self):
        """Either codename is enough; the list a permission class checks is cumulative, so this names the one held."""
        if getattr(self, "request", None) is not None and not self._reads_cases():
            return ["ledger.manage"]
        return ["judgment.read"]

    def get_queryset(self):
        """Scoped articles, each carrying how many times *this tenant* cited it.

        The corpus browser ranks articles by how often they have actually been
        relied on, which is the one number that separates a rulebook from a
        list. It has to be an annotation: `JudgmentCitation` is a through-model
        with its own rows, so there is nothing on `Statute` to read it from.

        `super()` is `TenantQuerySetMixin`, so the article rows are scoped
        through `apps/core/tenant.py` — `tests/test_tenant_scoping_contract.py`
        walks every routed viewset and fails a tenant-bearing model whose
        `get_queryset` does not. The annotation needs its own filter for a
        reason that scoping the queryset does not cover: a reverse aggregate is
        resolved against the relation, not through the related model's manager,
        so a bare `Count("citations")` would report every tenant's citations on
        a correctly-scoped row.

        The filter is **the caller's judgment list**, not only its tenant
        (`visible_judgments`): the corpus rail shows 「被引用 N 件」 next to the
        list `GET /judgment/?statute=<id>` returns, and a row-level DataScope
        that hides some of this tenant's judgments must shrink the number too.
        A tenant-only filter counted judgments the list would never show. It
        subsumes the tenant filter this used to carry (`tenant_aggregate_filter`):
        a judgment outside the caller's tenant is not in the list either.
        Counted as distinct judgments, which is what the list returns.

        `distinct=True` because `filterset_fields`/`search_fields` can add a
        join before the aggregate runs, and a multiplied join silently inflates
        a COUNT rather than failing.

        `order_by` restates `Statute.Meta.ordering` because **`annotate()` with
        an aggregate discards it**. Django drops the model default rather than
        let it join the GROUP BY, so the annotated queryset comes back with
        `.ordered == False` and no ORDER BY in the SQL — measured, not assumed.
        Un-ordered pagination is not a cosmetic warning: page 2 of the corpus
        is computed from a fresh LIMIT/OFFSET over a set the database may order
        differently each time, so articles repeat on one page and vanish from
        another. With 172 rows and a browser that pages through them, that is
        the whole feature. Keep this list identical to `Meta.ordering`;
        `tests/test_judgment_statutes.py::TestCitationCount` pins the pair.
        """
        cited = Count(
            "citations__judgment",
            filter=Q(citations__is_deleted=False, citations__judgment__in=visible_judgments(self.request)),
            distinct=True,
        ) if self._reads_cases() else Value(0, output_field=IntegerField())
        return (
            super()
            .get_queryset()
            .annotate(citation_count=cited)
            .order_by(*Statute._meta.ordering)
        )


class VerdictPrintDataView(APIView):
    """前端打印页取数据(`GET /api/v1/judgment/verdict-print/<key>/`,apps/judgment/verdict_pdf.py 第 3 步)。

    不认登录:请求来自前端的服务端(Gotenberg 打开打印页时),手里只有那把一次性键 —— 256 位随机、
    `VERDICT_PDF_TOKEN_TTL_SECONDS` 过期、PDF 出完即删。数据是 `verdict_document_pdf` 在下载人自己的请求里
    按详情的权限序列化好的,这里只从缓存读,不查库。nginx 不对外转发这条路径(nginx.conf)。
    """

    authentication_classes = []
    permission_classes = [AllowAny]
    throttle_classes = []

    @extend_schema(exclude=True)
    def get(self, request, key):
        data = verdict_pdf.print_data(key)
        if data is None:
            return problem(status.HTTP_404_NOT_FOUND, "unknown_print_key", "Unknown or expired key.")
        return Response(data)
