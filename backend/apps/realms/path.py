"""A soul's route through the realms: the one writer of `SoulPathEntry`.

Two verbs, and every flow that moves a soul calls one of them inside its own
transaction, so a rolled-back move leaves no path row behind:

* `enter(soul, realm)` — the soul is now in `realm`. The open entry (if any)
  is closed at the same instant and a new one opened. Entering the realm the
  soul is already in writes nothing: a Greek RETRY leaves the soul on the
  meadow it was judged on, and that is not a second visit.
* `leave(soul)` — the soul is no longer in the realm it was in, and nobody
  has said where it went (reborn, dispatched without a stop, returned home).

`enter(soul, None)` is `leave(soul)`: a verdict routed to a realm this tenant
does not have (`DispositionService.create_from_judgment` with an unmapped
tenant) certainly took the soul out of the court, and where it went is not
known. Recording "left" is true; inventing a destination would not be.

The callers, and the ones deliberately not hooked, are listed in the
realm-path-fields cloud report (kept in the project memory directory).

Death is the first station (maintainer decision, 2026-09-25): the ALIVE ->
JUDGING edge in `Soul.transition_to` calls `enter_on_death`, which puts the
soul in its civilization's entry realm (`ENTRY_REALM_CODES`). Souls that died
before that hook had their first station written once, by the one-off
`backfill_soul_entry_path` command (deleted 2026-11-21; in git history), from
the recorded death date — never from `created_at`.
"""
from django.db import transaction
from django.db.models import Count, Max, OuterRef, Subquery
from django.db.models.functions import Coalesce
from django.utils import timezone

from apps.core.civilization import Civilization
from apps.realms.models import Realm, SoulPathEntry
from apps.souls.models import Soul


def held_now():
    """Annotation on a `Realm` queryset: how many souls are in it now (entries not left). A subquery per realm and not
    a join: the join read every entry ever made there."""
    open_here = SoulPathEntry.all_objects.filter(realm=OuterRef("pk"), left_at__isnull=True)
    return Coalesce(Subquery(open_here.order_by().values("realm").annotate(n=Count("pk")).values("n")), 0)


#: 地府十殿的界域代码前缀(apps/actors/mythology/realms.py)。
COURT_PREFIX = "DY_COURT_"

# Where a soul stands the moment it dies, before any court has taken its case.
# Codes verified against apps/actors/mythology/realms.py (the seed).
ENTRY_REALM_CODES = {
    Civilization.CHINESE: "DY_00_PURGATORY",   # 待审所
    Civilization.EGYPTIAN: "EG_DUAT_ENTRY",    # 杜阿特入口
    Civilization.GREEK: "GR_ACHERON",          # 冥府:阿刻戎渡口
    # 欧洲没有入口站(用户 2026-11-14):诗里只有下地狱的人过阿刻戎,去炼狱的从台伯河口坐天使的船走,去天国的直达。
    # 死时还不知道去向,所以不记;下地狱时 `enter` 补上途经的前庭与渡口(EU_HELL_ROAD)。
}

#: 欧洲地狱路:进九圈任一圈之前途经的两站,按先后(死亡 → 地狱前庭 → 阿刻戎渡口 → 九圈;Inf. III)。
EU_HELL_ROAD = ("EU_ANTINFERNO", "EU_ACHERON")
EU_HELL_PREFIX = "EU_HELL_"


def entry_realm_for(soul):
    """The live entry realm of the soul's civilization in the soul's own tenant, or None."""
    code = ENTRY_REALM_CODES.get(soul.civilization)
    if code is None or soul.tenant_id is None:
        return None
    return Realm.all_objects.filter(tenant_id=soul.tenant_id, realm_code=code, is_deleted=False).first()


class SoulPathService:

    @staticmethod
    def _open_entry(soul_id):
        return (
            SoulPathEntry.all_objects.select_for_update()
            .filter(soul_id=soul_id, left_at__isnull=True)
            .first()
        )

    @classmethod
    def enter(cls, soul, realm, *, tenant_id=None, at=None):
        """Record that `soul` is now in `realm`. Returns the open entry (or None).

        `tenant_id` is the tenant the stop happens in; defaults to the realm's.
        """
        if realm is None:
            cls.leave(soul, at=at)
            return None
        at = at or timezone.now()
        with transaction.atomic():
            current = cls._open_entry(soul.pk)
            if current is not None and current.realm_id == realm.pk:
                return current
            if current is not None:
                current.left_at = at
                current.save(update_fields=["left_at"])
            last = SoulPathEntry.all_objects.filter(soul_id=soul.pk).aggregate(n=Max("sequence"))["n"] or 0
            for passed in cls._hell_road(soul, realm):
                last += 1
                SoulPathEntry.all_objects.create(
                    soul_id=soul.pk, realm=passed, sequence=last, entered_at=at, left_at=at,
                    tenant_id=tenant_id if tenant_id is not None else passed.tenant_id,
                )
            entry = SoulPathEntry.all_objects.create(
                soul_id=soul.pk,
                realm=realm,
                sequence=last + 1,
                entered_at=at,
                tenant_id=tenant_id if tenant_id is not None else realm.tenant_id,
            )
            if realm.realm_code.startswith(COURT_PREFIX):
                # 地府十三站:进了十殿任一殿就是到了酆都城(docs/06 §二「十殿阎罗在此处理政务」)。只往前走。
                from apps.souls import stations

                stations.arrive(soul, Soul.DiyuStation.FENGDU_CITY, via="court")
            return entry

    @staticmethod
    def _hell_road(soul, realm):
        """欧洲灵魂头一次进九圈时途经的前庭与渡口(该租户有的那几站);已经过了渡口的(圈与圈之间改判)不再补。
        别的文明调拨进来的灵魂是官员挪的,不走但丁的路,不补。"""
        if soul.civilization != Civilization.EUROPEAN or not realm.realm_code.startswith(EU_HELL_PREFIX):
            return []
        if SoulPathEntry.all_objects.filter(soul_id=soul.pk, realm__realm_code=EU_HELL_ROAD[-1]).exists():
            return []
        found = {
            r.realm_code: r
            for r in Realm.all_objects.filter(tenant_id=realm.tenant_id, realm_code__in=EU_HELL_ROAD, is_deleted=False)
        }
        return [found[code] for code in EU_HELL_ROAD if code in found]

    @classmethod
    def enter_on_death(cls, soul, *, at=None):
        """First station: the civilization's entry realm. No such realm in the tenant writes nothing."""
        realm = entry_realm_for(soul)
        if realm is None:
            return None
        return cls.enter(soul, realm, tenant_id=soul.tenant_id, at=at)

    @classmethod
    def leave(cls, soul, *, realm=None, at=None):
        """Close the soul's open entry. With `realm`, only if that is where it is.

        Returns the closed entry, or None when there was nothing (matching) open.
        """
        with transaction.atomic():
            current = cls._open_entry(soul.pk)
            if current is None:
                return None
            if realm is not None and current.realm_id != realm.pk:
                return None
            current.left_at = at or timezone.now()
            current.save(update_fields=["left_at"])
            return current
