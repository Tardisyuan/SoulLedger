"""
Audit serializers
"""
import re

from django.apps import apps
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.core.problems import ProblemSerializer

from .models import AuditLog


class AuditUserDetailsSerializer(serializers.Serializer):
    """The dict `AuditLogDetailSerializer.get_user_details` hand-builds.

    Schema-only, never instantiated. Without it the field is `string` in the
    OpenAPI document, and any generated client sees a string where an object is.

    `role` and `tenant` are nullable and `tenant` is the tenant **code**, not
    its id — `obj.tenant.code if obj.tenant else None`. Worth stating because
    every other `tenant` key in this API is an id.
    """

    id = serializers.IntegerField()
    username = serializers.CharField()
    role = serializers.CharField(allow_null=True)
    tenant = serializers.CharField(allow_null=True)


class AuditLogSerializer(serializers.ModelSerializer):
    """Basic audit log serializer for list view."""
    username = serializers.CharField(source="user.username", read_only=True, allow_null=True)
    tenant_code = serializers.CharField(source="tenant.code", read_only=True, allow_null=True)
    user_display = serializers.SerializerMethodField()

    class Meta:
        model = AuditLog
        fields = [
            "id", "action", "resource", "resource_id", "changes",
            "ip_address", "user_agent", "description", "timestamp",
            "username", "tenant_code", "user_display", "trace_id",
            "create_user", "update_user", "create_time", "update_time",
        ]
        read_only_fields = ["id", "timestamp", "create_time", "update_time"]

    def get_user_display(self, obj) -> str:
        """Return user display name or 'System' for anonymous."""
        if obj.user:
            return obj.user.username
        return "System"


#: Resource -> (model, the column that names a row). What the permission timeline shows instead of `#12`.
_NAMED_BY = {
    "role": ("perm.Role", "name"),
    "rolepermission": ("perm.RolePermission", "role__name"),
    "menu": ("menus.Menu", "name"),
    "menubutton": ("menus.MenuButton", "name"),
    "permission": ("perm.Permission", "codename"),
    "user": ("authentication.User", "username"),
}
#: A grant that was taken away is a deleted row; `audit/signals.py` wrote its role into the description.
_GRANT_ROLE = re.compile(r"(?:to|from|on) role (\S+)$")


def resource_names(rows) -> dict:
    """`{(resource, resource_id): name}` for a page of audit rows, one query per resource. Deleted rows count:
    the history of a removed role is still about that role."""
    wanted = {}
    for row in rows:
        if row.resource in _NAMED_BY and str(row.resource_id).isdigit():
            wanted.setdefault(row.resource, set()).add(int(row.resource_id))
    names = {}
    for resource, ids in wanted.items():
        label, column = _NAMED_BY[resource]
        for pk, name in apps.get_model(label)._base_manager.filter(pk__in=ids).values_list("pk", column):
            names[(resource, str(pk))] = name
    return names


class AuditTimelineSerializer(AuditLogSerializer):
    """A row of the permission timeline: also says WHICH role, officer or menu, by name (5-U7)."""

    resource_label = serializers.SerializerMethodField(
        help_text="The role's code, the officer's username, the menu's name; blank when the row is gone.")

    class Meta(AuditLogSerializer.Meta):
        fields = AuditLogSerializer.Meta.fields + ["resource_label"]

    def get_resource_label(self, obj) -> str:
        name = self.context.get("names", {}).get((obj.resource, str(obj.resource_id)))
        if not name and obj.resource == "rolepermission":
            found = _GRANT_ROLE.search(obj.description or "")
            name = found.group(1) if found else ""
        return name or ""


class AuditLogDetailSerializer(AuditLogSerializer):
    """Detailed audit log serializer for retrieve view."""
    user_details = serializers.SerializerMethodField()
    is_batch_operation = serializers.SerializerMethodField()

    class Meta(AuditLogSerializer.Meta):
        fields = AuditLogSerializer.Meta.fields + [
            "user_details", "is_batch_operation",
        ]

    @extend_schema_field(AuditUserDetailsSerializer(allow_null=True))
    def get_user_details(self, obj):
        """Return detailed user information."""
        if obj.user:
            return {
                "id": obj.user.id,
                "username": obj.user.username,
                "role": getattr(obj.user, 'role', None),
                # The user's own hall, not the log's (a global admin acts in halls that are not theirs).
                "tenant": obj.user.tenant.code if obj.user.tenant_id else None,
            }
        return None

    def get_is_batch_operation(self, obj) -> bool:
        """Check if this log entry is from a batch operation."""
        if obj.changes and isinstance(obj.changes, dict):
            return obj.changes.get("batch_operation", False)
        return False


class AuditActionOptionSerializer(serializers.Serializer):
    """One entry of `GET /audit-logs/actions/` — `AuditAction.choices` flattened.

    Schema-only, never instantiated. The view returns a list comprehension over
    `AuditAction.choices`, so `value` is the stored enum member and `label` its
    human-readable half.
    """

    value = serializers.CharField()
    label = serializers.CharField()


class AuditActionCountSerializer(serializers.Serializer):
    """One row of `stats.action_distribution` — a `values("action").annotate(count=…)`."""

    action = serializers.CharField()
    count = serializers.IntegerField()


class AuditResourceCountSerializer(serializers.Serializer):
    """One row of `stats.top_resources` — the same shape keyed by resource.

    Kept separate from `AuditActionCountSerializer` rather than generalised to
    `{name, count}`: the key really is `action` in one and `resource` in the
    other, and a client reading `name` would get `undefined` from both.
    """

    resource = serializers.CharField()
    count = serializers.IntegerField()


class AuditStatsSerializer(serializers.Serializer):
    """The dict `AuditLogViewSet.stats` hand-builds.

    Schema-only. `top_resources` is capped at 20 rows by the view;
    `action_distribution` is not capped, because the action set is an enum.
    """

    action_distribution = AuditActionCountSerializer(many=True)
    top_resources = AuditResourceCountSerializer(many=True)
    total_logs = serializers.IntegerField()


class NlFilterRequestSerializer(serializers.Serializer):
    question = serializers.CharField(max_length=500, trim_whitespace=True)


class NlFilterValuesSerializer(serializers.Serializer):
    """The parameters `GET /audit-logs/` takes, as `nl_query.FIELDS` lets them through. Every key optional."""

    action = serializers.CharField(required=False)
    resource = serializers.CharField(required=False)
    resource_id = serializers.CharField(required=False)
    username = serializers.CharField(required=False)
    start_date = serializers.DateField(required=False)
    end_date = serializers.DateField(required=False)
    trace_id = serializers.CharField(required=False)
    tenant = serializers.CharField(required=False)
    search = serializers.CharField(required=False)


class NlFilterResponseSerializer(serializers.Serializer):
    filters = NlFilterValuesSerializer()
    dropped = serializers.ListField(child=serializers.CharField(), help_text="Keys the model gave that did not pass")
    understood = serializers.BooleanField(help_text="False when the model's answer was not a JSON object")
    draft_id = serializers.IntegerField(help_text="The AIDraft row; POST /assist/ai-drafts/<id>/decide/ when applied")
    model = serializers.CharField()


class NlFilterErrorSerializer(ProblemSerializer):
    code = serializers.ChoiceField(choices=("assistant_not_configured", "assistant_turned_off", "assistant_cap_reached", "assistant_unavailable", "assistant_busy"))
