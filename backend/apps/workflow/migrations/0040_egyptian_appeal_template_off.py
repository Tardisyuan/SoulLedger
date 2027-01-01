"""埃及的申诉流程模板停用:两真之殿的判决不能申诉(用户 2027-01-01),没有一件案子会用到它。

只改 ``is_active``,不删行;已经在走的流程有自己的一份节点,不受影响。倒回不动:分不出哪些是人停的。
"""
from django.db import migrations

from apps.core.migration_ops import placed_here


def forwards(apps, schema_editor):
    if not placed_here(schema_editor, apps, "workflow.WorkflowTemplate"):
        return
    manager = apps.get_model("workflow", "WorkflowTemplate")._base_manager.using(schema_editor.connection.alias)
    manager.filter(civilization="EGYPTIAN", case_type="APPEAL", is_active=True).update(is_active=False)


class Migration(migrations.Migration):

    dependencies = [("workflow", "0039_one_spelling_for_each_deity")]

    operations = [migrations.RunPython(forwards, migrations.RunPython.noop)]
