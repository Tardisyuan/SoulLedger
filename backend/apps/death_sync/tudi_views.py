"""土地公(2026-10-28,只在地府):`/api/v1/death-sync/tudi-gods/`。

* 本殿的土地公:名字、管的地名、上级城隍、名下官员。看是 `judgment.read`,增改删是 `judgment.assign`
  —— 与城隍同一组码名(`apps/judgment/city_god_views.py`),土地公是城隍下面的一级。
* `{id}/register-death/`:以这位土地公的名义登记一条死亡。要 `soul.die`,且是他名下的官员或持 `judgment.assign`。
  走死亡同步的同一条处理(`DeathSyncService.register_by_tudi`):灵魂进 JUDGING、开审判、到十三站的土地庙,
  案子交他的上级城隍初审。籍贯与死亡地点都不在他管辖地内的 409 `tudi_outside_jurisdiction`,不留登记。登记成功答 201 与那条登记
  (与 `/death-sync/registrations/` 同一形状);没登记成的答 400,`code` 是失败原因,`registration` 是留下的那条 FAILED。
"""
from django.db import IntegrityError, transaction
from django.db.models import Count, Q
from drf_spectacular.utils import extend_schema, extend_schema_field
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.authentication.models import User
from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import ProblemSerializer, problem
from apps.core.reason import ReasonSerializer, require_reason
from apps.core.shard_reads import control_m2m, control_m2m_cached, prefetch_control_m2m
from apps.core.tenant import request_tenant, scope_to_tenant
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin, DataScopeViewSetMixin
from apps.death_sync.models import DeathRegistrationRequest, DeathRegistrationStatus, TudiGod
from apps.death_sync.serializers import DeathRegistrationCreateSerializer, DeathRegistrationRequestSerializer
from apps.death_sync.services import DeathSyncService, RetryRefusedError
from apps.judgment.claims import is_assignable
from apps.judgment.models import CityGod, CityGodRank

REGION_MAX_LENGTH = 50
REGIONS_MAX = 100


class TudiOfficerSerializer(serializers.Serializer):
    id = serializers.IntegerField()
    name = serializers.CharField()


class TudiGodSerializer(serializers.ModelSerializer):
    regions = serializers.ListField(
        child=serializers.CharField(max_length=REGION_MAX_LENGTH, trim_whitespace=True, allow_blank=True),
        max_length=REGIONS_MAX, required=False,
    )
    city_god = serializers.PrimaryKeyRelatedField(queryset=CityGod.objects.all(), allow_null=True, required=False)
    city_god_name = serializers.CharField(source="city_god.name", read_only=True, allow_null=True)
    officer_ids = serializers.PrimaryKeyRelatedField(
        source="officers", many=True, queryset=User.objects.all(), required=False, write_only=True)
    officers = serializers.SerializerMethodField()
    registration_count = serializers.SerializerMethodField()

    class Meta:
        model = TudiGod
        fields = ("id", "tenant", "name", "regions", "city_god", "city_god_name", "officer_ids", "officers",
                  "registration_count", "create_time", "update_time")
        read_only_fields = ("id", "tenant", "create_time", "update_time")

    @extend_schema_field(TudiOfficerSerializer(many=True))
    def get_officers(self, obj) -> list:
        return [{"id": u.pk, "name": u.display_name or u.username}
                for u in sorted(control_m2m_cached(obj, "officers"), key=lambda u: u.username)]

    def get_registration_count(self, obj) -> int:
        # The list annotates it (`TudiGodViewSet.queryset`, one query for the page, 2026-10-29); a row saved by
        # create / update is not re-read through that queryset, so it counts once.
        annotated = getattr(obj, "registration_total", None)
        if annotated is not None:
            return annotated
        return DeathRegistrationRequest.objects.filter(tudi_god=obj).count()

    def _tenant(self):
        return self.instance.tenant if self.instance else self.context["tenant"]

    def validate_name(self, value):
        others = TudiGod.objects.filter(tenant=self._tenant(), name=value)
        if self.instance is not None:
            others = others.exclude(pk=self.instance.pk)
        if others.exists():
            raise serializers.ValidationError(f"A tudi god named {value!r} already exists in this hall.", code="name_taken")
        return value

    def validate_regions(self, value):
        return list(dict.fromkeys(r for r in value if r))

    def validate_city_god(self, value):
        """上级城隍必须是本殿的(与 `Judgment.city_god` 同一条:城隍不跨殿);已定级的必须是县城隍
        (2026-10-28 用户定:土地公是县城隍下面的一级,docs/08 §五),未定级的照收。"""
        if value is not None and value.tenant_id != self._tenant().pk:
            raise serializers.ValidationError("The city god is not of this hall.", code="invalid_city_god")
        if value is not None and value.rank and value.rank != CityGodRank.COUNTY:
            raise serializers.ValidationError(f"A tudi god serves a county city god, not a {value.rank} one.",
                                              code="tudi_city_god_not_county")
        return value

    def validate_officer_ids(self, value):
        tenant = self._tenant()
        bad = sorted(u.pk for u in value if not is_assignable(u, tenant.pk, codename="tudi.register"))
        if bad:
            raise serializers.ValidationError(f"Not assignable here: {bad}.", code="invalid_officer")
        return value


