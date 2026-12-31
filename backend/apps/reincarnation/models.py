"""
Reincarnation model — tracks rebirth cycles.
"""
import uuid

from django.core.validators import MinValueValidator
from django.db import models

from apps.core.models import AuditUserFields
from apps.souls.models import Soul
from apps.tenants.managers import TenantManager


class RebirthForm(models.TextChoices):
    """The six paths of rebirth (六道), in the order docs/07_六道轮回详解.md
    lists them: the three good paths (三善道) first, then the three evil
    paths (三恶道), best to worst.

    Three of these already existed under names that predate the setting
    document, and their stored values are load-bearing — every row written
    so far holds one of them — so the keys stay put and only the labels are
    aligned with the doctrine they were always meant to name:

        DIVINE -> 天道   (deva realm; the top of the three good paths)
        HUMAN  -> 人道   (human realm)
        ANIMAL -> 畜生道 (beast realm; the first of the three evil paths)

    OTHER is not a seventh path. It is kept only because rows may already
    carry it and dropping a choice would make those rows unreadable through
    the admin and the API filter; it means "recorded before the six paths
    existed, or outside this cosmology". No client may write it; the one writer
    is the server, for a rebirth outside the six paths — a Greek soul, who is
    reborn after Lethe with no path to choose (2026-10-27, `rebirth_form_for`).
    """

    # 三善道 — the three good paths
    DIVINE = "DIVINE", "Deva (Heaven Path)"
    HUMAN = "HUMAN", "Human (Human Path)"
    ASURA = "ASURA", "Asura (Demigod Path)"
    # 三恶道 — the three evil paths
    ANIMAL = "ANIMAL", "Animal (Beast Path)"
    HUNGRY_GHOST = "HUNGRY_GHOST", "Hungry Ghost"
    HELL_BEING = "HELL_BEING", "Hell Being"
    # Legacy escape hatch, deliberately outside the six.
    OTHER = "OTHER", "Other (Unclassified)"


#: 三善道 / 三恶道, per docs/07_六道轮回详解.md §一. Defined at module level
#: rather than on RebirthForm because Django's Choices metaclass would turn
#: any extra class attribute into a choice member.
THREE_GOOD_PATHS = (RebirthForm.DIVINE, RebirthForm.HUMAN, RebirthForm.ASURA)
THREE_EVIL_PATHS = (RebirthForm.ANIMAL, RebirthForm.HUNGRY_GHOST, RebirthForm.HELL_BEING)
SIX_PATHS = THREE_GOOD_PATHS + THREE_EVIL_PATHS


def suggested_rebirth_form(balance: int) -> str | None:
    """第十殿结案时按功过给的六道建议(官员可改;用户 2026-10-27)。

    分档是 docs/05_系统建模建议.md §3.2(≥500 大善 → 天道,100~-99 → 人道,≤-500 大恶 → 地狱道)。
    -100~-499 不给建议(None):畜生道还是饿鬼道由官员定(用户 2026-10-27),文档也没有给这一档再分的线。
    阿修罗道(下品十善而常怀忌慢)没有功过读数可依,同样不作建议。"""
    if balance >= 500:
        return RebirthForm.DIVINE
    if balance > -100:
        return RebirthForm.HUMAN
    if balance > -500:
        return None
    return RebirthForm.HELL_BEING


class Reincarnation(AuditUserFields, models.Model):
    """
    A single reincarnation event for a soul.
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    soul = models.ForeignKey(
        Soul,
        on_delete=models.DO_NOTHING, db_constraint=False,
        related_name="reincarnations",
    )
    disposition = models.ForeignKey(
        "disposition.Disposition",
        on_delete=models.SET_NULL,
        null=True,
        related_name="reincarnations",
    )
    target_realm = models.CharField(max_length=100)
    rebirth_form = models.CharField(
        max_length=20,
        choices=RebirthForm.choices,
        default=RebirthForm.HUMAN,
    )
    cycle_count = models.IntegerField(
        default=1,
        validators=[MinValueValidator(1)],
        help_text="Which turn of the wheel this is; the first rebirth is 1.",
    )
    #: 转进人道时生在哪一洲(docs/07 §人道「四大部洲」,只在地府)。空 = 不详,或不是人道。
    #: 转世那一笔同时把它写成灵魂下一世的 `Soul.birth_continent`。
    rebirth_continent = models.CharField(max_length=10, choices=Soul.Continent.choices, blank=True, default="")
    previous_realm = models.CharField(max_length=100, blank=True)
    new_identity = models.CharField(max_length=255, blank=True, help_text="Name in new life")
    notes = models.TextField(blank=True)
    reincarnated_at = models.DateTimeField(auto_now_add=True)

    tenant = models.ForeignKey(
        'tenants.Tenant',
        on_delete=models.CASCADE,
        related_name='reincarnations',
        null=True,
    )
    #: 来源殿与目标殿(be-domain 1.6,2026-11-14):这一世在哪个殿结束、下一世生在哪个殿。同殿转世两者相等。
    #: 只由 `ReincarnationService.complete_rebirth` 写(`tenant` 照旧是来源殿,转世记录留在那里)。
    #: 空 = 回填时推不出来(`reincarnation/0017`:行没有殿,或事件里记的目标殿已不存在)。
    #: 上一世的身份快照(`ended_life`)本轮不加:哪些键能带、目标殿能不能看,等用户定(架构审查决定 5)。
    from_tenant = models.ForeignKey("tenants.Tenant", on_delete=models.SET_NULL, null=True, blank=True,
                                    related_name="+")
    to_tenant = models.ForeignKey("tenants.Tenant", on_delete=models.SET_NULL, null=True, blank=True,
                                  related_name="+")

    #: 这次转世用的是哪个月的名额、怎么得的(`apps/reincarnation/seats.py`)。空 = 此前的行,按 `reincarnated_at` 的月份算。
    quota_month = models.DateField(null=True, blank=True)
    quota_source = models.CharField(max_length=10, blank=True, default="")

    class Meta:
        ordering = ["-reincarnated_at"]
        verbose_name = "Reincarnation"
        verbose_name_plural = "Reincarnations"
        indexes = [
            # 配额计数(一殿一道一段时间里转了几个)在殿级行锁里跑,没有它就是全表扫(重构审查 2026-11-08 4.1)。
            models.Index(fields=["tenant", "rebirth_form", "reincarnated_at"], name="reinc_tenant_form_at_idx"),
        ]
        constraints = [
            # 实测接受 −7,而 `ReincarnationSerializer` 同样没有 `read_only_fields`。
            # 下限 1 而不是 0:默认值就是 1,「第零次轮回」不是这个系统里的一个状态。
            models.CheckConstraint(
                condition=models.Q(cycle_count__gte=1),
                name="reincarnation_cycle_count_at_least_one",
            ),
            # 一世一条转世记录(be-domain 3.7)。`cycle_count` 在灵魂行锁下取 `life_index + 1`;
            # 加锁之前两次并发转世拿到过同一个号,`reincarnation/0017` 把那样的灵魂按时间重新编号。
            models.UniqueConstraint(
                fields=["soul", "cycle_count"], condition=models.Q(is_deleted=False), name="reincarnation_one_per_soul_cycle"
            ),
        ]

    all_objects = models.Manager()  # unfiltered; declared first so it's _base_manager
    objects = TenantManager()

    def __str__(self):
        return f"{self.soul.name} reborn as {self.rebirth_form} (cycle {self.cycle_count})"
