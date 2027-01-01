"""
REST serializers for Soul app.
"""
import datetime

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers
from rest_framework.exceptions import APIException

from apps.core.archive import ARCHIVE_FIELDS, ArchiveSerializerMixin
from apps.core.csv_safe import csv_safe
from apps.core.dates import hall_today
from apps.core.field_permissions import DROP, FieldPermissionMixin, hidden_fields, withhold
from apps.core.problems import Problem, ProblemSerializer
from apps.core.reason import ReasonSerializer, StrictTextField
from apps.core.tenant import is_civilization_admin, is_hall_less_admin, request_civilization, request_tenant
from apps.ledger.serializers import StatuteSnapshotField
from apps.org.ownership import check_owner_org, owner_org_field
from apps.perm.checker import check_permission
from apps.perm.filters import DataScopeFilter
from apps.reincarnation import seats
from apps.reincarnation.services import suggested_form
from apps.souls import acheron
from apps.souls.dates import (
    ERROR,
    WARNING,
    check_not_future,
    check_record_date,
    check_soul_dates,
    compare_historical_dates,
    format_birth_date,
    format_death_date,
    lifespan_years,
)
from apps.souls.fields import HistoricalDateField
from apps.souls.models import CIVILIZATION_TENANT, Civilization, Soul, SoulState
from apps.souls.names import NAME_MAX, NameField
from apps.souls.record_models import DEMERIT_CATEGORIES, MERIT_CATEGORIES, RecordCategory, RecordType, SoulRecord
from apps.tenants.models import Tenant


class SoulDateProblemSerializer(serializers.Serializer):
    """The shape `_soul_level_date_problems` returns, for the schema only.

    NEVER INSTANTIATED. `SerializerMethodField` builds these dicts by hand from
    `DateProblem` namedtuples; this class exists so `@extend_schema_field` can
    name the shape, and so the generated TypeScript is
    `{severity, code, message}[]` rather than the `string` drf-spectacular
    defaults an un-hinted method field to.

    Because it is never instantiated, nothing keeps it honest at runtime — the
    guard is `tests/test_schema_has_no_warnings.py` plus the fact that the
    dict literal it mirrors is eleven lines below it.
    """

    severity = serializers.ChoiceField(choices=[ERROR, WARNING])
    code = serializers.CharField()
    message = serializers.CharField()


class RecordDateProblemSerializer(SoulDateProblemSerializer):
    """The record-level shape: the soul-level three plus the acknowledged trio.

    The trio is absent from `SoulDateProblemSerializer` on purpose and the
    reason is recorded at `_soul_level_date_problems`: both soul-level codes are
    ERROR severity, and an ERROR is refused at write time, so there is never a
    persisted soul-level problem to acknowledge.
    """

    acknowledged = serializers.BooleanField()
    acknowledged_by = serializers.CharField(allow_null=True)
    acknowledged_at = serializers.DateTimeField(allow_null=True)


def _this_lifes_records(soul):
    """The records the soul's current dates can be judged against.

    A rebirth rewrites birth and death for the new life; the previous life's
    deeds keep their dates and its dates are not stored anywhere. Checked
    against the new birth they all read "before birth", so a reborn soul was
    flagged on the list, matched by ?has_date_problem=true and showed problems
    on every old record — for dates that were right when written. Filtered
    in Python so the viewset's `records` prefetch is reused; `life_index`
    reads `reincarnations`, which the viewset prefetches for the same reason.
    """
    index = soul.life_index
    return [r for r in soul.records.all() if r.cycle == index]


def scores_hidden_from(user) -> bool:
    """Whether `user` may not see merit / demerit scores or the karmic balance — the floor documented on
    `SoulSerializer` (main role VIEWER). The one answer for every exit that carries a score: the soul
    serializers (record weights included), `souls/{id}/karma/`, `souls/{id}/records/`, `souls/export/`,
    `ledger/balance/` / `effective/` / `inheritance/`, `ledger/journal/` and its export, `ledger/stats/export/`,
    and the one-soul averages of `ledger/stats/overview/` (audit 2026-11-11 P-02: those exits handed out what
    the serializers withheld)."""
    return getattr(user, "role", None) == "VIEWER"


def record_weights_hidden_from(user) -> bool:
    """Whether `user` gets each deed's weight as null (the row itself stays): the VIEWER floor, or a Soul field
    rule hiding `records` — the name of Soul's relation to its SoulRecord rows and of the detail's nested field
    (用户 2026-11-11: the rule governs the weights, as the floor does). The one answer for the detail's nested
    records, `souls/{id}/records/`, the ledger bodies' `records` and `ledger/journal/` with its export."""
    return scores_hidden_from(user) or "records" in hidden_fields(user, "Soul", ("records",))


def _record_weights_hidden(context) -> bool:
    """`record_weights_hidden_from` for the serializer's request user, worked out once per serializer tree
    (a soul's nested records share the root's context)."""
    if "_record_weights_hidden" not in context:
        request = context.get("request")
        context["_record_weights_hidden"] = record_weights_hidden_from(getattr(request, "user", None))
    return context["_record_weights_hidden"]


#: Score keys of a ledger body (`LedgerService.get_ledger_summary` / `get_effective_ledger` /
#: `get_reincarnation_inheritance`), nulled for a caller `scores_hidden_from` names.
LEDGER_SCORE_KEYS = (
    "merit_score", "demerit_score", "karmic_balance",
    "effective_merit", "effective_demerit", "effective_balance",
    "inherited_merit", "inherited_demerit",
)
#: Score keys inside `reading` (apps/ledger/readings.py): the Chinese balance and its pools, the Egyptian
#: heart weight, the European culpa. Record counts (Greek wrongs / benefactions, culpa_record_count), the
#: Greek sentence clock and the Egyptian verdict flag are not scores and stay: the Greek itinerary and the
#: underworld map draw from them for every reader.
READING_SCORE_KEYS = ("balance", "merit", "demerit", "non_fungible", "heart_weight", "culpa")


def hide_ledger_scores(body: dict) -> dict:
    """A copy of a ledger body with every score nulled and the rest kept — the detail's reading applied to
    `souls/{id}/karma/`, `ledger/balance/`, `effective/`, `inheritance/`. A copy: the summary is cached."""
    body = _null_record_weights({key: (None if key in LEDGER_SCORE_KEYS else value) for key, value in body.items()})
    if isinstance(body.get("reading"), dict):
        body["reading"] = {k: (None if k in READING_SCORE_KEYS else v) for k, v in body["reading"].items()}
    return body


def _null_record_weights(body: dict) -> dict:
    """A copy of `body` whose `records` rows keep everything but their weights (null)."""
    if isinstance(body.get("records"), list):
        body = {**body, "records": [{**r, "original_weight": None, "effective_weight": None} for r in body["records"]]}
    return body


#: Ledger-body key → the Soul field whose FieldPermission rule governs it (P-11). The effective and inherited
#: figures follow the score they are a version of: hiding `merit_score` and handing out `effective_merit` hides nothing.
LEDGER_KEY_SOUL_FIELD = {
    "soul_id": "id", "soul_name": "name",
    "merit_score": "merit_score", "effective_merit": "merit_score",
    "demerit_score": "demerit_score", "effective_demerit": "demerit_score",
    "karmic_balance": "karmic_balance", "effective_balance": "karmic_balance",
    "inherited_merit": "inherited_merit", "inherited_demerit": "inherited_demerit",
}
_SCORE_FIELDS = frozenset({"merit_score", "demerit_score", "karmic_balance"})


def ledger_body_for(user, body: dict) -> dict:
    """`body` as `user` may see it: the VIEWER floor, then the Soul field rules (a hidden key is null, as the
    floor does; a hidden score also nulls the reading's scores, which restate it; a hidden `records` keeps the
    rows and nulls their weights, as the floor does — 用户 2026-11-11)."""
    if scores_hidden_from(user):
        body = hide_ledger_scores(body)
    hidden_soul = hidden_fields(user, "Soul", {*LEDGER_KEY_SOUL_FIELD.values(), "records"})
    if not hidden_soul:
        return body
    if "records" in hidden_soul:
        body = _null_record_weights(body)
    body = withhold(body, {k for k, f in LEDGER_KEY_SOUL_FIELD.items() if f in hidden_soul})
    if hidden_soul & _SCORE_FIELDS and isinstance(body.get("reading"), dict):
        body = {**body, "reading": withhold(body["reading"], set(READING_SCORE_KEYS))}
    return body


#: `souls/export/` and `ledger/stats/export/` — one file shape, (header, Soul field) per column. The field name is
#: the serializer's, so a FieldPermission rule on it blanks the cell (P-11).
SOUL_EXPORT_COLUMNS = (
    ("Soul ID", "id"), ("Name", "name"), ("Civilization", "civilization"), ("State", "current_state"),
    ("Merit Score", "merit_score"), ("Demerit Score", "demerit_score"), ("Karmic Balance", "karmic_balance"),
    ("Death Date", "death_date"), ("Created At", "create_time"),
    ("Birth Date", "birth_date"), ("Origin", "origin_location"),
)


