"""Doc-only serializers for the ledger endpoints.

The six views in apps/ledger/views.py are `APIView`s that return dicts built
by `LedgerService` and `apps.ledger.readings`. Nothing here is instantiated at
runtime — see apps/core/schema.py for what that means and what it costs.

Every shape below was read off the function that builds it:
`LedgerService.get_ledger_summary`, `.recalculate_soul_ledger`,
`.get_effective_ledger`, `.get_reincarnation_inheritance`,
`readings.get_civilization_reading`, `fungibility.offset_within_classes`, and
`LedgerOverviewStatsView.get` itself.
"""
from drf_spectacular.utils import PolymorphicProxySerializer, extend_schema_field
from rest_framework import serializers

from apps.core.problems import ProblemSerializer
from apps.realms.models import RealmType
from apps.souls.record_models import RecordType


class LedgerErrorSerializer(ProblemSerializer):
    """The ledger's refusals: a plain problem (`not_found`, `invalid_range` …); the schema folds it into `Problem`."""


# ── The reading: one shape per cosmology ─────────────────────────────────


class FungibilityClassTotalSerializer(serializers.Serializer):
    """One offsetting pool. `_tidy` keeps whole numbers whole and 半功 at 0.5,
    so every member here is a number that may or may not be an integer."""

    merit = serializers.FloatField()
    demerit = serializers.FloatField()
    offset = serializers.FloatField()
    unoffset_demerit = serializers.FloatField()
    unusable_merit = serializers.FloatField()


class NonFungibleSerializer(serializers.Serializer):
    """`offset_within_classes` — 功過有不可折者, netted per class.

    `by_class` is keyed by fungibility class name, not a list: the classes are
    derived from record categories and the caller looks one up rather than
    scanning.

    `granularity_applied` False does not mean the rule was tested and did not
    bite — `granularity_unavailable` is the sentence saying why, and it is
    always present for exactly that reason.
    """

    by_class = serializers.DictField(child=FungibilityClassTotalSerializer())
    unoffset_demerit = serializers.FloatField()
    unusable_merit = serializers.FloatField()
    rule_zh = serializers.CharField()
    rule_source = serializers.CharField()
    attested_classes = serializers.ListField(child=serializers.CharField())
    granularity_rule_zh = serializers.CharField()
    granularity_applied = serializers.BooleanField()
    granularity_unavailable = serializers.CharField()
    granularity_missing_inputs = serializers.ListField(child=serializers.CharField())


# `allow_null` on a score in the serializers below: the view nulls it after serialization for a reader the
# scores are withheld from (`apps/souls/serializers.py::ledger_body_for` — VIEWER, P-02, or a FieldPermission
# rule, which can also null `soul_id` / `soul_name`; the journal's `views._hide_journal_scores`).
class BalanceReadingSerializer(serializers.Serializer):
    """kind=BALANCE — the Chinese 功過格 account."""

    kind = serializers.CharField()
    civilization = serializers.CharField()
    balance = serializers.IntegerField(allow_null=True)
    merit = serializers.IntegerField(allow_null=True)
    demerit = serializers.IntegerField(allow_null=True)
    # Absent, not null, when `_chinese_reading` was given no class totals —
    # the key is only assigned inside `if class_totals is not None`. The live
    # path (`get_ledger_summary`) always passes them.
    non_fungible = NonFungibleSerializer(required=False, allow_null=True)


class ThresholdReadingSerializer(serializers.Serializer):
    """kind=THRESHOLD — the Egyptian weighing. `heart_weight` is demerit
    lightened by merit, floored at 0 (docs/02 §3.2)."""

    kind = serializers.CharField()
    civilization = serializers.CharField()
    heart_weight = serializers.IntegerField(allow_null=True)
    counterweight = serializers.IntegerField()
    heavier_than_feather = serializers.BooleanField()


class GuiltAndPenaltyReadingSerializer(serializers.Serializer):
    """kind=GUILT_AND_PENALTY — the European culpa/poena pair.

    `poena` is null in every response this code can currently produce:
    `_european_reading` assigns `None` unconditionally, because the three
    facts it presupposes are not recorded anywhere. `poena_missing` names
    them, and is non-empty for exactly as long as `poena` is null.
    """

    kind = serializers.CharField()
    civilization = serializers.CharField()
    culpa = serializers.IntegerField(allow_null=True)
    culpa_record_count = serializers.IntegerField()
    poena = serializers.IntegerField(allow_null=True)
    poena_missing = serializers.ListField(child=serializers.CharField())


