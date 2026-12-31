"""
REST serializers for Disposition app.
"""
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.core.archive import ARCHIVE_FIELDS, ArchiveSerializerMixin
from apps.core.field_permissions import FieldPermissionMixin, SoulFieldRulesMixin
from apps.core.locale import locale_from_context
from apps.core.tenant_fields import same_tenant_or_404_message, tenant_scoped
from apps.disposition.default_terms import MAX_TERM_YEARS, default_term_years, is_long_term
from apps.disposition.expiry import effective_term_start, releasable, term_end
from apps.disposition.models import Disposition, DispositionSection
from apps.judgment.models import Verdict
from apps.sentence_plan.services import after_terms
from apps.souls.dates import ERROR, check_term_start, to_representation
from apps.souls.fields import HistoricalDateField
from apps.souls.models import SoulState


class AfterTermSerializer(serializers.Serializer):
    """`sentence_plan.services.after_terms`: what comes after a served term. `tenant_code` only with NEXT_STOP."""

    code = serializers.ChoiceField(choices=["REBIRTH", "SETTLED", "OPEN_JUDGMENT", "REQUEST_PENDING", "NEXT_STOP"])
    tenant_code = serializers.CharField(allow_null=True)


class DispositionSerializer(ArchiveSerializerMixin, FieldPermissionMixin, SoulFieldRulesMixin, serializers.ModelSerializer):
    # What the disposition quotes from its soul follows the Soul field rules (SoulFieldRulesMixin, P-11).
    soul_field_keys = {"soul_name": "name", "soul_state": "current_state", "after_term": "current_state"}
    soul_name =serializers.CharField(source="soul.name", read_only=True)
    realm_code = serializers.CharField(source="destination_realm.realm_code", read_only=True)
    # `get_localized_name`, not `name_en`.
    #
    # This was `source="destination_realm.name_en"`, so every reader of a
    # disposition saw the English realm name regardless of locale — a zh-Hans
    # user too, not only an egy one. It is the same defect as the missing
    # `Accept-Language` header, one layer down: the row carried a name column
    # rather than *the* name.
    realm_name = serializers.SerializerMethodField()
    # Backed by term_start_year/month/day (BCE-capable), the same way a soul's
    # birth_date is — a term that began in 399 BCE is the case the three
    # columns exist for. See apps.souls.fields.HistoricalDateField.
    term_start = HistoricalDateField(prefix="term_start")
    # 行程拓扑契约的 `disposition.realm_id`。**不是新列**:就是 `destination_realm`
    # 的主键,在契约的名字下再给一次。只读 —— 写仍然走 `destination_realm`,
    # 那里有租户校验。
    realm_id = serializers.UUIDField(source="destination_realm_id", read_only=True, allow_null=True)
    # 刑期走完的那一天 —— 与每日期满检查同一个算法(apps/disposition/expiry.py),
    # 页面的刑期条读它,不自己拿 term_start + sentence_years 再算一遍。
    # null:永久刑,或没记刑期,或既没记起算日也没执行。
    term_end = serializers.SerializerMethodField()
    # 产生这份处置的判决。`judgment` 为空(外地节点的处置,或审判被硬删)时为 null。
    verdict = serializers.ChoiceField(
        choices=Verdict.choices, source="judgment.verdict", read_only=True, allow_null=True
    )
    # 裁决叫什么看它:炼狱在欧洲叫炼狱,在地府叫存疑。
    judgment_civilization = serializers.CharField(source="judgment.civilization", read_only=True, allow_null=True)
    # 灵魂**现在**的状态,不是处置当时的。「期满」段用 `soul_reborn` 藏起已经转世的灵魂;
    # `soul_state` 给页面显示用。
    soul_state = serializers.ChoiceField(
        choices=SoulState.choices, source="soul.current_state", read_only=True
    )
    soul_reborn = serializers.SerializerMethodField()
    section = serializers.ChoiceField(
        choices=DispositionSection.choices, read_only=True,
    )

    # 第十殿的六道建议(用户 2026-10-27,docs/07 §四):地府的处置按结案时的功过快照给一条去向,转世时官员可改。
    # 别的文明没有六道,为 null。
    suggested_rebirth_form = serializers.SerializerMethodField()
    # 为什么现在还不能执行(用户 2026-10-29:原审的审批流程走完才执行):`weighing.unfinished_flow` 的码,
    # 与 `POST …/execute/` 的 409 同一个;能执行或已执行为 null。页面据此把「执行」置灰并写明原因。
    flow_waiting = serializers.SerializerMethodField()

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_flow_waiting(self, obj) -> str | None:
        if obj.is_executed:
            return None
        from apps.judgment.weighing import unfinished_flow

        # 列表的 queryset 注解了流程状态(`judgment_flow_status`,views.py);单条响应没有注解,才退回一次查询。
        if hasattr(obj, "judgment_flow_status"):
            return unfinished_flow(obj, flow_status=obj.judgment_flow_status)
        return unfinished_flow(obj)

    # 「期满释放」可点:已执行、不是永久、还没记期满,期满日已到(与每日检查同一条判定,`expiry.releasable`)。
    # 页面不自己比日期。受刑中(执行了、期满日未到)的行显示「服刑中 · 至 `term_end`」。
    can_release = serializers.SerializerMethodField()
    # 这扇门没写刑期时的默认年数(2026-10-29,`default_terms`):页面在 `sentence_years` 等于它时标「默认 · 可改」。
    default_term_years = serializers.SerializerMethodField()

    #: 刑期超过这扇门默认的 10 倍时必填(用户 2027-01-01),记进 `notes`。
    term_reason = serializers.CharField(write_only=True, required=False, allow_blank=True, max_length=500)

    # 期满之后轮到什么(2026-12-30):候转世才「安排轮回」,其余写明卡在哪。没期满为 null。
    after_term = serializers.SerializerMethodField()

    @extend_schema_field(AfterTermSerializer(allow_null=True))
    def get_after_term(self, obj):
        if obj.expired_at is None:
            return None
        if not hasattr(self, "_after_terms"):  # the whole page at once, not a query per row
            rows = self.parent.instance if isinstance(self.parent, serializers.ListSerializer) else [obj]
            self._after_terms = after_terms([row.soul for row in rows if row.expired_at is not None])
        code, tenant_code = self._after_terms.get(obj.soul_id, (None, None))
        return {"code": code, "tenant_code": tenant_code} if code else None

    def get_default_term_years(self, obj) -> int | None:
        realm = obj.destination_realm
        return default_term_years(realm.realm_code if realm else "", is_eternal=obj.is_eternal)

    def get_can_release(self, obj) -> bool:
        return releasable(obj)

    def get_suggested_rebirth_form(self, obj) -> str | None:
        from apps.reincarnation.models import suggested_rebirth_form
        from apps.souls.models import Civilization

        soul = obj.soul
        if soul.civilization != Civilization.CHINESE:
            return None
        judgment = obj.judgment
        balance = judgment.concluded_balance if judgment is not None else None
        return suggested_rebirth_form(soul.karmic_balance if balance is None else balance)

    @extend_schema_field(HistoricalDateField(prefix="term_end"))
    def get_term_end(self, obj):
        if obj.is_eternal:
            return None
        end = term_end(
            effective_term_start(
                (obj.term_start_year, obj.term_start_month, obj.term_start_day), obj.executed_at,
            ),
            obj.sentence_years,
            obj.lost_days,
        )
        return to_representation(*end) if end else None

    @extend_schema_field(serializers.BooleanField(
        help_text="The soul has been reborn since the life this disposition belongs to.",
    ))
    def get_soul_reborn(self, obj) -> bool:
        # 这份处置所属的那一世之后有没有 `cycle_count` 更大的转生记录。列表的 queryset
        # 用一个子查询把它注进来(`soul_reborn_flag`,见 views.py);单条响应
        # (execute / archive)没有注解,才退回一次查询。
        flag = getattr(obj, "soul_reborn_flag", None)
        if flag is not None:
            return bool(flag)
        return obj.soul.reincarnations.filter(cycle_count__gt=obj.cycle).exists()

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_realm_name(self, obj) -> str | None:
        realm = obj.destination_realm
        if realm is None:
            return None
        return realm.get_localized_name(locale_from_context(self.context))

    validate_judgment = tenant_scoped("judgment")
    validate_destination_realm = tenant_scoped("destination_realm")

    class Meta:
        model = Disposition
        fields = [
            "id", "soul", "soul_name", "judgment", "destination_realm",
            "realm_id", "realm_code", "realm_name", "memory_reset", "is_eternal",
            "sentence_years", "term_start", "is_executed", "executed_at",
            "notes", "created_at", "sentence_node_id",
            "expired_at", "term_end", "section", "verdict", "judgment_civilization", "soul_state", "soul_reborn",
            "suggested_rebirth_form", "flow_waiting", "can_release", "default_term_years", "after_term",
            "term_reason", *ARCHIVE_FIELDS,
        ]
        extra_kwargs = {"sentence_years": {"min_value": 0, "max_value": MAX_TERM_YEARS}}
        # This serializer had no `read_only_fields` at all. Measured
        # 2026-08-29, a MODERATOR could `PATCH {"is_executed": true,
        # "executed_at": ...}` and get a 200: the row then reads EXECUTED while
        # the soul was never routed, never SETTLED, never REINCARNATING -- and
        # the real `POST .../execute/` afterwards returns 400 "Already
        # executed", so the soul is stuck in DISPOSED permanently. The same
        # PATCH could re-point `destination_realm` after the fact, i.e. change
        # where a sentence was served after it was served.
        #
        # `apps/reincarnation/views.py` already documented this exact shape for
        # ReincarnationSerializer and characterized it in
        # tests/test_perm_write_snapshot_outside_matrix.py. Disposition's copy
        # was never written down. A shape that has been diagnosed once is worth
        # grepping for.
        read_only_fields = [
            *ARCHIVE_FIELDS, "id", "is_executed", "executed_at", "created_at", "sentence_node_id",
            # 只由期满检查写(apps/disposition/expiry.py),理由同上面的 is_executed。
            "expired_at",
        ]

    def validate_soul(self, value):
        """A disposition may only be recorded against a soul in this tenant and the caller's data scope
        (`apps/core/tenant_fields.py`; the hand-written copy here checked the hall only — refactor audit 2026-11-08).

        (Re-pointing a filed disposition at another soul is refused outright since
        2026-10-29 — `_validate_fixed_columns`; this check is the create path.)
        """
        if self.context.get("request") is None:
            # Serializer used directly, outside a request -- the term-start
            # rules still apply; there is no tenant to check against.
            return value
        return same_tenant_or_404_message(value, self.context, "soul")

    def validate(self, attrs):
        """Refuse a term start that contradicts the soul it is recorded against.

        This is the write path the two rules in `apps.souls.dates` exist for.
        Adding the column and adding its rules in separate passes would leave a
        window in which a contradictory date could be written with nothing
        going red, and a date already in the database is not fixed by a rule
        that arrives later — it is grandfathered past it.

        ERRORs are raised as non-field errors, for the reason
        `apps/souls/serializers.py::_reject_errors` gives: every one of these
        rules is about two facts, and naming one field as the culprit asserts
        which of the two is wrong. `term_start_before_death` may equally be a
        mis-typed death year on the soul.

        Both current rules are ERROR-severity so nothing is dropped here, but
        the filter is written as a filter rather than as `if problems` on
        purpose — `check_term_start` returns `DateProblem`s in the same shape
        the soul and record checks do, and a WARNING added there later must not
        start refusing writes just because this call site never distinguished
        them.
        """
        self._validate_fixed_columns(attrs)
        self._validate_term_length(attrs)
        touches_term_start = "term_start_year" in attrs
        touches_soul = "soul" in attrs
        if not (touches_term_start or touches_soul):
            # A PATCH that mentions neither leaves both alone, exactly as
            # `apps/souls/serializers.py::_touches_dates` does for a soul's
            # dates and for the reason stated there: refusing to let anyone
            # edit this row's `notes` until a pre-existing bad date is fixed
            # turns a data problem into a locked record, and the operator most
            # likely to notice the bad date is the one editing the row.
            #
            # `touches_soul` is here because re-pointing a disposition at a
            # different soul can create the contradiction without the date
            # moving at all — the other half of the pair is what changed.
            return attrs

        if touches_term_start:
            term_start = (
                attrs.get("term_start_year"),
                attrs.get("term_start_month"),
                attrs.get("term_start_day"),
            )
        elif self.instance is not None:
            term_start = (
                self.instance.term_start_year,
                self.instance.term_start_month,
                self.instance.term_start_day,
            )
        else:
            term_start = (None, None, None)

        soul = attrs.get("soul") or (self.instance.soul if self.instance else None)
        if soul is None or term_start[0] is None:
            return attrs

        executed = attrs.get(
            "is_executed",
            self.instance.is_executed if self.instance else False,
        )
        problems = check_term_start(
            term_start,
            (soul.death_year, soul.death_month, soul.death_day),
            soul.current_state,
            term_executed=executed,
        )
        messages = [p.message for p in problems if p.severity == ERROR]
        if messages:
            raise serializers.ValidationError(messages)
        return attrs

    def _validate_fixed_columns(self, attrs):
        """rbac-be1 M3 (2026-10-29): whose disposition this is and which judgment it carries out are fixed once
        filed — re-pointing moved a sentence onto another soul with one PATCH; a mis-filed one is withdrawn and filed
        again. Once executed the soul has gone where `destination_realm` said, so that is fixed too. On create, the
        judgment must be the soul's."""
        instance = self.instance
        if instance is None:
            judgment, soul = attrs.get("judgment"), attrs.get("soul")
            if judgment is not None and soul is not None and judgment.soul_id != soul.pk:
                raise serializers.ValidationError({"judgment": "This judgment is not this soul's."},
                                                  code="judgment_not_this_souls")
            return
        fixed = {"soul": "soul_id", "judgment": "judgment_id"}
        if instance.is_executed:
            fixed["destination_realm"] = "destination_realm_id"
        changed = [f for f, column in fixed.items()
                   if f in attrs and getattr(attrs[f], "pk", None) != getattr(instance, column)]
        if changed:
            raise serializers.ValidationError(
                {f: "Not changeable once the disposition is filed (destination: once executed)." for f in changed},
                code="disposition_fixed")
        # 挂在受刑计划节点上的处置(F-DISP-04,2026-11-12):去处与刑期是计划的,节点、计划、行程与发落规则
        # (Q5、`resolve_placement`)都按它们排。PATCH 只改这一行,于是执行后改空刑期 / 改成永久让站永远 ACTIVE,
        # 期满后延长把已离开的灵魂挡在转世前,执行前改成永久绕过 Q5。这些改动走受刑计划的变更请求。
        on_plan = {
            "destination_realm": lambda v: getattr(v, "pk", None) != instance.destination_realm_id,
            **{f: (lambda v, f=f: v != getattr(instance, f)) for f in (
                "sentence_years", "is_eternal", "memory_reset", "term_start_year", "term_start_month", "term_start_day")},
        }
        touched = [f for f, differs in on_plan.items() if f in attrs and differs(attrs[f])]
        if touched:
            from apps.sentence_plan.services import SentencePlanService

            if SentencePlanService.node_for_disposition(instance) is not None:
                raise serializers.ValidationError(
                    {f: "This disposition is a stop of a sentence plan; change it through a plan request."
                     for f in touched}, code="on_sentence_plan")

    def _validate_term_length(self, attrs):
        """写了一个超过默认 10 倍的刑期,要一并写理由;理由并进 `notes`。上限在 `Meta.extra_kwargs`。"""
        reason = attrs.pop("term_reason", "").strip()
        years, row = attrs.get("sentence_years"), self.instance
        if years is None or (row is not None and years == row.sentence_years):
            return
        realm = attrs.get("destination_realm", row.destination_realm if row else None)
        if not is_long_term(years, realm.realm_code if realm else ""):
            return
        if not reason:
            raise serializers.ValidationError(
                {"term_reason": "A term over ten times this realm's default needs a written reason."},
                code="long_term_reason_required")
        notes = attrs.get("notes", row.notes if row else "")
        attrs["notes"] = f"{notes}\n{reason}".strip()

    #: The columns a term is made of. Changing any of them on an expired row may
    #: move its end past today (see `update`).
    TERM_FIELDS = frozenset({
        "sentence_years", "is_eternal", "term_start_year", "term_start_month", "term_start_day",
    })

    def update(self, instance, validated_data):
        """An expired disposition whose term is extended past today is serving
        again: `expired_at` is cleared in the same write (产品负责人 2026-09-25).
        Only when a term column is written — see `reopen_if_term_extended` for
        which new terms count as extended."""
        from apps.disposition.expiry import reopen_if_term_extended

        instance = super().update(instance, validated_data)
        if self.TERM_FIELDS & validated_data.keys() and reopen_if_term_extended(instance):
            instance.save(update_fields=["expired_at"])
        return instance


class DispositionExecuteSerializer(serializers.Serializer):
    new_identity = serializers.CharField(required=False, default="")
