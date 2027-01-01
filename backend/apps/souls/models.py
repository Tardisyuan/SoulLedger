"""
Soul core model + state machine.
"""
import logging
import uuid
from typing import TYPE_CHECKING

from django.core.validators import MaxValueValidator, MinValueValidator, RegexValidator
from django.db import models

from apps.core.archive import ArchivableMixin
from apps.core.civilization import (  # noqa: F401  re-exported
    CIVILIZATION_TENANT,
    TENANT_CIVILIZATION,
    UNKNOWN_CIVILIZATION,
    Civilization,
)
from apps.core.dates import hall_today
from apps.core.locale import in_request_language
from apps.core.models import AuditUserFields
from apps.souls import acheron
from apps.souls.dates import (
    ERROR,
    check_not_future,
    check_soul_dates,
    last_day_of,
    lifespan_years,
    parse_historical_date,
    to_legacy_date,
)
from apps.souls.querysets import SoulManager, SoulQuerySet

if TYPE_CHECKING:  # the annotation on Soul.die only; judgment imports souls, so not at runtime
    from apps.judgment.models import Judgment

logger = logging.getLogger(__name__)


class DeathDateError(ValueError):
    """The death `Soul.die` would record contradicts the soul's birth (`apps.souls.dates.check_soul_dates`).
    `code`: that check's own (`death_before_birth`, `implausible_lifespan`), or `death_in_future`."""

    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class DiyuStation(models.TextChoices):
    TUDI_TEMPLE = "TUDI_TEMPLE", "土地庙"
    YELLOW_SPRINGS_ROAD = "YELLOW_SPRINGS_ROAD", "黄泉路"
    WANGXIANG_TERRACE = "WANGXIANG_TERRACE", "望乡台"
    EVIL_DOG_VILLAGE = "EVIL_DOG_VILLAGE", "恶狗岭"
    GOLDEN_ROOSTER_HILL = "GOLDEN_ROOSTER_HILL", "金鸡山"
    WILD_GHOST_VILLAGE = "WILD_GHOST_VILLAGE", "野鬼村"
    MIHUN_HALL = "MIHUN_HALL", "迷魂殿"
    OFFERING_PAVILION = "OFFERING_PAVILION", "供养阁"
    GHOST_FORT = "GHOST_FORT", "鬼界堡"
    FENGDU_CITY = "FENGDU_CITY", "酆都城"
    EIGHTEEN_HELLS = "EIGHTEEN_HELLS", "十八层地狱"
    LOTUS_TERRACE = "LOTUS_TERRACE", "莲花台"
    HUANHUN_CLIFF = "HUANHUN_CLIFF", "还魂崖"


class Continent(models.TextChoices):
    DONGSHENG = "DONGSHENG", "东胜神洲"
    NANZHAN = "NANZHAN", "南瞻部洲"
    XINIU = "XINIU", "西牛贺洲"
    BEIJULU = "BEIJULU", "北俱卢洲"


class SoulState(models.TextChoices):
    ALIVE = "ALIVE", "Alive"
    JUDGING = "JUDGING", "Under Judgment"
    DISPOSED = "DISPOSED", "Disposed"
    REINCARNATING = "REINCARNATING", "Reincarnating"
    # Where a soul stops. Two of the four cosmologies modelled here have no next
    # life: Egyptian judgment ends at Aaru or in Ammit's jaws, and European
    # (Dante) judgment ends at Heaven, Hell, or Purgatory-then-Heaven — the
    # Purgatorio empties upward, never back into a new birth. (Diyu has one, and
    # so does Plato's circuit: Republic X 617d-620d.) Every executed
    # disposition used to move its soul to REINCARNATING regardless, so a soul
    # admitted to the Field of Reeds was labelled as queued for a rebirth its
    # cosmology does not have. The rebirth *machinery* already refused those
    # souls (REBIRTH_CAPABLE_CIVILIZATIONS in apps/ledger/services.py); it was
    # only the label that lied, and a label that lies is what the dashboards
    # and the state filters read.
    #
    # "Settled" in the ledger sense — the account is closed — rather than
    # "at rest" or "eternal", which would be false for a soul Ammit has
    # devoured. What Aaru and the Devourer have in common is not peace; it is
    # that nothing further is owed either way.
    SETTLED = "SETTLED", "Settled (Final)"
    LOST = "LOST", "Lost/Suspended"