class SentenceReadingSerializer(serializers.Serializer):
    """kind=SENTENCE — Republic X's two roads.

    `wrongs` and `benefactions` are deed counts, and nothing in this payload
    relates them to `repayment_multiple`: tenfold is owed per deed, not a
    total. `elapsed_years` is whole years (`sentence_elapsed_years -> int |
    None`), null when no term start is recorded, and `elapsed_missing` is
    non-empty for exactly that long.
    """

    kind = serializers.CharField()
    civilization = serializers.CharField()
    wrongs = serializers.IntegerField()
    benefactions = serializers.IntegerField()
    repayment_multiple = serializers.IntegerField()
    circuit_years = serializers.IntegerField()
    elapsed_years = serializers.IntegerField(allow_null=True)
    elapsed_missing = serializers.ListField(child=serializers.CharField())


class UnavailableReadingSerializer(serializers.Serializer):
    """kind=UNAVAILABLE — the tenant's civilization is not mapped, so this
    ledger gets no reading rather than a guessed one. `reason_code` is a
    state (TENANT_NOT_MAPPED); the remedy is the client's copy."""

    kind = serializers.CharField()
    civilization = serializers.CharField()
    reason_code = serializers.CharField()


@extend_schema_field(
    PolymorphicProxySerializer(
        component_name="LedgerReading",
        # The MAPPING form (a dict), not the list form, and the difference is
        # not cosmetic. Given a list, drf-spectacular derives each mapping key
        # by calling `to_representation(None)` on the sub-serializer's `kind`
        # field — which for a plain CharField is the string "None". Measured:
        # every one of the five collapsed onto a single mapping entry,
        # `{"None": "#/components/schemas/UnavailableReading"}`, so a
        # generated client would have resolved every reading to the
        # UNAVAILABLE shape. The document said `oneOf` five and the
        # discriminator said one.
        #
        # Keys here are the literals `readings.py` writes into `kind`.
        serializers={
            "BALANCE": BalanceReadingSerializer,
            "THRESHOLD": ThresholdReadingSerializer,
            "GUILT_AND_PENALTY": GuiltAndPenaltyReadingSerializer,
            "SENTENCE": SentenceReadingSerializer,
            "UNAVAILABLE": UnavailableReadingSerializer,
        },
        resource_type_field_name="kind",
    )
)
class LedgerReadingField(serializers.JSONField):
    """The five readings, discriminated on `kind`.

    One shape for all of them was the thing apps/ledger/readings.py exists to
    undo, so the document must not flatten them back into one object either.
    The union is what makes a generated client narrow on `kind` instead of
    treating every member as optional.
    """


class LedgerRecordEventDateSerializer(serializers.Serializer):
    """`{year, month, day}` — never an ISO string. `year` can be negative
    (BCE) and month/day are routinely unknown for ancient records, which is
    the whole reason this is structured. See apps.souls.dates."""

    year = serializers.IntegerField()
    month = serializers.IntegerField(allow_null=True)
    day = serializers.IntegerField(allow_null=True)


class StatuteSnapshotSerializer(serializers.Serializer):
    """`SoulRecord.statute_snapshot` (`apps/judgment/snapshot.py::record_snapshot`): the statute as it read the day
    it was cited. `title` / `text` are keyed by locale."""

    statute_id = serializers.CharField()
    code = serializers.CharField()
    revision = serializers.IntegerField()
    effective_from = serializers.DateField()
    title = serializers.DictField(child=serializers.CharField())
    text = serializers.DictField(child=serializers.CharField())
    source = serializers.CharField(allow_blank=True)
    hash = serializers.CharField()
    at = serializers.DateTimeField()


@extend_schema_field(StatuteSnapshotSerializer(allow_null=True))
class StatuteSnapshotField(serializers.JSONField):
    """The stored snapshot as is, typed for the schema; null = no statute cited."""


