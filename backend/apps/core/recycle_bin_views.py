"""
Global recycle bin API (Stage 4 §4.7) — one screen listing soft-deleted
parent rows across every registered entity type, with cascade-aware
restore and a hard-delete path for reference data past its retention
window. See apps.core.recycle_bin for the underlying registry and helpers.

Administrator-only: restoring or permanently destroying records that other
parts of the app believe are gone is exactly the kind of action this
codebase otherwise reserves for ADMIN (menu.manage, user.manage, ...), and
there is no scoped-down "restore only my tenant's souls" need described in
the design doc.
"""
from django.core.exceptions import ValidationError as DjangoValidationError
from drf_spectacular.utils import extend_schema, extend_schema_field, extend_schema_serializer
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response

from apps.core import recycle_bin
from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import ProblemSerializer, problem
from apps.core.tenant import admin_hall_ids, is_civilization_admin, is_tenant_exempt
from apps.core.viewsets import CodenameViewSetMixin

# ── Doc-only shapes ──────────────────────────────────────────────────────
#
# The three methods below build their responses by hand, so drf-spectacular
# has nothing to introspect and publishes the endpoints with no body at all
# unless it is told. See apps/core/schema.py. The response shapes never run;
# the two request serializers validate the bodies of restore and hard-delete.


@extend_schema_field(
    {"oneOf": [{"type": "integer"}, {"type": "string", "format": "uuid"}]}
)
class BinEntryIdField(serializers.Field):
    """A primary key from *whichever* model the entry came from.

    The bin spans models, and the registry today holds two with different key
    types: `menu` is an auto integer, `soul` is a UUID. `row.pk` goes onto the
    wire as it is, so this is an integer for one entity type and a UUID string
    for the other — a single declared type would be wrong for half the list.
    On the way in it only checks the shape; `hard_delete` converts it with the model's own pk field.
    """

    default_error_messages = {"invalid": "Must be an integer or a string."}

    def to_internal_value(self, data):
        if isinstance(data, bool) or not isinstance(data, (int, str)):
            self.fail("invalid")
        return data


#: 回收站条目的两类。具名是为了 `ENUM_NAME_OVERRIDES` 能把它钉在既有的 `KindEnum` 上:
#: 受刑计划加了另外两个 `kind` 字段之后,不钉住它会被改名(config/settings.py)。
RECYCLE_BIN_KINDS = ["reference", "domain"]


class RecycleBinLocationSerializer(serializers.Serializer):
    """`civilization` (a soul: the value is the civilization code) or `parent`
    (a menu under another: the parent's name). A role has none since 数据范围 B7."""

    kind = serializers.ChoiceField(choices=["civilization", "parent"])
    value = serializers.CharField()


class RecycleBinEntrySerializer(serializers.Serializer):
    """One row of the bin — always a cascade PARENT, never a dependent.

    Built by `recycle_bin.list_bin_entries`. `dependent_count` is how many
    other rows share this row's cascade id, which is what "含 N 项关联" shows;
    the dependents themselves are deliberately not listed as entries.

    `retention_days` and `hard_delete_eligible` are meaningful only for
    `kind == "reference"`. A domain record (a judicial-process row) gets
    `retention_days: null` and `hard_delete_eligible: false` permanently —
    it has no hard-delete path here at all, not one that has yet to open.
    """

    entity_type = serializers.CharField()
    kind = serializers.ChoiceField(choices=RECYCLE_BIN_KINDS)
    id = BinEntryIdField()
    label = serializers.CharField()
    #: 原位置 — where the row lived, derived from its existing fields. See
    #: `recycle_bin.BinEntryType.location`. Null for a top-level row.
    location = RecycleBinLocationSerializer(allow_null=True)
    deleted_at = serializers.DateTimeField(allow_null=True)
    #: The username, not the user id — null for a row deleted with no user.
    deleted_by = serializers.CharField(allow_null=True)
    delete_reason = serializers.CharField(allow_blank=True)
    cascade_id = serializers.UUIDField(allow_null=True)
    dependent_count = serializers.IntegerField()
    retention_days = serializers.IntegerField(allow_null=True)
    hard_delete_eligible = serializers.BooleanField()


