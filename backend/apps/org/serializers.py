"""
Organization serializers.
"""
from rest_framework import serializers

from apps.core.tenant_fields import tenant_scoped
from apps.org.models import Organization


class OrganizationSerializer(serializers.ModelSerializer):
    # Read-only: TenantCreateMixin stamps this from the request on create, the
    # same pattern SoulSerializer uses. Not client-settable — accepting it as
    # input would let a write bypass TenantQuerySetMixin's scoping by pointing
    # an org at a tenant other than the caller's own.
    tenant = serializers.PrimaryKeyRelatedField(read_only=True, allow_null=True)

    # `tenant` being read-only closes one door and leaves the next one open:
    # `parent` is still a plain related field resolved against a manager that
    # does not scope, so `org.manage` (then ADMIN/MODERATOR) could hang this tenant's
    # org under another tenant's node. See apps/core/tenant_fields.py.
    validate_parent = tenant_scoped("parent")

    class Meta:
        model = Organization
        fields = ["id", "name", "name_en", "code", "category", "parent", "level", "sort", "tenant"]

    def validate(self, attrs):
        """A unit cannot sit under itself or under one of its own sub-units (the
        move form greys them out; this is the server's own refusal)."""
        parent = attrs.get("parent")
        # 每殿只有一个根(org/0010 建):接口不建根,也不把机构挪成根(数据范围 B1)。根自己改名时 parent 仍为空。
        becomes_root = parent is None and (
            "parent" in attrs or self.instance is None
        ) and (self.instance is None or self.instance.parent_id is not None)
        if becomes_root:
            raise serializers.ValidationError(
                {"parent": serializers.ErrorDetail("A unit needs a parent unit; each hall has one root.", code="required")}
            )
        # A unit's civilization is its hall's.
        tenant = parent.tenant if parent is not None else getattr(self.instance, "tenant", None)
        civilization = tenant and tenant.known_civilization
        if civilization and attrs.get("category", civilization) != civilization:
            raise serializers.ValidationError({"category": "A unit belongs to the civilization of its hall."})
        if self.instance is not None and parent is not None:
            if parent.pk in {o.pk for o in self.instance.get_children_recursive()}:
                raise serializers.ValidationError({"parent": "A unit cannot be moved under itself or its own sub-units."})
        return attrs
