"""
REST serializers for Reincarnation app.
"""
import datetime

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.core.field_permissions import SoulFieldRulesMixin
from apps.core.locale import locale_from_context
from apps.core.tenant_fields import tenant_scoped
from apps.reincarnation.models import SIX_PATHS, RebirthForm, Reincarnation
from apps.reincarnation.seats import held_until
from apps.reincarnation.services import needs_soup
from apps.soul_accounts.models import RebirthApplication
from apps.soul_accounts.serializers import TargetHallSerializer
from apps.souls.models import Soul
from apps.souls.names import NameField


def one_of_the_six(value):
    """Refuses everything outside SIX_PATHS rather than naming OTHER, so a choice added to the model later for storage
    reasons is refused here by default instead of silently becoming writable."""
    if value not in SIX_PATHS:
        raise serializers.ValidationError(
            f"'{value}' is a stored-only value, not one of the six paths "
            f"(六道). Choose one of: {', '.join(form.value for form in SIX_PATHS)}."
        )
    return value


class RebirthRequestSerializer(serializers.Serializer):
    """The write payload of /reborn/ (and of /complete/ until 2026-10-27).

    Those actions were the only writes in this app that do not go through
    a ModelSerializer: they read `request.data.get(...)` and hand the raw
    strings to ReincarnationService.complete_rebirth, which calls
    Reincarnation.objects.create(). `create()` runs no validators and never
    checks `choices` — Django only enforces choices in `full_clean()`, which
    the ORM does not call — so any string at all used to reach the column.
    Driven, not inferred: POST /reincarnation/reborn/ with
    rebirth_form="PASTA_MONSTER" answered 201 and stored "PASTA_MONSTER".

    The CRUD route was never affected: ReincarnationSerializer is a
    ModelSerializer, so its rebirth_form is a ChoiceField built from the same
    model choices and already refused garbage. This restores that same
    boundary for the two actions that stepped around it, at the same layer
    the rest of the app validates at (cf. CommentCreateSerializer in
    apps/social/serializers.py) rather than as hand-written ifs in the view.

    Accepted values end up narrower than the model's: RebirthForm.OTHER
    stays a legal *stored* value so rows written before the six paths existed
    remain readable through the admin and the API filter, but nothing may
    newly write it — it is not a seventh path. (`/complete/`, which fell back
    to an existing record's form, was removed 2026-10-27: it wrote a second
    record. `/reborn/` is the one action left; omitted, it is what the
    soul asked for or the merit balance suggests, and OTHER for a Greek one — see `rebirth_form_for`.)

    OTHER is kept in the ChoiceField's own choices and refused one layer
    later, in validate_rebirth_form. Narrowing the choices to SIX_PATHS would
    have been shorter and would have made that method unreachable dead code —
    a guard that can never fire, which is the failure mode this codebase has
    been bitten by before. Here the two refusals are distinguishable and both
    are exercised: garbage gets ChoiceField's "not a valid choice", OTHER
    gets the sentence explaining why a value the database accepts is still
    not something an operator may write.
    """

    # Shape only (a non-UUID string used to reach `get(id=...)` and answer 500); the view still resolves both
    # by hand, tenant- and soul-scoped, and answers 404 for an id it cannot see.
    soul_id = serializers.UUIDField(required=False)
    disposition_id = serializers.UUIDField(required=False, allow_null=True)
    rebirth_form = serializers.ChoiceField(
        choices=RebirthForm.choices,
        required=False,
    )
    new_identity = NameField(
        required=False,
        allow_blank=True,
        max_length=Reincarnation._meta.get_field("new_identity").max_length,
    )
    notes = serializers.CharField(required=False, allow_blank=True)
    #: 人道生在哪一洲(docs/07 §人道「四大部洲」);只有地府转人道可以给,别的 400 `rebirth_continent_not_applicable`。
    rebirth_continent = serializers.ChoiceField(choices=Soul.Continent.choices, required=False, allow_blank=True)
    #: 选的道与灵魂已批准申请里的意愿不同时必填(400 `rebirth_form_reason_required`);记进转世事件(2026-10-29)。
    rebirth_form_reason = serializers.CharField(required=False, allow_blank=True, max_length=500)

    def validate_rebirth_form(self, value):
        return one_of_the_six(value)


class ProposePathSerializer(serializers.Serializer):
    soul_id = serializers.UUIDField()
    rebirth_form = serializers.ChoiceField(choices=RebirthForm.choices)
    #: Shown to the soul.
    reason = serializers.CharField(max_length=500)

    def validate_rebirth_form(self, value):
        return one_of_the_six(value)


