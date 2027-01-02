"""功过总账 —— 跨灵魂的月度流水与「四柱」。

    旧管 + 新收 − 开除 = 实在

**数的是登记原值(`SoulRecord.weight`),不是 `Soul.karmic_balance`。** 后者按文明
衰减、按世(`cycle`)分段、带转生承前,是「一户此刻的余额」;总账问的是「这个月
簿子上记了什么」,两者只在「无衰减、无转生」时相等。混用它们会得到一张四柱不平
的账:期初取余额(衰减后)、本期取原值,差额无处可去。所以四柱全用原值,并在
页面上写明。

只有 MERIT / DEMERIT 两类记入;JUDGMENT / DISPOSITION 是证据行,没有收支方向。还没确认、或没被确认的回向
不记入(`COUNTED_Q`)—— 它没有计分。

月份边界按调用者所在殿的时区切(`caller_hall_tz`,用户 2027-01-01;没有殿的按 UTC)。每行带一个同样切法的 `day`,前端
按它分组 —— 前端若按浏览器时区自己切日,午夜附近的一条会落进与月份边界不一致的
那一天,日小计之和就不再等于本期。
"""
from __future__ import annotations

import datetime as dt
import re
import uuid

from django.db.models import Count, Q, Sum
from django.db.models.functions import Coalesce

from apps.core.dates import caller_hall_tz
from apps.core.problems import Refusal
from apps.core.shard_reads import soul_ids
from apps.core.tenant import scope_to_tenant
from apps.souls.record_models import COUNTED_Q, RecordCategory, RecordType, SoulRecord

MONTH_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")
PAGE_SIZE = 20
#: 整月不分页(`all=1`)一次最多给这么多行。超了就 400 `MONTH_TOO_LARGE`,不截断 ——
#: 截断的整月会让「结余」列从一个不是期末的数倒推,账看起来平而实际缺行。
#: ponytail: 固定上限;真有月份超过它时,前端要换虚拟滚动 + 游标分页,而不是调大这个数。
WHOLE_MONTH_MAX = 5000


class JournalParamError(Refusal, ValueError):
    """A query parameter the journal cannot read: 400 naming it. `all` is the whole month asked for and too large."""

    def __init__(self, field: str, message: str):
        super().__init__(message, "month_too_large" if field == "all" else "invalid_parameter", field=field)


def cited_article(record) -> str:
    """The article a record cites, as text: its snapshot's code (what the form writes since the corpus came), else the
    old free-text column. Reading only the old one left every cited record blank here and in the CSV."""
    return (record.statute_snapshot or {}).get("code") or record.statute_clause


def month_bounds(month: str, tz) -> tuple[dt.datetime, dt.datetime]:
    """[start, end) of `YYYY-MM` in `tz`."""
    m = MONTH_RE.match(month)
    if not m:
        raise JournalParamError("month", "month must be YYYY-MM")
    year, mon = int(m.group(1)), int(m.group(2))
    start = dt.datetime(year, mon, 1, tzinfo=tz)
    end = dt.datetime(year + (mon == 12), mon % 12 + 1, 1, tzinfo=tz)
    return start, end


def _signed_sums(qs) -> tuple[int, int]:
    agg = qs.aggregate(
        merit=Coalesce(Sum("weight", filter=Q(record_type=RecordType.MERIT)), 0),
        demerit=Coalesce(Sum("weight", filter=Q(record_type=RecordType.DEMERIT)), 0),
    )
    return agg["merit"], agg["demerit"]


def soul_q(search: str) -> Q:
    """「灵魂姓名或 ID」:姓名包含,或整条 UUID 精确等于灵魂 id。不是 UUID 的词只按姓名。"""
    q = Q(soul_id__in=soul_ids(name__icontains=search))  # by id, not a join (PREP-stage5 M3)
    try:
        q |= Q(soul_id=uuid.UUID(search))
    except ValueError:
        pass
    return q


