"""
Disposition service — creates disposition from judgment verdict.
Routes to the correct realm based on civilization and verdict.
"""
from apps.core.dates import hall_today
from apps.core.shard_reads import with_fanout
from apps.disposition.models import Disposition, MemoryResetMechanism
from apps.events.services import EventService
from apps.judgment.models import OFFENCE_COURT, GreekCurability, Judgment, JudgmentMethod, Verdict, case_civilization
from apps.ledger.services import REBIRTH_CAPABLE_CIVILIZATIONS, LedgerService
from apps.realms.cosmology import COSMOLOGY
from apps.souls.models import Soul


class _TransitionRefusedError(Exception):
    """无节点处置执行时灵魂的转移被拒:抛出以回滚同一保存点里已写的执行标记。"""


def plan_blocks_nodeless(soul) -> bool:
    """灵魂有进行中的受刑计划时,不挂计划节点的处置(手建的)不能执行(F-DISP-03,2026-11-12)。

    此前它走「无节点」那条路:在原属把灵魂推成 REINCARNATING / SETTLED,在暂居殿把灵魂送回原属 ——
    而计划和它的站还 ACTIVE,此后完成不了也撤不了。计划进行中,去处由计划定。调用方持有灵魂行锁。"""
    from apps.sentence_plan.services import in_progress_plan

    return in_progress_plan(soul) is not None