class ProposePathResultSerializer(serializers.Serializer):
    soul_id = serializers.UUIDField()
    desired_form = serializers.CharField()
    proposed_form = serializers.CharField()
    proposed_at = serializers.DateTimeField()


class RebirthQuotaUsageSerializer(serializers.Serializer):
    """One row of `GET /reincarnation/quota/`: this month's count for a path against its limit (null = unlimited)."""

    rebirth_form = serializers.CharField()
    limit = serializers.IntegerField(allow_null=True)
    #: Places taken this month: rebirths done, and places held by a soul whose rebirth is still to be done (`held`).
    used = serializers.IntegerField()
    held = serializers.IntegerField()


class ReincarnationSerializer(serializers.ModelSerializer):
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    # 转生登记簿(第四十批 W-c)的「灵魂」列写名字 + 编号。编号是灵魂的标识(没开过号的为空),不是账号数据。
    soul_code = serializers.CharField(source="soul.soul_code", read_only=True, allow_null=True)
    #: 登记这次转生的殿的文明(CHINESE / GREEK …):全局登记簿的「形态」一栏按它选词(希腊的 OTHER 是「自择一生」)。
    civilization = serializers.CharField(source="tenant.civilization", read_only=True, allow_null=True)

    #: 从前跨文明转生的那一行,投生到的殿(转生只在本文明,用户 2027-01-01);别的行为 null。
    to_hall = serializers.SerializerMethodField()

    #: `target_realm` in the reader's language: the realm of the life left behind. Null when this row links no
    #: disposition for it.
    target_realm_name = serializers.SerializerMethodField()

    def get_target_realm_name(self, obj) -> str | None:
        realm = obj.disposition.destination_realm if obj.disposition is not None else None
        if realm is None or realm.realm_code != obj.target_realm:
            return None
        return realm.get_localized_name(locale_from_context(self.context))

    @extend_schema_field(TargetHallSerializer(allow_null=True))
    def get_to_hall(self, obj):
        hall = obj.to_tenant if obj.to_tenant_id != obj.from_tenant_id else None
        return {"code": hall.code, "display_name": hall.display_name} if hall is not None else None

    validate_soul = tenant_scoped("soul")
    validate_disposition = tenant_scoped("disposition")

    class Meta:
        model = Reincarnation
        fields = [
            "id", "soul", "soul_name", "soul_code", "civilization", "disposition", "target_realm", "target_realm_name",
            "rebirth_form", "rebirth_continent", "cycle_count", "previous_realm", "new_identity",
            "notes", "reincarnated_at", "to_hall",
        ]


class AwaitingRebirthSerializer(SoulFieldRulesMixin, serializers.ModelSerializer):
    """One row of `GET /reincarnation/awaiting/`: an approved application whose rebirth nobody has done yet."""

    soul_field_keys = {"soul_name": "name", "soup_taken_at": "soup_taken_at"}
    soul_name = serializers.CharField(source="soul.name", read_only=True)
    soul_code = serializers.CharField(source="soul.soul_code", read_only=True, allow_null=True)
    #: The soul's own civilization: the wording of `desired_form`, and whether the soup is asked for (`needs_soup`).
    civilization = serializers.CharField(source="soul.home_civilization", read_only=True)
    needs_soup = serializers.SerializerMethodField()
    soup_taken_at = serializers.DateTimeField(source="soul.soup_taken_at", read_only=True, allow_null=True)
    #: A change of path put to the soul and not answered yet (`propose-path`); blank = none.
    proposed_form = serializers.CharField(read_only=True)

    #: The held place's last day; past = the hall is late (the place stays the soul's). Null = no place held.
    seat_held_until = serializers.SerializerMethodField()

    def get_seat_held_until(self, obj) -> datetime.datetime | None:
        return held_until(obj)

    def get_needs_soup(self, obj) -> bool:
        return needs_soup(obj.soul)

    class Meta:
        model = RebirthApplication
        fields = [
            "id", "soul", "soul_name", "soul_code", "civilization", "desired_form", "decided_at", "needs_soup",
            "soup_taken_at", "proposed_form", "seat_source", "seat_held_until",
        ]
        read_only_fields = fields


class DrinkSoupSerializer(serializers.Serializer):
    soul_id = serializers.UUIDField()


class DrinkSoupResultSerializer(serializers.Serializer):
    soul_id = serializers.UUIDField()
    soup_taken_at = serializers.DateTimeField()
