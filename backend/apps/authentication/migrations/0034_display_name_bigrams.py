"""The soul app's people search by name, by index (apps/core/bigrams.py): `display_name` had none."""
from django.db import migrations

from apps.core.bigrams import add_index, drop_index
from apps.core.migration_ops import placed_here

NAME = "authentication_user_display_name_bigrams"


def forward(apps, schema_editor):
    if not placed_here(schema_editor, apps, "authentication.User"):
        return
    add_index(schema_editor, NAME, apps.get_model("authentication", "User")._meta.db_table, ("display_name",))


def backward(apps, schema_editor):
    if not placed_here(schema_editor, apps, "authentication.User"):
        return
    drop_index(schema_editor, NAME)


class Migration(migrations.Migration):
    atomic = False  # CREATE INDEX CONCURRENTLY

    dependencies = [
        ("authentication", "0033_deleted_officers_are_inactive"),
    ]

    operations = [migrations.RunPython(forward, backward)]
