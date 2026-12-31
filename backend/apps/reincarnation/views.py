"""
REST views for Reincarnation app.
"""
from django.db.models import F
from drf_spectacular.utils import extend_schema
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.core.idempotency import idempotent
from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import ProblemSerializer, problem
from apps.core.tenant import request_tenant, scope_to_tenant
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin, DataScopeViewSetMixin
from apps.perm.filters import DataScopeFilter
from apps.reincarnation.models import Reincarnation
from apps.reincarnation.serializers import (
    AwaitingRebirthSerializer,
    DrinkSoupResultSerializer,
    DrinkSoupSerializer,
    ProposePathResultSerializer,
    ProposePathSerializer,
    RebirthQuotaUsageSerializer,
    RebirthRequestSerializer,
    ReincarnationSerializer,
)
from apps.soul_accounts import rebirth
from apps.soul_accounts.models import RebirthApplication, RebirthApplicationStatus, SoulAccount
from apps.souls.models import Soul, SoulState


def _state_conflict(soul, target_state):
    """409 for a transition Soul.can_transition_to refuses.

    409 rather than 400: the request is well formed and the soul exists, it is
    the soul's *current state* that the operation conflicts with — the same
    reasoning RebirthNotApplicable documents. The two stay tellable apart by
    their bodies rather than their status: this one names the states, and
    RebirthNotApplicable names the civilization and says there is no next life.
    That distinction only survives because the cosmology is asked *first* at
    the call site below; asked second, every terminal soul would come back
    as a generic state-machine refusal instead of the specific fact.

    Keeps the {"error", "message"} shape the rest of this viewset already
    returns, which is also what the frontend's toast handler reads.
    """
    return problem(status.HTTP_409_CONFLICT, "invalid_state_transition",
                   f"Cannot move soul from {soul.current_state} to {target_state}.",
                   current_state=soul.current_state, target_state=str(target_state))