def soul_export_hidden(user) -> frozenset:
    """The columns of `SOUL_EXPORT_COLUMNS` this caller gets blank: the VIEWER floor plus the Soul field rules."""
    hidden = hidden_fields(user, "Soul", [field for _, field in SOUL_EXPORT_COLUMNS])
    return hidden | _SCORE_FIELDS if scores_hidden_from(user) else hidden


def soul_export_cells(soul, hidden) -> list:
    """One row of the soul CSV; the columns in `hidden` keep their place and are empty."""
    row = withhold({
        "id": str(soul.id),
        "name": csv_safe(soul.name),
        "civilization": csv_safe(soul.civilization),
        "current_state": csv_safe(soul.current_state),
        "merit_score": soul.merit_score,
        "demerit_score": soul.demerit_score,
        "karmic_balance": soul.karmic_balance,
        # soul.death_date (the legacy property) reads back blank for BCE deaths; built from year/month/day.
        "death_date": csv_safe(format_death_date(soul)),
        "create_time": soul.create_time.isoformat(),
        "birth_date": csv_safe(format_birth_date(soul)),
        "origin_location": csv_safe(soul.origin_location),
    }, hidden, "")
    return [row[field] for _, field in SOUL_EXPORT_COLUMNS]


def is_viewer(context) -> bool:
    """`scores_hidden_from` for the serializer's request user."""
    request = context.get("request")
    if not request or not request.user:
        return False
    return scores_hidden_from(request.user)


def _date_after_write(attrs, instance, prefix) -> tuple:
    """The (year, month, day) this record will have once ``attrs`` is applied.

    HistoricalDateField has ``source="*"`` and writes all three columns
    together, so the presence of ``<prefix>_year`` in attrs is a reliable
    test of whether the client sent that date at all. When it did not — a
    PATCH touching only the name — the stored value stands, and the rules
    still have to see it: otherwise editing a soul's name would validate its
    birth date against an absent death date and pass everything.
    """
    if f"{prefix}_year" in attrs:
        return (
            attrs.get(f"{prefix}_year"),
            attrs.get(f"{prefix}_month"),
            attrs.get(f"{prefix}_day"),
        )
    if instance is None:
        return (None, None, None)
    return (
        getattr(instance, f"{prefix}_year"),
        getattr(instance, f"{prefix}_month"),
        getattr(instance, f"{prefix}_day"),
    )


def _touches_dates(attrs, instance, *prefixes) -> bool:
    """Is this write setting any of these dates?

    A create always counts — there is no stored value to leave alone. On an
    update, a PATCH that never mentions a date is left alone deliberately.
    If a soul already carries dates that contradict each other, refusing to
    let anyone edit its *name* until they are fixed turns a data problem into
    a locked record, and the operator most likely to notice the bad dates is
    the one editing that soul. Any write that does touch a date is checked
    against the other one, stored or new, so nothing gets in this way.
    """
    if instance is None:
        return True
    return any(f"{prefix}_year" in attrs for prefix in prefixes)


def _soul_level_date_problems(obj) -> list[dict]:
    """The soul's own two dates against each other — death_before_birth,
    implausible_lifespan — in get_date_problems's shape, minus the
    acknowledged/acknowledged_by/acknowledged_at trio: both codes here are
    ERROR-severity, and _reject_errors refuses the write that would create
    one before it ever lands (SoulSerializer.validate, SoulViewSet.die), so
    there is never a persisted problem of this kind to acknowledge. One
    can still exist on legacy data written before that check existed —
    `manage.py check_soul_dates` is the audit for exactly that — which is
    why this is worth exposing here rather than assuming it can't happen.

    Cheap on every call site: birth/death are plain columns already loaded
    on any fetched Soul row, so this touches no extra query, list or detail.
    """
    birth = (obj.birth_year, obj.birth_month, obj.birth_day)
    death = (obj.death_year, obj.death_month, obj.death_day)
    return [
        {"severity": p.severity, "code": p.code, "message": p.message}
        for p in check_soul_dates(birth, death)
    ]


def _reject_errors(problems) -> None:
    """Turn ERROR-severity date problems into a 400; let WARNINGs through.

    Warnings describe things that are unusual but genuinely possible — a
    posthumous record, above all — so the API must not refuse them. They are
    the `check_soul_dates` management command's business, which reports
    without blocking anyone.

    Raised as non-field errors rather than pinned to one date field. Every
    one of these rules is about a *pair* of dates, and naming a single
    culprit ("death_date is wrong") would assert something the rule cannot
    know: when a lifespan comes out at 511 years, either end may be the
    mistake. The messages name both dates so the operator can go and look.
    """
    messages = [p.message for p in problems if p.severity == ERROR]
    if messages:
        raise serializers.ValidationError(messages)


#: The two Inferno circles no deed can reach, and why. Both carry
#: `aristotle: None` in the EU-INF corpus — Virgil's tripartition at Inf. XI
#: gives them no heading, which is the corpus saying they are not sins of a kind.
NOT_A_DEED_CIRCLES = {
    1: (
        "Limbo (Inf. IV) holds virtuous pagans and the unbaptised — those who "
        "'did not sin, and yet had merit'. It is not a punishment; Virgil is "
        "there himself."
    ),
    6: (
        "The sixth circle punishes a belief held in life — the Epicureans 'who "
        "with the body make the spirit die' (Inf. X.13-15) — not a deed done. "
        "It is also not blasphemy, which is Inf. XIV, the third ring of the "
        "seventh circle."
    ),
}


class _StatuteField(serializers.PrimaryKeyRelatedField):
    """Resolved at request time: a class-level `queryset=Statute.objects.all()` would be
    evaluated at import, and the import itself is circular (judgment imports souls).
    `Statute.objects` is a TenantManager, but it does NOT confine this lookup to the
    soul's hall: it filters by the request's tenant context, which an ADMIN (and any
    caller with no context) does not narrow. The hall is checked against the soul in
    `SoulRecordSerializer._check_statute_against_soul`."""

    def get_queryset(self):
        from apps.judgment.models import Statute
        return Statute.objects.all()