def journal_records(request, *, month: str, civilization: str = "", category: str = "", search: str = ""):
    """(本期之前, 本期) 两个查询集 —— 四柱、类目、流水与导出**都**从这里取,
    所以任何一个筛选(含搜索)同时收窄每一柱,账始终是平的。"""
    if category and category not in RecordCategory.values:
        raise JournalParamError("category", "unknown category")
    start, end = month_bounds(month, caller_hall_tz(request))

    qs = scope_to_tenant(
        SoulRecord.objects.filter(COUNTED_Q, record_type__in=(RecordType.MERIT, RecordType.DEMERIT))
        .exclude(soul_id__in=soul_ids(is_deleted=True)),  # by id, not a join (PREP-stage5 M3)
        request,
    )
    if civilization:
        qs = qs.filter(civilization=civilization)
    if category:
        qs = qs.filter(category=category)
    search = search.strip()
    if search:
        # 按姓名 / 编号搜索时合计也只算范围内的灵魂(B3b):否则四柱能拿来探范围外某个灵魂的功过。
        qs = rows_in_data_scope(request, qs.filter(soul_q(search)))
    return qs.filter(recorded_at__lt=start), qs.filter(recorded_at__gte=start, recorded_at__lt=end)


def rows_in_data_scope(request, qs):
    """明细行只给数据范围里的灵魂(rbac-scope 第 10 条,与 `ledger/views.py::_scoped_souls` 同一口径);
    合计(四柱、类目、计数)仍是本殿全部 —— 数据范围的大改在后续批次,这里只收住逐行回显的灵魂名与记录。"""
    from apps.perm.filters import DataScopeFilter
    from apps.souls.models import Soul

    souls = Soul.all_objects.all()
    scoped = DataScopeFilter.filter_queryset(request, souls, Soul)
    if scoped is souls:
        return qs  # ADMIN 或没有规则:原样返回同一个查询集,不必加子查询
    return qs.filter(soul_id__in=scoped.values("pk"))


def build_journal(
    request,
    *,
    month: str,
    page: int,
    civilization: str = "",
    category: str = "",
    search: str = "",
    whole_month: bool = False,
) -> dict:
    """`whole_month`:本月全部行一次给出(`page` 被忽略、恒为 1,`page_size == count`);
    超过 `WHOLE_MONTH_MAX` 行时抛 `JournalParamError("all", …)`,不截断。"""
    if whole_month:
        page = 1
    if page < 1:
        raise JournalParamError("page", "page must be >= 1")
    before, period = journal_records(
        request, month=month, civilization=civilization, category=category, search=search
    )

    before_merit, before_demerit = _signed_sums(before)
    received, disbursed = _signed_sums(period)
    opening = before_merit - before_demerit

    counts = period.aggregate(records=Count("id"), souls=Count("soul", distinct=True))

    categories = [
        {"category": row["category"], "merit": row["merit"], "demerit": row["demerit"]}
        for row in period.values("category")
        .annotate(
            merit=Coalesce(Sum("weight", filter=Q(record_type=RecordType.MERIT)), 0),
            demerit=Coalesce(Sum("weight", filter=Q(record_type=RecordType.DEMERIT)), 0),
        )
        .order_by("category")
    ]

    tz = caller_hall_tz(request)
    rows_qs = rows_in_data_scope(request, period)
    total = counts["records"] if rows_qs is period else rows_qs.count()
    if whole_month and total > WHOLE_MONTH_MAX:
        raise JournalParamError(
            "all", f"{total} rows in {month} exceed the whole-month limit of {WHOLE_MONTH_MAX}; narrow the filters"
        )
    page_size = max(total, 1) if whole_month else PAGE_SIZE
    offset = (page - 1) * page_size
    rows = (
        rows_qs.select_related("soul__tenant")
        .order_by("-recorded_at", "-id")[offset: offset + page_size]
    )
    results = [
        {
            "id": r.id,
            "soul_id": r.soul_id,
            "soul_name": r.soul.name,
            "civilization": r.soul.civilization,
            "record_type": r.record_type,
            "category": r.category,
            "description": r.description,
            "weight": r.weight,
            "statute_clause": cited_article(r),
            "recorded_at": r.recorded_at,
            "day": r.recorded_at.astimezone(tz).date(),
        }
        for r in rows
    ]

    return {
        "month": month,
        "opening": opening,
        "received": received,
        "disbursed": disbursed,
        "closing": opening + received - disbursed,
        "soul_count": counts["souls"],
        "record_count": counts["records"],
        # 明细只列数据范围里的灵魂、合计仍是全殿时为 true,页面据此注明「合计为全殿」(用户 2026-10-29)。
        "totals_whole_hall": rows_qs is not period,
        "categories": categories,
        "page": page,
        "page_size": page_size,
        "count": total,
        "results": results,
    }