@extend_schema_serializer(many=False)
class RecycleBinListSerializer(serializers.Serializer):
    """`count` is the length of `results`, not a paginated total — this
    endpoint is unpaginated and returns the whole bin.

    `many=False` because drf-spectacular treats any response on a ViewSet's
    `list` action as a list and wrapped this envelope in an array: the schema
    said `[{results, count}]` while `list()` returns one `{results, count}`
    (measured 2026-09-14 over the test client).
    """

    results = RecycleBinEntrySerializer(many=True)
    count = serializers.IntegerField()


class RecycleBinRestoreRequestSerializer(serializers.Serializer):
    """Restore is keyed by cascade id, not by row: the whole set deleted
    together comes back together."""

    cascade_id = serializers.UUIDField()
    allow_duplicate = serializers.BooleanField(default=False, help_text="Restore a soul although the hall has had "
                                               "another of its name and birth date registered since.")


class RecycleBinRestoreRefusalSerializer(ProblemSerializer):
    """400 body of restore. `code` / `missing_roles` come with a refusal from a
    registered restore check (`template_role_missing`: a workflow template in
    the cascade names roles that no longer exist) or `system_void` (the system voided the rows, e.g. a
    refused Egyptian weighing; they never come back through the bin), a deleted officer whose email another
    account has taken since (`email_taken`) or whose role is gone (`role_invalid`), or
    `duplicate_soul` (the hall has a soul of that name and birth date; `allow_duplicate` restores it anyway); the other 400s carry
    `error` alone."""

    code = serializers.ChoiceField(choices=[
        "template_role_missing", "system_void", "duplicate_soul",
        # A withdrawn case, a deleted city god or earth god (apps/judgment/recycle.py): its place is taken or gone.
        "open_case", "restore_soul_deleted", "restore_case_over", "name_taken", "region_taken",
        "restore_city_god_deleted",
        "email_taken", "role_invalid",
    ], required=False)
    missing_roles = serializers.ListField(child=serializers.CharField(), required=False)


class RecycleBinRestoreResultSerializer(serializers.Serializer):
    """Rows actually restored, across every model sharing the cascade id."""

    restored = serializers.IntegerField()


class RecycleBinHardDeleteRequestSerializer(serializers.Serializer):
    """`entity_type` must name a *reference* type; a domain record is
    refused with 400 rather than silently ignored."""

    entity_type = serializers.ChoiceField(choices=[])
    id = BinEntryIdField()

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        # The registry fills from each app's ready(), after this module is imported.
        self.fields["entity_type"].choices = [t.entity_type for t in recycle_bin.registered_types()]


def _bin_scope(request):
    """Who may restore / destroy, and within what: SYSTEM_ADMIN everywhere (None); a civilization ADMIN within its
    civilization's halls (a frozenset of pks); an ADMIN bound to a hall within that hall (the Tenant); anyone else
    not at all (False). 2026-10-29: hall admins are hall-scoped, not refused outright. Viewing one hall
    (`hall_view`) is read-only and never gets here."""
    user = request.user
    if is_tenant_exempt(user):
        return None
    if is_civilization_admin(user):
        return admin_hall_ids(user)
    tenant = getattr(request, "tenant", None)
    if getattr(user, "role", None) == "ADMIN" and not getattr(user, "hall_view", None) and tenant is not None:
        return tenant
    return False


def _admin_only():
    # A server rule on top of the codename (2026-09-25): restore and hard
    # delete are ADMIN's, whatever the grant table says. The matrix refuses
    # the grant (`admin_only_permission`, apps/perm/matrix.py); this refuses
    # the act, so a grant written some other way still does nothing.
    return problem(status.HTTP_403_FORBIDDEN, None,
                   "Only ADMIN may restore or permanently delete from the recycle bin.")


