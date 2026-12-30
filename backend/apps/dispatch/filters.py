"""
Dispatch FilterSet — filtering, search, and ordering for Dispatch API.
"""
import django_filters as filters

from apps.core.shard_reads import crossing_q
from apps.core.shard_search import SearchFieldsMixin
from apps.core.tenant import request_tenant
from apps.dispatch.models import CrossTenantJudgment, DispatchRecord, DispatchStatus, JudgmentStatus


class DispatchFilter(SearchFieldsMixin, filters.FilterSet):
    """
    FilterSet for DispatchRecord API endpoints.
    Supports search, exact match, and date filtering.
    """
    # Search across multiple fields
    search = filters.CharFilter(method="filter_search")

    # Exact match filters
    status = filters.ChoiceFilter(choices=DispatchStatus.choices)
    source_tenant = filters.NumberFilter()
    target_tenant = filters.NumberFilter()
    soul_name = filters.CharFilter(method="filter_soul_name")

    # 调度页的两张表(2026-12-28):false = 还没走完的(草稿、待审批、
    # 已批准还没执行的:目标殿还要接收),true = 其余。互不重叠,所以同一条不在两张表里各出现一次。
    settled = filters.BooleanFilter(method="filter_settled")

    # Date range filters
    proposed_after = filters.DateTimeFilter(field_name="proposed_at", lookup_expr="gte")
    proposed_before = filters.DateTimeFilter(field_name="proposed_at", lookup_expr="lte")

    class Meta:
        model = DispatchRecord
        fields = ["status", "source_tenant", "target_tenant"]

    search_fields = ["soul__name", "reason"]
    ordering_fields = ["proposed_at", "status"]

    def filter_settled(self, queryset, name, value):
        unsettled = [DispatchStatus.DRAFT, DispatchStatus.PROPOSED, DispatchStatus.APPROVED]
        return queryset.exclude(status__in=unsettled) if value else queryset.filter(status__in=unsettled)

    def filter_soul_name(self, queryset, name, value):
        """`soul__name` through the crossing key DispatchRecord.soul, read by ids (`crossing_q`)."""
        return queryset.filter(crossing_q(queryset.model, "soul__name__icontains", value)) if value else queryset


class CrossTenantJudgmentFilter(filters.FilterSet):
    """跨域审判列表(审计 2026-10-17 第 11 条):状态、「我方发起 / 我方参与」、标题搜索。

    `side` 只在 `get_queryset` 已经限定的行里再分:发起方是本殿,或本殿坐在参与方里而不是发起方。
    没有租户的调用方(免租户的 ADMIN)没有「我方」,`side` 不起作用。
    """

    status = filters.ChoiceFilter(choices=JudgmentStatus.choices)
    side = filters.ChoiceFilter(choices=[("initiated", "initiated"), ("participating", "participating")],
                                method="filter_side")
    search = filters.CharFilter(field_name="title", lookup_expr="icontains")

    class Meta:
        model = CrossTenantJudgment
        fields = ["status"]

    def filter_side(self, queryset, name, value):
        tenant = request_tenant(self.request)
        if tenant is None:
            return queryset
        if value == "initiated":
            return queryset.filter(initiating_tenant=tenant)
        # `.distinct()`:连了 participants,同一殿坐两个席位时一行会回来两次(同 get_queryset 的理由)。
        # The seats read by ids: a seat is a row of its own hall, the bench one of the initiating hall's (`crossing_q`).
        return queryset.filter(crossing_q(queryset.model, "participants__participant_tenant", tenant)).exclude(
            initiating_tenant=tenant).distinct()