class LedgerRecordSummarySerializer(serializers.Serializer):
    """One row of `records` in the balance payload."""

    id = serializers.UUIDField()
    # `type` on the wire; the column is `record_type`.
    type = serializers.CharField()
    category = serializers.CharField()
    fungibility_class = serializers.CharField()
    description = serializers.CharField()
    original_weight = serializers.IntegerField(allow_null=True)
    # Rounded to 2dp for display. The TOTAL is not the sum of these — it
    # accumulates unrounded and rounds once; see get_ledger_summary.
    effective_weight = serializers.FloatField(allow_null=True)
    years_elapsed = serializers.FloatField()
    decay_factor = serializers.FloatField()
    civilization = serializers.CharField()
    recorded_at = serializers.DateTimeField()
    event_date = LedgerRecordEventDateSerializer(allow_null=True)
    is_milestone = serializers.BooleanField()
    #: '<Statute.code>:<clause condition_zh>';空串 = 没记。
    statute_clause = serializers.CharField(allow_blank=True)
    #: 这一行覆盖几次;null = 没记(不是 0 次)。
    occurrence_count = serializers.IntegerField(allow_null=True, min_value=1)
    #: 引用的律条在引用那天的样子(SoulRecord.statute_snapshot);null = 没引。
    statute_snapshot = StatuteSnapshotField(allow_null=True)
    #: 人生阶段 / 证据来源(souls.life_stages / souls.evidence_sources);空串 = 没记。
    life_stage = serializers.CharField(allow_blank=True)
    evidence_source = serializers.CharField(allow_blank=True)
    evidence_note = serializers.CharField(allow_blank=True)
    #: 欧洲 大罪 / 小罪(SoulRecord.SinGravity);空串 = 没记。
    sin_gravity = serializers.CharField(allow_blank=True)
    #: 回向的确认:PENDING / REFUSED 不计分,CONFIRMED 与空串计分;`asked_by` 是录的人(不能自己确认)。
    confirmation = serializers.CharField(allow_blank=True)
    confirmation_note = serializers.CharField(allow_blank=True)
    confirmation_asked_by = serializers.IntegerField(allow_null=True)
    #: 落印之后补记的理由;空串 = 不是补记。
    late_reason = serializers.CharField(allow_blank=True)


class LedgerSummarySerializer(serializers.Serializer):
    """200 body of `LedgerBalanceView`.

    `karmic_balance` is merit minus demerit — the Chinese instrument, served
    to every civilization because it is also a Soul column that querysets
    sort on. `reading` is the instrument this soul's own cosmology uses, and
    is what a client should show a person.
    """

    soul_id = serializers.UUIDField(allow_null=True)
    soul_name = serializers.CharField(allow_null=True)
    merit_score = serializers.IntegerField(allow_null=True)
    demerit_score = serializers.IntegerField(allow_null=True)
    karmic_balance = serializers.IntegerField(allow_null=True)
    record_count = serializers.IntegerField()
    records = LedgerRecordSummarySerializer(many=True)
    reading = LedgerReadingField()


class LedgerRecalculateResultSerializer(serializers.Serializer):
    """200 body of `LedgerRecalculateView` — the denormalised columns as
    they stand after the write, not the decayed sums that produced them."""

    soul_id = serializers.UUIDField()
    merit_score = serializers.IntegerField()
    demerit_score = serializers.IntegerField()
    karmic_balance = serializers.IntegerField()


class LedgerEffectiveSerializer(serializers.Serializer):
    """200 body of `LedgerEffectiveView`. Same three numbers as the summary's
    merit/demerit/balance, under names that say they are decay-applied."""

    soul_id = serializers.UUIDField(allow_null=True)
    effective_merit = serializers.IntegerField(allow_null=True)
    effective_demerit = serializers.IntegerField(allow_null=True)
    effective_balance = serializers.IntegerField(allow_null=True)


class LedgerInheritanceSerializer(serializers.Serializer):
    """200 body of `LedgerInheritanceView`.

    The two rates are the fractions the arithmetic above them used, not the
    20/100 percentages a card draws with. Shipping the same float makes it
    impossible for the displayed rate and the applied rate to disagree —
    which is a failure this codebase has already had once.
    """

    soul_id = serializers.UUIDField(allow_null=True)
    inherited_merit = serializers.IntegerField(allow_null=True)
    inherited_demerit = serializers.IntegerField(allow_null=True)
    inheritance_merit_rate = serializers.FloatField()
    inheritance_demerit_rate = serializers.FloatField()


