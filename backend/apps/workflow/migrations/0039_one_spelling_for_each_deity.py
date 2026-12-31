"""流程名与节点名里的人名只留一个中文译名(用户 2027-01-01:奥西里斯、基督、米迦勒、艾亚哥斯)。

* 流程「欧西里斯称重流程」→「奥西里斯称重流程」(模板名、已建流程的名字、分段的名字);
* 节点名前半截夹英文或写「欧西里斯」的,换成神祇表的 `name_zh`。

只按整名认,写法同 workflow/0032;人改过的名字不碰。英文名(``node_name_en`` / ``name_en``)不动。

倒回去:三个新名字各来自两个旧名(「阿努比斯 · 引导」本来就有这么写的行),按英文名分辨 —— 前端预设的行带的是
另一句英文(``BACK_BY_ENGLISH``)。英文为空的分不出,按 ``BACKWARD`` 走;它没有的(阿努比斯、荷鲁斯)留新名。
"""
from django.db import migrations, models

from apps.core.migration_ops import placed_here

#: old node name -> new node name.
RENAMES = {
    "Christ · 私审判": "基督 · 私审判",
    "Christ · 公审判": "基督 · 公审判",
    "Christ · 终审": "基督 · 终审",
    "Christ · 紧急审判": "基督 · 紧急审判",
    "Michael · 引领入光": "米迦勒 · 引领入光",
    "Michael · 引领呈上": "米迦勒 · 引领呈上",
    "Satan · 第九圈收押": "撒旦 · 第九圈收押",
    "Minos · 判定圈层": "米诺斯 · 判定圈层",
    "Minos · 终裁（另二人存疑时）": "米诺斯 · 终裁（另二人存疑时）",
    "Aeacus · 分区审判（欧洲亡魂）": "艾亚哥斯 · 分区审判（欧洲亡魂）",
    "Rhadamanthus · 分区审判（亚洲亡魂）": "拉达曼迪斯 · 分区审判（亚洲亡魂）",
    "Isis · 受理": "伊西斯 · 受理",
    "Nephthys · 复核": "奈芙蒂斯 · 复核",
    "Thoth · 记录与宣读判词": "托特 · 记录与宣读判词",
    "Ammit · 吞噬（未通过分支）": "阿米特 · 吞噬（未通过分支）",
    "Anubis · 引导": "阿努比斯 · 引导",
    "Horus · 引导": "荷鲁斯 · 引导",
    "Osiris · 终审": "奥西里斯 · 终审",
    "欧西里斯 · 终审": "奥西里斯 · 终审",
}
FLOW = ("欧西里斯称重流程", "奥西里斯称重流程")
#: (new name, the English only the preset's row carries) -> the preset's old name.
BACK_BY_ENGLISH = {
    ("阿努比斯 · 引导", "Anubis · guides"): "Anubis · 引导",
    ("荷鲁斯 · 引导", "Horus · guides"): "Horus · 引导",
    ("奥西里斯 · 终审", "Osiris · final review"): "Osiris · 终审",
}
#: new name -> old name when the English does not say. Two of the three shared names were already spelled this way.
BACKWARD = {
    new: old for old, new in RENAMES.items() if old not in ("Anubis · 引导", "Horus · 引导", "Osiris · 终审")
}
NAME_KEYS = ("node_name", "name")


def _forward(name, _english):
    return RENAMES.get(name)


def _backward(name, english):
    return BACK_BY_ENGLISH.get((name, english)) or BACKWARD.get(name)


def _rewrite(nodes, rename):
    """`nodes` with the renames applied, or None when nothing in it matched."""
    if not isinstance(nodes, list):
        return None
    changed = False
    for node in nodes:
        if not isinstance(node, dict):
            continue
        for key in NAME_KEYS:
            new = rename(node.get(key), node.get("name_en")) if isinstance(node.get(key), str) else None
            if new:
                node[key] = new
                changed = True
    return nodes if changed else None


def _apply(apps, schema_editor, rename, names, flow):
    alias = schema_editor.connection.alias

    def rows(model):
        return apps.get_model("workflow", model)._base_manager.using(alias)

    nodes = rows("ApprovalNode")
    for name, english in nodes.filter(node_name__in=names).order_by().values_list("node_name", "node_name_en").distinct():
        new = rename(name, english)
        if new:
            nodes.filter(node_name=name, node_name_en=english).update(node_name=new)
    for model in ("WorkflowTemplate", "WorkflowTemplateVersion"):
        for row in rows(model).only("pk", "nodes_json").iterator():
            rewritten = _rewrite(row.nodes_json, rename)
            if rewritten is not None:
                rows(model).filter(pk=row.pk).update(nodes_json=rewritten)
    old, new = flow
    rows("WorkflowTemplate").filter(name=old).update(name=new)
    rows("ApprovalWorkflow").filter(workflow_name=old).update(workflow_name=new)
    rows("WorkflowSegment").filter(name=old).update(name=new)


def forwards(apps, schema_editor):
    if not placed_here(schema_editor, apps, "workflow.ApprovalNode", "workflow.WorkflowTemplate", "workflow.WorkflowTemplateVersion"):
        return
    _apply(apps, schema_editor, _forward, list(RENAMES), FLOW)


def backwards(apps, schema_editor):
    if not placed_here(schema_editor, apps, "workflow.ApprovalNode", "workflow.WorkflowTemplate", "workflow.WorkflowTemplateVersion"):
        return
    _apply(apps, schema_editor, _backward, list(set(RENAMES.values())), FLOW[::-1])


class Migration(migrations.Migration):
    dependencies = [("workflow", "0038_one_template_in_service")]
    operations = [
        migrations.RunPython(forwards, backwards),
        migrations.AlterField(
            model_name="approvalworkflow", name="workflow_name",
            field=models.CharField(help_text="e.g., 十殿审判流程, 奥西里斯称重", max_length=255),
        ),
    ]