class SoulRecordSerializer(serializers.ModelSerializer):
    # Backed by event_year/event_month/event_day (BCE-capable) rather than a
    # single DateField — see apps.souls.fields.HistoricalDateField.
    event_date = HistoricalDateField(prefix="event")
    statute_snapshot = StatuteSnapshotField(read_only=True, allow_null=True)
    # DateProblem is a NamedTuple, not a model row — there is no persistent
    # "problem" to serialize, so this is computed fresh from the record's
    # own dates against its soul's on every read. Includes `acknowledged`,
    # which is only ever True when the stored fingerprint still matches —
    # see apps.souls.dates.check_record_date / date_warning_fingerprint.
    date_problems = serializers.SerializerMethodField()
    # Read-only since `SoulRecord.save()` derives it from the soul's tenant.
    # It was writable before that, and it was the **only** thing that ever set
    # it — a client could stamp a Greek soul's record CHINESE and the column
    # would keep that answer, indexed. Silently ignoring the input would be
    # worse than refusing it; DRF drops a read-only field instead of 400-ing,
    # which is the behaviour the API's other derived field
    # (`SoulSerializer.civilization`) already has.
    civilization = serializers.CharField(read_only=True)
    statute = _StatuteField(required=False, allow_null=True)

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if _record_weights_hidden(self.context):
            # summed, the weights are the score the soul serializers withhold (P-02); a Soul `records` rule too
            data["weight"] = None
        return data

    class Meta:
        model = SoulRecord
        fields = [
            # category/event_date/is_milestone are accepted on write but were
            # not returned, so the karma timeline had no real dates to plot and
            # fell back to recorded_at — collapsing every point in a life onto
            # the day the rows were inserted.
            "id", "record_type", "category", "civilization", "description",
            "weight", "event_date", "is_milestone", "evidence_json", "recorded_at",
            "date_problems",
            # 零積不抵整發's two inputs. Added here rather than left to the admin
            # because a rule that can only be fed through SQL is a rule nobody
            # feeds — and `granularity_of` treats an unfed record as unknown, so
            # the whole of souls/0028 would have been inert on the write path
            # that actually exists.
            "statute_clause", "occurrence_count",
            # Which Inferno article a deed belongs under — see
            # SoulRecord.inferno_article and DispositionService.
            "inferno_article",
            # 欧洲 大罪 / 小罪(SoulRecord.sin_gravity),结案时与裁决核对。
            "sin_gravity",
            # Which life the deed belongs to (0 = first). Stamped by
            # SoulRecord.save from the soul's life_index; a client writing it
            # would put a deed in a life the reincarnation history says the
            # soul never lived, so it is read-only.
            "cycle",
            # V5 structure: article link (snapshot taken by save, read-only
            # here), life stage, and where the record came from.
            "statute", "statute_snapshot", "life_stage", "evidence_source", "evidence_note",
            # 落印之后补记 / 修改的理由;落印之前写的不收(`apps/judgment/late_records.py`)。
            "late_reason",
            # 回向的确认(`POST …/records/{id}/confirm/`);PENDING / REFUSED 不计分。
            "confirmation", "confirmation_asked_by", "confirmation_decided_by", "confirmation_decided_at",
            "confirmation_note",
        ]
        read_only_fields = ["id", "recorded_at", "cycle", "statute_snapshot", "confirmation",
                            "confirmation_asked_by", "confirmation_decided_by", "confirmation_decided_at",
                            "confirmation_note"]
        extra_kwargs = {
            # PositiveIntegerField maps to min_value=0; a count of 0 occasions
            # is not a record of anything.
            "occurrence_count": {"min_value": 1},
        }

    def _check_statute_against_soul(self, attrs, soul) -> None:
        """An article from another cosmology cannot be the basis of this deed."""
        statute = attrs.get("statute", getattr(self.instance, "statute", None))
        if statute is not None and statute.civilization != soul.civilization:
            raise serializers.ValidationError({
                "statute": (
                    f"{statute.code} belongs to {statute.civilization}, "
                    f"not to this soul's {soul.civilization}."
                )
            }, code="statute_other_civilization")
        if statute is not None and statute.tenant_id != soul.tenant_id:
            # Same civilization is not the same hall: each hall keeps its own copy of the
            # articles (seed_hall), and one hall's revision is not another's law.
            raise serializers.ValidationError({
                "statute": f"{statute.code} belongs to another hall's statute book, not this soul's.",
            }, code="statute_other_hall")

    def validate_record_type(self, value):
        """The API files deeds. JUDGMENT / DISPOSITION rows score nothing and mislead the ledger (walk 3-小10); a row
        that already is one may be edited without changing its type."""
        if value not in (RecordType.MERIT, RecordType.DEMERIT) and value != getattr(self.instance, "record_type", None):
            raise serializers.ValidationError("Only merit and demerit records are entered by hand.")
        return value

    def validate_category(self, value):
        """改判补偿 is written only by an amended appeal (apps/judgment/appeals.py), never by hand, and a
        compensation row cannot be re-categorised into an ordinary deed either."""

        current = getattr(self.instance, "category", None)
        if RecordCategory.COMPENSATION in (value, current) and value != current:
            raise serializers.ValidationError("Compensation records are written by an amended appeal only.")
        return value

    def validate_statute_clause(self, value):
        """A citation must resolve, or it is worse than a blank.

        `granularity_of` asks only whether the string is non-empty, so an
        unresolvable citation does not fail loudly — it silently promotes a
        record to lump or scattered and lets 零積不抵整發 act on a per-occasion
        value that does not exist. That is the shape of the four proxies
        `apps/ledger/fungibility.py` refused with evidence, arriving through the
        write path instead of through a column.

        The format is `<Statute.code>:<clause condition_zh>` — the clause and
        not the article, because 救濟門#7 carries two granularities in one
        sentence and an article reference cannot say which one scored a deed.
        """
        value = (value or "").strip()
        if not value:
            return ""

        code, _, condition = value.partition(":")
        code, condition = code.strip(), condition.strip()
        if not code or not condition:
            raise serializers.ValidationError(
                "Expected '<statute code>:<clause condition>', e.g. "
                "'救濟門#7:賑濟窮民百錢'. The clause is the unit, not the "
                "article — one article can state several per-occasion values."
            )

        from apps.judgment.models import Statute

        # 本殿的条文(rbac-scope 第 7 条):`Statute.objects` 跟请求的租户上下文走,全局 ADMIN 或没有上下文时
        # 会取到任意一殿同 code 的条文,下面的报错再把那一殿的条款原文回显出来。按灵魂的殿查,不知道殿就查不到。
        soul = self.context.get("soul") or getattr(self.instance, "soul", None)
        tenant_id = getattr(soul, "tenant_id", None) or self.context.get("tenant_id")
        statute = Statute.all_objects.filter(tenant_id=tenant_id, code=code).first() if tenant_id else None
        if statute is None:
            raise serializers.ValidationError(
                f"No statute with code {code!r}. A citation that resolves to "
                f"nothing still reads as a granularity to the offset rule, "
                f"which would then apply 零積不抵整發 against a per-occasion "
                f"value nobody can look up."
            )

        clauses = (statute.payload_json or {}).get("clauses") or []
        conditions = [c.get("condition_zh") for c in clauses]
        if condition not in conditions:
            raise serializers.ValidationError(
                f"{code} has no clause {condition!r}. Its clauses are "
                f"{conditions}. Cited by condition text rather than by index "
                f"deliberately: an index silently repoints when the corpus is "
                f"re-transcribed, and the condition is verbatim from 正統道藏 — "
                f"it changes only when the reading of the source changes, which "
                f"is exactly when this reference should break."
            )
        return value

    @extend_schema_field(RecordDateProblemSerializer(many=True))
    def get_date_problems(self, obj):
        soul = obj.soul
        if obj.cycle != soul.life_index:
            # A previous life's deed; that life's dates are gone, so there
            # is nothing to judge it against (see _this_lifes_records).
            return []
        event = (obj.event_year, obj.event_month, obj.event_day)
        birth = (soul.birth_year, soul.birth_month, soul.birth_day)
        death = (soul.death_year, soul.death_month, soul.death_day)
        problems = check_record_date(
            event, birth, death,
            ack_fingerprint=obj.date_warning_ack_fingerprint or None,
        )
        return [
            {
                "severity": p.severity,
                "code": p.code,
                "message": p.message,
                "acknowledged": p.acknowledged,
                "acknowledged_by": (
                    obj.date_warning_acknowledged_by.username
                    if p.acknowledged and obj.date_warning_acknowledged_by_id
                    else None
                ),
                "acknowledged_at": (
                    obj.date_warning_acknowledged_at.isoformat()
                    if p.acknowledged and obj.date_warning_acknowledged_at
                    else None
                ),
            }
            for p in problems
        ]

    def validate_inferno_article(self, value):
        """A citation must resolve, and must not name a circle that is not a deed.

        `_deepest_cited_circle` reads the circle off the cited Statute, so an
        unresolvable code contributes nothing and silently leaves the soul on
        the culpa ladder — the ladder this field exists to replace. Refusing on
        write is what makes "this deed is classified" mean it.

        LIMBO AND HERESY ARE REFUSED BY NAME. Their articles exist in the corpus
        and carry `aristotle: None`, because Virgil's tripartition at Inf. XI
        gives them no heading: Limbo (Inf. IV) holds those who "did not sin, and
        yet had merit" — it is not a punishment, Virgil is there himself — and
        the sixth circle punishes a belief held in life, not a deed done. Both
        are facts about a person and live on `Soul` as `baptism` and
        `denied_immortality`.

        Accepting them here would let a deed sort a soul into Limbo, which is
        the exact contradiction `tests/test_european_hell_basis.py` pinned: a
        petty fraud landing among the virtuous pagans because its weight was
        small.
        """
        value = (value or "").strip()
        if not value:
            return ""

        from apps.judgment.models import Statute

        # Statute.code is unique per (tenant, code), so the lookup is the soul's
        # hall's own corpus. No known tenant resolves nothing (fail closed).
        soul = self.context.get("soul") or getattr(self.instance, "soul", None)
        tenant_id = getattr(soul, "tenant_id", None) or self.context.get("tenant_id")
        statute = Statute.all_objects.filter(tenant_id=tenant_id, code=value).first() if tenant_id else None
        if statute is None:
            raise serializers.ValidationError(
                f"No Inferno article with code {value!r}. Codes come from the "
                f"seeded EU-INF-* corpus — the nine circles (EU-INF-C1 … C9) "
                f"and their subdivisions (EU-INF-C7-G1, EU-INF-C8-B2, "
                f"EU-INF-C9-Z1 …). An unresolvable citation reads as "
                f"unclassified and leaves the soul on the culpa ladder."
            )

        circle = (statute.payload_json or {}).get("circle")
        if circle in NOT_A_DEED_CIRCLES:
            raise serializers.ValidationError(
                f"{value} is in circle {circle}, which is not something a deed "
                f"can put a soul in. {NOT_A_DEED_CIRCLES[circle]} Record it on "
                f"the soul instead — Soul.baptism for Limbo, "
                f"Soul.denied_immortality for the sixth circle."
            )
        return value

    def validate(self, attrs):
        """Check the event date against the soul, and the granularity pair.

        On an update the soul comes off the instance; a caller that has one
        in hand can pass it in the serializer context. The create path is
        the awkward one and is handled in ``save`` below.

        THE GRANULARITY CHECK LIVES HERE AND NOT IN A SECOND `validate`.
        It was written as one and ruff caught it: a class may define the
        method once, so the later definition silently wins and the earlier
        one never runs. Two `validate` methods is a validator that looks
        present in review and is dead at runtime — the shape this repository
        keeps finding, arriving this time in the fix for it.
        """
        soul = self.context.get("soul") or getattr(self.instance, "soul", None)
        if soul is not None:
            self._check_against_soul(attrs, soul)
            self._check_statute_against_soul(attrs, soul)
            self._check_dedication(attrs, soul)
            self._check_sin_gravity(attrs, soul)
        self._check_granularity_pair(attrs)
        self._check_category_side(attrs)
        return attrs

    def _check_category_side(self, attrs) -> None:
        """A merit takes a merit category, a demerit a demerit one (MERIT + MURDER was accepted until 2026-12-30).
        An edit that leaves an old row's mismatched pair as it was is not refused: the form resends both."""

        old = (getattr(self.instance, "record_type", None), getattr(self.instance, "category", RecordCategory.OTHER))
        new = (attrs.get("record_type", old[0]), attrs.get("category", old[1]))
        if new == old:
            return
        wrong = {RecordType.MERIT: DEMERIT_CATEGORIES, RecordType.DEMERIT: MERIT_CATEGORIES}.get(new[0], ())
        if new[1] in wrong:
            raise serializers.ValidationError(
                {"category": [f"{new[1]} is not a category of a {new[0].lower()} record."]}, code="category_side")

    def _check_sin_gravity(self, attrs, soul) -> None:
        """大罪 / 小罪 is a European distinction about a sin (docs/03 §二): only a European DEMERIT carries it."""
        gravity = attrs.get("sin_gravity", getattr(self.instance, "sin_gravity", "") if self.instance else "")
        if not gravity:
            return
        record_type = attrs.get("record_type", getattr(self.instance, "record_type", None))
        if soul.civilization != "EUROPEAN" or record_type != "DEMERIT":
            raise serializers.ValidationError(
                {"sin_gravity": ["Only a European demerit record is mortal or venial."]})

    def _check_granularity_pair(self, attrs) -> None:
        """The two granularity inputs travel together or not at all.

        `apps.ledger.fungibility.granularity_of` needs both and reads
        either-missing as unknown, so a row carrying a count and no clause is
        not *wrong* — it is inert. That is the problem: an operator who entered
        "12 occasions" sees 12 on the record while the offset rule ignores it,
        which is a screen and a computation disagreeing with nothing to report
        it.

        Deliberately NOT reconciling `points × occurrence_count` against
        `weight`. `SoulRecord.weight` is an operator-supplied significance
        figure (1-100) by its own help text, and `apps/ledger/fungibility.py`
        records in as many words that nothing binds it to a clause's value.
        Requiring the product to match would assert a relationship this system
        has already written down as absent.
        """

        def resolved(field):
            if field in attrs:
                return attrs[field]
            return getattr(self.instance, field, None) if self.instance else None

        clause = (resolved("statute_clause") or "").strip()
        count = resolved("occurrence_count")
        if bool(clause) != (count is not None):
            raise serializers.ValidationError(
                "statute_clause and occurrence_count are the two halves of one "
                "statement and must be given together or left together. One "
                "without the other reads as unknown to the offset rule while "
                "still showing on the record.",
                code="clause_count_pair",
            )

    def save(self, **kwargs):
        """
        SoulViewSet.add_record supplies the soul as a save() keyword rather
        than in the posted data, so on creation ``validate`` above ran with
        no soul to compare against — this is the first moment the record and
        its soul are both in hand. Re-checking here rather than making the
        soul a writable field keeps the API shape unchanged: clients POST to
        /souls/<id>/add_record/ and the URL says which soul it is.
        """
        soul = kwargs.get("soul")
        if soul is not None:
            self._check_against_soul(self.validated_data, soul)
            self._check_statute_against_soul(self.validated_data, soul)
            self._check_dedication(self.validated_data, soul)
            self._check_sin_gravity(self.validated_data, soul)
        return super().save(**kwargs)

    @staticmethod
    def _check_dedication(attrs, soul) -> None:
        """超度回向 is merit the living send to a soul still under judgment or sentence (2026-10-24)."""

        if attrs.get("category") != RecordCategory.DEDICATION:
            return
        if attrs.get("record_type", RecordType.MERIT) != RecordType.MERIT:
            raise serializers.ValidationError({"record_type": "A dedication is merit."})
        if soul.current_state not in (SoulState.JUDGING, SoulState.DISPOSED):
            raise serializers.ValidationError(
                {"category": "A dedication reaches only a soul under judgment or serving its sentence."})

    def _check_against_soul(self, attrs, soul) -> None:
        if not _touches_dates(attrs, self.instance, "event"):
            return
        future = check_not_future("event", _date_after_write(attrs, self.instance, "event"), hall_today(soul.tenant))
        if future:
            raise serializers.ValidationError({"event_date": [p.message for p in future]}, code=future[0].code)
        if self.instance is not None and self.instance.cycle != soul.life_index:
            # Editing a previous life's deed: the soul's current dates say
            # nothing about it. New records always land in the current life.
            return
        _reject_errors(check_record_date(
            _date_after_write(attrs, self.instance, "event"),
            (soul.birth_year, soul.birth_month, soul.birth_day),
            (soul.death_year, soul.death_month, soul.death_day),
        ))