# READ-ONLY (2026-10-27, review business #8). A Reincarnation row is produced only by
# ReincarnationService.complete_rebirth — via `reborn` here, or the sentence plan / disposition paths
# that call it. The CRUD writes and the `{id}/complete/` action are gone:
#   * `POST /reincarnation/` wrote a row by hand. The row moves `Soul.life_index` (= the count of these
#     rows), so the soul's own deeds vanished from `current_life_records()` at once, and the row took a
#     place in this month's quota (quota_usage counts this table) — with no rebirth behind it.
#   * `complete` took an existing row and called complete_rebirth, which always *creates* a row, so every
#     rebirth through it wrote two and moved life_index by 2. Updating the row in place instead is not
#     well defined: there is no "pending" status, and once rows are written only by complete_rebirth every
#     row already *is* a completed rebirth — "complete it" could only mean overwriting a past life.
# So the one way to rebirth a soul over HTTP is `reborn`. `reincarnation.complete` stays seeded (removing
# a codename is a grant migration) but no route asks for it any more.
class ReincarnationViewSet(CodenameViewSetMixin, DataScopeViewSetMixin, AuditUserViewSetMixin, viewsets.ReadOnlyModelViewSet):
    queryset = Reincarnation.objects.select_related(
        "soul", "disposition__destination_realm", "tenant", "from_tenant", "to_tenant").all()
    serializer_class = ReincarnationSerializer
    permission_classes = [TenantPermission, CodenamePermission]
    # read / manage plus the named actions. `reborn` is ADMIN only (MODERATOR too until 2026-11-07); `drink_soup` is any
    # holder of reincarnation.manage.
    permission_codename = "reincarnation"
    extra_permissions = {
        'reborn': ['reincarnation.reborn'],
        'propose_path': ['reincarnation.reborn'],
        'quota': ['reincarnation.read'],
        'drink_soup': ['reincarnation.manage'],
        'awaiting': ['reincarnation.read'],
    }
    filterset_fields = ["soul", "rebirth_form", "cycle_count"]
    ordering_fields = ["reincarnated_at", "cycle_count"]

    @extend_schema(request=DrinkSoupSerializer, responses={200: DrinkSoupResultSerializer})
    @action(detail=False, methods=["post"], url_path="drink-soup")
    def drink_soup(self, request):
        """POST /reincarnation/drink-soup/ {soul_id} — 记下这一世已饮孟婆汤(地府,候转世的灵魂;2026-10-25)。
        地府的灵魂没饮过,`reborn` 答 409 `soup_not_taken`。别的殿的灵魂答 404。"""
        from apps.reincarnation.services import drink_soup

        body = DrinkSoupSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        # 范围外的灵魂与别殿一样答 404(数据范围 B3b)。
        soul = DataScopeFilter.filter_queryset(request, scope_to_tenant(Soul.objects.all(), request), Soul).filter(pk=body.validated_data["soul_id"]).first()
        if soul is None:
            return problem(status.HTTP_404_NOT_FOUND, "not_found", "Soul not found")
        soul = drink_soup(soul)
        return Response({"soul_id": str(soul.pk), "soup_taken_at": soul.soup_taken_at})

    @extend_schema(request=ProposePathSerializer,
                   responses={200: ProposePathResultSerializer,
                              **dict.fromkeys((400, 403, 404, 409), ProblemSerializer)})
    @action(detail=False, methods=["post"], url_path="propose-path")
    def propose_path(self, request):
        """POST /reincarnation/propose-path/ {soul_id, rebirth_form, reason}: the path the soul asked for has no place;
        ask it to take another (user 2027-01-01). It answers in the App; `reborn` with another path than its own is
        409 `rebirth_path_consent_required` until it agrees. Asking again replaces the open question."""
        body = ProposePathSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        soul = DataScopeFilter.filter_queryset(request, scope_to_tenant(Soul.objects.all(), request), Soul).filter(
            pk=body.validated_data["soul_id"]).first()
        if soul is None:
            return problem(status.HTTP_404_NOT_FOUND, "not_found", "Soul not found")
        application = rebirth.propose_path(soul.pk, body.validated_data["rebirth_form"], body.validated_data["reason"],
                                           request.user)
        return Response(ProposePathResultSerializer(application).data)

    @extend_schema(responses=AwaitingRebirthSerializer(many=True))
    @action(detail=False, methods=["get"], serializer_class=AwaitingRebirthSerializer, filterset_fields=None)
    def awaiting(self, request):
        """Approved applications whose rebirth is still to be done: held places first (oldest first), then the longest
        waiting, with whether the soup
        was drunk (user 2026-12-30). An account is retired by its rebirth, so a live one is this life's."""
        rows = RebirthApplication.objects.filter(
            status=RebirthApplicationStatus.APPROVED, soul__current_state=SoulState.REINCARNATING,
        ).select_related("soul__home_tenant", "soul__tenant").order_by(F("seat_held_at").asc(nulls_last=True), "decided_at", "pk")
        rows = DataScopeFilter.through_soul(request, scope_to_tenant(rows, request, field="soul__home_tenant"))
        # Accounts are control rows, the applications a shard's: ids first, no join (ProgrammingError when sharded).
        accounts = list(rows.order_by().values_list("account_id", flat=True))
        rows = rows.exclude(account_id__in=list(SoulAccount.objects.filter(
            pk__in=accounts, retired_at__isnull=False).values_list("pk", flat=True)))
        page = self.paginate_queryset(rows)
        return self.get_paginated_response(self.get_serializer(page, many=True).data)

    @extend_schema(responses=RebirthQuotaUsageSerializer(many=True))
    @action(detail=False, methods=["get"])
    def quota(self, request):
        """This hall's rebirth quota for the current month, per path: `limit` null = unlimited (2026-10-24). Only the
        paths of the hall's civilization; a hall where nobody is reborn has no rows (2027-01-01)."""
        from apps.reincarnation.services import quota_usage

        tenant = request_tenant(request)
        if tenant is None:
            return Response([])
        return Response([{"rebirth_form": form, **row} for form, row in quota_usage(tenant).items()])

    @extend_schema(request=RebirthRequestSerializer,
                   responses={201: ReincarnationSerializer,
                              **dict.fromkeys((400, 403, 404, 409, 422, 423), ProblemSerializer)})
    @action(detail=False, methods=["post"])
    @idempotent
    def reborn(self, request):
        """
        Create a new reincarnation for a soul and immediately complete it.
        POST /reincarnation/reborn/
        Body: { "soul_id": "...", "disposition_id": "...", "new_identity": "...", "rebirth_form": "HUMAN",
                "rebirth_form_reason": "..." }
        `rebirth_form` 省略 = 灵魂已批准申请里的意愿,没有申请就是系统按功过的建议(两样都没有时地府须指定,400
        `rebirth_form_required`);与默认不同须写 `rebirth_form_reason`。灵魂所愿的道没有名额时改道还要它同意(`propose_path`)。
        """
        from apps.disposition.models import Disposition
        from apps.ledger.services import LedgerService
        from apps.reincarnation.services import (
            ReincarnationService,
            assert_continent_applies,
            assert_may_be_reborn,
            resolve_rebirth_form,
        )

        # Body first, before the soul and disposition lookups: a malformed
        # rebirth_form is a 400 whether or not the referenced soul exists, and
        # validating here guarantees no write can precede the refusal. See
        # RebirthRequestSerializer for what was reaching the column before.
        # soul_id/disposition_id stay resolved by hand below — they answer 404
        # with this viewset's {"error", "message"} shape and are tenant-scoped,
        # neither of which a PrimaryKeyRelatedField would reproduce.
        payload = RebirthRequestSerializer(data=request.data)
        payload.is_valid(raise_exception=True)

        soul_id = payload.validated_data.get("soul_id")
        disposition_id = payload.validated_data.get("disposition_id")
        new_identity = payload.validated_data.get("new_identity", "")
        rebirth_form = payload.validated_data.get("rebirth_form")
        rebirth_continent = payload.validated_data.get("rebirth_continent", "")

        # Tenant-isolated: filter soul by tenant (ADMIN bypasses)
        # `scope_to_tenant` fails closed: the hand-rolled `and user_tenant` here skipped the
        # filter for a non-ADMIN with no tenant context and let it reach any hall's soul.
        # 数据范围(B3b):范围外的灵魂与别殿一样答 404。
        soul_qs = DataScopeFilter.filter_queryset(request, scope_to_tenant(Soul.objects.all(), request), Soul)

        try:
            soul = soul_qs.get(id=soul_id)
        except Soul.DoesNotExist:
            return problem(status.HTTP_404_NOT_FOUND, "not_found", "Soul not found")

        disposition = None
        if disposition_id:
            # 只认这个灵魂自己的处置:别人的处置会把别人的去向与清记忆写到这个灵魂身上(2026-10-27)。
            disp_qs = scope_to_tenant(Disposition.objects.filter(soul=soul), request)
            try:
                disposition = disp_qs.get(id=disposition_id)
            except Disposition.DoesNotExist:
                return problem(status.HTTP_404_NOT_FOUND, "not_found", "Disposition not found")

        # The cosmology first, so a terminal soul gets the specific 409 and no
        # write: asked after the move to REINCARNATING, that move would already
        # be written, and REINCARNATING's only exit is a rebirth this cosmology
        # refuses forever. Then the state machine instead of a direct
        # assignment. This branch used to force DISPOSED → REINCARNATING and
        # answer 400 for everything else; the 400 becomes a 409 because the
        # request was never malformed, only in conflict with the soul's state.
        LedgerService.assert_rebirth_capable(soul)
        assert_may_be_reborn(soul, disposition)
        # 希腊灵魂指定了六道、改了灵魂所愿却没写原因:400,在动状态之前。没指定就按灵魂已批准的申请(2026-10-29)。
        rebirth_form_reason = payload.validated_data.get("rebirth_form_reason", "")
        chosen_form, _, _ = resolve_rebirth_form(soul, rebirth_form, rebirth_form_reason)
        assert_continent_applies(soul, chosen_form, rebirth_continent)  # 同上:部洲只在人道

        if soul.current_state != SoulState.REINCARNATING:
            moved = soul.transition_to(
                SoulState.REINCARNATING, "Rebirth requested via /reincarnation/reborn/"
            )
            if not moved:
                return _state_conflict(soul, SoulState.REINCARNATING)

        reincarnation = ReincarnationService.complete_rebirth(
            soul=soul,
            disposition=disposition,
            new_identity=new_identity,
            rebirth_form=rebirth_form,
            rebirth_continent=rebirth_continent,
            rebirth_form_reason=rebirth_form_reason,
        )

        return Response(ReincarnationSerializer(reincarnation).data, status=status.HTTP_201_CREATED)
