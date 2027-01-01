"""The soul's name and its hall's code, kept on the row to search by (apps/souls/quoted.py)."""
from django.db import migrations, models
from django.db.models import OuterRef, Subquery, Value
from django.db.models.functions import Coalesce

from apps.core.migration_ops import placed_here


def fill(apps, schema_editor):
    """In pages, so no statement holds the whole table. A soul in another database is not found here and its rows keep
    "": `manage.py note_soul_whereabouts` fills those, and the shards' own (`placed_here` is False there)."""
    if not placed_here(schema_editor, apps, "workflow.ApprovalWorkflow", "souls.Soul"):
        return
    alias = schema_editor.connection.alias
    rows = apps.get_model(*["workflow", "ApprovalWorkflow"])._base_manager.using(alias)
    soul = apps.get_model("souls", "Soul")._base_manager.using(alias).filter(pk=OuterRef("soul_id"))
    last = None
    while page := list((rows if last is None else rows.filter(pk__gt=last)).order_by("pk").values_list("pk", flat=True)[:5000]):
        last = page[-1]
        rows.filter(pk__in=page).update(
            quoted_name=Coalesce(Subquery(soul.values("name")[:1]), Value("")),
            quoted_hall=Coalesce(Subquery(soul.values("tenant__code")[:1]), Value("")))


class Migration(migrations.Migration):
    atomic = False  # the fill commits page by page; run again, it writes the same

    dependencies = [
        ("workflow", "0040_egyptian_appeal_template_off"),
        ("souls", "0064_denial_repented"),
    ]

    operations = [
        migrations.AddField(
            model_name="approvalworkflow", name="quoted_name",
            field=models.CharField(blank=True, default="", editable=False, max_length=255)),
        migrations.AddField(
            model_name="approvalworkflow", name="quoted_hall",
            field=models.CharField(blank=True, default="", editable=False, max_length=50)),
        migrations.RunPython(fill, migrations.RunPython.noop),
    ]