class SoulHomeTenantSerializer(serializers.Serializer):
    code = serializers.CharField()
    display_name = serializers.CharField()


class SoulCivilizationRefusedError(APIException):
    """400 with a scalar `code` beside the field's own message list (a `ValidationError` would wrap the code)."""

    status_code = 400
    default_code = "civilization_mismatch"

    def __init__(self, code, message):
        super().__init__({"code": code, "civilization": [message]})


class SoulSerializer(ArchiveSerializerMixin, FieldPermissionMixin, serializers.ModelSerializer):
    """Soul detail. Field access is enforced in two layers, deliberately.

    The hardcoded VIEWER checks below are the floor. FieldPermissionMixin
    reads FieldPermission rows and can only narrow further — it never widens,
    because a DB-driven rule that is the *only* guard fails open: the rules
    live in a management command, and an unseeded database would hand VIEWER
    every field. The floor holds with an empty table.

    The two used to disagree. seed_field_permissions declared VIEWER's
    merit_score and demerit_score `visible=True, read_only=True`, while this
    serializer has always removed them from the payload outright, and
    read_only_fields already made them unwritable for every role — so both
    halves of the seeded rule were inert and the looser text never described
    what shipped. The seed now says visible=False, which is what the code
    does. Widening VIEWER back to seeing scores is a security decision and
    needs to be made deliberately, not inherited from a stale fixture.
    """

    # A rule hiding `records` keeps the rows and nulls their weights (SoulRecordSerializer), 用户 2026-11-11.
    field_permission_redacted = ("records",)
    #: Popped for VIEWER in `to_representation`, so absent rather than null: not `required` in the schema
    #: (`apps/core/schema.py::AutoSchema`).
    schema_optional_fields = VIEWER_POPPED_FIELDS = (
        "merit_score", "demerit_score", "karmic_balance", "inherited_merit", "inherited_demerit",
    )
    karmic_balance = serializers.IntegerField(read_only=True)
    tenant_code = serializers.CharField(source="tenant.code", read_only=True)
    records = SoulRecordSerializer(many=True, read_only=True)
    tenant = serializers.PrimaryKeyRelatedField(read_only=True, allow_null=True)
    # Backed by birth_year/birth_month/birth_day and death_year/death_month/
    # death_day (BCE-capable) rather than DateFields — see
    # apps.souls.fields.HistoricalDateField. Still accepts plain
    # "YYYY-MM-DD" strings on write for backward compatibility.
    birth_date = HistoricalDateField(prefix="birth")
    death_date = HistoricalDateField(prefix="death")
    name = NameField(max_length=255)
    birth_name = NameField(max_length=255, required=False, allow_blank=True)
    # 阳寿 (2026-10-24): the fated date of death an officer records; see Soul.fated_death_year.
    fated_death_date = HistoricalDateField(prefix="fated_death", required=False)
    # Soul.civilization is a property derived from the tenant code. The list
    # serializer has always exposed it; the detail serializer did not, so
    # clients that read a soul then POST a judgment (which requires
    # `civilization`) got a 400 back.
    # Written only on create (user 2026-11-06): `_settle_hall` decides what it does. On an update it is ignored, so a
    # client PUTting back what it read (UNKNOWN included) is not refused.
    civilization = serializers.CharField(required=False)
    # 2026-09-17:调拨是暂居。`tenant` / `civilization` 是此刻管辖;`home_tenant` 是原属,
    # 转生资格按它。`is_residing` = 两者不同。与 /api/v1/me/ 同名同形。
    home_tenant = SoulHomeTenantSerializer(read_only=True)
    home_civilization = serializers.CharField(read_only=True)
    is_residing = serializers.BooleanField(read_only=True)
    # Which Greek judge tries the soul (Gorgias 524a; `Soul.origin_region`). Blank = 不详.
    origin_region = serializers.ChoiceField(choices=Soul.OriginRegion.choices, allow_blank=True, required=False)
    # 埃及未得审判的情形(docs/01 §4.2,`Soul.duat_passage`)。空 = 葬仪如常。
    duat_passage = serializers.ChoiceField(choices=Soul.DuatPassage.choices, allow_blank=True, required=False)
    # 希腊:未葬 / 无渡资者滞留阿刻戎岸边(`Soul.ferry_passage`)。空 = 已葬且有渡资。
    ferry_passage = serializers.ChoiceField(choices=Soul.FerryPassage.choices, allow_blank=True, required=False)
    # 未葬、无渡资者在岸边游荡满一百年后得渡(Aen. 6.325-330,`apps/souls/acheron.py`;无渡资同此,用户 2026-11-07):
    # true = 案子不再因此被拦。
    ferry_century_passed = serializers.SerializerMethodField()
    # 地府十三站(docs/06 §一,`Soul.diyu_station`):只读,挪站走 `POST /souls/{id}/station/`。空 = 不在路上。
    diyu_station = serializers.ChoiceField(choices=Soul.DiyuStation.choices, allow_blank=True, read_only=True)
    # 四大部洲(docs/07 §人道,`Soul.birth_continent`):这一世生在哪一洲,官员登记。空 = 不详。只在地府。
    birth_continent = serializers.ChoiceField(choices=Soul.Continent.choices, allow_blank=True, required=False)

    # Field-level access control: VIEWER cannot see merit/demerit scores
    merit_score = serializers.SerializerMethodField()
    demerit_score = serializers.SerializerMethodField()
    # Which life this is (0 until the first rebirth) and what that life
    # started from. All three are maintained by complete_rebirth and the
    # ledger recalculation; accepting them on write would let the ledger and
    # the reincarnation history disagree, so they are read-only.
    life_index = serializers.IntegerField(read_only=True)
    # Soul-level date problems (death_before_birth, implausible_lifespan) —
    # see _soul_level_date_problems. Distinct from each record's own
    # date_problems in `records` below, which is about that record's event
    # date against this soul, not the soul's two dates against each other.
    # A client rendering "everything wrong with this soul's dates" needs
    # both lists.
    date_problems = serializers.SerializerMethodField()
    # 灵魂编号是灵魂的标识,不是账号数据(Design 第四十批 第四节 4):不论调用者有没有 `soul_account.read`
    # 都给,审判官在官员端灵魂详情的页头要看到它。还没开过号的灵魂是 null。
    soul_code = serializers.CharField(read_only=True, allow_null=True)
    # 新建时的「仍然新建」:本殿已有同名同生日的灵魂也照建(`_refuse_a_duplicate`);修改时不看。
    allow_duplicate = serializers.BooleanField(write_only=True, required=False, default=False)
    # 本世已批准的转生申请里灵魂选的道(用户 2026-10-29):办转世时默认选它,改了要写原因。没有为 null。
    desired_rebirth_form = serializers.SerializerMethodField()
    #: A rebirth place this soul holds for `desired_rebirth_form`: its last day (`reincarnation/seats.py`); null = none.
    rebirth_seat_held_until = serializers.SerializerMethodField()
    #: 没有申请时系统按功过建议的道(`reincarnation.services.suggested_form`):办转世的默认,改了要写原因。
    #: 只在等发落 / 候转世时给;不是地府、或余额落在不给建议的一档为 null(道由官员定,不必写原因)。
    suggested_rebirth_form = serializers.SerializerMethodField()
    #: 已提请、等灵魂答复的改道(`POST /reincarnation/propose-path/`);没有为 null。
    proposed_rebirth_form = serializers.SerializerMethodField()
    # 死亡日期改不了了(`_refuse_death_date_edit`):非在世、已有日期、且开过案。没开案的可以更正(用户 2026-12-30)。
    death_date_locked = serializers.SerializerMethodField()
    # 所属机构(数据范围 B3a):建时可显式给,缺省按 `default_owner_org`;建后持 soul.update 可改。
    owner_org = owner_org_field()
    owner_org_name = serializers.CharField(source="owner_org.name", read_only=True, default=None)
    owner_org_name_en = serializers.CharField(source="owner_org.name_en", read_only=True, default=None)

    def _within_name_max(self, field, value):
        """`NAME_MAX` for a name being written; one stored longer before the limit may be sent back unchanged."""
        if len(value) > NAME_MAX and value != getattr(self.instance, field, None):
            raise serializers.ValidationError(
                serializers.CharField.default_error_messages["max_length"].format(max_length=NAME_MAX), code="max_length")
        return value

    def validate_name(self, value):
        return self._within_name_max("name", value)

    def validate_birth_name(self, value):
        return self._within_name_max("birth_name", value)

    def validate_owner_org(self, value):
        if self.instance is None and self._creates_for_any_hall():
            return value  # the hall is not known yet: `_settle_hall` checks it
        return check_owner_org(value, self.context, "soul", self.instance, "soul.update")

    def _creates_for_any_hall(self) -> bool:
        """An administrator outside any hall (SYSTEM_ADMIN, or a civilization ADMIN for its own civilization): the
        callers whose new soul goes where `civilization` says."""
        request = self.context.get("request")
        user = getattr(request, "user", None)
        return getattr(request, "tenant", None) is None and is_hall_less_admin(user)

    def _settle_hall(self, attrs) -> None:
        """Take `civilization` out of `attrs`, and on create file the soul under the hall it names (user 2026-11-06).

        A caller bound to a hall creates in that hall; naming another civilization is refused, as the CSV import
        refuses it (`civilization_mismatch`). A global administrator gets the civilization's seed hall from
        `CIVILIZATION_TENANT`, the same one-hall-per-civilization routing every civilization filter reads. A hall
        created later with `declared_civilization` is reached by entering it (`hall_view`), not from here. An
        inactive seed hall is `Soul.save`'s refusal (`hall_inactive`, 400 under `tenant`). Naming nothing keeps the
        old answer: `Tenant is required`.
        """
        asked = attrs.pop("civilization", None)
        if self.instance is not None:
            return
        any_hall = self._creates_for_any_hall()
        if asked is not None:
            if asked not in Civilization.values:
                raise SoulCivilizationRefusedError("invalid_civilization", "Unknown civilization.")
            if any_hall:
                confined = request_civilization(self.context.get("request"))
                if is_civilization_admin(getattr(self.context.get("request"), "user", None)) and asked != confined:
                    raise SoulCivilizationRefusedError("civilization_mismatch", "This hall is of another civilization.")
                hall = Tenant.objects.filter(code=CIVILIZATION_TENANT.get(asked)).first()
                if hall is None:
                    raise SoulCivilizationRefusedError("invalid_civilization", "This civilization has no hall.")
                attrs["tenant"] = hall
            else:
                request = self.context.get("request")
                bound = request_tenant(request)
                expected = bound.known_civilization if bound is not None else None
                if expected is not None and asked != expected:
                    raise SoulCivilizationRefusedError("civilization_mismatch", "This hall is of another civilization.")
        org = attrs.get("owner_org")
        if any_hall and org is not None and org.tenant_id != getattr(attrs.get("tenant"), "pk", None):
            raise serializers.ValidationError({"owner_org": ["No such organization in this hall."]})

    def get_desired_rebirth_form(self, obj) -> str | None:
        from apps.reincarnation.services import approved_desired_form

        return approved_desired_form(obj)

    def get_rebirth_seat_held_until(self, obj) -> datetime.datetime | None:
        if obj.current_state != SoulState.REINCARNATING:
            return None
        application = seats.application_of(obj)
        return seats.held_until(application) if application is not None else None

    def get_death_date_locked(self, obj) -> bool:
        return obj.current_state != SoulState.ALIVE and obj.death_year is not None and obj.judgments.exists()

    def get_suggested_rebirth_form(self, obj) -> str | None:
        return suggested_form(obj) if obj.current_state in (SoulState.DISPOSED, SoulState.REINCARNATING) else None

    def get_proposed_rebirth_form(self, obj) -> str | None:
        if obj.current_state != SoulState.REINCARNATING:
            return None
        application = seats.application_of(obj)
        return (application.proposed_form or None) if application is not None else None

    class Meta:
        model = Soul
        fields = [
            "id", "name", "soul_code", "current_state", "tenant_code", "tenant", "civilization",
            "home_tenant", "home_civilization", "is_residing",
            "birth_date", "death_date", "fated_death_date", "origin_location", "origin_region", "duat_passage", "birth_name",
            "diyu_station", "birth_continent",
            "baptism", "denied_immortality", "denial_repented", "neutral_in_life", "canonized_at", "ferry_passage", "ferry_century_passed",
            "description", "merit_score", "demerit_score",
            "karmic_balance", "create_time", "update_time", "records",
            "date_problems", "life_index", "inherited_merit", "inherited_demerit",
            "soup_taken_at", "desired_rebirth_form", "rebirth_seat_held_until", "suggested_rebirth_form",
            "proposed_rebirth_form", "death_date_locked", "owner_org", "owner_org_name", "owner_org_name_en", "allow_duplicate",
            *ARCHIVE_FIELDS,
        ]
        read_only_fields = [
            *ARCHIVE_FIELDS, "id", "current_state", "merit_score", "demerit_score", "create_time", "update_time",
            "inherited_merit", "inherited_demerit", "soup_taken_at", "canonized_at",
        ]

    def validate(self, attrs):
        """Birth and death have to make sense together — see apps.souls.dates.

        HistoricalDateField already rejects a date that is not a real
        calendar date; this is the layer above, where two valid dates are
        wrong about each other.

        Changing a soul's dates can also strand its existing records outside
        the new lifetime, and that is not checked here. Blocking it would
        deadlock the only sane repair order — you cannot fix a soul whose
        dates are wrong without first fixing records that are only wrong
        because the soul's dates are. `manage.py check_soul_dates` reports
        the mismatch instead.
        """
        self._settle_hall(attrs)
        # 阳寿 is only ever compared with the date of death as a full CE date (`Soul.die`, `held_until` is a
        # DateField); a BCE or partial fated date would be accepted here and silently ignored there (2026-10-27).
        if attrs.get("fated_death_year") is not None and (
                attrs["fated_death_year"] < 1 or attrs.get("fated_death_month") is None
                or attrs.get("fated_death_day") is None):
            raise serializers.ValidationError({"fated_death_date": [
                "The fated date of death must be a full date (year, month and day) of the Common Era."]})
        # The civilization these facts are checked against is `_civilization_of` on create too (2026-10-29): the
        # checks below read `self.instance` only, so a new soul could be created with any of them in any hall.
        civilization = self._civilization_of(attrs)
        if attrs.get("duat_passage") and civilization != "EGYPTIAN":
            raise serializers.ValidationError({"duat_passage": ["Only an Egyptian soul has a Duat passage."]})
        if civilization != "CHINESE":
            if attrs.get("birth_continent"):
                raise serializers.ValidationError({"birth_continent": ["Only a soul of Diyu is born in one of the four "
                                                                       "continents."]})
            # 阳寿 holds a soul in 枉死城 and issues a 勾魂牒 in Diyu only (2026-10-24); elsewhere it would be stored
            # and never read. Clearing it (None) stays allowed in any hall.
            if attrs.get("fated_death_year") is not None:
                raise serializers.ValidationError({"fated_death_date": ["Only a soul of Diyu has a recorded fated "
                                                                        "date of death."]})
        # Limbo and the sixth circle are Dante's (2026-10-27, review E-2): the two facts only a European soul records.
        if civilization != "EUROPEAN":
            if attrs.get("baptism", Soul.Baptism.UNRECORDED) != Soul.Baptism.UNRECORDED:
                raise serializers.ValidationError({"baptism": ["Only a European soul records baptism."]})
            if attrs.get("denied_immortality") is not None:
                raise serializers.ValidationError(
                    {"denied_immortality": ["Only a European soul records a denial of immortality."]})
            if attrs.get("denial_repented") is not None:
                raise serializers.ValidationError(
                    {"denial_repented": ["Only a European soul records a denial of immortality."]})
            if attrs.get("neutral_in_life") is not None:
                raise serializers.ValidationError(
                    {"neutral_in_life": ["Only a European soul records a neutral life (Inferno III)."]})
        # Repentance is of the denial: with none on record there is nothing to repent, and clearing the one clears both.
        if not attrs.get("denied_immortality", getattr(self.instance, "denied_immortality", None)):
            if attrs.get("denial_repented") is not None:
                raise serializers.ValidationError(
                    {"denial_repented": ["Record the denial of immortality first; this says whether it was repented."]})
            if "denied_immortality" in attrs:
                attrs["denial_repented"] = None
        # Charon's bank is Greek (2026-10-28, docs/01_希腊冥府整体架构.md §2.3).
        if attrs.get("ferry_passage") and civilization != "GREEK":
            raise serializers.ValidationError({"ferry_passage": ["Only a Greek soul waits on the bank of Acheron."]})
        # An early death is decided at death: `Soul.die` concludes the case PASSED unweighed on the spot. After
        # death the case already went down another road (embalming, the hall, or the Duat entry), and turning it
        # into an early death now would mean voiding that case and concluding a new one — not a field edit.
        # So it is refused; recording EARLY_DEATH is for a living soul (2026-10-27).
        if (attrs.get("duat_passage") == Soul.DuatPassage.EARLY_DEATH and self.instance is not None
                and self.instance.duat_passage != Soul.DuatPassage.EARLY_DEATH
                and self.instance.current_state != SoulState.ALIVE):
            raise serializers.ValidationError({"duat_passage": [
                "An early death is recorded before death; this soul's case has already opened."]},
                code="early_death_after_opening")
        today = hall_today(self.instance.tenant if self.instance is not None else self._hall_of(attrs))
        if (attrs.get("duat_passage") == Soul.DuatPassage.EARLY_DEATH
                and getattr(self.instance, "duat_passage", "") != Soul.DuatPassage.EARLY_DEATH):
            self._refuse_marking_early_death(attrs, today)
        for kind in ("birth", "death"):
            # About one date, so unlike the pair rules below it can name its field.
            if _touches_dates(attrs, self.instance, kind):
                future = check_not_future(kind, _date_after_write(attrs, self.instance, kind), today)
                if future:
                    raise serializers.ValidationError({f"{kind}_date": [p.message for p in future]}, code=future[0].code)
        if not _touches_dates(attrs, self.instance, "birth", "death", "fated_death"):
            return attrs
        self._refuse_rewriting_a_death(attrs)
        # 阳寿 is a day of this life too: before the birth it put the soul on the 勾魂牒 list at once.
        birth, fated = (_date_after_write(attrs, self.instance, prefix) for prefix in ("birth", "fated_death"))
        if birth[0] is not None and fated[0] is not None and compare_historical_dates(fated, birth) < 0:
            raise serializers.ValidationError({"fated_death_date": ["The fated date is before the birth date."]})
        self._refuse_moving_a_warranted_lifespan(attrs, fated, today)
        _reject_errors(check_soul_dates(
            _date_after_write(attrs, self.instance, "birth"),
            _date_after_write(attrs, self.instance, "death"),
        ))
        return attrs

    def _refuse_marking_early_death(self, attrs, today) -> None:
        """An early death skips the weighing for the Field of Reeds, so marking one takes `judgment.assign` and a
        birth date that shows the soul under 14 (user 2027-01-01). At death the age is asked again (`_duat_fields`)."""
        request = self.context.get("request")
        if not check_permission(getattr(request, "user", None), "judgment.assign"):
            raise Problem(403, "permission_denied", "Marking an early death needs judgment.assign.")
        death = _date_after_write(attrs, self.instance, "death")
        if death[0] is None:
            death = (today.year, today.month, today.day)
        age = lifespan_years(_date_after_write(attrs, self.instance, "birth"), death)
        if age is None or age >= Soul.EARLY_DEATH_UNDER:
            raise serializers.ValidationError({"duat_passage": [
                f"Only a soul that has not turned {Soul.EARLY_DEATH_UNDER}, by its recorded birth date, can be marked "
                "an early death."]}, code="not_an_early_death")

    def _refuse_moving_a_warranted_lifespan(self, attrs, fated, today) -> None:
        """An open 勾魂牒 stands on the lifespan having ended. Moving 阳寿 to a later day (or clearing it) while one is
        out needs the warrant revoked first (user 2027-01-01): it used to be served all the same."""
        from apps.dispatch.models import OPEN_CAPTURE, CaptureWarrant  # cycle: dispatch.models imports souls

        if self.instance is None or not _touches_dates(attrs, self.instance, "fated_death"):
            return
        if fated[0] is not None and compare_historical_dates(fated, (today.year, today.month, today.day)) <= 0:
            return
        if CaptureWarrant.objects.filter(soul=self.instance, status__in=OPEN_CAPTURE).exists():
            raise serializers.ValidationError({"fated_death_date": [
                "A capture warrant is out for this soul; revoke it before moving the lifespan."]}, code="warrant_open")

    def _refuse_rewriting_a_death(self, attrs) -> None:
        """A soul that is not alive keeps its death date, and once its case is open the date is not edited at all
        (user 2026-12-30): 枉死, the embalming and the verdict all stand on it. Registering a death goes through
        `Soul.die`, not here. A blank left by the old, unchecked edit may still be filled in."""
        soul = self.instance
        if soul is None or soul.current_state == SoulState.ALIVE:
            return
        old = (soul.death_year, soul.death_month, soul.death_day)
        new = _date_after_write(attrs, soul, "death")
        if new == old or old[0] is None:
            return
        if new[0] is None:
            raise serializers.ValidationError(
                {"death_date": ["This soul is dead; its date of death cannot be cleared."]}, code="death_date_required")
        if soul.judgments.exists():
            raise serializers.ValidationError(
                {"death_date": ["This soul's case has opened; its date of death can no longer be changed."]},
                code="death_date_fixed")

    def _civilization_of(self, attrs) -> str | None:
        """更新时是这个灵魂的管辖文明;新建时是请求所在殿的文明(与 `Soul.save` 取租户同一个来源)。"""
        if self.instance is not None:
            return self.instance.civilization
        tenant = self._hall_of(attrs)
        return tenant.civilization if tenant is not None else None

    def _hall_of(self, attrs):
        """The hall a new soul is filed under (`Soul.save` takes it from the same places); None when there is none."""
        request = self.context.get("request")
        return (attrs.get("tenant") or getattr(request, "tenant", None)
                or getattr(getattr(request, "user", None), "tenant", None))

    def create(self, validated_data):
        """Turn `Soul.save`'s "Tenant is required" into a 400 (BD-07).

        The model raises Django's ValidationError when neither the request nor
        the user carries a tenant — the ADMIN-with-NULL-tenant case. DRF only
        converts its own ValidationError, so that one left as a 500.
        """
        from django.core.exceptions import ValidationError as DjangoValidationError
        from django.db import transaction

        allow_duplicate = validated_data.pop("allow_duplicate", False)
        try:
            with transaction.atomic():
                if not allow_duplicate:
                    self._refuse_a_duplicate(validated_data)
                return super().create(validated_data)
        except DjangoValidationError as exc:
            raise serializers.ValidationError({"tenant": exc.messages}) from exc

    def _refuse_a_duplicate(self, attrs) -> None:
        """409 `duplicate_soul` for a name + birth date this hall already has, the CSV import's key (user 2026-12-30).
        `existing` lists the ones there are; `allow_duplicate: true` creates the namesake anyway."""
        from apps.souls.importer import souls_named  # cycle: souls.importer imports this module

        hall = self._hall_of(attrs)
        if hall is None:
            return  # `Soul.save` refuses it
        # Two submits of one form: the second waits here and then sees the first one's soul (as the import does).
        Tenant.objects.select_for_update().get(pk=hall.pk)
        twins = souls_named(hall, [attrs["name"]]).filter(
            **{f"birth_{part}": attrs.get(f"birth_{part}") for part in ("year", "month", "day")})
        if not twins.exists():
            return
        # Named only where the caller could open them anyway; the refusal itself says no more than the import's.
        shown = DataScopeFilter.filter_queryset(self.context["request"], twins, Soul).order_by("create_time")[:5]
        raise Problem(409, "duplicate_soul",
                      "This hall already has a soul with this name and birth date; send allow_duplicate to create "
                      "another.", existing=[{
                          "id": str(s.pk), "name": s.name, "soul_code": s.soul_code, "current_state": s.current_state,
                          "origin_location": s.origin_location} for s in shown])

    def update(self, instance, validated_data):
        """A changed `duat_passage` moves the open case with it, in the same transaction (`Soul.follow_duat_passage`)."""
        from django.core.exceptions import ValidationError as DjangoValidationError
        from django.db import transaction

        old, old_ferry = instance.duat_passage, instance.ferry_passage
        old_dates = instance.death_dates()
        waited = acheron.waiting(instance, hall_today(instance.tenant))
        validated_data.pop("allow_duplicate", None)
        self._require_assign_to_move_an_open_case(
            instance, old, validated_data.get("duat_passage", old),
            old_ferry, validated_data.get("ferry_passage", old_ferry))
        field = "duat_passage"
        try:
            with transaction.atomic():
                soul = super().update(instance, validated_data)
                soul.follow_duat_passage(old)
                # A changed death date / 阳寿 moves the open case's hold with it (F-DEATH-07): it was set once, at
                # death, and a correction afterwards left the soul page and the case disagreeing.
                field = "death_date"
                soul.follow_death_dates(old_dates)
                field = "ferry_passage"
                soul.follow_ferry_passage(old_ferry, waited)
        except DjangoValidationError as exc:
            raise serializers.ValidationError({field: exc.messages}) from exc
        return soul

    def _require_assign_to_move_an_open_case(self, instance, old, new, old_ferry, new_ferry):
        """Moving an open case (what `follow_duat_passage` does, and `follow_ferry_passage` for a Greek one, user
        2026-12-30) is reassigning work: `judgment.assign`, not just `soul.update` (user 2026-10-29, rbac-be1 L11).
        With no open case the edit stays a plain soul field."""
        from rest_framework.exceptions import PermissionDenied

        from apps.judgment.models import DUAT_BARRED, OPEN_Q, Judgment, JudgmentKind

        duat_moves = old != new and (old in DUAT_BARRED or new in DUAT_BARRED)
        if not duat_moves and old_ferry == new_ferry:
            return
        has_open_case = Judgment.objects.filter(
            OPEN_Q, soul=instance, kind=JudgmentKind.ORIGINAL,
        ).exists()
        request = self.context.get("request")
        if has_open_case and not check_permission(getattr(request, "user", None), "judgment.assign"):
            raise PermissionDenied(
                f"Changing the {'Duat passage' if duat_moves else 'ferry passage'} moves this soul's open case; "
                "that needs judgment.assign.")

    def get_merit_score(self, obj) -> int | None:
        if is_viewer(self.context):
            return None  # VIEWER cannot see merit score
        return obj.merit_score

    def get_demerit_score(self, obj) -> int | None:
        if is_viewer(self.context):
            return None  # VIEWER cannot see demerit score
        return obj.demerit_score

    @extend_schema_field(SoulDateProblemSerializer(many=True))
    def get_date_problems(self, obj):
        return _soul_level_date_problems(obj)

    def get_ferry_century_passed(self, obj) -> bool:
        return acheron.crossed(obj, hall_today(obj.tenant))

    def to_representation(self, instance):
        # VIEWER: the scores, and the starting point of this life (score data too), are removed entirely.
        data = super().to_representation(instance)
        if is_viewer(self.context):
            for key in self.VIEWER_POPPED_FIELDS:
                data.pop(key, None)
        return data


