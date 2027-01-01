"""Names of two characters found by index (apps/core/bigrams.py), and one index nothing reads dropped.

One index over the five columns `SoulFilter.search_fields` ORs together, not one each: the filter ANDs one condition.
`needs_ledger_recalculation` keeps its partial index (only marked rows); the full one held every soul.
"""
from django.db import migrations, models

from apps.core.bigrams import add_index, drop_index

NAME = "souls_soul_bigrams"
COLUMNS = ("name", "birth_name", "origin_location", "description", "soul_code")


def forward(apps, schema_editor):
    add_index(schema_editor, NAME, "souls_soul", COLUMNS)


def backward(apps, schema_editor):
    drop_index(schema_editor, NAME)


class Migration(migrations.Migration):
    atomic = False  # CREATE INDEX CONCURRENTLY

    dependencies = [
        ("souls", "0064_denial_repented"),
    ]

    operations = [
        migrations.RunPython(forward, backward),
        migrations.AlterField(
            model_name="soul",
            name="needs_ledger_recalculation",
            field=models.BooleanField(default=False),
        ),
    ]
