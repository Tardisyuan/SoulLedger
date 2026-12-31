"""
REST views for Events app (audit log).
"""
import django_filters as filters
from django.contrib.auth import get_user_model
from django.db.models import Q
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema, extend_schema_view
from rest_framework import serializers, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.core.dates import caller_hall_tz, date_range_q
from apps.core.pagination import CappedCountPagination
from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.tenant import reaches_hall, request_tenant
from apps.core.viewsets import CodenameViewSetMixin, DataScopeViewSetMixin
from apps.events.models import SoulEvent
from apps.events.serializers import SoulEventSerializer, actor_username

#: 系统事件:`EventService.log*` 不给 actor 时写 "system";老数据里也有空串。
SYSTEM_ACTOR = Q(actor="") | Q(actor="system")
# ponytail: 操作人下拉最多 200 个名字;某殿真有更多操作人时改成带搜索的接口。
ACTORS_LIMIT = 200

_RANGE_PARAMS = [
    OpenApiParameter("start_date", OpenApiTypes.DATE, description="YYYY-MM-DD, inclusive, on create_time"),
    OpenApiParameter("end_date", OpenApiTypes.DATE, description="YYYY-MM-DD, inclusive, on create_time"),
    OpenApiParameter("exclude_system", OpenApiTypes.BOOL, description="1 hides events whose actor is empty or 'system'"),
]


class SoulEventFilter(filters.FilterSet):
    """`actor` takes a username and finds both spellings a row may carry: bare, and `User.__str__` with whatever
    role the account had then (「alice」 / 「alice (JUDGE)」). Either spelling is accepted as the value."""

    actor = filters.CharFilter(method="by_actor")

    class Meta:
        model = SoulEvent
        fields = ["soul", "event_type", "actor"]

    def by_actor(self, queryset, name, value):
        username = actor_username(value)
        return queryset.filter(Q(actor=username) | Q(actor__startswith=f"{username} ("))


@extend_schema_view(list=extend_schema(parameters=_RANGE_PARAMS))
class SoulEventViewSet(CodenameViewSetMixin, DataScopeViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """A soul's own timeline. NOT the administrative audit log.

    The docstring here used to read "Read-only audit log", and that one line has
    now caused the same question to be raised twice: why can a VIEWER read this
    when `AuditLog` requires `audit.read` (then ADMIN and MODERATOR; ADMIN alone by default since 2026-11-07)?

    Because they are different things. `AuditLog` records who changed what, for
    review. `SoulEvent` records what happened to a soul, and it is what
    `SoulLifecycleTimeline` draws on the soul detail page — through
    `packages/core/src/api/events.ts` → `frontend/src/components/souls/
    SoulLifecycleTimeline.tsx`. VIEWER holds `soul.read`
    (`apps/perm/models.py:388-394`), so VIEWER can open that page; gating this
    endpoint behind a codename VIEWER does not hold would leave the page
    rendering with an empty timeline and no explanation.

    The payload is soul-domain facts (`{"soul_id": …, …}`,
    `apps/events/event_bus.py:209`) — the same facts the page already shows —
    not credentials or cross-tenant data. Tenant scoping still applies through
    `DataScopeViewSetMixin`.
    """
    permission_classes = [TenantPermission, CodenamePermission]
    # `soul.read`, every action (audit 2026-11-11 P-03). Until then this viewset declared no codename,
    # on the 2026-09-07 reasoning that every role able to log in holds `soul.read`, so a codename could only
    # add a way to get it wrong. That stopped being true on 2026-11-07: perm/0036 took `soul.read` from
    # MODERATOR (朋友圈审核员), and a custom role may lack it too — and such a role could list and search
    # every soul's timeline in its hall. The timeline is soul data; it takes the codename the soul page takes.
    # ADMIN / JUDGE / GUARDIAN / VIEWER hold `soul.read` by default (`ROLE_PERMISSIONS`), so the page they
    # open is unchanged. The soul app does not read this endpoint.
    pagination_class = CappedCountPagination
    permission_codename = "soul"
    extra_permissions = {"actors": ["soul.read"]}
    queryset = SoulEvent.objects.select_related("soul", "tenant").all()
    serializer_class = SoulEventSerializer
    # 暂居只读例外(apps/core/tenant.py):原属租户看得到暂居地的时间线,
    # 包括回归被拦下的 DISPATCH_RETURN_BLOCKED。
    residence_read_actions = ("list", "retrieve", "actors")
    filterset_class = SoulEventFilter
    # 「灵魂事件」页(/events)的灵魂搜索:姓名、出生名包含,灵魂编号整串相等。
    # 编号只认整串 —— 它是灵魂端的登录名,`SoulSerializer` 不给它,这里不该能按片段试出来。
    search_fields = ["soul__name", "soul__birth_name", "=soul__soul_code"]
    # `create_time`, not `created_at` — `SoulEvent` has no `created_at`.
    # DRF's OrderingFilter silently drops an unknown field, so
    # `?ordering=created_at` answered 200 and sorted by nothing: **a knob that
    # returns success and does nothing**. `occurred_at` used to be listed here
    # too, but `SoulEvent` has no such column either: the whitelist let it
    # through to `order_by`, which raised (2026-10-17). Only real columns.
    ordering_fields = ["create_time", "event_type"]

    def paginate_queryset(self, queryset):
        page = super().paginate_queryset(queryset)
        if page is not None:
            # One query for the whole page's actors (no N+1); read-only display data.
            names = {actor_username(e.actor) for e in page if e.actor}
            rows = get_user_model().objects.filter(username__in=names).values_list("username", "display_name", "role")
            self._actor_users = {u: (d, r) for u, d, r in rows}
        return page

    def get_serializer_context(self):
        ctx = super().get_serializer_context()
        ctx["actor_users"] = getattr(self, "_actor_users", {})
        return ctx

    def get_queryset(self):
        qs = super().get_queryset()
        params = self.request.query_params
        # 与审计日志同一个解析:坏日期是 400,不是 500;两端都含;按调用者殿的时区切日;半开区间,走得上索引。
        qs = qs.filter(date_range_q(params, "create_time", caller_hall_tz(self.request)))
        # 「含系统事件」不勾时页面带 exclude_system=1。系统 = actor 为空或 "system"
        # (`EventService.log*` 的默认 actor),与前端 `isSystemActor` 同一个定义。
        if params.get("exclude_system") in ("1", "true"):
            qs = qs.exclude(SYSTEM_ACTOR)
        return qs

    @extend_schema(
        parameters=_RANGE_PARAMS,
        responses={200: serializers.ListSerializer(child=serializers.CharField())},
    )
    @action(detail=False, methods=["get"])
    def actors(self, request):
        """「全部操作人」下拉的选项:时间线上出现过的非系统操作人的用户名,一人一项,按名字排。
        别的殿的账号(暂居、调拨时在本殿灵魂的时间线上留过名)不列出;事件本身照常显示。"""
        spelled = (
            self.get_queryset().exclude(SYSTEM_ACTOR)
            .order_by("actor").values_list("actor", flat=True).distinct()[:ACTORS_LIMIT]
        )
        names = {actor_username(a) for a in spelled}
        own = getattr(request_tenant(request), "pk", None)
        halls = dict(get_user_model().objects.filter(username__in=names, tenant__isnull=False)
                     .values_list("username", "tenant_id"))
        reached = {pk: pk == own or reaches_hall(request.user, pk) for pk in set(halls.values())}
        return Response(sorted(n for n in names if n not in halls or reached[halls[n]]))