class SoulListSerializer(serializers.ModelSerializer):
    """Lightweight serializer for list views."""
    karmic_balance = serializers.SerializerMethodField()
    tenant_code = serializers.CharField(source="tenant.code", read_only=True)
    civilization = serializers.CharField(read_only=True)
    birth_date = HistoricalDateField(prefix="birth")
    death_date = HistoricalDateField(prefix="death")
    # Same shape and same cost-free reasoning as SoulSerializer.date_problems
    # above — see _soul_level_date_problems. This is what lets the list page
    # mark a soul without an extra per-row request.
    date_problems = serializers.SerializerMethodField()
    # Record-level (`event_after_death`) rather than soul-level, and
    # collapsed to a bool because a list row has no room for a per-record
    # breakdown. Also free: SoulViewSet.get_queryset prefetch_related's
    # "records" for list and every action that serializes a soul, so `obj.records.all()`
    # here hits the prefetch cache rather than issuing a query per soul.
    has_date_warning = serializers.SerializerMethodField()
    # Record-level ERROR (`event_before_birth`) — the counterpart gap to
    # has_date_warning above. Rare for the same reason _soul_level_date_
    # problems documents (the write that would create one is refused
    # before it lands), but "rare" is not "impossible": legacy data
    # written before that check existed can still carry one, and the list
    # marker should not silently miss it just because the common case
    # doesn't produce it.
    has_record_error = serializers.SerializerMethodField()

    class Meta:
        model = Soul
        fields = [
            "id", "name", "current_state", "tenant_code", "civilization",
            "birth_date", "death_date", "merit_score", "demerit_score",
            "karmic_balance", "create_time", "date_problems", "has_date_warning",
            "has_record_error", "is_archived", "soup_taken_at",
        ]
        # 只在 `?show_archived=1` 时会是 true(默认列表排除已归档);Web 据此把那一行调灰、标「已归档」。
        read_only_fields = ["is_archived", "soup_taken_at"]

    def get_karmic_balance(self, obj) -> int | None:
        if is_viewer(self.context):
            return None
        return obj.karmic_balance

    @extend_schema_field(SoulDateProblemSerializer(many=True))
    def get_date_problems(self, obj):
        return _soul_level_date_problems(obj)

    def get_has_date_warning(self, obj) -> bool:
        birth = (obj.birth_year, obj.birth_month, obj.birth_day)
        death = (obj.death_year, obj.death_month, obj.death_day)
        for record in _this_lifes_records(obj):
            event = (record.event_year, record.event_month, record.event_day)
            problems = check_record_date(
                event, birth, death,
                ack_fingerprint=record.date_warning_ack_fingerprint or None,
            )
            if any(p.severity == WARNING and not p.acknowledged for p in problems):
                return True
        return False

    def get_has_record_error(self, obj) -> bool:
        birth = (obj.birth_year, obj.birth_month, obj.birth_day)
        death = (obj.death_year, obj.death_month, obj.death_day)
        for record in _this_lifes_records(obj):
            event = (record.event_year, record.event_month, record.event_day)
            problems = check_record_date(
                event, birth, death,
                ack_fingerprint=record.date_warning_ack_fingerprint or None,
            )
            if any(p.severity == ERROR for p in problems):
                return True
        return False

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if is_viewer(self.context):
            data.pop("merit_score", None)
            data.pop("demerit_score", None)
            data.pop("karmic_balance", None)
        # The detail's FieldPermission rules, on the list too (P-11): a hidden field is absent, as on the detail.
        # Worked out once per serializer — for a page that is the one child the ListSerializer reuses.
        if not hasattr(self, "_rule_hidden"):
            request = self.context.get("request")
            self._rule_hidden = hidden_fields(getattr(request, "user", None), "Soul", self.fields.keys())
        return withhold(data, self._rule_hidden, DROP)