class RecycleBinViewSet(CodenameViewSetMixin, viewsets.ViewSet):
    """Not a ModelViewSet — the bin spans multiple models, so there is no
    single queryset to back one. list()/restore()/hard_delete() below each
    build their own response from apps.core.recycle_bin."""

    permission_classes = [TenantPermission, CodenamePermission]
    permission_codename = "recycle_bin"
    extra_permissions = {
        "list": ["recycle_bin.read"],
        "restore": ["recycle_bin.restore"],
        "hard_delete": ["recycle_bin.hard_delete"],
    }

    @extend_schema(responses={200: RecycleBinListSerializer})
    def list(self, request):
        """GET /api/v1/recycle-bin/ — every soft-deleted parent row, across
        every registered entity type, with its dependent count. ADMIN sees
        every tenant's rows (matching every other ADMIN-bypass list in this
        codebase); a non-ADMIN sees only their own tenant's."""
        user = request.user
        is_admin = is_tenant_exempt(user)
        tenant = admin_hall_ids(user) if is_civilization_admin(user) else getattr(request, "tenant", None)
        entries = recycle_bin.list_bin_entries(tenant=tenant, is_admin=is_admin)
        return Response({"results": entries, "count": len(entries)})

    @extend_schema(
        request=RecycleBinRestoreRequestSerializer,
        responses={
            200: RecycleBinRestoreResultSerializer,
            400: RecycleBinRestoreRefusalSerializer,
            403: ProblemSerializer,
            404: ProblemSerializer,
        },
    )
    @action(detail=False, methods=["post"])
    def restore(self, request):
        """POST /api/v1/recycle-bin/restore/  body: {"cascade_id": "..."}

        Restores every row sharing that cascade id — the parent the user
        picked in the bin and every dependent cascaded alongside it at
        delete time. Not a per-row restore: the design doc is explicit that
        the bin must not let a user restore eight dependent rows
        independently of their parent.
        """
        scope = _bin_scope(request)
        if scope is False:
            return _admin_only()
        body = RecycleBinRestoreRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            restored = recycle_bin.restore_cascade(
                body.validated_data["cascade_id"], tenant=scope,
                allow_duplicate=body.validated_data["allow_duplicate"])
        except recycle_bin.RestoreRefusedError as refused:
            return problem(status.HTTP_400_BAD_REQUEST, **refused.body)
        if restored == 0:
            return problem(status.HTTP_404_NOT_FOUND, None, "No soft-deleted rows found for this cascade_id")
        return Response({"restored": restored})

    @extend_schema(
        request=RecycleBinHardDeleteRequestSerializer,
        # Every refusal here is a 400 carrying a sentence — missing fields, an
        # unknown entity type, a domain record, a row still inside its
        # retention window. The view distinguishes them in `error`, not in the
        # status code.
        responses={204: None, 400: ProblemSerializer, 403: ProblemSerializer},
    )
    @action(detail=False, methods=["post"], url_path="hard-delete")
    def hard_delete(self, request):
        """POST /api/v1/recycle-bin/hard-delete/  body: {"entity_type": "menu", "id": 3}

        Permanently removes a reference-data row past its 30-day retention
        window. Refuses (400, not a silent no-op) for anything else: a
        domain/judicial record, a type this bin doesn't know, a row that
        isn't actually deleted, or one still inside its window — the design
        doc's point that the bin should only ever contain things safe to
        destroy is enforced here, not just in the UI.
        """
        scope = _bin_scope(request)
        if scope is False:
            return _admin_only()
        body = RecycleBinHardDeleteRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        entity_type = body.validated_data["entity_type"]
        bin_type = recycle_bin.get_bin_type(entity_type)
        try:
            pk = bin_type.model._meta.pk.to_python(body.validated_data["id"])
        except DjangoValidationError:
            raise ValidationError({"id": [f"Not a valid {entity_type} id."]}) from None
        if bin_type.kind != "reference":
            return problem(status.HTTP_400_BAD_REQUEST, None,
                           f"{entity_type} is a domain record, not reference data — it has no hard "
                        "delete path. Archive it if it has a concluded judgment, or restore it "
                        "if it was deleted in error.")
        if not recycle_bin.hard_delete(entity_type, pk, tenant=scope):
            return problem(status.HTTP_400_BAD_REQUEST, None,
                           "Cannot hard-delete: row not found, not deleted, or still inside its "
                        f"{recycle_bin.REFERENCE_DATA_RETENTION_DAYS}-day retention window.")
        return Response(status=status.HTTP_204_NO_CONTENT)
