"""守卫(GUARDIAN)得 `capture.execute`:拘到与交接(用户 2027-01-01,docs/08 黑白无常「外勤执行人员」)。

发牒与撤销(`capture.issue`)仍只归判官与管理员。`ROLE_PERMISSIONS["GUARDIAN"]` 同步加上这一条。
没有这个角色行或这条权限行的库什么都不做。可逆:backward 删这一条授予。
"""
from django.db import migrations

from apps.core.migration_ops import placed_here

ROLE, CODENAME = "GUARDIAN", "capture.execute"


def forward(apps, schema_editor):
    if not placed_here(schema_editor, apps, "perm.Permission", "perm.Role", "perm.RolePermission"):
        return
    alias = schema_editor.connection.alias
    role = apps.get_model("perm", "Role").all_objects.using(alias).filter(name=ROLE, is_deleted=False).first()
    permission = apps.get_model("perm", "Permission").all_objects.using(alias).filter(
        codename=CODENAME, is_deleted=False).first()
    if role is not None and permission is not None:
        apps.get_model("perm", "RolePermission").all_objects.using(alias).get_or_create(
            role=role, permission=permission, is_deleted=False)


def backward(apps, schema_editor):
    if not placed_here(schema_editor, apps, "perm.RolePermission"):
        return
    apps.get_model("perm", "RolePermission").all_objects.using(schema_editor.connection.alias).filter(
        role__name=ROLE, permission__codename=CODENAME).delete()


class Migration(migrations.Migration):
    dependencies = [
        ("perm", "0041_explicit_through_bare_ids"),
    ]

    operations = [
        migrations.RunPython(forward, backward),
    ]
