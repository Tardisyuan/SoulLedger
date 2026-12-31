"""同一座殿、同一文明、同一类审批只启用一个模板(用户 2027-01-01)。

以前可以同时启用几个,引擎取名字排在最前的那个(``WorkflowTemplate.Meta.ordering``),别的开着也不会被用到。
这里把它们停用:在用的那个不动,所以没有一条新流程会因此换模板。只改 ``is_active``,不删行。
倒回不动:停用之后,分不出哪些是这里停的、哪些是人停的。
"""
from django.db import migrations

from apps.core.migration_ops import placed_here


def forwards(apps, schema_editor):
    if not placed_here(schema_editor, apps, "workflow.WorkflowTemplate"):
        return
    manager = apps.get_model("workflow", "WorkflowTemplate")._base_manager.using(schema_editor.connection.alias)
    rows = (manager.filter(is_active=True, is_deleted=False, tenant__isnull=False).exclude(nodes_json=[])
            .order_by("name", "pk").values_list("pk", "tenant_id", "civilization", "case_type"))
    seen, idle = set(), []
    for pk, *pair in rows:
        if tuple(pair) in seen:
            idle.append(pk)
        seen.add(tuple(pair))
    manager.filter(pk__in=idle).update(is_active=False)


class Migration(migrations.Migration):

    dependencies = [("workflow", "0037_fewer_indexes")]

    operations = [migrations.RunPython(forwards, migrations.RunPython.noop)]