class DispositionService:
    """
    Handles disposition creation and execution.
    Routes to civilization-specific realms based on verdict.
    """

    # -------------------------------------------------------------------------
    # Realm routing maps (realm_code lookups)
    # -------------------------------------------------------------------------

    # Chinese realms
    CHINESE_PURGATORY = "DY_00_PURGATORY"
    CHINESE_HEAVEN = "DY_01_HEAVEN"

    # The eight *punishment* courts, keyed by severity band. The ten courts are
    # a procedural sequence, not a severity ladder, and two of them administer
    # no punishment at all: the first reads the Ledger of Life and Death and
    # opens the case, the tenth assigns the next life. Sentencing a soul to
    # either is not a milder or harsher outcome, it is a category error — so
    # the band is clamped to 2..9 and those two courts are deliberately absent
    # from this map. Court 9 (阿鼻地狱) is the deepest hell and therefore the
    # ceiling; it is not the tenth court's job to be the worst.
    #
    # The keys are a severity band, *not* the realm's `tier` column, even
    # though both now run 1..10 over the same rows. Those were the same number
    # before this map was rewritten, which is part of how a realm called
    # "第十殿 / Tenth Court Yama" ended up holding the fifth court's king: tier
    # was doing duty as a karma bucket and as a court number simultaneously,
    # and whichever meaning you read it with, some other file disagreed. `tier`
    # is the court number now and nothing else; the bucket lives here.
    #
    # 2026-10-28: the severity band is now the FALLBACK. A case with a 罪目
    # (`Judgment.offence`) goes to the court that tries that kind of offence
    # (`apps.judgment.models.OFFENCE_COURT`, same keys as this map); only a
    # case without one is still sorted by severity. See `_route_chinese`.
    CHINESE_HELL_MIN_TIER = 2
    CHINESE_HELL_MAX_TIER = 9
    CHINESE_HELL_TIERS = {
        2: "DY_COURT_02_CHUJIANG",
        3: "DY_COURT_03_SONGDI",
        4: "DY_COURT_04_WUGUAN",
        5: "DY_COURT_05_YANLUO",
        6: "DY_COURT_06_BIANCHENG",
        7: "DY_COURT_07_TAISHAN",
        8: "DY_COURT_08_DUSHI",
        9: "DY_COURT_09_PINGDENG",
    }

    # European realms
    EU_HEAVEN = "EU_HEAVEN"
    EU_PURGATORY = "EU_PURGATORY"
    # 2026-10-28: the vestibule (Inf. III) for the neutrals, and the seven terraces by the sin purged on each
    # (Purg. X-XXVII, docs/03 §五). `tier` on the terrace rows is the same number as `purgatorio_terrace` on the
    # EU-DS-T1..T7 articles a deed cites.
    EU_ANTINFERNO = "EU_ANTINFERNO"
    EU_EARTHLY_PARADISE = "EU_EARTHLY_PARADISE"
    EU_PURGATORY_TERRACES = {
        1: "EU_PURGATORY_T1_PRIDE",
        2: "EU_PURGATORY_T2_ENVY",
        3: "EU_PURGATORY_T3_WRATH",
        4: "EU_PURGATORY_T4_SLOTH",
        5: "EU_PURGATORY_T5_AVARICE",
        6: "EU_PURGATORY_T6_GLUTTONY",
        7: "EU_PURGATORY_T7_LUST",
    }
    EU_HELL_CIRCLES = {
        1: "EU_HELL_1ST",   # Limbo
        2: "EU_HELL_2ND",   # Lust
        3: "EU_HELL_3RD",   # Gluttony
        4: "EU_HELL_4TH",   # Greed
        5: "EU_HELL_5TH",   # Anger
        6: "EU_HELL_6TH",   # Heresy
        7: "EU_HELL_7TH",   # Violence
        8: "EU_HELL_8TH",   # Malebolge (fraud)
        9: "EU_HELL_9TH",   # Treachery (Judas/Brutus)
    }

    #: Points of culpa per circle in `_route_european`'s stopgap depth ladder.
    #: Named rather than inlined so that the tests which pin the ladder as
    #: WRONG can build souls in known bands without hard-coding the arithmetic
    #: they are objecting to. It is a bucket width, not a doctrine: Dante sorts
    #: by kind of sin, not by quantity of it — see `_route_european`.
    EU_HELL_CULPA_BAND = 15

    #: Limbo and the sixth circle, the two circles that sort a soul by a fact about the person rather than by a
    #: deed (`Soul.baptism`, `Soul.denied_immortality`; review E-2, 2026-10-27). The culpa ladder lands on
    #: neither: its first band is Limbo only for the unbaptised, and it steps over the sixth (2026-11-13).
    EU_LIMBO_CIRCLE = 1
    EU_HERESY_CIRCLE = 6

    # Egyptian realms
    #
    # EG_ANNIHILATION IS AN OUTCOME, NOT AN ADDRESS. The row used to be
    # modelled as "Ammit's realm" — a hell the failed soul is sent to, with
    # Ammit living in it. Being devoured by Ammit is the second death: the heart
    # is destroyed and the person ceases to exist. There is no damned population
    # and nowhere for it to be, and Ammit stands at the balance in the Hall of
    # Two Truths, which is where seed_mythology seeds her. dde8696 corrected the
    # row's name and description on 2026-08-15 and deliberately left the code
    # alone, because the string was a live identifier in three places at once
    # and renaming it in any one of them alone would have broken the other two.
    #
    # The rename landed as the coordinated change that note asked for:
    #
    #   1. this constant and `_route_egyptian`'s two return sites,
    #   2. the seed row in apps/actors/mythology/realms.py, plus
    #      realms/0015_rename_devourer_to_annihilation for databases that
    #      already hold the old code — including Reincarnation.target_realm,
    #      which is a CharField and does not follow a rename the way the
    #      Disposition.destination_realm foreign key does,
    #   3. the frontend's annihilation signal, which no longer hard-codes a
    #      string at all: it reads ANNIHILATION_REALM_CODE from
    #      frontend/src/lib/realmCodes.ts.
    #
    # tests/test_annihilation_realm_code.py compares this constant against that
    # TypeScript module, so the next rename cannot land on one side only.
    EG_AARU = "EG_AARU"           # Paradise (passed)
    EG_ANNIHILATION = "EG_ANNIHILATION"  # Annihilation (failed) — see above
    EG_DUAT_ENTRY = "EG_DUAT_ENTRY"  # Entry/purgatory

    # Greek realms — Plato's fork and the two roads out of it (Gorgias 524a).
    #
    # FOUR CODES, THREE DESTINATIONS. The meadow is the ground the judging
    # happens on, not a place anyone is sent to; see `_route_greek` for why a
    # RETRY lands there anyway. Asphodel is the third road (owner 2026-11-11,
    # docs/04 §三): the middle verdict, PURGATORY, goes there. The meadow's code was `EU_PLATO_MEADOW`
    # until realms/0032 (user decision 2026-11-07; see GREEK_REALMS §CODES in
    # apps/actors/mythology/realms.py).
    GR_MEADOW = "GR_PLATO_MEADOW"
    GR_ISLES = "GR_ISLES_OF_THE_BLESSED"
    GR_TARTARUS = "GR_TARTARUS"
    GR_ASPHODEL = "GR_ASPHODEL_MEADOW"

    _AUTO = object()

    @classmethod
    def route_realm(cls, soul: Soul, verdict: str, judgment_method: str = JudgmentMethod.STANDARD,
                    judgment: Judgment | None = None):
        """The realm automatic routing sends this soul to for this verdict, or None.

        With `judgment`, the ledger is read without that case's non-admitted
        evidence (see `_route_to_realm`)."""
        from apps.realms.models import realm_by_code

        realm_code = cls._route_to_realm(soul, verdict, judgment_method, judgment=judgment)
        return realm_by_code(realm_code, tenant_id=judgment.tenant_id if judgment is not None else soul.tenant_id)

    @classmethod
    def create_from_judgment(
        cls, judgment: Judgment, *, realm=_AUTO, sentence_years=None, is_eternal=None,
        auto_realm=None, term_reason="",
    ) -> Disposition:
        """
        Create a disposition based on judgment verdict and civilization.
        Routes to the correct realm using civilization-specific rules.

        `realm` / `sentence_years` / `is_eternal` are the officer's own choice
        at conclusion (审判台「戊 · 发落」), already validated by
        `apps.disposition.destination.resolve_placement`. Left out, the
        disposition is exactly the automatic one.
        """
        from django.db import transaction

        soul = judgment.soul
        verdict = judgment.verdict
        civilization = case_civilization(judgment)  # the case's hall, not the residence (review 2026-11-01 #12)

        overridden = realm is not cls._AUTO or sentence_years is not None or is_eternal is not None
        if realm is cls._AUTO:
            realm = cls.route_realm(soul, verdict, judgment.judgment_method, judgment=judgment)
        if is_eternal is None:
            is_eternal = realm.is_eternal if realm else False
        # 希腊判官加上「不可医」的标记(v4 D7,Grg. 526b-c):永远的儆戒(525b-c),出口不纳(Rep. 615c-616a)。
        # 同一个塔尔塔罗斯收两种人,永久属于这个灵魂而不属于那个地方,所以落在处置上、不改界域。
        if getattr(judgment, "greek_curability", "") == GreekCurability.INCURABLE and verdict == Verdict.FAILED:
            is_eternal = True
        # 没写刑期的按界域的默认刑期(用户 2026-10-29;表与出处见 `default_terms`),判官可改。
        from apps.disposition.default_terms import fill
        sentence_years = fill(sentence_years, realm.realm_code if realm else "", is_eternal=is_eternal)

        with transaction.atomic():
            disposition = Disposition.objects.create(
                soul=soul,
                judgment=judgment,
                destination_realm=realm,
                is_eternal=is_eternal,
                sentence_years=sentence_years,
                # THE REALM SAYS WHAT HAPPENS TO THE MEMORY, AND UNTIL NOW
                # NOBODY ASKED IT. `is_eternal` was copied off the realm here
                # and `memory_reset_mechanism` was not, so every auto-created
                # disposition took the field's default of NONE — which made
                # 孟婆汤 on twelve Chinese realms, the Egyptian SPELL on five
                # and Dante's LETHE on two into seed data that nothing read.
                # `apps/reincarnation/services.py`'s `if disposition
                # .memory_reset != "NONE"` branch could not fire, so a soul
                # that drank the broth at the tenth court was reborn carrying
                # the description of the life it had just left.
                #
                # A disposition with no realm keeps NONE, which is the same
                # answer as before for the case realms/0018 documents: an
                # unmapped tenant produces `destination_realm=None`, and
                # inventing a mechanism for a destination that does not exist
                # would be worse than the gap this fixes.
                memory_reset=(
                    realm.memory_reset_mechanism if realm
                    else MemoryResetMechanism.NONE
                ),
                notes=f"Auto-created from {civilization} judgment {judgment.id}",
                term_reason=term_reason,
                tenant=soul.tenant,
            )
            # 行程拓扑:判决把灵魂送进目的地(没有目的地 = 离开了法庭、去向未知)。
            from apps.realms.path import SoulPathService
            SoulPathService.enter(soul, realm, tenant_id=disposition.tenant_id)

            # Same transaction as the row it describes: a failed event insert rolls the disposition back.
            from apps.events.services import log_disposition_created
            log_disposition_created(disposition, auto_realm=auto_realm, overridden=overridden, term_reason=term_reason)

        return disposition

    @classmethod
    def _route_to_realm(
        cls,
        soul: Soul,
        verdict: str,
        judgment_method: str = JudgmentMethod.STANDARD,
        judgment: Judgment | None = None,
    ) -> str:
        """
        Route a soul to the correct realm based on civilization, verdict,
        karma balance, and judgment method.

        ON THE ADMITTED LEDGER (产品负责人 2026-09-25). Given the `judgment`
        being concluded, records that case ruled not admitted (采信) are left out
        of every figure a router reads: the balance, the 不可折 demerit, European
        culpa and the circles its deeds cite. The desk's 「采信后余额」 and the
        destination picker's default are the same reading, so what the officer
        sees is what the soul is routed on. Nothing excluded → the full ledger,
        exactly as before (`LedgerService.get_admitted_routing_inputs` answers
        None). The Greek router reads no ledger figure, so admission cannot move it.
        """
        from apps.judgment.services import EvidenceAdmissionService

        # With a case: its hall's cosmology (review 2026-11-01 #12), the one `route_realm` looks the realm up in.
        civilization = case_civilization(judgment) if judgment is not None else soul.civilization
        admitted = None
        if judgment is not None:
            admitted = LedgerService.get_admitted_routing_inputs(
                soul, judgment.cycle, EvidenceAdmissionService.not_admitted_ids(judgment)
            )
        karma = admitted["karma"] if admitted else soul.karmic_balance

        # Which router a cosmology uses is registered in `apps.realms.cosmology.COSMOLOGY` (`route`);
        # the four `_route_case_*` below prepare each one's ledger inputs, as the if/elif chain here did.
        policy = COSMOLOGY.get(civilization)
        if policy is None:
            # No cosmology, so no realm. This branch is reached when the
            # soul's tenant code is not in TENANT_CIVILIZATION — see
            # UNKNOWN_CIVILIZATION in apps/core/civilization.py.
            #
            # It used to return CHINESE_PURGATORY, which was the same mistake
            # the civilization fallback itself was making, one layer down: a
            # soul nobody could place was quietly filed into a Chinese realm.
            # Diyu's purgatory is a specific place in a specific afterlife,
            # not a waiting room for administrative errors, and a soul put
            # there is not "pending" — it has been assigned somewhere, and the
            # record will read as if that were deliberate.
            #
            # An empty realm code matches no Realm, so the disposition is
            # created with destination_realm=None. That record is visibly
            # incomplete, which is what it is: the judgment happened, and
            # where the soul goes is not answerable until someone configures
            # the tenant.
            return ""
        return policy.route(soul, verdict, judgment_method, judgment, admitted, karma)

    @classmethod
    def _route_case_chinese(cls, soul, verdict, judgment_method, judgment, admitted, karma) -> str:
        # 「功過有不可折者」 reaches the router here, and only here.
        #
        # `karma` is merit minus demerit over one undifferentiated pool, so
        # a hundred hundred-cash alms cancel a killing in it exactly. That
        # arithmetic is still what `karmic_balance` means everywhere else in
        # this system (it is a column expression that querysets sort and
        # filter on — see apps/souls/querysets.py), so it is not redefined;
        # what changes is which number sentences a Chinese soul.
        #
        # Computed only for FAILED, because that is the only branch that
        # consumes a severity figure and computing one walks the soul's
        # whole record set. A PASSED soul goes to heaven regardless and a
        # PURGATORY/RETRY soul waits regardless; neither should pay for a
        # ledger read to be told so.
        if verdict != Verdict.FAILED:
            unoffset_demerit = None
        elif admitted:
            unoffset_demerit = admitted["unoffset_demerit"]
        else:
            unoffset_demerit = LedgerService.get_unoffset_demerit(soul)
        return cls._route_chinese(soul, verdict, karma, unoffset_demerit,
                                  offence=judgment.offence if judgment is not None else "")

    @classmethod
    def _route_case_european(cls, soul, verdict, judgment_method, judgment, admitted, karma) -> str:
        # `karma` is deliberately not passed. European culpa is the demerit
        # total alone (apps/ledger/readings.py::_european_reading), so the
        # net balance is not merely unused here — handing it over is what
        # let a hundred alms buy a killing down to circle 1.
        if admitted:
            return cls._route_european(soul, verdict, admitted["demerit"], excluded=admitted["excluded"])
        return cls._route_european(soul, verdict, soul.demerit_score)

    @classmethod
    def _route_case_egyptian(cls, soul, verdict, judgment_method, judgment, admitted, karma) -> str:
        return cls._route_egyptian(soul, verdict, judgment_method, karma)

    @classmethod
    def _route_case_greek(cls, soul, verdict, judgment_method, judgment, admitted, karma) -> str:
        # No ledger figure is passed, and the omission is the argument. The
        # other three routers are each handed a number because each of
        # those cosmologies grades an outcome once the verdict has fixed
        # it — a court, a circle, a threshold. Plato's fork has nothing to
        # grade: two roads, no depth. See `_route_greek`.
        return cls._route_greek(soul, verdict)

    @classmethod
    def _route_chinese(
        cls,
        soul: Soul,
        verdict: str,
        karma: int,
        unoffset_demerit: float | None = None,
        offence: str = "",
    ) -> str:
        """
        Route Chinese soul based on verdict and severity.

        `unoffset_demerit` is the fault left standing once merit has been netted
        off *within* its own class — 「功過有不可折者。如用財之百功，不可折致死
        人之百過。」 (《文昌帝君功過格·凡例》). When it is given it is the
        severity input; `karma` then decides nothing at all here, and that is
        the change. Under `abs(karma)` a soul who gave a hundred hundred-cash
        alms and killed a man read as a soul at zero and was sentenced to 第二
        殿楚江王, the mildest punishment court — nine courts milder than the same
        killing alone, the difference being a hundred coins. See
        `LedgerService.get_unoffset_demerit`.

        None means no partitioned reading was available (a soul with no scored
        records; or a direct call from a unit test exercising the tier
        arithmetic), and `abs(karma)` is used exactly as before. That fallback
        is a refusal to invent a partition, not a softer rule: see the same
        method for why 0 would have been a claim and None is not.

        The two are never blended and never compared. A ledger is partitioned or
        it is not; taking `max(abs(karma), unoffset_demerit)` would let the
        undifferentiated pool raise a sentence the partition says is unwarranted,
        which is the netting error again with the sign flipped.

        The verdict is the court's authoritative judicial decision; severity is
        only the input used to pick a tier *within* the outcome the verdict
        already determined — so an unoffset killing does not overturn a PASSED
        verdict any more than a positive balance used to overturn a FAILED one.
        This used to be checked as
        `verdict == PASSED or karma >= 0`, a disjunction that let a
        nonnegative karmic balance send a FAILED/PURGATORY/RETRY soul to
        heaven anyway. Because merit and demerit both decay toward zero for
        old souls, karmic_balance == 0 for every sufficiently ancient soul
        regardless of what it actually did in life — so a soul a court had
        explicitly condemned was being routed to heaven purely because its
        karma had decayed away to a tie. An explicit verdict must never be
        overridden by an arithmetic tie, so verdict is checked first, not
        disjunctively with karma.
        """
        if verdict == Verdict.PASSED:
            # PASSED is final and authoritative — heaven regardless of karma.
            return cls.CHINESE_HEAVEN
        if verdict == Verdict.FAILED:
            # FAILED is final and authoritative too — hell, regardless of
            # karma's sign. Karma only picks *how bad*: a FAILED soul with
            # karma == 0 still goes to hell, not purgatory. Purgatory is
            # reserved below for verdicts that are themselves inconclusive
            # (PURGATORY/RETRY); this soul's guilt is not inconclusive, so
            # conflating the two would blur a real distinction. The tier
            # formula already floors at the mildest punishment court via
            # max(CHINESE_HELL_MIN_TIER, ...) for any hell-bound soul, so
            # karma == 0 needs no special case — it lands in 第二殿楚江王,
            # which is the correct floor for "guilty, but no recorded
            # severity", not a free pass.
            #
            # That floor is also where a FAILED soul with *only* merit now
            # lands. `abs(karma)` used to send it to the deepest hell for
            # having been generous — abs() reads a magnitude and cannot tell
            # +95 from -95 — and 不可折 severity, being a demerit total, has no
            # sign to lose. A soul with no recorded fault has no recorded
            # severity, which is precisely the case the floor is for.
            #
            # 罪目先行(docs/11 §3.1 第四步「根据罪行类型分配至对应殿位」;docs/01 十殿表):十殿按所掌的罪类分,
            # 不是一条轻重阶梯。案子填了罪目(`Judgment.offence`)就去掌那一类的殿,与业力多少无关。
            # 没填罪目时才退回下面按严重度的分档 —— 那是罪目这一列出现之前的读法,存量的案子、
            # 不带 judgment 的调用(`allowed_realm_codes` 的扫描)都走它。两条路能到的殿都是二至九殿,
            # 所以允许集合不变。
            court = OFFENCE_COURT.get(offence)
            if court is not None:
                return cls.CHINESE_HELL_TIERS[court]
            severity = abs(karma) if unoffset_demerit is None else unoffset_demerit
            tier = min(
                cls.CHINESE_HELL_MAX_TIER,
                max(cls.CHINESE_HELL_MIN_TIER, int(severity // 10) + 1),
            )
            return cls.CHINESE_HELL_TIERS.get(
                tier, cls.CHINESE_HELL_TIERS[cls.CHINESE_HELL_MAX_TIER]
            )
        # PURGATORY and RETRY are themselves non-final/inconclusive verdicts
        # — the soul waits, regardless of what karma says. A nonnegative
        # karma balance is not a reason to short-circuit an appeal straight
        # to heaven.
        return cls.CHINESE_PURGATORY

    @classmethod
    def _route_european(cls, soul: Soul, verdict: str, culpa: int, excluded=(), unbaptised: bool | None = None) -> str:
        """
        Route European soul based on verdict and culpa (Dante's Inferno circles).

        LIMBO AND HERESY READ THE PERSON (2026-10-27, review E-2; docs/03_七宗罪与地狱惩罚.md §三).
        Limbo (circle 1) holds the unbaptised and those born before Christ — it is not a light sentence.
        So: an unbaptised soul (`Soul.baptism` UNBAPTISED / BEFORE_CHRIST) with no heavier sin goes to Limbo,
        on a PASSED verdict too (the virtuous pagans of Inf. IV would pass any weighing of deeds); a heavier sin
        wins over Limbo (user decision: heavy sin first). A soul not recorded as unbaptised never lands in Limbo:
        the culpa ladder's floor is circle 2. `Soul.denied_immortality` puts a FAILED soul in the sixth circle
        (Inf. X.13-15) unless it was repented before death, and unless a cited deed lies deeper. `unbaptised` overrides the soul's own field for callers
        without a soul (`allowed_realm_codes` sweeps both).

        Same precedence rule as `_route_chinese`: verdict is checked first
        and is authoritative, the ledger only selects circle depth once FAILED
        is already established. See `_route_chinese` for why the previous
        `verdict == PASSED or karma >= 0` disjunction was wrong.

        MERIT NO LONGER ENTERS, AND THE DEPTH LADDER IS STILL NOT DANTE'S.
        Those are two separate statements and only the first has been acted on.

        1. What was fixed: `abs(karma)`, merit minus demerit
        ----------------------------------------------------
        The depth used to be read off `abs(karma)`, so a European soul got
        *shallower* — milder — the more good it had done: a hundred alms against
        one killing netted to zero and landed the killer in circle 1. That is
        the trade apps/ledger/readings.py rules out for this cosmology by name:
        「in this cosmology a good deed does not retire a sin, absolution does,
        and letting merit reduce culpa would rebuild the Chinese netting account
        under a Latin name」. `_european_reading` already reports `culpa` as the
        DEMERIT total alone for exactly that reason, and the router now reads
        the same figure off the same column.

        This is NOT the 不可折 treatment 5ef73ed gave `_route_chinese`.
        「功過有不可折者」 is a limit on 功過相抵, 功過相抵 is a Chinese mechanic,
        and a 1724 Daoist ledger has no jurisdiction over Dante's circles;
        `LedgerService.get_unoffset_demerit` still returns None here and is still
        not called. What changed is that European guilt is now read by the
        European rule that readings.py already states — merit is simply not on
        the scale — rather than by a partition borrowed from somebody else.

        `culpa` is supplied by the caller as `soul.demerit_score`, not fetched
        through a ledger walk, because unlike the unoffset figure there is
        nothing to partition: culpa *is* the decayed demerit total, which is the
        column `recalculate_soul_ledger` writes and the rest of the system
        displays. There is therefore no "no partition available" case, no None
        to fall back from — and no fallback that could quietly readmit merit.
        It is a parameter rather than a lookup for the reason `_route_chinese`
        takes its severity as one: the arithmetic stays unit-testable without a
        database.

        2. What was NOT fixed: sorting nine circles by magnitude at all
        ---------------------------------------------------------------
        Dante does not layer Hell by how much wrong was done. He layers it by
        WHAT KIND, and says so outright — Virgil, Inf. XI.79-84, citing the
        Ethics: 「Incontinence, and Malice, and insane Bestiality」 (Longfellow
        1867, Project Gutenberg #1001). Incontinenza fills circles 2-5; malizia
        works "by force or fraud" (Inf. XI.22-24) — violence in the seventh
        circle, fraud in the eighth, and the fraud that breaks a special trust,
        treachery, "in the smallest circle" (XI.52-66), the ninth. Which circle
        「matta bestialitade」 names is disputed among the commentators (violence
        is the usual reading) and this project assigns it to none; the sixth
        circle, heresy, stands outside the three headings altogether. The wall
        of Dis divides 2-5 from 6-9 (audit EU-5, 2026-11-13).
        docs/lore-verification/verify-christian-structure.md §2, §3.1, §6.

        So `culpa // 15` is the wrong SHAPE, not merely the wrong input. Under
        it a fraud and a murder of equal weight go to the same circle, which
        Inf. XI puts on opposite sides of Dis; and circle 1, the floor this
        arithmetic lands a nearly-blameless soul in, is Limbo — the virtuous
        pagans and unbaptized infants, who are there for want of baptism and not
        as a light sentence (Inf. IV).

        3. Why it is not fixed here: the classification does not exist
        --------------------------------------------------------------
        Routing by kind needs to know what kind, and nothing in this system
        records it:

          * `Soul` carries `merit_score` and `demerit_score`, and two facts about
            the person (`baptism`, `denied_immortality`) that reach circles 1 and
            6 only — no kind of deed.
          * `SoulRecord.category` (RecordCategory) is the closest thing, and it
            is a Chinese vocabulary — apps/ledger/fungibility.py maps each
            member onto a 功過格 gate. It has no member for lust, gluttony,
            wrath, heresy or treachery, which is five of the nine circles; and
            treachery is not a deed type at all but a relationship of trust
            betrayed (kin / country / guest / benefactor, Inf. XXXII-XXXIV),
            which no field records.
          * `Judgment` records `evidence_json`, `confession` and `notes`, all
            free-form, plus `JudgmentCitation` to a `Statute`.
          * The only European corpus is DEADLY_SIN — the seven capital sins,
            EU-DS-T1..T7. Those are PURGATORIO terraces. Every article carries
            NOT_A_CIRCLE_NOTE saying so, the `dante_circle` payload key that an
            earlier version invented was withdrawn in 8308204 as a coordinate
            the poem does not have, and pride, envy and sloth get no circle at
            all. Citing a terrace article says nothing about a circle.

        Inventing the missing classification is the one repair that is certainly
        wrong; docs/lore-verification/README.md §1 says so about this exact
        material, and 8308204 is what happened the last time it was tried.

        So this method sentences on culpa, states that the ladder is a stopgap,
        and does not manufacture a taxonomy to replace it.
        `tests/test_european_hell_basis.py` pins both halves: the merit fix, and
        the contradiction that remains — whoever supplies real sin
        classification has to delete those assertions on purpose.
        """
        if unbaptised is None:
            unbaptised = soul is not None and soul.baptism in (Soul.Baptism.UNBAPTISED, Soul.Baptism.BEFORE_CHRIST)
        limbo = cls.EU_HELL_CIRCLES[cls.EU_LIMBO_CIRCLE]
        if verdict == Verdict.PASSED:
            return limbo if unbaptised else cls.EU_HEAVEN
        if verdict == Verdict.FAILED:
            # BY KIND WHERE THE KIND IS RECORDED, BY THE LADDER WHERE IT IS NOT.
            #
            # `SoulRecord.inferno_article` cites the seeded EU-INF-* corpus,
            # which carries each article's circle. A soul with any classified
            # deed is sorted by the GRAVEST circle its deeds cite, and that word
            # is the poem's own arithmetic rather than a threshold invented
            # here: Inf. XI.22-27 has fraud graver than violence "because it is
            # a fault peculiar to man", and the order of the nine is the order
            # of the descent. A soul who both killed and swindled is a swindler
            # as far as the eighth circle is concerned.
            #
            # NOT a total replacement, deliberately. Every row written before
            # souls/0029 is unclassified and falls through to the ladder below,
            # exactly as before. Inferring a circle from `RecordCategory`
            # instead would be the mapping the EU-INF corpus exists to avoid —
            # that vocabulary is Chinese, mapped onto 功過格 gates, with no
            # member for five of the nine circles.
            kinds = [cls._deepest_cited_circle(soul, excluded)]
            if soul is not None and soul.unrepented_heresy:
                kinds.append(cls.EU_HERESY_CIRCLE)
            kinds = [c for c in kinds if c is not None]
            if kinds:
                return cls.EU_HELL_CIRCLES[max(kinds)]
            # The neutrals (Inf. III): outside the nine circles, so before the ladder — and after any cited
            # circle, because a soul with a classified deed did not live "without infamy".
            if soul is not None and soul.neutral_in_life:
                return cls.EU_ANTINFERNO

            # culpa / 15 → circle 1-9. A stopgap ladder on the right number,
            # not Dante's basis; see §2 and §3 above. culpa is a demerit total
            # and so is never negative — there is no magnitude to take and no
            # sign to lose, which is why there is no abs() here any more.
            circle = min(9, max(1, (culpa // cls.EU_HELL_CULPA_BAND) + 1))
            # The ladder never lands on the sixth circle (user decision 2026-11-13, audit EU-7): heresy is a
            # belief, reached only through `Soul.denied_immortality` above. The band that used to fall there
            # goes one lower, to the seventh.
            if circle == cls.EU_HERESY_CIRCLE:
                circle += 1
            # The ladder's first band is "nothing heavier than Limbo": Limbo for the unbaptised, the second circle
            # for everyone else — Limbo is not where a light sinner goes (Inf. IV).
            if circle == cls.EU_LIMBO_CIRCLE:
                return limbo if unbaptised else cls.EU_HELL_CIRCLES[2]
            return cls.EU_HELL_CIRCLES[circle]
        # PURGATORY and RETRY: inconclusive verdict, soul waits regardless
        # of what the ledger says. An original RETRY never reaches here — it is
        # heard again instead (`JudgmentConclusionService`), and a reopen or an
        # appeal to RETRY is refused (`sentence_plan.requests`): purgatory holds
        # only the saved (docs/01 §1.2) and ascends to heaven when served.
        #
        # BY TERRACE WHERE THE SIN IS CITED (2026-10-28, docs/03 §五). A deed filed under one of the seven
        # EU-DS-T* articles (`SoulRecord.statute`) names the sin, and the article names its terrace. The soul
        # starts on the LOWEST terrace it owes — the climb is bottom to top (Purg. X-XXVII) — and the summit
        # (`ascend_from_purgatory`) is reached by finishing it. No cited capital sin: the mountain, as before.
        if verdict == Verdict.PURGATORY:
            terrace = cls._lowest_cited_terrace(soul, excluded)
            if terrace is not None:
                return cls.EU_PURGATORY_TERRACES[terrace]
        return cls.EU_PURGATORY

    @classmethod
    def _cited_demerits(cls, soul: Soul, excluded=()):
        """This life's DEMERIT records the case admits (all of them for a caller without a case)."""
        return soul.current_life_records().filter(record_type="DEMERIT").exclude(pk__in=list(excluded))

    @classmethod
    def _lowest_cited_terrace(cls, soul: Soul, excluded=()) -> int | None:
        """The lowest Purgatorio terrace any admitted DEMERIT deed's DEADLY_SIN article names, or None.

        Read off the article's `payload_json["purgatorio_terrace"]` (statutes_european), never off the code —
        the same rule `_deepest_cited_circle` follows. soul=None (the `allowed_realm_codes` sweep) has no deeds.
        """
        if soul is None:
            return None
        terraces = [
            terrace
            for terrace in cls._cited_demerits(soul, excluded).filter(statute__corpus="DEADLY_SIN")
            .values_list("statute__payload_json__purgatorio_terrace", flat=True)
            if isinstance(terrace, int) and terrace in cls.EU_PURGATORY_TERRACES
        ]
        return min(terraces) if terraces else None

    @classmethod
    def refuse_against_gravity(cls, soul: Soul, verdict: str, excluded=()) -> None:
        """Mortal or venial decides hell or purgatory (docs/01 §1.2-1.3, docs/03 §二). Raises on a mismatch.

        * An admitted mortal sin unrepented at death (`SinGravity.MORTAL`) is self-exclusion from God
          (CCC 1033): PASSED or PURGATORY is refused, 400 `mortal_sin_unrepented`.
        * FAILED needs a mortal sin when every admitted demerit is classified and none is unrepented-mortal
          (venial sins "do not bring eternal death", a confessed mortal sin's eternal punishment is remitted):
          400 `no_mortal_sin`. An unclassified demerit, a denial of immortality (the sixth circle's belief) or
          a neutral life (the vestibule) leaves FAILED as it was — nothing here says what those weigh.
        * PURGATORY is refused for a soul recorded unbaptised or born before Christ (user decision 2026-11-13,
          audit EU-1): purgatory holds those who died in grace (docs/01 §1.2, CCC 1030), and Virgil's Limbo
          does not climb the mountain (Purg. VII). 400 `unbaptised_no_purgatory`. Before this a PASSED verdict
          sent such a soul to Limbo for ever while the harsher PURGATORY sent it, in time, to heaven.
          `UNRECORDED` is not checked, and PASSED / FAILED are as they were.
        * PASSED is refused for a soul recorded as denying immortality (user 2027-01-01): a heresy that was
          established does not enter heaven or Limbo, repented or not. 400 `heresy_cannot_pass`.
        * PURGATORY takes such a soul only when the denial is recorded as repented before death (`denial_repented`; user
          2027-01-01, Inf. X, CCC 1030, Purg. III). 400 `heresy_no_purgatory`. Repented, it is judged like anybody:
          FAILED no longer rests on the denial, except where the soul is unbaptised and no verdict would be left.
        RETRY is not checked: an original RETRY hears the case again, and elsewhere it is refused already.
        Only European souls; the caller checks the civilization.
        """
        from apps.sentence_plan.requests import PlanChangeRefusedError
        from apps.souls.record_models import SinGravity

        if verdict == Verdict.RETRY:
            return
        gravities = list(cls._cited_demerits(soul, excluded).values_list("sin_gravity", flat=True))
        mortal = SinGravity.MORTAL in gravities
        if mortal and verdict in (Verdict.PASSED, Verdict.PURGATORY):
            raise PlanChangeRefusedError(
                "An admitted mortal sin unrepented at death excludes heaven and purgatory; the verdict is FAILED",
                "mortal_sin_unrepented")
        if verdict == Verdict.PASSED and soul.denied_immortality:
            raise PlanChangeRefusedError(
                "The soul's heresy is established (it denied the immortality of the soul); the verdict cannot be PASSED",
                "heresy_cannot_pass")
        if verdict == Verdict.PURGATORY and soul.unrepented_heresy:
            raise PlanChangeRefusedError(
                "Purgatory holds those who died in grace; a denial of immortality not recorded as repented before death "
                "is judged FAILED",
                "heresy_no_purgatory")
        unbaptised = soul.baptism in (Soul.Baptism.UNBAPTISED, Soul.Baptism.BEFORE_CHRIST)
        if verdict == Verdict.PURGATORY and unbaptised:
            raise PlanChangeRefusedError(
                "Purgatory holds those who died in grace; a soul unbaptised or born before Christ is not sent "
                "there — PASSED places it in Limbo, FAILED where its sins send it",
                "unbaptised_no_purgatory")
        if (verdict == Verdict.FAILED and gravities and not mortal and "" not in gravities
                and not soul.unrepented_heresy and not (soul.denied_immortality and unbaptised)
                and not soul.neutral_in_life):
            raise PlanChangeRefusedError(
                "Every admitted sin is venial or absolved; they are purged, not damned — the verdict is PURGATORY",
                "no_mortal_sin")

    @classmethod
    def _deepest_cited_circle(cls, soul: Soul, excluded=()) -> int | None:
        """The lowest circle any of this soul's DEMERIT deeds cites, or None.

        `excluded`: record ids the case being concluded did not admit — a deed
        not admitted as evidence does not sort the soul either.

        Reads the circle off the cited Statute's payload rather than parsing it
        out of the code. `EU-INF-C8-B2` looks like it says 8, and it does — but
        a parser that believed the string would be a second reader of a fact the
        corpus already states, and the two would be free to disagree the first
        time a code is renamed. `apps/actors/mythology/statutes_inferno.py`
        writes `circle` into `payload_json` for exactly this.

        MERIT RECORDS ARE NOT CONSULTED. Dante's circles hold the damned;
        `apps/ledger/readings.py` already rules for this cosmology that a good
        deed does not retire a sin, and letting a cited merit pull a soul upward
        would be that netting under another name.

        LIMBO AND HERESY ARE NOT REACHABLE HERE, which is not an oversight —
        their articles carry `aristotle: None` because Virgil's tripartition at
        Inf. XI gives them no heading. They are facts about a person, not about
        a deed; see `Soul.baptism` and `Soul.denied_immortality`. A record
        citing either is refused on write, so this never has to decide what to
        do with one.
        """
        from apps.judgment.models import Statute

        # `_route_european` is called with soul=None by callers that have a
        # culpa figure and no row — apps/disposition/tests.py does it directly
        # to exercise the ladder at chosen totals. Found by that suite going
        # red, not by reading: a soul is where the citations live, so no soul
        # is no citation and the ladder answers, which is what those callers
        # were already asking for.
        if soul is None:
            return None

        codes = [
            code
            for code in soul.current_life_records().filter(record_type="DEMERIT")
            .exclude(pk__in=list(excluded)).values_list("inferno_article", flat=True)
            if code
        ]
        if not codes:
            return None
        circles = [
            circle
            for circle in Statute.all_objects.filter(tenant_id=soul.tenant_id, code__in=codes).values_list(
                "payload_json__circle", flat=True
            )
            if isinstance(circle, int)
        ]
        return max(circles) if circles else None

    @classmethod
    def _route_egyptian(
        cls,
        soul: Soul,
        verdict: str,
        judgment_method: str,
        karma: int,
    ) -> str:
        """Route an Egyptian soul by the weighing's verdict, whatever the method column says.

        Every Egyptian case is weighed (docs/01 §3.3, 02 §1.1; user 2026-10-27), and the verdict IS
        the scale's (apps/judgment/weighing.py): PASSED = not heavier than the feather → Aaru,
        FAILED = heavier → Ammit, the second death. `judgment_method` and `karma` are received and
        unused: a STANDARD Egyptian case used to reach Aaru on net merit ≥ 50, a rule no Egyptian
        source has. PURGATORY / RETRY no longer conclude an original weighing (a wavering scale is
        weighed again, no destination); the Duat entry answer stays for rows written before that and
        for an appeal's re-routing.
        """
        if verdict == Verdict.PASSED:
            return cls.EG_AARU
        if verdict == Verdict.FAILED:
            return cls.EG_ANNIHILATION
        return cls.EG_DUAT_ENTRY

    @classmethod
    def _route_greek(cls, soul: Soul, verdict: str) -> str:
        """Route a Greek soul. Three roads out of one meadow, and nothing to grade.

        THREE ROADS SINCE 2026-11-11 (owner's decision; docs/04 §三): the just
        to the Isles, ordinary souls to the Asphodel Meadow, the great
        wrongdoers to Tartarus. docs/04 gives no numeric condition for
        「ordinary」, so no ledger figure is read here either: the middle road is
        taken by the middle verdict, PURGATORY ("intermediate"), and only RETRY
        is left standing on the meadow. Where the paragraphs below speak of two
        roads, or of PURGATORY as unsettled, they describe Gorgias 524a and the
        system before that decision; the no-severity argument is unchanged.

        THE SOURCE IS ONE SENTENCE AND IT NAMES ALL THREE PLACES. Plato,
        Gorgias 524a: the dead are judged 「in the meadow at the dividing of the
        road, whence are the two ways leading, one to the Isles of the Blest,
        and the other to Tartarus」. That is the whole geography this method
        has, and it is the whole geography it is allowed to have — the two
        destination rows exist in `GREEK_REALMS` *because* that sentence names
        them.

        The map has since gained one row this passage does not name —
        `GR_ACHERON`, the crossing, from Aeneid 6 — and that changes nothing
        here: a crossing is passed through before the judging and no verdict
        sends a soul to it, so it is not a `_route_greek` outcome and must not
        become one. See the basis note at the top of `GREEK_REALMS`, which
        divides the two texts by what each is asked for: Plato supplies the
        judgment this method performs, Virgil the ground it happens on.

        WHY THERE IS NO SEVERITY INPUT. `_route_chinese` takes an unoffset
        demerit figure and `_route_european` takes culpa because both
        cosmologies grade an outcome the verdict has already fixed: ten courts,
        nine circles. Plato's fork has no such dimension. A road is not deep,
        and 524a does not say the greatly unjust go further along it than the
        slightly unjust — it says which way each is sent. So this method reads
        the verdict and nothing else, and the two ladders next door are
        deliberately not borrowed:

          * NOT the European circles. Depth is Dante's structure, arrived at
            through Inf. XI's kinds of sin; `_route_european` §2 already records
            that even *that* ladder is the wrong shape for its own poem.
            Copying it here would import a stopgap as a doctrine.
          * NOT the Chinese pool. `apps/ledger/readings.py` refuses 功過相抵 for
            this cosmology by name: Republic X 615b requites good-doing on its
            own road and in its own measure, never as a subtraction from the
            term owed on the other, and netting the two 「would rebuild the
            Chinese account under a Greek name」.
            `LedgerService.get_unoffset_demerit` returns None for a Greek soul
            and is not called here.

        WHERE AN INCONCLUSIVE VERDICT GOES, AND WHY THAT IS NOT A THIRD ROAD.
        524a is a single sorting at a fork; it has no 「pending」 outcome,
        because nothing in it is pending — the judges try the case and the soul
        takes one road or the other. `Verdict` has four members and two of them
        (PURGATORY, RETRY) say the outcome is not fixed yet, so this system can
        hold a state the passage does not describe. It is answered by naming
        the one place in 524a that is *not* a destination: the meadow itself.
        A soul whose verdict is unfinished has not been sent anywhere; it is
        still standing where the judging happens. That is a statement about the
        absence of a sorting, not the invention of a third outcome, and it is
        why `GR_MEADOW` must never appear beside the other two as an outcome
        anywhere else.

        RETRY in particular has a sourced home there and no home above it.
        Gorgias 524a gives Rhadamanthus the dead of Asia and Aeacus those of
        Europe, and Minos 「the privilege of the final decision」 when those two
        are in doubt — the review happens *at the fork*, and there is nothing
        over Minos to appeal to. `tests/test_workflow_appeal_nodes.py` records
        the same absence from the workflow side.

        THE INCURABLE (ἀνίατοι) TAKE THE SAME ROAD, AND STAY (v4 D7, user
        2026-11-06). Both dialogues say the incurable are punished for ever:
        Gorgias 525b-c makes them everlasting examples who no longer benefit,
        Republic X 615c-616a has the mouth roar and refuse them, and they are
        cast into Tartarus (docs/02_希腊冥府审判与人物详解.md:183, :221; the
        comparison table at :252, 「永罚 | 不可医者 | 不可医者(同)」). The
        curable serve Republic X's thousand-year circuit and choose a new life
        (615a-b, 617d-620d) — the norm, unchanged.

        This supersedes the paragraph that stood here until 2026-11-06, 「THE
        INCURABLE ARE NOT ROUTED, BECAUSE THEY CANNOT BE IDENTIFIED」. Its
        premise was that nothing in this system bears on curability, and that a
        demerit threshold standing in for it would be the invented classifier
        `docs/lore-verification/README.md` §1 rules out. That premise no longer
        holds, and the classifier is still not invented: Gorgias 526b-c has the
        judge himself look at the soul and 「set a mark on it, curable or
        incurable」 (docs/02:185), and that is now what happens —
        `Judgment.greek_curability`, stamped by the officer at conclusion
        (`apps/judgment/fail_reasons.py`), not derived from any score. So the
        road is still one road (524a: no depth, nothing to grade); what the
        mark decides is whether the soul comes back along it.
        `create_from_judgment` writes it as `Disposition.is_eternal=True` — on
        the soul's disposition, not on the realm: the same Tartarus holds both
        kinds, so the everlastingness belongs to the soul (525c), and the
        realm's `is_eternal` stays False for the norm.
        `tests/test_greek_sentence_basis.py` pins both halves.
        """
        if verdict == Verdict.PASSED:
            return cls.GR_ISLES
        if verdict == Verdict.FAILED:
            # Tartarus for everyone the judges send left, curable or not — the
            # mark decides how long, not where (see the docstring). The realm's
            # `is_eternal` is False, the Republic X norm; an INCURABLE mark makes
            # the disposition eternal in `create_from_judgment`.
            return cls.GR_TARTARUS
        if verdict == Verdict.PURGATORY:
            # Ordinary souls: the middle road (docs/04 §三, owner 2026-11-11).
            return cls.GR_ASPHODEL
        # RETRY: no road taken yet, so the soul is still on the ground the
        # judging happens on. Not a destination.
        return cls.GR_MEADOW

    @staticmethod
    def open_for_node(soul, node, *, tenant_id, judgment=None) -> Disposition:
        """The disposition of one sentence-plan stop, and the soul entered into its realm (same transaction).

        Its content is the node's, set when the bench (or a request) was decided, so it does not route; a stop
        with no term takes the realm's default (`default_terms.fill`, 2026-10-29). `tenant_id` is the caller's:
        the executing hall (a dispatch's target, its half of a cross-shard saga) or the plan's home hall. Nothing
        is looked up in another hall. `soul` is the row the caller holds (its save stamps the life index from it).
        """
        from apps.disposition.default_terms import fill
        from apps.realms.models import realm_by_code
        from apps.realms.path import SoulPathService

        realm = realm_by_code(node.realm_code, tenant_code=node.tenant_code)
        disposition = Disposition.objects.create(
            soul=soul, tenant_id=tenant_id, judgment=judgment, destination_realm=realm,
            sentence_years=fill(node.sentence_years, node.realm_code, is_eternal=node.is_eternal),
            is_eternal=node.is_eternal,
            memory_reset=node.memory_reset or MemoryResetMechanism.NONE, sentence_node_id=node.pk,
            notes=f"受刑计划 {node.plan_id} 节点 {node.order}",
        )
        # 行程拓扑:这一站的处置建好,灵魂就在这一站的界域里(同一事务)。
        SoulPathService.enter(soul, realm, tenant_id=tenant_id)
        return disposition

    @staticmethod
    def execute(disposition: Disposition) -> bool:
        """
        Mark disposition as executed and move the soul to whatever comes after
        its realm — a next life, or nothing at all.

        Returns False, and writes nothing, when the soul cannot make that move.

        WHAT THIS USED TO DO. `is_executed`/`executed_at` were written and
        saved **first**, the two `transition_to` calls below had their return
        values dropped on the floor, and the method ended in a bare
        `return True`. There was no `atomic()`, so the disposition row was
        already committed by the time the transition was refused. Measured:

            an ALIVE soul + a Disposition
            execute(d) -> True
            d.is_executed = True, d.executed_at set
            soul.current_state = ALIVE      <- the edge does not exist

        **The disposition record said "executed" and the soul was never
        disposed of.** The caller got 200. Nothing downstream could tell the
        difference, because the only thing that recorded the outcome was the
        flag that had been written before the outcome was known.

        The order is now: decide, then record. The whole method is atomic so a
        refusal cannot leave the flag behind.
        """


        # Not every soul has a next life to be waiting for. This used to send
        # every executed disposition to REINCARNATING, which put an Egyptian
        # soul admitted to the Field of Reeds in a state that says it is
        # queued for rebirth — an outcome its cosmology does not contain. The
        # rebirth itself was already blocked downstream by
        # `assert_rebirth_capable`, so nothing was ever actually reborn out of
        # Aaru; the soul just sat under a label that described someone else's
        # afterlife.
        #
        # The capability question is answered by the same frozenset the ledger
        # gate uses rather than by a second `if civ == CHINESE` here, so that
        # adding a rebirth-capable civilization stays a one-line change in
        # apps/ledger/services.py and cannot leave the state machine and the
        # rebirth gate disagreeing about the same soul. GREEK was that one
        # line: Plato's souls do choose a new life at the Spindle of Necessity
        # (Republic X, 617d-620d), so a Greek soul leaves an executed
        # disposition REINCARNATING and this method needed no Greek branch to
        # make that happen.
        soul = disposition.soul
        if disposition.is_archived:
            # An archived disposition is one somebody took off the list. It was
            # still executable: `archive()` set a flag that nothing read, so
            # `execute()` on an archived row moved the soul to REINCARNATING and
            # reported success. Measured 2026-08-29.
            #
            # False, not an exception, matching every other refusal in this
            # method — the caller's contract is "returns False, and writes
            # nothing, when the soul cannot make that move".
            return False
        if disposition.is_executed:
            # Once (审计 2026-11-20 §4 #4). Only the view refused a second execution; the service re-ran it — a new
            # `executed_at`, and the soul pushed on again when its term was still being served (DISPOSED). The view
            # passes the row it locked (soul, then disposition), so this read is current there; no in-process caller
            # executes a disposition twice.
            return False

        # 原审的审批流程走完才执行(用户 2026-10-29;埃及是称心流程,docs/02 §5.1–5.2;apps/judgment/weighing.py)。
        from apps.judgment.weighing import unfinished_flow

        if unfinished_flow(disposition) is not None:
            return False

        if soul.is_residing:
            return DispositionService._execute_during_residence(disposition, soul)

        from apps.sentence_plan.services import SentencePlanService

        if SentencePlanService.node_for_disposition(disposition) is not None:
            return DispositionService._execute_plan_node(disposition, soul)

        try:
            return DispositionService._execute_without_node(disposition, soul)
        except _TransitionRefusedError:
            # 转移被拒:上面那个事务(保存点)已回滚,执行标记也没留下;内存里的对象对齐回去。
            disposition.refresh_from_db()
            return False

    @staticmethod
    def _execute_without_node(disposition, soul) -> bool:
        from django.db import transaction

        from apps.disposition.expiry import serving
        from apps.souls.models import Soul, SoulState

        with transaction.atomic():
            # 灵魂行锁 + 租户检查,与另外两条执行分支同一套(审查 11-01 P1 #7):此前这里两样都没有,手动结束暂居
            # (`end_residence`)之后,暂居地留下的处置照样能执行,于是暂居地替原文明把灵魂推进了轮回。
            # 那些残留的处置在手动结束暂居时作废(`DispatchService.end_residence`),不会再挡转生。
            soul = Soul.lock(soul.pk)
            if soul.is_deleted or disposition.tenant_id != soul.tenant_id:
                return False
            # 没有受刑计划节点的处置(阶段 1 之前、且没回填到的存量):照旧直接转移 —— 除非刑期还没满:
            # 执行 = 开始服刑,灵魂留在 DISPOSED、留在那个界域,期满(`finish_serving`)才做下面这次转移
            # (用户 2026-10-29)。
            # 原属文明,不是管辖文明:暂居不改变灵魂有没有下一世。暂居中的灵魂走
            # 上面那条分支,到这里的灵魂 home 与 tenant 相同 —— 除非是迁移 0036
            # 之前被单程调拨过的存量灵魂,那时两者已经被回填成同一个。
            if soul.current_state != SoulState.DISPOSED:
                # The soul is not in a state this disposition can act on. Say so
                # instead of recording an execution that did not happen.
                return False
            if plan_blocks_nodeless(soul):
                return False
            DispositionService._mark_executed(disposition)
            if serving(disposition):
                return True
            if not DispositionService._move_on(disposition, soul, "Disposition executed"):
                raise _TransitionRefusedError()
            DispositionService._leave_served_realm(disposition, soul)
        return True

    @staticmethod
    def _move_on(disposition, soul, reason) -> bool:
        """没有计划节点的处置服完:可转世的文明 → REINCARNATING,否则(或永久刑期)→ SETTLED。
        `disposition` None:暂居结束、回到原属之后(`move_on_once_home`),只有非永久的才会回来。"""
        from apps.souls.models import SoulState

        # 永久刑期 = 不转生(2026-09-29 用户决定;与 `SentencePlanService._complete` 同一条)。
        eternal = disposition is not None and disposition.is_eternal
        if soul.home_civilization in REBIRTH_CAPABLE_CIVILIZATIONS and not eternal:
            return soul.transition_to(SoulState.REINCARNATING, reason)
        return soul.transition_to(SoulState.SETTLED, f"{reason}; this cosmology has no next life")

    @staticmethod
    def finish_serving(disposition) -> bool:
        """受刑中的处置刑满(每日期满检查、官员「期满释放」、炼狱复核通过):灵魂离开那一站,往下走。

        * 挂在计划节点上:节点 COMPLETED / WAITING(`SentencePlanService.on_term_served`),离开界域,`advance` ——
          下一站,或计划完成而灵魂候转世 / 终局。暂居地刑满暂留时记 `DISPATCH_RETURN_BLOCKED`,与执行时同一条。
        * 没有节点(存量):执行时推迟的那次转移在这里做,可转世的再记 `REINCARNATION_TRIGGERED`。
        灵魂行锁下;在调用方的事务里。不在受刑中(节点已不是 ACTIVE、灵魂不在 DISPOSED)什么都不写,返回 False。"""
        from django.db import transaction

        from apps.sentence_plan.services import SentencePlanService
        from apps.souls.models import Soul, SoulState

        with transaction.atomic():
            locked = Soul.lock(disposition.soul_id)
            if SentencePlanService.node_for_disposition(disposition) is not None:
                from apps.dispatch import transfer

                plan_hall = transfer.plan_hall_elsewhere(disposition)
                if plan_hall is not None:  # served abroad, the plan another master's (VERIFY-stage4-r3 H-2)
                    if not disposition.is_executed or disposition.is_eternal:
                        return False
                    transfer.stop_done(locked, disposition, plan_hall, served=True)
                    return True
                node = SentencePlanService.on_term_served(locked, disposition)
                if node is None:
                    return False
                DispositionService._leave_served_realm(disposition, locked, node)
                if node.status == "WAITING" and locked.is_residing:
                    from apps.dispatch.services import DispatchService, ResidenceReturnBlockedError
                    from apps.judgment.models import open_judgments

                    open_ids = list(open_judgments(locked).values_list("pk", flat=True))
                    DispatchService.record_blocked_return(locked, ResidenceReturnBlockedError(open_ids), disposition)
                SentencePlanService.advance(locked)
                return True
            if (locked.is_deleted or locked.current_state != SoulState.DISPOSED
                    or disposition.tenant_id != locked.tenant_id or disposition.is_eternal):
                return False
            if locked.is_residing:  # 无计划暂居:在暂居地服完了,回原属地(`_execute_during_residence` 推迟的那次回归)
                DispositionService._leave_served_realm(disposition, locked)
                DispositionService._return_home(locked, locked, disposition, "term served")
                return True
            if not DispositionService._move_on(disposition, locked, "Disposition term served"):
                return False
            DispositionService._leave_served_realm(disposition, locked)
            from apps.reincarnation.services import ReincarnationService

            ReincarnationService.execute(disposition)
        return True

    @staticmethod
    def _mark_executed(disposition):
        """执行的那一笔写入,三条执行分支共用:`is_executed` / `executed_at`,以及起算日。

        起算日没记的在这里记上(用户 2027-01-01):这一世第一份执行的处置记死亡日,第二站及以后记执行那天
        (`expiry.first_term_start`)。已经记了的 —— 判官录入的史实起算日 —— 不覆盖。
        从死亡日算起、执行时刑期已经走完的,当场记期满(欧洲炼狱随之升天堂),不留一颗「期满释放」给官员补点。
        """
        from django.utils import timezone

        from apps.disposition.expiry import first_term_start, record_expired, releasable  # cycle: it imports this one

        now = timezone.now()
        today = hall_today(disposition.tenant)
        disposition.is_executed = True
        disposition.executed_at = now
        if disposition.term_start_year is None:
            # 在别的殿服过的站也算「前一站」,所以查全部分库。
            served_before = with_fanout(Disposition.objects.filter(
                soul_id=disposition.soul_id, cycle=disposition.cycle, is_executed=True,
            ).exclude(pk=disposition.pk)).exists()
            disposition.term_start_year, disposition.term_start_month, disposition.term_start_day = (
                first_term_start(disposition.soul, served_before, today))
        disposition.save()
        EventService.log_disposition_executed(disposition)
        if releasable(disposition, today):
            record_expired(disposition, now)
        # 被阿米特吞噬:这一世的灵魂账号在同一事务里永久注销,数据保留(用户 2026-10-20)。
        # 三条执行分支都经过这里,所以接在这一处。
        if disposition.destination_realm_id and disposition.destination_realm.realm_code == DispositionService.EG_ANNIHILATION:
            from apps.judgment.appeals import void_for_devoured
            from apps.soul_accounts.services import retire_account_annihilated

            retire_account_annihilated(disposition.soul)
            void_for_devoured(disposition.soul)

    @staticmethod
    def _leave_served_realm(disposition, soul, node=None):
        """行程拓扑:刑满(执行)即离开服刑的界域;永久刑期不离开。

        只关「就是这个界域」的那一站 —— 灵魂此刻若已不在那里(例如又被调走),
        什么都不写。三条执行分支都调它,与 `is_executed` 同一事务。

        刑满暂留(受刑计划节点 WAITING)也不离开(产品负责人 2026-09-25):灵魂被未结案
        审判留在那一站,人还在那里。放行时再关 —— 暂居地由 `end_residence` 关,原属地由
        `SentencePlanService._step` 在 WAITING → COMPLETED 时调这里关。
        """
        from apps.realms.path import SoulPathService
        from apps.sentence_plan.models import SentenceNodeStatus

        if disposition.is_eternal or disposition.destination_realm_id is None:
            return
        # 受刑中(节点仍 ACTIVE,用户 2026-10-29)同理:刑期没满,人还在那里;刑满时 `finish_serving` 再调这里。
        if node is not None and node.status in (SentenceNodeStatus.WAITING, SentenceNodeStatus.ACTIVE):
            return
        SoulPathService.leave(soul, realm=disposition.destination_realm)

    @staticmethod
    def _execute_plan_node(disposition: Disposition, soul) -> bool:
        """原属地、挂在受刑计划节点上的处置(docs/ARCHITECTURE-sentence-plan.md §3.3)。

        **不再直接推 REINCARNATING / SETTLED**:标节点(COMPLETED / WAITING / ETERNAL,有刑期且没满则仍 ACTIVE =
        受刑中),然后 `advance` —— 没有下一站时由它完成计划并做那次转移,有下一站时由它发起调拨,受刑中则等。
        拒绝(返回 False,什么都不写):灵魂不在 DISPOSED,或此刻不在原属地。
        """
        from django.db import transaction

        from apps.sentence_plan.services import SentencePlanService
        from apps.souls.models import Soul, SoulState

        with transaction.atomic():
            locked = Soul.lock(soul.pk)
            if (
                locked.is_deleted or locked.is_residing
                or disposition.tenant_id != locked.tenant_id
                or locked.current_state != SoulState.DISPOSED
            ):
                return False
            DispositionService._mark_executed(disposition)
            node = SentencePlanService.on_disposition_executed(locked, disposition)
            DispositionService._leave_served_realm(disposition, locked, node)
            SentencePlanService.advance(locked)
        return True

    @staticmethod
    def _execute_during_residence(disposition: Disposition, soul) -> bool:
        """暂居中的灵魂:在暂居租户受罚完毕。

        **不推进灵魂的生命周期状态**,灵魂保持 DISPOSED。下一步由原文明决定。

        拒绝(返回 False,什么都不写):
        * 处置不属于暂居租户 —— 原租户在灵魂离开期间执行自己的处置,会在灵魂
          不在场时把它推进终局或轮回;
        * 灵魂不在 DISPOSED —— 与原路径「状态不允许就不记执行」同一个契约。

        挂在受刑计划节点上的处置:标节点(COMPLETED / WAITING / ETERNAL)→ `advance`,
        由它决定是否回归(§3.3)。刑满时有未结案审判 → 节点 WAITING,另记一条
        `DISPATCH_RETURN_BLOCKED`(回归被拦的事件与通知,规则不变)。

        没有节点的处置(手动调拨的暂居,无计划):照旧 —— 自动回归;永久刑期不回归;
        被未结案审判拦下则记 `DISPATCH_RETURN_BLOCKED`。撤案后**不再**自动补回归
        (`resume_return_after_case_closed` 已删,设计稿 G4/G6),要原属手动 `return-home`。
        """
        from django.db import transaction

        from apps.dispatch.services import DispatchService, ResidenceReturnBlockedError
        from apps.judgment.models import open_judgments
        from apps.sentence_plan.services import SentencePlanService
        from apps.souls.models import Soul, SoulState

        with transaction.atomic():
            locked = Soul.lock(soul.pk)
            if (
                locked.is_deleted or not locked.is_residing
                or disposition.tenant_id != locked.tenant_id
                or locked.current_state != SoulState.DISPOSED
            ):
                return False
            if SentencePlanService.node_for_disposition(disposition) is None and plan_blocks_nodeless(locked):
                return False
            DispositionService._mark_executed(disposition)
            from apps.dispatch import transfer

            plan_hall = transfer.plan_hall_elsewhere(disposition)
            if plan_hall is not None:  # the plan is the home hall's, on a master this transaction does not hold (H-2)
                transfer.stop_done(locked, disposition, plan_hall, served=False)
                return True
            node = SentencePlanService.on_disposition_executed(locked, disposition)
            from apps.disposition.expiry import serving

            if node is not None or not serving(disposition):
                DispositionService._leave_served_realm(disposition, locked, node)
            if node is not None:
                if node.status == "WAITING":
                    open_ids = list(open_judgments(locked).values_list("pk", flat=True))
                    DispatchService.record_blocked_return(locked, ResidenceReturnBlockedError(open_ids), disposition)
                SentencePlanService.advance(locked)
                return True
            # 执行 = 开始服刑(用户 2026-10-29):还有刑期要服的留在暂居地,期满时 `finish_serving` 才回归。
            if not disposition.is_eternal and not serving(disposition):
                DispositionService._return_home(soul, locked, disposition, "executed")
        return True

    @staticmethod
    def _return_home(soul, locked, disposition, how):
        """无计划暂居的处置了结:回原属地;被未结案审判拦下就记 `DISPATCH_RETURN_BLOCKED`。"""
        from apps.dispatch.services import DispatchService, ResidenceReturnBlockedError

        try:
            DispatchService.end_residence(
                soul, actor="system", trigger=DispatchService.RETURN_ON_DISPOSITION,
                reason=f"disposition {disposition.pk} {how}",
            )
        except ResidenceReturnBlockedError as blocked:
            DispatchService.record_blocked_return(locked, blocked, disposition)
            return
        DispositionService.move_on_once_home(soul.pk, f"Residence ended; disposition {disposition.pk} {how}")

    @staticmethod
    def move_on_once_home(soul_id, reason):
        """回到原属后直接往下走(F-DISP-07,用户 2026-11-12):可转世的原属文明 → 候转世(可申请转生),终局的 → 安息。
        此前停在「已处置、无计划」:开不了案、申请不了转生、没有待办,只能原属殿手建一份处置再执行。
        还在暂居(跨库时回归要等中继走完)就什么都不做:到家时原属库上的 RETURN_SETTLED 再调一次
        (`transfer._return_settled`,VERIFY-stage4-r3 N-4)。"""
        from apps.sentence_plan.services import in_progress_plan
        from apps.souls.models import Soul, SoulState

        home = Soul.lock(soul_id)
        if home.current_state == SoulState.DISPOSED and not home.is_residing and in_progress_plan(home) is None:
            DispositionService._move_on(None, home, reason)
