"""
Soul record model — merit/demerit/judgment evidence attached to a soul.
"""
import logging
import uuid
from contextvars import ContextVar

from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import models

from apps.core.models import AuditUserFields
from apps.souls.dates import parse_historical_date, to_legacy_date
from apps.souls.models import Civilization, Soul
from apps.tenants.managers import TenantManager

logger = logging.getLogger(__name__)


class KarmaRecalculationError(Exception):
    """`SoulRecord.batch()` committed its records but the deferred recalculation failed for `soul_ids`."""

    def __init__(self, soul_ids):
        self.soul_ids = list(soul_ids)
        super().__init__(f"karma recalculation failed for {len(self.soul_ids)} soul(s): {', '.join(self.soul_ids)}")


#: Batch state: `(depth, deferred_soul_ids)`.
#:
#: A `ContextVar`, so two overlapping requests do not share it — the class
#: attributes this replaced were process-global, and the later batch's
#: `__enter__` wiped the earlier one's accumulated set. Default is a shared
#: empty frozenset-shaped `set()` that is never mutated: `__enter__` installs
#: a fresh one at depth 0, and `save()` only adds when depth > 0.
_BATCH: ContextVar = ContextVar("soulrecord_batch", default=(0, set()))


class RecordType(models.TextChoices):
    MERIT = "MERIT", "Merit"
    DEMERIT = "DEMERIT", "Demerit"
    JUDGMENT = "JUDGMENT", "Judgment Evidence"
    DISPOSITION = "DISPOSITION", "Disposition Record"


class RecordCategory(models.TextChoices):
    # Merit categories
    CHARITY = "CHARITY", "Charity / Generosity"
    COMPASSION = "COMPASSION", "Compassion / Kindness"
    HONESTY = "HONESTY", "Honesty / Integrity"
    COURAGE = "COURAGE", "Courage / Bravery"
    WISDOM = "WISDOM", "Wisdom / Knowledge"
    PIETY = "PIETY", "Piety / Devotion"
    # 超度回向 (2026-10-24): merit the living dedicate to the soul through a rite, entered by an officer.
    # MERIT only, and only while the soul is being judged or serving its sentence (SoulRecordSerializer).
    DEDICATION = "DEDICATION", "Dedication of merit"
    # 改判补偿 (2026-10-24): merit the system records when an appeal amends a verdict and part of the old
    # sentence had already been executed (apps/judgment/appeals.py). Never written through the API.
    COMPENSATION = "COMPENSATION", "Compensation for an amended verdict"
    # Demerit categories
    CRUELTY = "CRUELTY", "Cruelty / Violence"
    DECEPTION = "DECEPTION", "Deception / Lying"
    COWARDICE = "COWARDICE", "Cowardice"
    GREED = "GREED", "Greed / Avarice"
    BLASPHEMY = "BLASPHEMY", "Blasphemy / Impiety"
    MURDER = "MURDER", "Murder / Killing"
    OTHER = "OTHER", "Other"


#: The categories that belong to one side of the ledger; OTHER fits either. A new write must match its
#: `record_type` (`SoulRecordSerializer._check_category_side`); rows written before 2026-12-30 are left as they are.
MERIT_CATEGORIES = frozenset({
    RecordCategory.CHARITY, RecordCategory.COMPASSION, RecordCategory.HONESTY, RecordCategory.COURAGE,
    RecordCategory.WISDOM, RecordCategory.PIETY, RecordCategory.DEDICATION, RecordCategory.COMPENSATION,
})
DEMERIT_CATEGORIES = frozenset({
    RecordCategory.CRUELTY, RecordCategory.DECEPTION, RecordCategory.COWARDICE, RecordCategory.GREED,
    RecordCategory.BLASPHEMY, RecordCategory.MURDER,
})