class SoulTransitionSerializer(serializers.Serializer):
    """Serializer for state transition requests. A move to JUDGING is a death and hands the same body to
    `die` (SoulDieSerializer), so its `location` / `death_date` are part of this body too (2026-12-27: the
    schema left them out, so a generated client could not send them)."""
    new_state = serializers.ChoiceField(choices=SoulState.choices)
    reason = StrictTextField(max_length=500, required=False, default="")
    location = StrictTextField(max_length=255, allow_blank=True, required=False, trim_whitespace=False,
                               help_text="Only with new_state=JUDGING (as for /die/).")
    death_date = serializers.JSONField(required=False, allow_null=True,
                                       help_text="Only with new_state=JUDGING: \"YYYY-MM-DD\" or "
                                                 "{year, month?, day?} (BCE: negative year), as for /die/.")


class SettlementCorrectionSerializer(ReasonSerializer):
    """`POST /souls/{id}/correct_settlement/`: the reason goes into the event payload, not a 500-wide column."""
    reason = StrictTextField(max_length=1000, allow_blank=True, default="")


class SoulDieSerializer(serializers.Serializer):
    """`POST /souls/{id}/die/` (and `transition` to JUDGING, which hands over to it)."""
    location = StrictTextField(max_length=255, allow_blank=True, default="",  # Soul.death_location's width
                                     trim_whitespace=False)
    # Passed through to `Soul.die` (parse_historical_date): "YYYY-MM-DD" or {year, month, day}, BCE as a negative
    # year. A malformed one is its ValueError, answered 400 by the view.
    death_date = serializers.JSONField(required=False, allow_null=True,
                                       help_text="\"YYYY-MM-DD\" or {year, month?, day?} (BCE: negative year); "
                                                 "absent keeps the death date on file, else today.")