class Soul(ArchivableMixin, AuditUserFields, models.Model):
    """
    Core soul entity. All other records link back to a Soul.
    Civilization is now derived from tenant FK.

    Deletion (Stage 4 §4.7): a soul with no concluded judgment can still be
    soft-deleted, cascading to its karma/demerit records (SoulRecord) and any
    pending (verdict-less) judgments under one delete_cascade_id — see
    delete_with_cascade() and apps.core.recycle_bin. Once any judgment on
    this soul has a verdict, the soul is archivable instead: see
    has_concluded_judgment and ArchivableMixin.archive().
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=255)
    current_state = models.CharField(
        max_length=20,
        choices=SoulState.choices,
        default=SoulState.ALIVE,
    )
    # Historical (possibly BCE) dates, stored as signed year + optional
    # month/day rather than a DateField — see apps.souls.dates for the
    # year-0 convention. `birth_date`/`death_date` below are compatibility
    # properties, not real columns.
    birth_year = models.IntegerField(null=True, blank=True)
    birth_month = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(12)]
    )
    birth_day = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(31)]
    )
    death_year = models.IntegerField(null=True, blank=True)
    death_month = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(12)]
    )
    death_day = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(31)]
    )
    # 阳寿 / 生死簿 (2026-10-24, 地府 only): the date this life was allotted to end, entered by an officer.
    # A death registered before it is untimely (横死): the soul waits in 枉死城 and its judgment cannot be
    # claimed until this date (Soul.die). Empty = not recorded, judged as usual.
    fated_death_year = models.IntegerField(null=True, blank=True)
    fated_death_month = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(12)]
    )
    fated_death_day = models.SmallIntegerField(
        null=True, blank=True, validators=[MinValueValidator(1), MaxValueValidator(31)]
    )
    origin_location = models.CharField(max_length=255, blank=True)
    #: Where this life ended, as the death was reported (F-DEATH-06, 2026-11-12). `die()` used to write it over
    #: `origin_location`, so the birthplace was lost and the city god was matched by the place of death.
    death_location = models.CharField(max_length=255, blank=True)

    #: Which judge of the Greek meadow tries this soul (2026-10-19): Gorgias 524a gives Rhadamanthus the dead
    #: of Asia and Aeacus those of Europe, Minos only when they are in doubt. A recorded fact, not inferred from
    #: `origin_location` — that is free text. Blank is 不详, and the Greek flow then goes straight to Minos
    #: (`apps/workflow/conditions.py` reads blank as UNKNOWN).
    class OriginRegion(models.TextChoices):
        EUROPE = "EUROPE", "欧洲"
        ASIA = "ASIA", "亚洲"

    origin_region = models.CharField(max_length=8, choices=OriginRegion.choices, blank=True, default="")

    #: 埃及(2026-10-27,review P2-9):亡者未得审判的三种情形(docs/01 §4.2 —— 系统自设,非出典,
    #: 见 docs/02 文末「系统自设」),官员登记,与阳寿同样是在死亡
    #: 登记之前记下的事实。空 = 葬仪如常:木乃伊 70 天后启程入殿(02 §1.1)。葬仪不当包括 03 §六 的通关要素
    #: (身体完整、咒语、自我介绍、知神名)—— 它们都是葬仪备下的。只有埃及读它(`Soul.opening_fields`)。
    class DuatPassage(models.TextChoices):
        EARLY_DEATH = "EARLY_DEATH", "婴儿或早夭"
        NAMELESS = "NAMELESS", "无名者"
        IMPROPER_BURIAL = "IMPROPER_BURIAL", "葬仪不当"

    #: 早夭:死时未满这个岁数(用户 2027-01-01)。标的时候(`SoulSerializer`)与死的那一刻(`_duat_fields`)各问一次。
    EARLY_DEATH_UNDER = 14

    duat_passage = models.CharField(max_length=20, choices=DuatPassage.choices, blank=True, default="")
    #: 希腊(2026-10-28):卡戎只渡已葬者(Aen. 6.298-330;Il. 23.71-74 帕特洛克罗斯的魂未葬不得过河),也收一枚
    #: 奥波尔(Lucian, De luctu 10)—— docs/01_希腊冥府整体架构.md §2.3。空 = 已葬且有渡资:照常过河受审。
    #: 有值时灵魂滞留阿刻戎岸边(死亡登记时它已在 GR_ACHERON),案子不能认领、不能结案
    #: (`claims._assert_not_held`,409 `unferried`)—— 未葬、无渡资者满一百年后得渡(`apps/souls/acheron.py`,
    #: 无渡资同此是用户 2026-11-07 定的)。只有希腊读它。
    class FerryPassage(models.TextChoices):
        UNBURIED = "UNBURIED", "未葬"
        NO_FARE = "NO_FARE", "无渡资"

    ferry_passage = models.CharField(max_length=10, choices=FerryPassage.choices, blank=True, default="")

    #: 地府十三站(2026-10-28,docs/06 §一 总览表):亡魂此刻走到哪一站。空 = 不在路上(在世、或还没有记录)。
    #: 次序取 §一 总览表(2026-10-28 用户定;06 §二 详解章与 docs/09 §4.3 已改成同一套)。
    #: 第四站叫「恶狗岭」(06 §一 总览表;2026-11-11 用户定，不用 §〇 考出的「恶狗村」)。存的值仍是 `EVIL_DOG_VILLAGE`。只在地府;只经 `apps/souls/stations.py` 写。
    DiyuStation = DiyuStation  # module level, so drf-spectacular can name it (config/settings.py)

    diyu_station = models.CharField(max_length=20, choices=DiyuStation.choices, blank=True, default="")

    #: 四大部洲(2026-10-28,docs/07 §人道「四大部洲」):这一世生在哪一洲。空 = 不详。官员登记;转世到人道时
    #: 由转世那一笔改写成下一世的部洲(`Reincarnation.rebirth_continent`)。只在地府。
    Continent = Continent

    birth_continent = models.CharField(max_length=10, choices=Continent.choices, blank=True, default="")
    birth_name = models.CharField(max_length=255, blank=True)  # name at birth
    description = models.TextField(blank=True)

    # Karma summary (denormalised for performance, updated via signal/service)
    # ── The two Inferno circles that are not about anything a soul DID ─────
    #
    # `SoulRecord.inferno_article` cites the corpus for deeds, which reaches
    # seven of the nine circles. Two are not deed classifications and the
    # corpus says so by carrying `aristotle: None` for both — Virgil's Inf. XI
    # tripartition gives them no heading, because one is not a sin and the
    # other is a belief.
    #
    # BOTH ARE FACTS ABOUT A PERSON, WHICH IS WHY THEY ARE HERE. On a record
    # they would let two deeds of one soul disagree about whether that soul was
    # baptised, which is not a thing that can be true.

    #: Limbo (Inf. IV) holds "those who did not sin, and yet had merit" —
    #: virtuous pagans who lived before Christ, and the unbaptised. Not a
    #: punishment: Virgil is there himself. So this records whether baptism was
    #: HAD, not whether it was refused, and NOT_APPLICABLE is for the souls
    #: Dante puts there by era rather than by choice.
    #:
    #: UNRECORDED is the default and the only honest one for existing rows.
    #: Nothing in this database has ever asked, and inferring it from a death
    #: date would be inventing a baptismal record from a calendar.
    class Baptism(models.TextChoices):
        UNRECORDED = "UNRECORDED", "未记录"
        BAPTISED = "BAPTISED", "已受洗"
        UNBAPTISED = "UNBAPTISED", "未受洗"
        BEFORE_CHRIST = "BEFORE_CHRIST", "生于基督之前"

    baptism = models.CharField(
        max_length=16, choices=Baptism.choices, default=Baptism.UNRECORDED,
        help_text=(
            "Whether this soul was baptised. Limbo (Inf. IV) is the only "
            "circle this reaches, and it is not a punishment — Virgil is there. "
            "UNRECORDED means nobody asked, which is every row written before "
            "this column existed."
        ),
    )

    #: Dante's heretics (Inf. IX-XI) are not the generally heterodox. They are
    #: the Epicureans, "who with the body make the spirit die" (Inf. X.13-15,
    #: Longfellow) — Farinata and Cavalcante are there for that specific claim.
    #: `RecordCategory.BLASPHEMY` is NOT this: blasphemy is violence against
    #: God, the third ring of the seventh circle (Inf. XIV), and reading one as
    #: the other is the shape of the mistake 8308204 was withdrawn for.
    #:
    #: Named for the claim rather than for the label, so that "was this person
    #: a heretic" — a question this system cannot answer and Dante does not ask
    #: — never gets typed into it.
    denied_immortality = models.BooleanField(
        null=True, blank=True, default=None,
        help_text=(
            "Whether this soul held, in life, that the spirit dies with the "
            "body (Inf. X.13-15) — the specific claim Dante's sixth circle "
            "punishes. NOT a general heresy flag, and not blasphemy, which is "
            "Inf. XIV. Null means unrecorded."
        ),
    )

    #: Whether that denial was repented before death (user 2027-01-01). Dante's heretics "with the body make the spirit
    #: die" and never took it back (Inf. X); whoever dies in grace, however late, is purged (CCC 1030, Purg. III:
    #: Manfred). Read only together with `denied_immortality` (`unrepented_heresy`); null = unrecorded.
    denial_repented = models.BooleanField(
        null=True, blank=True, default=None,
        help_text=(
            "Whether the denial of immortality was repented before death (Purg. III, CCC 1030). Only purgatory, never "
            "a PASSED verdict, is open to a denial repented; unrepented or unrecorded it is judged FAILED. "
            "Null means unrecorded."
        ),
    )

    #: The vestibule of hell (Inf. III, docs/03_七宗罪与地狱惩罚.md §三): the ignavi, who lived "without infamy
    #: and without praise" — neither for God nor against him. Like the two facts above, a fact about a person and
    #: not a deed: there is nothing they did to cite. A FAILED European soul with it set and no cited circle goes
    #: to EU_ANTINFERNO rather than onto the culpa ladder (`DispositionService._route_european`). Null = unrecorded.
    neutral_in_life = models.BooleanField(
        null=True, blank=True, default=None,
        help_text=(
            "Whether this soul lived neither for God nor against him — Dante's neutrals (Inf. III), who are "
            "outside the nine circles. European only. Null means unrecorded."
        ),
    )

    #: 封圣(用户 2026-12-31,只在欧洲):封圣审查流程走完的时刻,空 = 未封圣。只经 `apps/workflow/subjects.py` 写,与时间线上的
    #: SOUL_CANONIZED 同一事务。
    canonized_at = models.DateTimeField(null=True, blank=True)

    merit_score = models.IntegerField(
        default=0,
        validators=[MinValueValidator(0)],
    )
    demerit_score = models.IntegerField(
        default=0,
        validators=[MinValueValidator(0)],
    )
    # Set when a deferred recalculation (`SoulRecord.batch()`, which runs after its records have committed)
    # failed: the records exist but merit/demerit are stale. Cleared by the next successful
    # `LedgerService.recalculate_soul_ledger` (the periodic `recalculate_tenant_ledgers` run reaches every soul).
    needs_ledger_recalculation = models.BooleanField(default=False, db_index=True)
    # What the previous life handed to this one. `complete_rebirth` writes
    # the carried-over share here as well as into merit_score/demerit_score,
    # because the latter two are re-derived by every recalculation: without a
    # base to start from, the first deed of the new life reset the score to
    # that deed alone (or, before records carried a life index, to the whole
    # previous life again). 0/0 for a soul never reborn.
    inherited_merit = models.IntegerField(
        default=0, validators=[MinValueValidator(0)],
    )
    inherited_demerit = models.IntegerField(
        default=0, validators=[MinValueValidator(0)],
    )
    #: 本世饮孟婆汤的时刻(2026-10-25,只在地府):地府的灵魂转世前必须有它(`complete_rebirth` 409 `soup_not_taken`)。
    #: 每世一次:转世完成时清空。只经 `apps/reincarnation/services.py::drink_soup` 写。
    soup_taken_at = models.DateTimeField(null=True, blank=True)

    tenant = models.ForeignKey(
        'tenants.Tenant',
        on_delete=models.CASCADE,
        related_name='souls',
        null=True,
    )
    # 归属机构(数据范围 B1):新建时取 `apps/org/ownership.py::default_owner_org`,建后不自动变;
    # 调拨执行改为目标殿根,结束暂居还原(`DispatchRecord.source_owner_org`)。可空只因为 `tenant` 可空。
    owner_org = models.ForeignKey(
        'org.Organization', on_delete=models.PROTECT, null=True, blank=True, related_name='owned_souls',
    )
    # 原属租户(2026-09-17 用户决定:跨文明调拨是**暂居**,不是迁籍)。
    #
    # `tenant` 是「此刻由谁管辖」:审判、处置、功过读法、官员可见性都跟它走,
    # 调拨执行时它切到目标租户,目标文明的官员据此执行处置 —— 租户隔离沿用现状。
    # `home_tenant` 是「属于哪个文明」:转生资格、转生申请与申诉、灵魂账号都跟它走,
    # 调拨不改它。`tenant != home_tenant` 就是暂居;处置执行完毕或官员手动结束暂居时
    # `tenant` 回到 `home_tenant`(apps/dispatch/services.py::DispatchService.end_residence)。
    #
    # 可空只因为 `tenant` 可空;新建时由 save() 置为 tenant,迁移 0036 把存量回填为当前 tenant。
    home_tenant = models.ForeignKey(
        'tenants.Tenant',
        on_delete=models.CASCADE,
        related_name='home_souls',
        null=True,
        editable=False,
        help_text="原属租户:调拨暂居期间不变;转生资格按它的文明计算。",
    )

    # 灵魂编号 —— 灵魂端 App 的登录名(docs/ARCHITECTURE-soul-app-and-domain-split.md
    # 2026-09-17「登录名」)。此前 Soul 上没有任何稳定的业务编号(只有 UUID 主键),
    # 所以新增。全局唯一而非租户内唯一:登录请求不带租户,身份是全局的(同文档 §3)。
    # 可空:只在第一次开通账号时分配(apps/soul_accounts/services.py),分配后不再变,
    # 所以不需要为存量灵魂回填 —— 从没开过号的灵魂没有登录名也不需要。
    soul_code = models.CharField(
        max_length=16, unique=True, null=True, blank=True, editable=False,
        help_text="灵魂编号:灵魂端登录名,首次开通账号时分配,之后不变。",
    )
    # 联系方式:只用于投递初始密码。个人信息 —— 不在 SoulSerializer 的字段里
    # (官员侧只能经 soul_account.read 看到脱敏值),审计 diff 里值被遮蔽
    # (apps/audit/signals.py::PII_FIELD_NAMES)。
    contact_email = models.EmailField(blank=True, default="")
    contact_phone = models.CharField(
        max_length=20, blank=True, default="",
        validators=[RegexValidator(r"^\+?[1-9]\d{6,14}$", "手机号须为 7-15 位数字,可带 + 前缀")],
    )

    # CSV 批量导入的批次号(apps/souls/importer.py)。同一次提交创建的灵魂共用一个,
    # 列表据此过滤出「这一批」。手工新建、调拨等其他来源的灵魂为空。
    import_batch = models.UUIDField(null=True, blank=True, editable=False, db_index=True)

    class Meta:
        ordering = ["-create_time"]
        verbose_name = "Soul"
        verbose_name_plural = "Souls"
        indexes = [
            models.Index(fields=["tenant", "current_state"]),
            models.Index(fields=["current_state"]),
            # The default list order is `-create_time`, always inside one tenant;
            # without this PostgreSQL sorts the tenant's rows on every page.
            models.Index(fields=["tenant", "-create_time"], name="souls_soul_tenant_created_idx"),
            # ... and the same list with the souls residing away in it (tenant OR home_tenant): see SoulEvent's.
            models.Index(fields=["create_time"], name="souls_soul_created_idx"),
            models.Index(fields=["tenant", "name"], name="souls_soul_tenant_name_idx"),
            models.Index(fields=["tenant", "owner_org"], name="souls_soul_tenant_owner_idx"),
            # 待重算的灵魂(`record_models.py` 打标、重算清标);常态只有极少数行。
            models.Index(
                fields=["tenant"], name="soul_needs_recalc_idx",
                condition=models.Q(needs_ledger_recalculation=True),
            ),
        ]
        constraints = [
            # 参与算术或路由决策的字段,过去一个约束都没有。`full_clean()` 实跑:
            # `merit_score` 接受 −999999。对照:同一批模型里 birth/death/event 的
            # month/day 都带 Min/Max —— **带约束的都是日期,参与算术的一个都没有。**
            #
            # validator 与 CheckConstraint 两道都加,守的不是同一条路:validator
            # 被 DRF 的 ModelSerializer 抄进序列化器字段(API),CheckConstraint 由
            # 数据库执行(ORM 直写、shell、迁移的数据步骤)。只加前者会得到一条
            # `Model.save()` 不执行的规则 —— 见 `Statute.clean()` 那条。
            #
            # 下限 0:`_route_european` 的注释断言「culpa 是过失总额所以永不为负」,
            # 而那句话此前是替一个没有任何约束的列做的保证。
            models.CheckConstraint(
                condition=models.Q(merit_score__gte=0),
                name="soul_merit_score_not_negative",
            ),
            models.CheckConstraint(
                condition=models.Q(demerit_score__gte=0),
                name="soul_demerit_score_not_negative",
            ),
        ]

    # unfiltered; declared first so it's _base_manager. SoulQuerySet for its `update` (a soul in transit, shard_saga).
    all_objects = models.Manager.from_queryset(SoulQuerySet)()
    objects = SoulManager()

    @classmethod
    def lock(cls, pk, using=None):
        """Row-lock one soul inside the caller's transaction and return it.

        `all_objects`, so a soft-deleted row is locked too (the caller decides what a deleted soul
        means); `of=("self",)` so a later `select_related` never drags tenant rows into the lock
        (`apps/core/lock_join_guard.py`). `using`: the database to lock it on (sharding stage 4: the
        soul's own master, where the context's master holds only a copy); None asks the router.
        """
        return cls.all_objects.db_manager(using).select_for_update(of=("self",)).get(pk=pk)

    @classmethod
    def lock_many(cls, pks):
        """`lock` for several souls in one query, in pk order so two callers cannot deadlock."""
        return list(cls.all_objects.select_for_update(of=("self",)).filter(pk__in=pks).order_by("pk"))

    def save(self, *args, **kwargs):
        # Set tenant from thread-local request context on first save
        is_new = self._state.adding
        if is_new and self.tenant_id is None:
            from apps.core.request_local import get_current_request
            request = get_current_request()
            if request:
                tenant = getattr(request, 'tenant', None)
                if not tenant:
                    user = getattr(request, 'user', None)
                    if user:
                        tenant = getattr(user, 'tenant', None)
                if tenant:
                    self.tenant = tenant

        # Enforce tenant requirement on creation
        if is_new and self.tenant_id is None:
            from django.core.exceptions import ValidationError
            raise ValidationError(in_request_language(
                "先进入一座殿,再登记灵魂。", "Choose a hall before registering a soul."), code="no_tenant")
        # 停用的殿不收新灵魂(2026-10-25 用户决定):数据都留着,只是不再登记。
        if is_new and not self.tenant.is_active:
            from django.core.exceptions import ValidationError
            raise ValidationError("This hall is deactivated and accepts no new souls.", code="hall_inactive")
        if is_new and self.home_tenant_id is None:
            self.home_tenant_id = self.tenant_id
        if is_new and self.owner_org_id is None:
            from apps.core.request_local import get_current_user
            from apps.org.ownership import default_owner_org
            self.owner_org = default_owner_org(self.tenant, self.create_user or get_current_user())

        if not is_new:
            super().save(*args, **kwargs)
            return

        # SOUL_CREATED is part of the soul's creation: one transaction, so a failed event insert un-creates it.
        from django.db import transaction

        from apps.events.services import EventService
        with transaction.atomic():
            super().save(*args, **kwargs)
            EventService.log_soul_created(self)

    def __str__(self):
        return f"{self.name} ({self.civilization}) [{self.current_state}]"

    @property
    def civilization(self) -> str:
        """Derive civilization from tenant code.

        Returns UNKNOWN_CIVILIZATION — not a Civilization member — when the
        tenant is missing or its code is not in TENANT_CIVILIZATION. See that
        constant for why an unrecognised tenant must not resolve to Chinese
        Diyu, and why "unknown" is not itself one of the choices.
        """
        if self.tenant_id is None:
            return UNKNOWN_CIVILIZATION
        return self.tenant.civilization

    @property
    def home_civilization(self) -> str:
        """原属文明:转生资格只问这个(暂居不改变灵魂属于哪个宇宙观)。
        `civilization` 仍是管辖文明 —— 审判方法、处置路由、功过读法按它。"""
        if self.home_tenant_id is None:
            # 只有绕过 save() 的写法(bulk_create)会留下空值;那样的灵魂从未被调拨过,
            # 退回管辖文明,而不是把它判成「未知文明、没有转生」。
            return self.civilization
        return self.home_tenant.civilization

    @property
    def is_residing(self) -> bool:
        """被调拨到别的文明暂居中。"""
        return self.home_tenant_id is not None and self.tenant_id != self.home_tenant_id

    @property
    def karmic_balance(self) -> int:
        return self.merit_score - self.demerit_score

    @property
    def has_concluded_judgment(self) -> bool:
        """True once any judgment on this soul carries a verdict.

        Stage 4 §4.7: this is the gate between "soft-deletable" and
        "archivable instead" for a soul — not current_state, and not
        is_final, because a verdict can exist before a judgment is marked
        final. A soul with only pending (verdict-less) judgments is still
        an ordinary soft delete.
        """
        return self.judgments.filter(verdict__isnull=False).exists()

    def delete_with_cascade(self, user=None, reason=""):
        """Soft-delete this soul and cascade to its dependent karma/demerit
        records and pending judgments, all under one delete_cascade_id —
        see apps.core.recycle_bin.cascade_soft_delete. Refuses (raises
        DeletionNotAllowedError) once the soul has a concluded judgment; call
        archive() instead in that case.

        Only SoulRecord and pending Judgment rows are cascaded — the two
        dependent types the design doc names explicitly. Other soul-linked
        records (dispatch history, workflow approvals, ...) are not cascaded
        here; they would need the same treatment in a later pass.
        """
        from apps.core.archive import DeletionNotAllowedError
        from apps.core.recycle_bin import cascade_soft_delete
        from apps.judgment.models import Judgment
        from apps.souls.record_models import SoulRecord

        # 暂居中的灵魂不删(审计 2026-11-11 A1-01):它的记录与审判多半属原属殿,
        # 删除由暂居殿发起时整串级联跨两殿,两殿的绑殿管理员都恢复不了。
        # 不改成「只级联本殿的行」:灵魂本身也是原属殿的,原属殿看到的仍是自己的灵魂消失。
        # 要删就先结束暂居,回到原属殿再删。
        if self.is_residing:
            raise DeletionNotAllowedError(
                "This soul is residing in another hall and cannot be deleted. "
                "End the residence first; its home hall deletes it.",
                archivable=False,
                code="soul_residing",
            )
        if self.has_concluded_judgment:
            raise DeletionNotAllowedError(
                "This soul has a concluded judgment and cannot be deleted. "
                "Archive it instead.",
                archivable=True,
            )

        dependents = list(SoulRecord.objects.filter(soul=self)) + list(
            Judgment.objects.filter(soul=self, verdict__isnull=True)
        )
        return cascade_soft_delete(self, dependents, user=user, reason=reason)

    def purge(self, user=None) -> dict:
        """Permanently delete this soul — the one sanctioned hard delete. Returns the manifest written to audit.

        `SoulEvent.soul` is PROTECT (user, 2026-11-14): the event log is never removed as a side effect of a
        cascade, so a raw `Soul.objects.filter(...).delete()` raises `ProtectedError` once the soul has events.
        Here they are deleted on purpose, in one transaction with the soul. Everything else that hangs off the
        soul by a CASCADE foreign key (22 of them, 2026-11-14: judgments, dispositions, records, accounts …)
        goes with it; the manifest `{"app.Model": rows deleted}` — the events and every cascaded model, the
        counts Django's own `delete()` reports — is written to one `AuditLog` row (resource
        `SOUL_PURGE_RESOURCE`, which audit retention never prunes: the record of a destruction must outlive
        what it destroyed). That row is written INSIDE the transaction (as every audit row is, 2026-11-19):
        if it cannot be written, nothing is deleted. The soul is row-locked first; on PostgreSQL a concurrent
        event insert needs a key-share lock on it, so it waits and then fails rather than slipping in between
        the two deletes.
        """
        from collections import Counter

        from django.db import transaction

        from apps.audit.models import AuditAction
        from apps.audit.retention import SOUL_PURGE_RESOURCE
        from apps.audit.signals import write_audit_row
        from apps.events.models import SoulEvent

        if user is None:
            from apps.core.request_local import get_current_user

            user = get_current_user()
        from apps.core.bare_ids import counting_cascades

        with transaction.atomic():
            soul = Soul.lock(self.pk)
            _, events = SoulEvent.all_objects.filter(soul=soul).delete()
            # The accounts (and what hangs off them) go through bare ids since stage 1B; Django's count misses them.
            with counting_cascades() as via_bare_ids:
                _, cascaded = Soul.all_objects.filter(pk=soul.pk).delete()
            total = Counter(events) + Counter(cascaded) + via_bare_ids
            manifest = {label: n for label, n in sorted(total.items()) if n}
            write_audit_row(
                tenant_id=soul.tenant_id,
                user=user if getattr(user, "is_authenticated", False) else None,
                action=AuditAction.DELETE,
                resource=SOUL_PURGE_RESOURCE,
                resource_id=str(soul.pk),
                description=f"purge: {sum(manifest.values())} rows",
                changes=manifest,
            )
        return manifest

    # ------------------------------------------------------------------
    # Legacy DateField-shaped accessors, kept for callers outside this
    # app (death_sync webhook payloads, reincarnation reset, event
    # logging, and most of the existing test suite) that still read or
    # assign `soul.birth_date` / `soul.death_date` as a plain date.
    # These are NOT stored columns — birth_year/month/day are the only
    # source of truth. The getter can only represent CE dates with full
    # month/day precision; BCE or year-only records read back as None
    # here (use birth_year/birth_month/birth_day directly for those).
    # ------------------------------------------------------------------
    @property
    def birth_date(self):
        return to_legacy_date(self.birth_year, self.birth_month, self.birth_day)

    @birth_date.setter
    def birth_date(self, value):
        self.birth_year, self.birth_month, self.birth_day = parse_historical_date(value)

    @property
    def death_date(self):
        return to_legacy_date(self.death_year, self.death_month, self.death_day)

    @death_date.setter
    def death_date(self, value):
        self.death_year, self.death_month, self.death_day = parse_historical_date(value)

    @property
    def life_index(self) -> int:
        """0 until the first rebirth, N after the N-th. Equals the
        `cycle_count` of the Reincarnation that began this life."""
        return self.reincarnations.count()

    @property
    def unrepented_heresy(self) -> bool:
        """Denied immortality, and nothing recorded says it was repented: the sixth circle's case (Inf. X)."""
        return bool(self.denied_immortality and not self.denial_repented)

    def current_life_records(self):
        """This life's records only. The ledger, the summary endpoint and the
        routing helpers all read through here; `self.records` is every life."""
        return self.records.filter(cycle=self.life_index)

    #: Edges only a named system action may take, never a person (user 2026-10-27). `can_transition_to` allows
    #: one only when the caller passes its `system` reason; `POST /souls/{id}/transition/` passes none.
    #: DISPOSED → JUDGING: a refused original judgment's approval flow (the Egyptian weighing included) opens the
    #: case again (apps/judgment/weighing.py::reweigh_after_rejection), its unexecuted disposition voided first.
    #: LOST → JUDGING (user 2026-10-29, review K): the same withdrawal for a soul that went missing in transit while
    #: the flow ran — its disposition was never executed, so it is voided and the case heard again.
    SYSTEM_ONLY_TRANSITIONS = {("DISPOSED", "JUDGING"): "weighing_rejected", ("LOST", "JUDGING"): "weighing_rejected"}

    def can_transition_to(self, new_state: str, *, system: str | None = None) -> bool:
        """
        State machine guard. Returns True if the transition is valid.
        `system` names the system action asking for a system-only edge (SYSTEM_ONLY_TRANSITIONS).
        """
        only_for = self.SYSTEM_ONLY_TRANSITIONS.get((self.current_state, new_state))
        if only_for is not None:
            return system == only_for
        valid_transitions = {
            SoulState.ALIVE: [SoulState.JUDGING],
            SoulState.JUDGING: [SoulState.DISPOSED],
            # A disposed soul goes one of three ways: back round the wheel, to
            # a final destination its cosmology has no exit from, or missing.
            # Which of the first two is not a choice — see
            # DispositionService.execute.
            SoulState.DISPOSED: [
                SoulState.REINCARNATING,
                SoulState.SETTLED,
                SoulState.LOST,
            ],
            # REINCARNATING → DISPOSED and SETTLED → DISPOSED were removed (user 2026-10-29): their one writer
            # reopened a sentence plan that finished before a merged cross-realm judgment ended, and an original
            # judgment's disposition now waits for its approval flow, which ends that judgment first.
            SoulState.REINCARNATING: [SoulState.ALIVE],
            # SETTLED is terminal. Correcting a mistaken settlement is `correct_settlement`, its own event.
            #
            # SETTLED deliberately does not keep LOST reachable the way
            # DISPOSED does. LOST means the disposition was
            # never carried through and the soul went missing on the way to
            # its realm — something that can only happen in transit. Once a
            # soul is in Aaru, or in Ammit, or in the Empyrean, there is no
            # transit left to fail; mislaying the *record* afterwards is a
            # bookkeeping problem, not a change in what became of the soul.
            # Letting an administrative mistake re-open a cosmologically closed
            # case is exactly the lie this state exists to stop telling.
            SoulState.SETTLED: [],
            # Recalled: found again, back in transit to the realm its disposition named (2026-10-24 user
            # decision: a minimal way in and out, no pursuit workflow). Both moves need a written reason
            # (apps/souls/views.py::transition); the STATE_CHANGED event and the audit row keep it.
            SoulState.LOST: [SoulState.DISPOSED],
        }
        return new_state in valid_transitions.get(self.current_state, [])

    def transition_to(
        self, new_state: str, reason: str = "", *, account_origin: str = "OFFICER", actor: str = "system",
        system: str | None = None, **kwargs
    ) -> bool:
        """
        Attempt state transition with pessimistic locking to prevent race conditions.
        Returns True if successful.
        """
        from django.db import transaction

        from apps.events.services import log_soul_state_change

        with transaction.atomic():
            # Lock the row to prevent concurrent state mutations.
            #
            # `all_objects`, then check `is_deleted` explicitly. `Soul.objects`
            # filters soft-deleted rows out, so this used to raise
            # `Soul.DoesNotExist` for a soft-deleted soul instead of returning
            # False — a 500 where the contract says "returns False when the
            # move is not available". Both view entry points already exclude
            # deleted rows, so nothing reaches it today; the service layer is
            # callable from elsewhere and should refuse cleanly.
            locked_soul = Soul.lock(self.pk)
            if locked_soul.is_deleted:
                logger.warning(
                    "Refused %s for %s: the soul is soft-deleted.",
                    new_state,
                    self.pk,
                )
                return False
            if not locked_soul.can_transition_to(new_state, system=system):
                return False

            old_state = locked_soul.current_state
            locked_soul.current_state = new_state

            # A terminal cosmology has no next life. `SoulState.SETTLED`
            # exists to say so, and `apps/reincarnation/views.py` states
            # plainly that writing REINCARNATING onto such a soul "is the
            # outcome SoulState.SETTLED exists to prevent" -- which is why
            # complete() and reborn() both call `assert_rebirth_capable`
            # first.
            #
            # That gate was installed on those two doors only.
            # `POST /souls/{id}/transition/` drove the same edge with no check
            # at all: measured 2026-08-29, an EG_DUAT soul in DISPOSED went
            # REINCARNATING then ALIVE in two 200s, ending with
            # reincarnations=0, merit and demerit uninherited, and its previous
            # life's description intact -- no Meng Po, no Lethe, no spell of
            # forgetting. GUARDIAN, JUDGE and MODERATOR all managed it.
            #
            # The check belongs here rather than on the action, because "which
            # doors have the gate" is the question that produced the hole. Any
            # future writer of this edge inherits it.
            # 暂居中不进轮回、也不进终局(2026-09-17:调拨是暂居)。下一世还是终局,
            # 由原文明在灵魂回归之后决定;暂居租户替它决定,等于把迁籍从后门做回来。
            if locked_soul.is_residing and new_state in (SoulState.REINCARNATING, SoulState.SETTLED):
                logger.warning(
                    "Refused %s for %s: the soul is residing away from its home tenant.",
                    new_state,
                    self.pk,
                )
                return False

            if new_state == SoulState.REINCARNATING:
                from apps.ledger.services import (
                    REBIRTH_CAPABLE_CIVILIZATIONS,
                )

                # 原属文明:暂居不改变灵魂有没有下一世。
                if locked_soul.home_civilization not in REBIRTH_CAPABLE_CIVILIZATIONS:
                    logger.warning(
                        "Refused REINCARNATING for %s: %s is a terminal "
                        "cosmology.",
                        self.pk,
                        locked_soul.home_civilization,
                    )
                    return False

            # `death_date` is a legacy compatibility property, not a column.
            # `apps/souls/dates.py::to_legacy_date` returns None for anything
            # `datetime.date` cannot express -- every BCE year, and every
            # partial date missing a month or a day. Testing it here read
            # "Python cannot represent this" as "no death date was recorded",
            # and overwrote the real one with today.
            #
            # Measured 2026-08-29 through the API: a soul created with
            # death_date {"year": -399, "month": 5, "day": 7} read back
            # correctly and stored death_year=-399/5/7, while the legacy
            # property was None. One transition to JUDGING rewrote it to
            # 2026-08-29. Nothing was missing; the date was complete.
            #
            # This is the second consumer to disagree with the validator that
            # accepts these dates (the first was LedgerService._day_of_year and
            # February 29th). Egyptian and Greek material is BCE by nature, and
            # the ledger's decay anchor is the death date -- so the whole decay
            # baseline moved with it.
            #
            # `death_year` is the column. A year of 0 is a real year in this
            # project's convention, so the test is `is None`, not falsiness.
            if new_state == SoulState.JUDGING and locked_soul.death_year is None:
                locked_soul.death_date = hall_today(locked_soul.tenant)

            # Apply any extra field updates (e.g. death_date, origin_location from die())
            #
            # A kwarg this model does not have is a **typo**, not an option.
            # `if hasattr(...)` dropped it silently and `transition_to` still
            # returned True: `deathdate=` and `orgin_location=` were both
            # accepted and both discarded. No caller misspells one today —
            # which is exactly why nothing would have caught the first that did.
            for field, value in kwargs.items():
                if not hasattr(locked_soul, field):
                    raise TypeError(
                        f"Soul has no field {field!r} — transition_to() will "
                        f"not silently drop it"
                    )
                setattr(locked_soul, field, value)

            locked_soul.save()

            # 进入死亡(ALIVE -> JUDGING)的**唯一**一个关口:`die()`(死亡同步、
            # `souls/{id}/die`)、`souls/{id}/transition`、建审判时的自动转入,全部走到
            # 这里。灵魂账号在这里开,与状态变化同一个事务:状态回滚,账号也回滚;
            # 密码在事务提交后才发。开号失败不回滚死亡本身 —— 见 provision_on_death。
            if old_state == SoulState.ALIVE and new_state == SoulState.JUDGING:
                from apps.soul_accounts.services import provision_on_death

                provision_on_death(locked_soul, account_origin)

                # 行程第一站:本文明的入口界域(待审所 / 杜阿特入口 / 阿刻戎渡口),
                # 与状态变化同一个事务。建审判时随后的 `_enter_judgment_realm` 再把它送上殿。
                from apps.realms.path import SoulPathService

                SoulPathService.enter_on_death(locked_soul)

                # 地府十三站的第一站:土地庙(docs/06 §二)。不论哪条路登记的死亡;别的文明不写。
                from apps.souls import stations

                stations.arrive(locked_soul, Soul.DiyuStation.TUDI_TEMPLE, via="death")

                # 勾魂牒(apps/dispatch/capture.py):经别的路登记了死亡,牒随之签发并交接(用户 2026-10-30 定);
                # 正在 hand_over 的那一张已经写成 HANDED_OVER,close_on_death 不再补发。
                from apps.dispatch import capture

                capture.close_on_death(locked_soul)

            # Inside the transaction: the event row is part of the transition's record, and a failed insert
            # must roll the transition back. (It used to be written after the lock was released; the bus only
            # writes a row, it makes no external call.)
            # 失踪期间刑期不走,召回后顺延(2026-10-25),与状态变化同一个事务。
            from apps.disposition.expiry import hold_term_while_lost, resume_plan_after_recall

            held_days = hold_term_while_lost(locked_soul, old_state, new_state)

            # 离开可调拨的状态:在途的调拨作废(F-DISP-01),免得陈旧的批准日后被执行。
            from apps.dispatch.services import DISPATCHABLE_SOUL_STATES, DispatchService

            if old_state in DISPATCHABLE_SOUL_STATES and new_state not in DISPATCHABLE_SOUL_STATES:
                DispatchService.void_in_flight(locked_soul, f"soul left {old_state} for {new_state}")

            log_soul_state_change(locked_soul, old_state, new_state, reason, actor, term_held_days=held_days)
            resume_plan_after_recall(locked_soul, old_state)

        # Sync back to self instance. Copy the raw year/month/day (not via
        # the birth_date/death_date properties) so a BCE death date isn't
        # silently dropped — the legacy property getter returns None for
        # anything it can't express as a datetime.date.
        self.current_state = locked_soul.current_state
        self.death_year = locked_soul.death_year
        self.death_month = locked_soul.death_month
        self.death_day = locked_soul.death_day
        return True

    def correct_settlement(self, user=None, reason: str = "") -> bool:
        """Revert a SETTLED soul to DISPOSED to fix a data-entry error.

        Deliberately does not go through transition_to/can_transition_to —
        SETTLED is terminal in the state machine (see the comment there on why
        re-opening a cosmologically closed case must never look like an
        ordinary transition). This is a correction, not
        a transition: ADMIN-only (enforced by the view's permission
        codename, not here), requires a reason, and is logged as its own
        SETTLEMENT_CORRECTED event so the lifecycle timeline never renders
        it as if the soul walked DISPOSED->SETTLED backwards. Reverts to
        DISPOSED rather than clearing to ALIVE/JUDGING: the judgment and
        disposition that led to it stay on record.

        The way forward is opened in the same transaction (user 2027-01-01):
        the sentence plan goes back into retrial and a reopened judgment is
        opened in the operator's hands (`requests.reopen_settled`). Before
        that the finished plan stayed finished, no case could be opened
        (`cannot_enter_judgment`), and the corrected soul was stuck for good.
        """
        from django.db import transaction

        if not reason:
            raise ValueError("A reason is required to correct a settlement.")

        with transaction.atomic():
            locked_soul = Soul.lock(self.pk)
            if locked_soul.is_deleted:
                raise Soul.DoesNotExist("A soft-deleted soul cannot have its settlement corrected.")
            if locked_soul.current_state != SoulState.SETTLED:
                raise ValueError("Only a SETTLED soul can have its settlement corrected.")

            old_state = locked_soul.current_state
            locked_soul.current_state = SoulState.DISPOSED
            locked_soul.save()

            from apps.events.services import EventService
            EventService.log_settlement_corrected(
                locked_soul, old_state, SoulState.DISPOSED, reason,
                actor=getattr(user, "username", "system") if user else "system",
            )
            from apps.sentence_plan.requests import reopen_settled  # cycle: sentence_plan.requests imports this module

            reopen_settled(locked_soul, by=user)
        self.current_state = locked_soul.current_state
        return True

    def effective_death_date(self, death_date=None):
        """The (year, month, day) `die(death_date)` would record: the one given, else the one on file, else today
        (the same today `transition_to` writes). Raises ValueError on a malformed `death_date`."""
        if death_date:
            return parse_historical_date(death_date)
        if self.death_year is not None:
            return self.death_year, self.death_month, self.death_day
        today = hall_today(self.tenant)
        return today.year, today.month, today.day

    def die(self, death_date=None, location: str = "", account_origin: str = "OFFICER",
            city_god=None) -> "Judgment | None":
        """Mark soul as dead, transition to JUDGING, and create a Judgment record.

        `city_god`: the city god this death was reported to (土地公登记 reports to its own city god,
        apps/death_sync/tudi.py); None = matched by the birthplace as before."""
        from django.db import transaction

        if self.current_state != SoulState.ALIVE:
            return None
        # 死亡日(F-DEATH-01,2026-11-12):给了就用给的;没给就沿用已录的(建档、导入时录过的那一个),都没有才是今天
        # (`transition_to` 补)。此前没给也写成今天,已录的死亡日被覆盖,阳寿、防腐、衰减的锚点跟着错。
        # 跨日期规则查的是最终落库的那一天,所以在这里查,不在各个入口各查一遍。
        died = self.effective_death_date(death_date)
        errors = [p for p in (*check_not_future("death", died, hall_today(self.tenant)),
                              *check_soul_dates((self.birth_year, self.birth_month, self.birth_day), died))
                  if p.severity == ERROR]
        if errors:
            raise DeathDateError(" ".join(p.message for p in errors), errors[0].code)
        # 本殿没有能收案的城隍就不许开案(用户 2026-10-29):在状态变化之前问,内存里的灵魂不留一个回滚掉的 JUDGING。
        # `opening_fields` 里还会再问一次(手开审判那条路也走它),这里只是先拦。
        if self.civilization == Civilization.CHINESE and city_god is None:
            from apps.judgment import city_gods

            if city_gods.match(self.tenant_id, self.origin_location) is None:
                raise city_gods.NoCityGodError()

        from apps.dispatch import capture

        with transaction.atomic():
            with capture.death_reported_to(city_god):
                result = self.transition_to(
                    SoulState.JUDGING,
                    "Death recorded, judgment initiated",
                    account_origin=account_origin,
                    **({"death_date": death_date} if death_date else {}),
                    **({"death_location": location} if location else {}),
                )
            if not result:
                return None

            from apps.judgment import city_gods
            from apps.judgment.models import Judgment, JudgmentMethod

            # ALL FOUR NAMED, and GREEK's entry changes no behaviour — the
            # `.get(..., STANDARD)` below already produced it. What it changes
            # is that it stops being an accident. This map had three members
            # and a fallback, so a Greek soul took `STANDARD` because nobody
            # had written anything else, and `STANDARD`'s own label reads
            # "Standard Trial (Chinese/European)" — a method whose name
            # excludes the civilization it was silently handing out.
            #
            # STANDARD is right: Gorgias 524a is a trial. Three judges hear the
            # case at the fork and Minos decides when the other two are in
            # doubt, which is a proceeding, not a weighing and not a
            # disputation with a devil. The label is widened to say so.
            #
            # The fallback stays for a FIFTH civilization, which will hit it
            # the same way Greek did — see `apps/ledger/services.py`'s decay
            # map for the shape that does this better: it is also incomplete,
            # and `apps/ledger/test_decay.py` pins the absence so the omission
            # is a statement rather than a gap.
            method_map = {
                Civilization.CHINESE: JudgmentMethod.STANDARD,
                Civilization.EUROPEAN: JudgmentMethod.STANDARD,
                Civilization.EGYPTIAN: JudgmentMethod.HEART_WEIGHING,
                Civilization.GREEK: JudgmentMethod.STANDARD,
            }
            # 阳寿: dying before the recorded fated date is untimely; the judgment is held until that date
            # (枉死城) and cannot be claimed before it (apps/judgment/claims.py).
            self.refresh_from_db(fields=["death_year", "death_month", "death_day", "origin_location",
                                         "fated_death_year", "fated_death_month", "fated_death_day",
                                         "duat_passage"])
            judgment = Judgment.objects.create(
                soul=self,
                civilization=self.civilization,
                tenant=self.tenant,
                judgment_method=method_map.get(self.civilization, JudgmentMethod.STANDARD),
                **self.opening_fields(to_legacy_date(self.death_year, self.death_month, self.death_day),
                                      city_god=city_god),
            )
            city_gods.received(judgment)
            capture.attach_judgment(self, judgment)  # 勾魂牒记下这件案子与它的城隍(close_on_death 那时还没有案)
            if self.civilization == Civilization.EGYPTIAN:
                self._after_egyptian_death(judgment)
            return judgment

    def _after_egyptian_death(self, judgment):
        """docs/01 §4.2(系统自设,非出典): 早夭者不受审,直入芦苇原 —— 不称心(`weighing.applies`)、不走称心流程,当场结案 PASSED,
        处置照常由官员执行;无名者与葬仪不当者到不了殿,案子留在杜阿特入口候着(`claims._assert_not_held`)。
        其余的(含木乃伊 70 天)照旧挂到两真之殿。没有人写判词,`notes` 留空:免审的文书由文书页自己说明。"""
        from apps.judgment.models import DUAT_BARRED, DuatStage, Verdict

        if judgment.duat_stage == DuatStage.EARLY_DEATH:
            from apps.judgment.services import JudgmentConclusionService

            JudgmentConclusionService.conclude_judgment(judgment, Verdict.PASSED, create_workflow=False)
            return
        if self.duat_passage == self.DuatPassage.EARLY_DEATH:
            # Marked, but no child at death (`_duat_fields`): the mark does not hold, and the soul is judged.
            self.duat_passage = ""
            self.save(update_fields=["duat_passage"])
        if judgment.duat_stage not in DUAT_BARRED:
            # ponytail: 木乃伊 70 天期间行程已写到殿上(案子归殿);要「70 天后才入殿」得有个到期任务来挪行程。
            self._arrive_in_the_hall(judgment)

    def unmark_early_death(self, judgment):
        """误标的早夭撤回(`weighing.withdraw_conclusion`):清掉标记,重开的 `judgment` 照没标过那样上路 —— 防腐,再到殿上。"""
        self.duat_passage = ""
        self.save(update_fields=["duat_passage"])
        for name, value in self._duat_fields().items():
            setattr(judgment, name, value)
        judgment.save(update_fields=["duat_stage", "held_until"])
        self._arrive_in_the_hall(judgment)

    def follow_duat_passage(self, old):
        """An officer changed `duat_passage` after death (2026-10-27); the open first-instance case follows it.

        * NAMELESS ↔ IMPROPER_BURIAL: only the case's `duat_stage` changes; it stays held at the Duat entry.
        * NAMELESS / IMPROPER_BURIAL → blank (a burial found proper): the case sets out as it would have at death —
          embalming and its 70 days by the same rule (`_duat_fields`), then the hall.
        * blank → NAMELESS / IMPROPER_BURIAL: an unclaimed case leaves the hall for the Duat entry and is held for
          ever, as at death registration (`opening_fields`: that stage, nothing held until a date, no realm). A case
          an officer has claimed is being decided, and a concluded one is decided (user 2026-12-30, the rule of
          `follow_ferry_passage`): refused (`DjangoValidationError`, the serializer's 400).

        One `DUAT_PASSAGE_CHANGED` per soul whose case moved, in the caller's transaction (SoulSerializer.update).
        """
        from django.core.exceptions import ValidationError as DjangoValidationError

        from apps.events.services import EventService
        from apps.judgment.models import DUAT_BARRED, Judgment, JudgmentKind
        from apps.realms.path import SoulPathService

        new = self.duat_passage
        if old == new or (old not in DUAT_BARRED and new not in DUAT_BARRED):
            return
        cases = list(Judgment.objects.select_for_update(of=("self",)).filter(
            soul=self, kind=JudgmentKind.ORIGINAL, cycle=self.life_index))
        if new in DUAT_BARRED and old not in DUAT_BARRED and any(case.is_concluded for case in cases):
            raise DjangoValidationError("This soul's case is concluded; it has entered the hall already.")
        cases = [case for case in cases if case.is_open]
        if old in DUAT_BARRED:
            cases = [case for case in cases if case.duat_stage in DUAT_BARRED]
        if not cases:
            return
        if new in DUAT_BARRED and old not in DUAT_BARRED and any(case.claimed_by_id for case in cases):
            raise DjangoValidationError("An officer has claimed this soul's case; it is being decided.")
        for case in cases:
            if new in DUAT_BARRED:
                fields = {"duat_stage": new}
                if old not in DUAT_BARRED:
                    fields.update(held_until=None, realm=None)
            else:
                fields = {"duat_stage": "", "held_until": None, **self._duat_fields()}
            for name, value in fields.items():
                setattr(case, name, value)
            case.save(update_fields=list(fields))
            if new not in DUAT_BARRED:
                self._arrive_in_the_hall(case)
        if new in DUAT_BARRED and old not in DUAT_BARRED:
            SoulPathService.enter_on_death(self)  # 回到杜阿特入口(租户没有入口这一站就不写)
        EventService.log(self, "DUAT_PASSAGE_CHANGED", {
            "from": old, "to": new, "judgments": [str(case.pk) for case in cases]})

    def death_dates(self):
        """The two dates an open case's hold is computed from (`opening_fields`, `_duat_fields`)."""
        return ((self.death_year, self.death_month, self.death_day),
                (self.fated_death_year, self.fated_death_month, self.fated_death_day))

    def follow_death_dates(self, old):
        """An officer changed the death date or the 阳寿 after death (F-DEATH-07, 2026-11-12); the open
        first-instance case's hold follows, by the rule it was set with at death. `old`: `death_dates()` before.

        * 地府: 枉死 and its hold until the fated date (`opening_fields`). A case whose grievance was upheld stays
          released — that decision (`wangsi.decide_grievance`) is not the officer's date edit to undo.
        * 埃及: the 70 days of embalming count from the new death date (`embalmed_until`); other stages untouched.

        A change that would newly hold a case an officer has claimed is refused (`DjangoValidationError`, the
        serializer's 400), as `follow_duat_passage` refuses moving a claimed case. Releasing one is not.
        """
        from django.core.exceptions import ValidationError as DjangoValidationError

        from apps.judgment.models import OPEN_Q, DuatStage, GrievanceStatus, Judgment, JudgmentKind

        if old == self.death_dates() or self.civilization not in (Civilization.CHINESE, Civilization.EGYPTIAN):
            return
        died = to_legacy_date(self.death_year, self.death_month, self.death_day)
        fated = to_legacy_date(self.fated_death_year, self.fated_death_month, self.fated_death_day)
        released = (GrievanceStatus.UPHELD, GrievanceStatus.UPHELD_LATE, GrievanceStatus.DELIVERED)
        today = hall_today(self.tenant)
        cases = Judgment.objects.select_for_update(of=("self",)).filter(
            OPEN_Q, soul=self, kind=JudgmentKind.ORIGINAL)
        for case in cases:
            if self.civilization == Civilization.CHINESE:
                if case.grievance_status in released:
                    continue
                untimely = bool(fated and died and died < fated)
                fields = {"untimely": untimely, "held_until": fated if untimely else None}
            elif case.duat_stage == DuatStage.EMBALMING:
                fields = {"held_until": self.embalmed_until()}
            else:
                continue
            was_held = bool(case.held_until and case.held_until > today)
            now_held = bool(fields["held_until"] and fields["held_until"] > today)
            if now_held and not was_held and case.claimed_by_id:
                raise DjangoValidationError("An officer has claimed this soul's case; it is being decided.")
            if all(getattr(case, name) == value for name, value in fields.items()):
                continue
            for name, value in fields.items():
                setattr(case, name, value)
            case.save(update_fields=list(fields))

    def follow_ferry_passage(self, old: str, waited: bool):
        """An officer changed `ferry_passage` after death; the rules of `follow_duat_passage` (user 2026-12-30).

        * Back to the bank (blank → UNBURIED / NO_FARE) is refused once an officer has claimed this life's
          first-instance case or it is concluded (`DjangoValidationError`, the serializer's 400).
        * Off the bank (the burial or the fare recorded): the open case's deadline runs from now, not from the day it
          was opened (user 2026-12-28). `waited`: `acheron.waiting` before the edit.
        * One `FERRY_PASSAGE_CHANGED` when an open case is affected, in the caller's transaction.
        """
        from django.core.exceptions import ValidationError as DjangoValidationError

        from apps.events.services import EventService  # cycle: events.models imports this module
        from apps.judgment.models import Judgment, JudgmentKind  # cycle: judgment.models imports this module

        new = self.ferry_passage
        left_the_bank = waited and not acheron.waiting(self, hall_today(self.tenant))
        if old == new and not left_the_bank:
            return
        cases = list(Judgment.objects.select_for_update(of=("self",)).filter(
            soul=self, kind=JudgmentKind.ORIGINAL, cycle=self.life_index))
        if new and not old:
            if any(case.is_concluded for case in cases):
                raise DjangoValidationError("This soul's case is concluded; it has crossed already.")
            if any(case.claimed_by_id for case in cases):
                raise DjangoValidationError("An officer has claimed this soul's case; it is being decided.")
        cases = [case for case in cases if case.is_open]
        if left_the_bank:
            for case in cases:
                case.claimable_since = None  # `Judgment.save` sets the new start (`refresh_claimable_since`)
                case.save(update_fields=["claimable_since"])
        if cases and old != new:
            EventService.log(self, "FERRY_PASSAGE_CHANGED", {
                "from": old, "to": new, "judgments": [str(case.pk) for case in cases]})

    def _arrive_in_the_hall(self, judgment):
        """埃及:亡者穿过杜阿特,抵达两真之殿受审(docs/02 §1.1、01 §2.1)。案子挂在殿上,行程从杜阿特入口
        走到殿里;租户没有这一殿就什么都不写。两组门(七道 ꜥrrwt、廿一道 sbḫt)不入行程 —— 门的位置是 Design
        B 组画布定的,拓扑之外没有业务把灵魂送进去,这里不替它们决定。"""
        from apps.realms.models import Realm
        from apps.realms.path import SoulPathService

        hall = Realm.all_objects.filter(
            tenant_id=self.tenant_id, realm_code="EG_HALL_TWO_TRUTHS", is_deleted=False).first()
        if hall is None:
            return
        judgment.realm = hall
        judgment.save(update_fields=["realm"])
        SoulPathService.enter(self, hall, tenant_id=self.tenant_id)

    def opening_fields(self, died, city_god=None) -> dict:
        """The columns a first-instance case of this death carries: 枉死城 (died before the fated date, Diyu only)
        and 城隍初审 (Diyu: the city god of the birthplace takes it first). `Soul.die` and a case opened by hand
        for a living soul (`JudgmentViewSet.perform_create`, 2026-10-27) both go through here."""
        from apps.judgment import city_gods

        fated = to_legacy_date(self.fated_death_year, self.fated_death_month, self.fated_death_day)
        untimely = bool(self.civilization == Civilization.CHINESE and fated and died and died < fated)
        review = city_gods.initial_fields(self)
        if (city_god is not None and self.civilization == Civilization.CHINESE
                and city_god.tenant_id == self.tenant_id and not city_god.is_deleted):
            # 土地公报给自己的上级城隍(docs/08 §五、06 §二 第一站「通报当地城隍」),不按出身地另配。
            review = {**review, "city_god": city_god, "city_god_status": "PENDING"}
        if self.civilization == Civilization.CHINESE and review.get("city_god") is None:
            # 本殿没有能收案的城隍(没有匹配、没有兜底):不许开案(用户 2026-10-29)。在调用方的事务里抛,整笔回滚。
            raise city_gods.NoCityGodError()
        return {"untimely": untimely, "held_until": fated if untimely else None, **review,
                **self._duat_fields(died)}

    def _duat_fields(self, died=None) -> dict:
        """埃及入殿前(docs/02 §1.1、01 §4.2):登记了未得审判的情形就照它;否则木乃伊 70 天,候到那一天
        (`embalmed_until`;公元前死的不候)。标了早夭而死时已满 `EARLY_DEATH_UNDER` 岁的,标记不算,照常受审;
        没有出生日期的旧标记照旧。`died`:灵魂还没写上死亡日时(手开审判那条路)用它。"""
        if self.civilization != Civilization.EGYPTIAN:
            return {}
        from apps.judgment.models import DuatStage

        death = self._death_or(died)
        age = lifespan_years((self.birth_year, self.birth_month, self.birth_day), death)
        if self.duat_passage and not (self.duat_passage == self.DuatPassage.EARLY_DEATH
                                      and age is not None and age >= self.EARLY_DEATH_UNDER):
            return {"duat_stage": self.duat_passage}
        until = self.embalmed_until(died)
        return {"duat_stage": DuatStage.EMBALMING, "held_until": until} if until else {}

    def _death_or(self, died) -> tuple:
        if self.death_year is None and died is not None:
            return died.year, died.month, died.day
        return self.death_year, self.death_month, self.death_day

    def embalmed_until(self, died=None):
        """木乃伊 70 天候到哪一天(用户 2027-01-01):只有年份(或年月)的公元日期按那一年(月)的最后一天起算;
        公元前死的、没有死亡日的不候,是 None。"""
        from datetime import timedelta

        from apps.judgment.models import EMBALMING_DAYS  # cycle: judgment.models imports this module

        day = last_day_of(*self._death_or(died))
        return day + timedelta(days=EMBALMING_DAYS) if day else None