class TudiRegistrationRequestSerializer(DeathRegistrationCreateSerializer):
    """与外部登记同一组字段,外加可选的 `idempotency_key`(重复提交答同一条登记)。灵魂只认 `soul_lookup.soul_id`。"""

    idempotency_key = serializers.CharField(max_length=200, required=False)

    def validate_soul_lookup(self, value):
        if not value or "soul_id" not in value:
            raise serializers.ValidationError("Provide soul_lookup.soul_id.")
        return super().validate_soul_lookup(value)


class TudiRegistrationExistsSerializer(ProblemSerializer):
    """409 `registration_exists`: the same idempotency key again; `registration` is the one already made. 400 with a
    registration's error code (`SOUL_NOT_ALIVE`, …): it was recorded as FAILED, `registration` is that row."""

    registration = DeathRegistrationRequestSerializer()


class TudiRefusalSerializer(ProblemSerializer):
    pass

class TudiGodViewSet(CodenameViewSetMixin, DataScopeViewSetMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """本殿的土地公(只有地府有):基层登记亡魂,报给上级城隍。删除是软删,他登记过的死亡照旧留着。"""

    permission_classes = [TenantPermission, CodenamePermission]
    # 土地公一族(用户 2026-10-29 第 3 条):看 tudi.read,增改删 tudi.manage(原 judgment.assign),
    # 以土地公名义登记 tudi.register(原 soul.die)。
    permission_codename = "tudi"
    extra_permissions = {
        **{a: ["tudi.manage"] for a in ("create", "update", "partial_update", "destroy")},
        "register_death": ["tudi.register"],
    }
    queryset = TudiGod.objects.select_related("city_god").annotate(
        # Not one COUNT per row (the serializer's fallback): the same rows `DeathRegistrationRequest.objects` counts,
        # i.e. not soft-deleted ones.
        registration_total=Count("registrations", filter=Q(registrations__is_deleted=False), distinct=True),
    ).order_by(*TudiGod._meta.ordering)  # an aggregate drops Meta.ordering, and the list is paginated
    serializer_class = TudiGodSerializer
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]

    def get_serializer(self, *args, **kwargs):
        if kwargs.get("many") and args:  # a page: its officers in one go, read where they are (control_m2m)
            args = (prefetch_control_m2m(args[0], "officers"), *args[1:])
        return super().get_serializer(*args, **kwargs)

    def get_serializer_context(self):
        return {**super().get_serializer_context(),
                "tenant": request_tenant(self.request)}

    @extend_schema(responses={201: TudiGodSerializer, 400: TudiRefusalSerializer})
    def create(self, request, *args, **kwargs):
        from apps.souls.models import Civilization

        tenant = self.get_serializer_context()["tenant"]
        if tenant is None or tenant.known_civilization != Civilization.CHINESE:
            return problem(status.HTTP_400_BAD_REQUEST, "tudi_gods_diyu_only", "土地公 belong to 地府 only.")
        return super().create(request, *args, **kwargs)

    def perform_create(self, serializer):
        self._save(serializer, tenant=serializer.context["tenant"])

    def perform_update(self, serializer):
        self._save(serializer)

    @staticmethod
    def _save(serializer, **extra):
        try:
            with transaction.atomic():
                serializer.save(**extra)
        except IntegrityError:
            raise serializers.ValidationError({"name": "A tudi god with this name already exists in this hall."},
                                              code="name_taken") from None

    @extend_schema(request=ReasonSerializer, responses={204: None, 400: ProblemSerializer})
    def destroy(self, request, *args, **kwargs):
        self.get_object().soft_delete(user=request.user, reason=require_reason(request))
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(request=TudiRegistrationRequestSerializer,
                   responses={201: DeathRegistrationRequestSerializer, 400: TudiRegistrationExistsSerializer, 403: TudiRefusalSerializer,
                              409: TudiRegistrationExistsSerializer})
    @action(detail=True, methods=["post"], url_path="register-death")
    def register_death(self, request, pk=None):
        from apps.perm.checker import check_permission

        tudi = self.get_object()
        if not (check_permission(request.user, "tudi.manage") or control_m2m(tudi, "officers").filter(pk=request.user.pk).exists()):
            return problem(status.HTTP_403_FORBIDDEN, "not_tudi_officer",
                           "Only officers assigned to this 土地公, or a hall administrator, can register.")
        body = TudiRegistrationRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        payload = dict(body.validated_data)
        key = payload.pop("idempotency_key", None)
        try:
            # 灵魂只在登记人的数据范围里找(F-DEATH-04),与发勾魂牒、`/souls/{id}/die/` 同一口径;范围外的答 SOUL_NOT_FOUND。
            from apps.perm.filters import DataScopeFilter
            from apps.souls.models import Soul

            souls = DataScopeFilter.filter_queryset(request, scope_to_tenant(Soul.objects.all(), request), Soul)
            record = DeathSyncService.register_by_tudi(tudi, payload, key, souls)
        except IntegrityError:
            existing = DeathRegistrationRequest.objects.filter(
                tenant=tudi.tenant, source_system="TUDI", idempotency_key=key).first()
            return problem(status.HTTP_409_CONFLICT, "registration_exists",
                           registration=DeathRegistrationRequestSerializer(existing).data)
        except RetryRefusedError as refused:
            return problem(status.HTTP_409_CONFLICT, "registration_exists",
                           registration=DeathRegistrationRequestSerializer(refused.record).data)
        if record.status == DeathRegistrationStatus.FAILED:
            return problem(status.HTTP_400_BAD_REQUEST, record.error_code, record.error_message,
                           registration=DeathRegistrationRequestSerializer(record).data)
        return Response(DeathRegistrationRequestSerializer(record).data, status=status.HTTP_201_CREATED)