#: Upper bound on one `POST /souls/batch-recycle/`. Every id is a full
#: `Soul.delete_with_cascade` (the soul, its records, its pending judgments,
#: one audit row each) inside ONE transaction holding row locks, so the cap
#: bounds how long that transaction can run, not just the payload size.
SOUL_BATCH_RECYCLE_MAX = 100


class SoulBatchRecycleSerializer(serializers.Serializer):
    """Request body of `POST /souls/batch-recycle/`."""
    ids = serializers.ListField(
        child=serializers.UUIDField(),
        min_length=1,
        max_length=SOUL_BATCH_RECYCLE_MAX,
    )
    # Same column the single delete writes (SoftDeleteMixin.delete_reason,
    # max_length=500) — bounded here because PostgreSQL enforces the width
    # and SQLite does not.
    reason = serializers.CharField(max_length=500)

    def validate_ids(self, value):
        # Refused rather than de-duplicated: a duplicate means the caller's
        # selection is not what it thinks it is, and quietly recycling N-1
        # souls while reporting N would hide that.
        seen, duplicates = set(), []
        for pk in value:
            if pk in seen and pk not in duplicates:
                duplicates.append(pk)
            seen.add(pk)
        if duplicates:
            raise serializers.ValidationError(
                f"Duplicate ids: {', '.join(str(pk) for pk in duplicates)}."
            )
        return value


