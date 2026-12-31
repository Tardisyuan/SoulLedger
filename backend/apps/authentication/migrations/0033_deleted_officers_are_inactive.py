"""2026-12-31(走查 5-U8):删除官员现在一并停用,从回收站恢复回来要再启用一次。此前删除的行还标着在职:
恢复即可用旧密码登录,而且 Django 的 `authenticate` 连删除的行一起认。补成停用。

反向不做事:哪些行原本在职没有记,而删除的行上这一格本来就没有人读。"""
from django.db import migrations

from apps.core.migration_ops import placed_here


def deactivate(apps, schema_editor):
    if not placed_here(schema_editor, apps, "authentication.User"):
        return
    User = apps.get_model("authentication", "User")
    User._base_manager.using(schema_editor.connection.alias).filter(is_deleted=True, is_active=True).exclude(
        role="SOUL").update(is_active=False)


class Migration(migrations.Migration):

    dependencies = [("authentication", "0032_officer_invites_and_login_names")]

    operations = [migrations.RunPython(deactivate, migrations.RunPython.noop)]