class RebirthNotApplicableSerializer(ProblemSerializer):
    """409 body of `LedgerInheritanceView` — `RebirthNotApplicable.detail`.

    409 and not 404: the soul reads back fine, it is the operation its
    cosmology forbids. `detail` is prose from TERMINAL_COSMOLOGY_REASON;
    `code` is the member to branch on.
    """

    civilization = serializers.CharField()


# ── Overview statistics ──────────────────────────────────────────────────


class SoulStateDistributionSerializer(serializers.Serializer):
    """`label` is the raw state member today, same value as `state` — the
    view assigns `"label": s` beside `"state": s`. Localising is the
    client's job and this endpoint has no locale."""

    state = serializers.CharField()
    label = serializers.CharField()
    count = serializers.IntegerField()
    #: 这个状态下灵魂的平均余额(merit − demerit),一位小数;没有灵魂时 null。
    average_balance = serializers.FloatField(allow_null=True)


class TenantSoulStatsSerializer(serializers.Serializer):
    tenant_id = serializers.IntegerField()
    tenant_code = serializers.CharField()
    tenant_name = serializers.CharField()
    tenant_name_en = serializers.CharField(required=False, allow_blank=True)
    #: 这个殿收不收调拨(`Tenant.dispatch_enabled`):发起移交页的目标殿单选据此禁用并说明。
    dispatch_enabled = serializers.BooleanField()
    total_souls = serializers.IntegerField()
    # Keyed by SoulState member; every member is present, zeros included.
    state_breakdown = serializers.DictField(child=serializers.IntegerField())


class KarmaBucketSerializer(serializers.Serializer):
    """Only label and count reach the wire — the `min`/`max` bounds the view
    computes with are not emitted. The end buckets are unbounded, so the
    counts always sum to `total_souls`."""

    label = serializers.CharField()
    count = serializers.IntegerField()


class BalanceHistogramBucketSerializer(serializers.Serializer):
    """半开区间 [min, max);两端那两格开口(min 或 max 为 null)。"""

    min = serializers.IntegerField(allow_null=True)
    max = serializers.IntegerField(allow_null=True)
    count = serializers.IntegerField()


class BalanceHistogramSerializer(serializers.Serializer):
    """等宽余额直方图:[-300, 300) 每 `bucket_width` 一格,外加两端开口的两格。
    **只数已处置(DISPOSED)的灵魂**;格子覆盖整条数轴,所以 `total` 等于已处置人数
    (`state_distribution` 里 DISPOSED 那一行的 count),不是 `total_souls`。"""

    bucket_width = serializers.IntegerField()
    buckets = BalanceHistogramBucketSerializer(many=True)
    total = serializers.IntegerField()


class RecentActivitySerializer(serializers.Serializer):
    """An AuditLog row flattened. `user` is the username or the literal
    string "System" for a row with no user — not null."""

    id = serializers.IntegerField()
    action = serializers.CharField()
    resource = serializers.CharField()
    resource_id = serializers.CharField()
    description = serializers.CharField()
    user = serializers.CharField()
    timestamp = serializers.DateTimeField()


class SoulsByRealmSerializer(serializers.Serializer):
    """Executed, non-archived dispositions with a destination realm."""

    realm_code = serializers.CharField()
    realm_name = serializers.CharField()
    civilization = serializers.CharField()
    #: `Realm.realm_type`(HELL / PURGATORY / BLISS / NEUTRAL / ANNIHILATION)—— 前端按它选图案。
    realm_type = serializers.ChoiceField(choices=RealmType.choices)
    count = serializers.IntegerField()
    #: 容量;null = 未记录,或永恒的去处(`is_eternal`:只进不出,不设容量,用户 2027-01-01)。
    capacity = serializers.IntegerField(allow_null=True)
    is_eternal = serializers.BooleanField()
    #: 此刻在押(未离开的行程站),与界域页、发落选单的「已满」同一口径。
    held = serializers.IntegerField()