class LifeStage(models.TextChoices):
    """When in the life a deed happened, when no date is known. Four members
    on purpose: a finer ladder would be a classification the sources do not
    make, and `event_year` already carries the precise answer when there is
    one. Translated via the `souls.life_stages` DomainEnum namespace."""
    CHILDHOOD = "CHILDHOOD", "Childhood"
    YOUTH = "YOUTH", "Youth"
    ADULTHOOD = "ADULTHOOD", "Adulthood"
    OLD_AGE = "OLD_AGE", "Old age"


class SinGravity(models.TextChoices):
    """Mortal or venial (docs/03_七宗罪与地狱惩罚.md §二; docs/01_欧洲天堂地狱整体架构.md §1.2-1.3).

    Only a European DEMERIT record carries it. A mortal sin unrepented at death is what sends a soul to hell
    (CCC 1033, docs/01 §1.3); a venial sin, or a mortal one confessed and absolved, leaves only the temporal
    punishment that purgatory purges (CCC 1030-1031, docs/01 §1.2). So the third member is not a third gravity:
    it is a mortal sin whose eternal punishment was remitted, which is the distinction the hell / purgatory
    decision actually turns on. Blank = unclassified, and the verdict is not checked against it.
    """
    MORTAL = "MORTAL", "大罪 · 未悔"
    MORTAL_ABSOLVED = "MORTAL_ABSOLVED", "大罪 · 已告解"
    VENIAL = "VENIAL", "小罪"


class EvidenceSource(models.TextChoices):
    """Where the record of a deed came from (司录 / witness / the soul's own
    account / other). Display only: the judgment desk's 采信 toggle is a ruling
    on each record, and the source is one input to that ruling, not a rule.
    Translated via the `souls.evidence_sources` DomainEnum namespace."""
    REGISTRY = "REGISTRY", "Registry"
    WITNESS = "WITNESS", "Witness"
    SELF_ACCOUNT = "SELF_ACCOUNT", "Self account"
    OTHER = "OTHER", "Other"


class Confirmation(models.TextChoices):
    """超度回向的确认(用户 2026-12-31,1-U1):录的人之外的另一名判官或管理员确认了才计分。空 = 不用确认的记录,
    和这一列之前写下的回向(照旧计分)。"""
    PENDING = "PENDING", "Pending"
    CONFIRMED = "CONFIRMED", "Confirmed"
    REFUSED = "REFUSED", "Refused"


#: The rows the ledger adds up: everything but a dedication nobody confirmed. Every sum over records filters by it.
COUNTED_Q = models.Q(confirmation__in=("", Confirmation.CONFIRMED))