class SoulBatchRecycleEntrySerializer(serializers.Serializer):
    """One recycled soul. `cascade_id` is what `/recycle-bin/restore/` takes."""
    id = serializers.UUIDField()
    cascade_id = serializers.UUIDField()


class SoulBatchRecycleResultSerializer(serializers.Serializer):
    """200 body of `POST /souls/batch-recycle/`, in request order."""
    recycled = serializers.IntegerField()
    results = SoulBatchRecycleEntrySerializer(many=True)


#: The `code` of a refused batch. Pinned in SPECTACULAR_SETTINGS
#: ENUM_NAME_OVERRIDES as `SoulBatchRecycleErrorCodeEnum`.
SOUL_BATCH_RECYCLE_ERROR_CODES = [("not_found", "not_found"), ("not_deletable", "not_deletable")]


class SoulBatchRecycleErrorSerializer(ProblemSerializer):
    """404 / 409 body of `POST /souls/batch-recycle/`. Nothing was recycled.

    `error` is the same key the single delete's 409 uses; `code` is added so a
    client can branch without parsing prose. `ids` are the offending ones —
    every one of them, not just the first, so one round trip fixes the
    selection. `archivable` is present on 409 only, as on the single delete.
    """
    code = serializers.ChoiceField(choices=SOUL_BATCH_RECYCLE_ERROR_CODES)
    ids = serializers.ListField(child=serializers.UUIDField())
    archivable = serializers.BooleanField(required=False)


# ── CSV import (apps/souls/importer.py) ────────────────────────────────────

class SoulImportUploadSerializer(serializers.Serializer):
    """Multipart body of the two import endpoints: the CSV, nothing else."""
    # allow_empty_file: an empty upload must reach the importer, which names it `empty_file`;
    # DRF's own refusal carries no code the web can translate.
    file = serializers.FileField(allow_empty_file=True)


class SoulImportCellErrorSerializer(serializers.Serializer):
    field = serializers.CharField(help_text="CSV column the problem is in; `_row` for the row as a whole.")
    code = serializers.CharField(help_text="Stable machine-readable code; the web translates it.")


class SoulImportRowSerializer(serializers.Serializer):
    row = serializers.IntegerField(help_text="Line number in the file; the header is line 1.")
    status = serializers.ChoiceField(choices=["ok", "error"])
    values = serializers.DictField(child=serializers.CharField(allow_blank=True))
    errors = SoulImportCellErrorSerializer(many=True)


class SoulImportPreviewSerializer(serializers.Serializer):
    """200 of `…/import/preview/`; the 422 of `…/import/commit/` is `SoulImportRowsInvalidSerializer`."""
    total = serializers.IntegerField()
    ok_count = serializers.IntegerField()
    error_count = serializers.IntegerField()
    max_rows = serializers.IntegerField()
    rows = SoulImportRowSerializer(many=True)


class SoulImportRowsInvalidSerializer(ProblemSerializer, SoulImportPreviewSerializer):
    """422 `import_rows_invalid` of `…/import/commit/`: the preview's members on a problem; nothing written."""


class SoulImportCommitSerializer(serializers.Serializer):
    created = serializers.IntegerField()
    batch_id = serializers.UUIDField(help_text="Filter the list with `?import_batch=` to see this batch.")


class SoulRegionUpdateRowSerializer(serializers.Serializer):
    row = serializers.IntegerField(help_text="Line number in the file; the header is line 1.")
    status = serializers.ChoiceField(
        choices=["ok", "unchanged", "missing_identifier", "not_found", "duplicate_in_file", "invalid_origin_region"],
        help_text="`not_found` also covers another hall's soul — deliberately indistinguishable.",
    )
    values = serializers.DictField(child=serializers.CharField(allow_blank=True))
    old = serializers.CharField(allow_null=True, allow_blank=True, help_text="Stored value; blank is unknown.")
    new = serializers.CharField(allow_null=True, allow_blank=True, help_text="Value the row sets; blank is unknown.")
    clears_value = serializers.BooleanField(help_text="An `ok` row that turns a recorded EUROPE / ASIA into unknown.")
    duplicate_of = serializers.IntegerField(
        allow_null=True, help_text="For `duplicate_in_file`: the row of the first occurrence, which is the one used."
    )
    identifier = serializers.CharField(allow_blank=True, help_text="The soul_id / soul_code cell as written.")
    soul_name = serializers.CharField(
        allow_null=True,
        help_text="Whenever the identifier names a soul of this hall (also `invalid_origin_region` / "
        "`duplicate_in_file`); null for `not_found` / `missing_identifier` — never another hall's.",
    )


class SoulRegionUpdatePreviewSerializer(serializers.Serializer):
    """200 of `…/region-update/preview/`. Rows not `ok` / `unchanged` are the ones commit will skip."""
    total = serializers.IntegerField()
    changed_count = serializers.IntegerField()
    unchanged_count = serializers.IntegerField()
    skipped_count = serializers.IntegerField()
    clears_count = serializers.IntegerField(help_text="Rows that clear a recorded value; included in changed_count.")
    max_rows = serializers.IntegerField()
    rows = SoulRegionUpdateRowSerializer(many=True)


class SoulRegionUpdateCommitSerializer(serializers.Serializer):
    """200 of `…/region-update/commit/`. `rows` holds only the skipped rows, with their status."""
    updated = serializers.IntegerField()
    unchanged = serializers.IntegerField()
    skipped = serializers.IntegerField()
    rows = SoulRegionUpdateRowSerializer(many=True)


class SoulImportFileErrorSerializer(ProblemSerializer):
    """400: the file as a whole is unusable. Nothing was read or written."""
    columns = serializers.ListField(child=serializers.CharField(), required=False)
    max_rows = serializers.IntegerField(required=False)
    max_bytes = serializers.IntegerField(required=False)


class DedicationDecisionSerializer(serializers.Serializer):
    """`POST /souls/{id}/records/{record_id}/confirm/`."""

    decision = serializers.ChoiceField(choices=["CONFIRM", "REFUSE"])
    # 不予确认必填;案子已落印时确认也必填(补记的理由,录的时候写过就不用再写)。
    reason = StrictTextField(max_length=500, allow_blank=True, default="")


class SoulStationMoveSerializer(serializers.Serializer):
    """`POST /souls/{id}/station/`:挪到十三站的哪一站(docs/06 §一)。"""

    station = serializers.ChoiceField(choices=Soul.DiyuStation.choices)
    # 往回挪(到更早的一站)必须写(2026-11-21 用户决定);往前挪可省。规则在 `apps/souls/stations.py::move`。
    reason = serializers.CharField(required=False, allow_blank=True, default="", max_length=500)


class SoulStationRefusalSerializer(ProblemSerializer):
    pass
