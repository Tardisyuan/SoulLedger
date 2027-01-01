"""希腊审判草地的短名「岔路口草地」改成与全名、殿名、docs 一致的「岔路口的草地」(复验 2027-01-01 R2-M13)。

只动仍是旧值的行,手改过的不覆盖;反向只还原本迁移写下的值。写法同 ``realms/0031``。
"""
from django.db import migrations

from apps.core.migration_ops import placed_here

CODE, OLD, NEW = "GR_PLATO_MEADOW", "岔路口草地", "岔路口的草地"


def _rename(apps, schema_editor, old, new):
    Realm = apps.get_model("realms", "Realm")
    rows = Realm._base_manager.using(schema_editor.connection.alias)
    rows.filter(realm_code=CODE, name_local=old).update(name_local=new)


def forwards(apps, schema_editor):
    if not placed_here(schema_editor, apps, "realms.Realm"):
        return
    _rename(apps, schema_editor, OLD, NEW)


def backwards(apps, schema_editor):
    if not placed_here(schema_editor, apps, "realms.Realm"):
        return
    _rename(apps, schema_editor, NEW, OLD)


class Migration(migrations.Migration):
    dependencies = [("realms", "0041_open_entries_by_realm")]
    operations = [migrations.RunPython(forwards, backwards)]