class LedgerOverviewStatsSerializer(serializers.Serializer):
    """200 body of `LedgerOverviewStatsView`.

    `karma_distribution_total` is emitted rather than assumed: it always
    equals `total_souls` because the buckets partition the whole line, and
    it exists so a reader can check that without re-deriving the bounds.
    """

    #: 这份聚合算出来的时刻。
    as_of = serializers.DateTimeField()
    total_souls = serializers.IntegerField()
    #: 全部灵魂的平均余额,一位小数;没有灵魂时 null。
    average_balance = serializers.FloatField(allow_null=True)
    #: 上个月快照(BalanceSnapshot)的平均余额,一位小数;没有上月快照时 null。
    average_balance_prev_month = serializers.FloatField(allow_null=True)
    #: `average_balance` 减上月,用两边原值相减再取一位;任一边为 null 时 null。
    average_balance_delta = serializers.FloatField(allow_null=True)
    state_distribution = SoulStateDistributionSerializer(many=True)
    tenants = TenantSoulStatsSerializer(many=True)
    karma_distribution = KarmaBucketSerializer(many=True)
    karma_distribution_total = serializers.IntegerField()
    balance_histogram = BalanceHistogramSerializer()
    recent_activity = RecentActivitySerializer(many=True)
    souls_by_realm = SoulsByRealmSerializer(many=True)


#: `LedgerJournalRowSerializer.record_type`, pinned as `LedgerJournalRecordTypeEnum` in settings.
JOURNAL_RECORD_TYPES = (RecordType.MERIT.value, RecordType.DEMERIT.value)


class LedgerJournalCategorySerializer(serializers.Serializer):
    """One category's merit and demerit weight inside the month."""

    category = serializers.CharField()
    merit = serializers.IntegerField(allow_null=True)
    demerit = serializers.IntegerField(allow_null=True)


class LedgerJournalRowSerializer(serializers.Serializer):
    """One MERIT / DEMERIT record in the month. `day` is the UTC date the
    month boundary was cut on — group by it, not by the browser's date."""

    id = serializers.UUIDField()
    soul_id = serializers.UUIDField()
    soul_name = serializers.CharField()
    #: The soul's hall's civilization: some categories have a word of their own there (`souls.categories.*_by_civ`).
    civilization = serializers.CharField()
    #: The journal selects MERIT and DEMERIT rows only (`journal.journal_records`).
    record_type = serializers.ChoiceField(choices=JOURNAL_RECORD_TYPES)
    category = serializers.CharField()
    description = serializers.CharField()
    weight = serializers.IntegerField(allow_null=True)
    statute_clause = serializers.CharField(allow_blank=True)
    recorded_at = serializers.DateTimeField()
    day = serializers.DateField()


class LedgerJournalSerializer(serializers.Serializer):
    """200 body of `LedgerJournalView` — see apps/ledger/journal.py.

    `opening + received - disbursed == closing`, all in raw record weight.
    """

    month = serializers.CharField()
    opening = serializers.IntegerField(allow_null=True)
    received = serializers.IntegerField(allow_null=True)
    disbursed = serializers.IntegerField(allow_null=True)
    closing = serializers.IntegerField(allow_null=True)
    soul_count = serializers.IntegerField()
    record_count = serializers.IntegerField()
    totals_whole_hall = serializers.BooleanField(
        help_text="明细只列数据范围里的灵魂,而四柱、类目与户数 / 条数是全殿的。")
    categories = LedgerJournalCategorySerializer(many=True)
    page = serializers.IntegerField()
    page_size = serializers.IntegerField()
    count = serializers.IntegerField()
    results = LedgerJournalRowSerializer(many=True)


class LedgerJournalErrorSerializer(ProblemSerializer):
    """400 body of `LedgerJournalView`: which parameter, and why."""

    field = serializers.CharField()


class LedgerTrendPointSerializer(serializers.Serializer):
    """一天的普查。三个映射各是 `{键: 数}`;键集随数据变化(新界域、新状态),所以是自由映射。"""

    day = serializers.DateField()
    soul_count = serializers.IntegerField()
    by_state = serializers.DictField(child=serializers.IntegerField())
    by_civilization = serializers.DictField(child=serializers.IntegerField())
    by_realm = serializers.DictField(child=serializers.IntegerField())


class LedgerTrendsSerializer(serializers.Serializer):
    """`GET /ledger/stats/trends/` —— 范围内每个有快照的日子一个点,日期升序;没有快照是空数组。"""

    range = serializers.ChoiceField(choices=["30d", "90d", "12m"])
    since = serializers.DateField()
    until = serializers.DateField()
    points = LedgerTrendPointSerializer(many=True)
