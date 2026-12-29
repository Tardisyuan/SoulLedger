"""Data migration: 一页一个名字(2026-12-28)。菜单、面包屑与页面标题此前各叫各的:

* `/tenants`  菜单「租户管理」,页面「殿司管理」→ 殿司管理(英文 `Tenant Management` 不变);
* `/ledger`   菜单「功德管理 / Merit Ledger」,页面「功过总账 / Merit & Demerit Journal」→ 功过总账。

其余对不上的几页改的是语言包里的标题(跟菜单走),不动库。只改名字还是种子原样的行:管理员在菜单编辑器里改过名的不碰。
可逆:反向同样只认本迁移写下的值。
"""
from django.db import migrations

from apps.core.migration_ops import placed_here

#: path → ((旧 name, 旧 name_en), (新 name, 新 name_en))
RENAMES = {
    "/tenants": (("租户管理", "Tenant Management"), ("殿司管理", "Tenant Management")),
    "/ledger": (("功德管理", "Merit Ledger"), ("功过总账", "Merit & Demerit Journal")),
}


def _rename(apps, schema_editor, old, new):
    rows = apps.get_model("menus", "Menu").all_objects.using(schema_editor.connection.alias).filter(is_deleted=False)
    for path, names in RENAMES.items():
        for field, was, becomes in zip(("name", "name_en"), names[old], names[new], strict=True):
            rows.filter(path=path, **{field: was}).update(**{field: becomes})


def forward(apps, schema_editor):
    if not placed_here(schema_editor, apps, "menus.Menu"):
        return
    _rename(apps, schema_editor, 0, 1)


def backward(apps, schema_editor):
    if not placed_here(schema_editor, apps, "menus.Menu"):
        return
    _rename(apps, schema_editor, 1, 0)


class Migration(migrations.Migration):
    dependencies = [("menus", "0039_bare_ids_across_databases")]

    operations = [migrations.RunPython(forward, backward)]