class SoulRecord(AuditUserFields, models.Model):
    """
    Individual event/record attached to a soul.
    evidence_json stores flexible structured evidence.
    Inherits AuditUserFields for audit trail and soft delete.

    Batch mode: Use SoulRecord.batch() context manager to defer karma
    recalculation until the batch completes, avoiding O(N²) cascade.

    Usage:
        with SoulRecord.batch():
            for item in items:
                SoulRecord.objects.create(soul=soul, ...)
        # Karma recalculation runs once per unique soul here
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    soul = models.ForeignKey(
        Soul,
        on_delete=models.DO_NOTHING, db_constraint=False,
        related_name="records",
        db_index=False,  # (soul, …) below serve it
    )
    record_type = models.CharField(max_length=20, choices=RecordType.choices)
    category = models.CharField(
        max_length=20,
        choices=RecordCategory.choices,
        default=RecordCategory.OTHER,
        help_text="Standardized category for this record",
    )
    civilization = models.CharField(
        max_length=20,
        choices=Civilization.choices,
        default=Civilization.CHINESE,
        help_text=(
            "Derived from the soul's tenant on save (kept for query "
            "convenience). Not authoritative: routing and the ledger read "
            "`soul.civilization`, the property. This column exists so a "
            "report can filter records without joining Soul."
        ),
    )
    tenant = models.ForeignKey(
        "tenants.Tenant",
        on_delete=models.CASCADE,
        related_name="soul_records",
        db_index=False,  # (tenant, …) below serves it
        null=True,
        blank=True,
    )
    objects = TenantManager()
    description = models.TextField()
    weight = models.IntegerField(
        default=1,
        # The validators the help_text has been promising since this column
        # landed. `event_month` and `event_day` immediately below carry
        # Min/Max validators; `weight` -- the one field on this model that
        # arithmetic is done with -- carried none, and
        # `apps/souls/serializers.py` writes it straight through.
        #
        # Measured before this change:
        #     full_clean() accepted weight=-500   (help_text says 1-100)
        #     merit_score=-495  demerit_score=99  balance=-594
        #     LIFE pool = {'merit': -495.02, ..., 'unusable_merit': -495.02}
        # A negative-weight DEMERIT record drives `demerit_score` negative,
        # which makes the Egyptian `heart_weight` negative and
        # `heavier_than_feather` False -- a soul weighed lighter than the
        # feather by adding sins to it. There was no upper bound either, which
        # fed the bucket-overflow finding next door.
        #
        # 115 holds 64 records, weights 5..22, so this closes an input gap
        # rather than repairing live damage -- which is why no data migration
        # accompanies it.
        validators=[MinValueValidator(1), MaxValueValidator(100)],
        help_text="Significance weight (1-100). Affects karma calculation.",
    )
    # Historical (possibly BCE) event date — see apps.souls.dates.
    # `event_date` below is a compatibility property, not a real column.
    event_year = models.IntegerField(
        null=True, blank=True, help_text="Signed year the event occurred, e.g. -612 = 612 BCE",
    )
    event_month = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(12)]
    )
    event_day = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(31)]
    )
    # ── 零積不抵整發: the two inputs the rule needs, and nothing more ────────
    #
    # 《太微仙君功過格·凡例》 second sentence: 「零積之十功不能折一次之十過也」
    # — ten merits earned a fraction at a time do not discharge one fault worth
    # ten at a stroke. `apps/ledger/fungibility.py` implements the first half of
    # that 凡例 (offset only within a pool) and could not implement this half,
    # because 一次 is a count of occasions and nothing here counted them. These
    # are the two fields its `GRANULARITY_MISSING_INPUTS` named, added under the
    # names it chose so the join it described is the join that exists.
    #
    # BOTH NULLABLE, AND THE RULE ONLY FIRES WHEN BOTH ARE PRESENT ON BOTH
    # SIDES OF AN OFFSET. Every row written before this migration has neither,
    # and there is no backfill that would not be an invention — the reason four
    # proxies were refused in fungibility.py is that no existing column implies
    # an occasion count. A record missing either field is granularity-unknown
    # and nets exactly as it did before, which is stated in the reading rather
    # than left for a reader to infer.
    #
    # WHY THE CLAUSE AND NOT THE STATUTE. 救濟門#7 carries two granularities in
    # one article — 「百錢為一功」 against 「一錢散施，積至百錢為一功」 — so an
    # article reference cannot say which reading scored this deed. The clause
    # can: `payload_json["clauses"]` on the seeded Statute is a list of
    # {condition_zh, points}, and `points` is the per-occasion value that 一次
    # means.
    #
    # WHY `condition_zh` AND NOT AN INDEX. A positional index into that list
    # shifts if the corpus is re-transcribed, silently repointing every record
    # that used it. The condition text is verbatim from 正統道藏; it changes
    # only when the reading of the source changes, which is exactly when a
    # reference to it *should* break rather than quietly follow.
    # Which life this deed belongs to: `Soul.life_index` at the time it was
    # written, stamped in save(). The ledger sums one life at a time, so a
    # rebirth's 20% carry-over is not overwritten by the next recalculation
    # re-adding the whole previous life. Rows written before this column
    # existed were assigned to the life their soul was in at migration time
    # (souls/0034): the only assignment that leaves every score exactly as it
    # was that day.
    cycle = models.PositiveIntegerField(
        default=0,
        help_text="Life index this record belongs to; 0 is the first life.",
    )
    statute_clause = models.CharField(
        max_length=200, blank=True, default="",
        help_text=(
            "Which scoring clause this deed was scored under, as "
            "'<Statute.code>:<clause condition_zh>' — e.g. '救濟門#7:賑濟窮民百錢'. "
            "Blank means unknown, which makes this record granularity-blind."
        ),
    )
    occurrence_count = models.PositiveIntegerField(
        null=True, blank=True,
        help_text=(
            "How many separate occasions this row's weight covers. NOT a row "
            "count: one row may document a year of alms or three rows one "
            "killing. 1 means 一次 — earned or incurred at a stroke. Null means "
            "unknown, which makes this record granularity-blind."
        ),
    )

    # ── Which circle of Dante's Hell this deed belongs to, if any ──────────
    #
    # `_route_european` sorts by culpa — a magnitude ladder — and its own
    # docstring §3 says why: Dante does not layer Hell by how much wrong was
    # done. Virgil states the basis at Inf. XI.79-84 as Aristotle's
    # tripartition, and the wall of Dis is the poem's only real divider. The
    # ladder could not be replaced because nothing recorded a KIND.
    #
    # This is that field, and it cites rather than classifies. `EU-INF-*` is a
    # seeded corpus of 26 articles — the nine circles plus their seventeen
    # subdivisions — carrying `circle`, `kind` (girone/bolgia/zona), `index`,
    # the canto range, and the Aristotelian heading Virgil gives each. Citing
    # `EU-INF-C8-B2` says "eighth circle, second bolgia"; citing
    # `EU-INF-C9-Z1` says "Caina", which IS "treachery to kin". So the
    # vocabulary is the poem's, read off the corpus, and no taxonomy is
    # invented here.
    #
    # THAT DISTINCTION IS THE WHOLE POINT. docs/lore-verification/README.md §1
    # says completing the missing categories is "the one repair that is
    # certainly wrong", and 8308204 is what happened when it was tried — seven
    # Purgatorio terraces fitted to nine Inferno circles, three of them to
    # circles Dante gives them nowhere. A citation cannot make that mistake:
    # an article either exists in the corpus or the write is refused.
    #
    # TWO CIRCLES ARE DELIBERATELY NOT REACHABLE THIS WAY, and the corpus says
    # so itself by carrying `aristotle: None` for them. Limbo (C1) is not a sin
    # — it holds virtuous pagans and the unbaptised — and heresy (C6) is a
    # belief held in life rather than a deed done. Both are facts about a
    # person, so they live on `Soul`; see `baptism` and `denied_immortality`
    # there. A record citing either is refused on write.
    inferno_article = models.CharField(
        max_length=32, blank=True, default="",
        help_text=(
            "Which Inferno article this deed belongs under, as a Statute code "
            "in the EU-INF-* corpus — e.g. 'EU-INF-C7-G1' (seventh circle, "
            "first girone) or 'EU-INF-C9-Z1' (Caina). Blank means unclassified, "
            "which leaves the European router on its culpa ladder for this deed."
        ),
    )

    # 欧洲:大罪 / 小罪(2026-10-28)。`DispositionService.refuse_against_gravity` reads it at conclusion.
    sin_gravity = models.CharField(
        max_length=16, choices=SinGravity.choices, blank=True, default="",
        help_text=(
            "European DEMERIT only: MORTAL (unrepented at death), MORTAL_ABSOLVED (confessed and absolved) "
            "or VENIAL. Blank = unclassified."
        ),
    )

    # ── Structured citation, when, and provenance (V5) ─────────────────────
    #
    # `statute_clause` above cites a *clause* by its condition text for the
    # granularity rule and stays as it is. `statute` is the article-level
    # link the dossier shows, and it never travels alone: `save()` takes
    # `statute_snapshot` (apps/judgment/snapshot.record_snapshot — the same
    # rendering JudgmentCitation freezes at conclusion) the first time a
    # statute is set, and keeps it when the article's text is revised later.
    # A record cites what the article said when the deed was filed.
    statute = models.ForeignKey(
        "judgment.Statute",
        on_delete=models.PROTECT,
        related_name="soul_records",
        null=True,
        blank=True,
        help_text="Article this deed is filed under. Must share the soul's civilization.",
    )
    statute_snapshot = models.JSONField(
        null=True, blank=True,
        help_text=(
            "The cited article as it read when cited: statute_id, code, "
            "revision, effective_from, title/text per locale, source, hash, at. "
            "Taken by save(); never updated when the article changes."
        ),
    )
    life_stage = models.CharField(
        max_length=12, choices=LifeStage.choices, blank=True, default="",
        help_text="Which stage of the life the deed falls in; blank = unrecorded.",
    )
    evidence_source = models.CharField(
        max_length=12, choices=EvidenceSource.choices, blank=True, default="",
        help_text="Where this record came from; blank = unrecorded.",
    )
    evidence_note = models.TextField(
        blank=True, default="",
        help_text="Free text about the source, e.g. which witness or which register.",
    )

    is_milestone = models.BooleanField(
        default=False,
        help_text=(
            "Marks a turning point in the life. Display only — the lifecycle "
            "timeline stars and tints it. It does NOT change the deed's weight."
        ),
    )
    # The help_text used to promise "weight is doubled". Nothing ever doubled
    # it: LedgerService applies _decay_weight and nothing else. Restoring the
    # promise would have been the wrong repair on three counts. `weight` is
    # already settable on the same serializer, so a multiplier would be a
    # second, hidden way to set it — and ticking a display checkbox is a
    # surprising way to move an audited balance. The decay rate is per-tenant
    # configuration (see _decay_rate_for); a flat 2x applied identically to all
    # three cosmologies is the flattening this ledger exists to refuse. And the
    # field is already load-bearing as a marker: SoulLifecycleTimeline stars it.
    # LedgerServiceMilestoneTests pins the decision so it cannot drift back.
    confirmation = models.CharField(
        max_length=10, choices=Confirmation.choices, blank=True, default="",
        help_text="A dedication scores only once a second officer confirmed it; blank = needs no confirmation.",
    )
    confirmation_asked_by = models.ForeignKey(
        "authentication.User", on_delete=models.DO_NOTHING, db_constraint=False,
        null=True, blank=True, related_name="asked_dedications",
        help_text="Who entered (or last changed) the dedication; that officer may not confirm it.",
    )
    confirmation_decided_by = models.ForeignKey(
        "authentication.User", on_delete=models.DO_NOTHING, db_constraint=False,
        null=True, blank=True, related_name="decided_dedications",
    )
    confirmation_decided_at = models.DateTimeField(null=True, blank=True)
    confirmation_note = models.CharField(max_length=500, blank=True, default="", help_text="Why it was refused.")
    late_reason = models.CharField(
        max_length=500, blank=True, default="",
        help_text="Why this record was filed or changed after the case was sealed; blank = it was not.",
    )

    evidence_json = models.JSONField(default=dict, blank=True)
    recorded_at = models.DateTimeField(auto_now_add=True)

    # Acknowledgment of the `event_after_death` DateProblem WARNING — see
    # apps.souls.dates. There is no persistent "problem" row anywhere in
    # this system; DateProblems are computed fresh on every request. So
    # "acknowledged" cannot be a bare boolean: if it were, editing the
    # soul's death_date (or this record's event_date) later would silently
    # keep hiding a warning that is now about a *different* pair of dates
    # than the one an operator actually reviewed. These three fields
    # record who/when, plus a fingerprint of exactly the two values the
    # warning depends on, so a later mismatch makes the acknowledgment
    # stop applying instead of lying. See
    # apps.souls.dates.date_warning_fingerprint and
    # SoulViewSet.acknowledge_record_date_warning.
    date_warning_acknowledged_by = models.ForeignKey(
        "authentication.User",
        on_delete=models.DO_NOTHING, db_constraint=False,
        null=True,
        blank=True,
        related_name="acknowledged_soul_record_date_warnings",
        help_text=(
            "Who acknowledged this record's event_after_death warning, if "
            "anyone. Always set from the acknowledging request's "
            "authenticated user, never from client-supplied data."
        ),
    )
    date_warning_acknowledged_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="When the event_after_death warning was acknowledged.",
    )
    date_warning_ack_fingerprint = models.CharField(
        max_length=64,
        blank=True,
        default="",
        help_text=(
            "Snapshot of (event_date, soul.death_date) at acknowledgment "
            "time — see apps.souls.dates.date_warning_fingerprint. If "
            "either date has since changed, this no longer matches the "
            "live fingerprint: the acknowledgment stops applying and the "
            "warning reappears. Not cleared automatically — see the "
            "acknowledge endpoint's docstring for why."
        ),
    )

    # Batch state lives in a contextvar, not on the class.
    #
    # It was two class attributes. Three things were wrong with that:
    #
    # 1. `__exit__` cleared `cls._deferred_soul_ids` — **a name that does not
    #    exist**. The real attribute is `_deferred_souls`. That line created a
    #    new attribute on the class and left the real set full; measured
    #    2026-08-29, one enter/exit conjures the attribute out of nothing.
    # 2. Class attributes are shared by every request in the process. Two
    #    overlapping batches and the later `__enter__` **wipes the earlier
    #    one's accumulated set** — those souls' karma is never recalculated,
    #    the denormalised scores stay stale, and nothing raises.
    # 3. `__exit__` set `_batch_mode = False` unconditionally, so a nested
    #    `with SoulRecord.batch():` turned batching off for the outer block on
    #    the inner block's exit.
    #
    # A `ContextVar` is per-task under ASGI and per-thread under WSGI; the
    # depth counter makes nesting behave. `_BATCH` holds `(depth, souls)` —
    # one variable so the two can never be updated out of step.

    class Meta:
        ordering = ["-recorded_at"]
        verbose_name = "Soul Record"
        verbose_name_plural = "Soul Records"
        indexes = [
            models.Index(fields=["soul", "record_type"], name="idx_soulrecord_soul_type"),
            models.Index(fields=["soul", "recorded_at"], name="idx_soulrecord_soul_date"),
            models.Index(fields=["tenant", "recorded_at"], name="idx_soulrecord_tenant_date"),
            models.Index(fields=["record_type"], name="idx_soulrecord_type"),
            models.Index(fields=["civilization"], name="idx_soulrecord_civ"),
            models.Index(fields=["soul", "cycle"], name="idx_soulrecord_soul_cycle"),
        ]

    def __str__(self):
        return f"{self.record_type}: {self.description[:50]}"

    @property
    def counts(self) -> bool:
        """Whether the ledger adds this row up (`COUNTED_Q`, for a row in hand)."""
        return self.confirmation in ("", Confirmation.CONFIRMED)

    @property
    def event_date(self):
        """Legacy DateField-shaped accessor. Not a stored column — see
        event_year/event_month/event_day. Returns None for BCE or
        year-only events (they can't be represented as datetime.date)."""
        return to_legacy_date(self.event_year, self.event_month, self.event_day)

    @event_date.setter
    def event_date(self, value):
        self.event_year, self.event_month, self.event_day = parse_historical_date(value)

    @classmethod
    def batch(cls):
        """Context manager for batch record creation.
        Defers karma recalculation until the batch completes.

        Usage:
            with SoulRecord.batch():
                for item in items:
                    SoulRecord.objects.create(soul=soul, ...)

        Reentrant: only the outermost block flushes. Concurrent callers do not
        see each other's deferred souls — see the note on `_BATCH` above.
        """

        class BatchContext:
            def __enter__(self_batch):
                depth, souls = _BATCH.get()
                self_batch._token = _BATCH.set(
                    (depth + 1, souls if depth else set())
                )
                return self_batch

            def __exit__(self_batch, exc_type, exc_val, exc_tb):
                depth, souls = _BATCH.get()
                outermost = depth <= 1
                _BATCH.reset(self_batch._token)
                if outermost:
                    # Flush even when the block is unwinding on an exception:
                    # rows already committed inside it have stale denormalised
                    # scores either way, and leaving them stale is the quieter
                    # of the two failures.
                    failed = cls._flush_karma_recalculations(souls)
                    if failed and exc_type is None:
                        # The block's own exception, if any, is the one to surface; the failures are already
                        # logged and marked either way.
                        raise KarmaRecalculationError(failed)
                return False

        return BatchContext()

    @classmethod
    def _flush_karma_recalculations(cls, soul_ids=None):
        """Run karma recalculation once per unique soul; return the ids whose recalculation FAILED.

        Runs after the batch's records have committed (user decision 2026-10-10: stays outside the transaction),
        so a failure cannot undo them. It is therefore never silent: logged with the soul id, the soul is marked
        `needs_ledger_recalculation` (the periodic ledger task recalculates it and clears the mark), and the
        remaining souls are still flushed. `batch().__exit__` raises `KarmaRecalculationError` with the ids.
        """
        from apps.ledger.services import LedgerService
        if soul_ids is None:
            soul_ids = _BATCH.get()[1]
        failed = []
        for soul_id in soul_ids:
            try:
                soul = Soul.objects.get(pk=soul_id)
                LedgerService.recalculate_soul_ledger(soul)
            except Soul.DoesNotExist:
                pass
            except Exception:
                logger.exception("deferred karma recalculation failed for soul %s; marked for recalculation", soul_id)
                failed.append(str(soul_id))
                try:
                    Soul.all_objects.filter(pk=soul_id).update(needs_ledger_recalculation=True)
                except Exception:
                    logger.exception("could not mark soul %s as needing recalculation", soul_id)
        return failed

    def save(self, *args, **kwargs):
        is_new = self._state.adding
        # Auto-populate tenant from soul if not set
        if self.tenant is None and self.soul_id is not None:
            self.tenant = self.soul.tenant
        # …and the civilization, which the help_text has claimed since the
        # column was added and **no code performed**. `default=CHINESE` meant a
        # record on a Greek soul was stamped CHINESE, forever, and the only
        # writer was a client PATCHing the serializer's writable field. There
        # is an index on this column; it indexed a wrong answer.
        #
        # Derived from `soul.civilization` (the property, which reads the
        # tenant code) rather than from `self.tenant`: they agree by
        # construction, and going through the property keeps one definition of
        # the mapping instead of two.
        if self.soul_id is not None:
            self.civilization = self.soul.civilization
        # Snapshot the cited article once, on first citation; a later change
        # of statute re-snapshots, a cleared statute clears it. A bare FK
        # with no snapshot is never stored.
        if self.statute_id is None:
            self.statute_snapshot = None
        elif (self.statute_snapshot or {}).get("statute_id") != str(self.statute_id):
            from django.utils import timezone

            from apps.judgment.snapshot import record_snapshot
            self.statute_snapshot = record_snapshot(self.statute, timezone.now())
        # Stamp the life on insert. A caller may pass cycle explicitly;
        # 0 is also the default, so 0 on a reborn soul means "unspecified"
        # and is filled in -- there is no write path that files a deed
        # under a life that already ended.
        # (2026-10-08: the statute-snapshot block above was once inserted so that this landed
        # inside its `elif`, and a deed was stamped with its life only when it cited a statute.)
        if is_new and self.cycle == 0:
            self.cycle = self.soul.life_index
        from django.db import transaction

        # The record, the recalculation it triggers and that recalculation's KARMA_RECALCULATED event are one
        # unit: a failed event insert un-files the deed.
        with transaction.atomic():
            super().save(*args, **kwargs)
            if is_new:
                depth, souls = _BATCH.get()
                if depth:
                    # Defer karma recalculation until batch completes
                    souls.add(self.soul_id)
                else:
                    self._update_soul_karma()

    def _update_soul_karma(self):
        """Recalculate karma. Uses cache debounce only for bulk operations."""
        from apps.ledger.services import LedgerService
        LedgerService.recalculate_soul_ledger(self.soul)
