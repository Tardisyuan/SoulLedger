"""workflow/0039: one Chinese spelling per figure in flow and node names (用户 2027-01-01).

The live tables are compared with the migration in `apps/workflow/tests.py`; this file holds what the live tables may
still spell, and takes the migration forward and back through real `migrate`.
"""
import re
from importlib import import_module

from apps.workflow.english import NAME_EN
from apps.workflow.templates import PRESET_FLOWS, WORKFLOW_TEMPLATES

MIGRATION = import_module("apps.workflow.migrations.0039_one_spelling_for_each_deity")


def test_no_built_in_flow_or_node_name_mixes_english_or_the_retired_spelling():
    flows = [*WORKFLOW_TEMPLATES.values(), *PRESET_FLOWS.values()]
    names = {flow["name"] for flow in flows} | {node["name"] for flow in flows for node in flow["nodes"]}
    assert {"奥西里斯称重流程", "奥西里斯 · 终审", "基督 · 私审判", "米迦勒 · 引领入光", "艾亚哥斯 · 分区审判（欧洲亡魂）"} <= names
    assert [n for n in sorted(names | set(NAME_EN)) if "欧西里斯" in n or re.match(r"[A-Za-z]+ · ", n)] == []


def test_a_name_somebody_wrote_is_left_alone():
    assert MIGRATION._rewrite([{"node_name": "Christ · 我自己起的名"}, "not a node"], MIGRATION._forward) is None
    assert MIGRATION._rewrite(None, MIGRATION._forward) is None


def test_workflow_0039_round_trip(migration_round_trip):
    """Two old names share a new one; the English beside them says which to go back to."""
    from tests.migration_roundtrip import snapshot_rows

    old = [
        ("Christ · 终审", "Christ · final"),
        ("Osiris · 终审", "Osiris · final review"),
        ("欧西里斯 · 终审", "Osiris · final"),
        ("Anubis · 引导", "Anubis · guides"),
        ("阿努比斯 · 引导", "Anubis · leads"),
        ("Christ · 我自己起的名", ""),
    ]
    new = ["基督 · 终审", "奥西里斯 · 终审", "奥西里斯 · 终审", "阿努比斯 · 引导", "阿努比斯 · 引导", "Christ · 我自己起的名"]

    def model(state, name):
        return state.get_model("workflow", name)._base_manager

    def seed(state):
        tenant = state.get_model("tenants", "Tenant")._base_manager.create(code="EG_RT_0038", display_name="往返")
        soul = state.get_model("souls", "Soul")._base_manager.create(name="往返称心魂", tenant=tenant)
        workflow = model(state, "ApprovalWorkflow").create(
            workflow_name="欧西里斯称重流程", soul=soul, case_type="HEART_WEIGHING", tenant=tenant, number="RT-0038",
        )
        model(state, "WorkflowSegment").create(
            workflow=workflow, order=1, tenant=tenant, civilization="EGYPTIAN", name="欧西里斯称重流程", state="PICKED",
        )
        for order, (name, english) in enumerate(old, 1):
            model(state, "ApprovalNode").create(
                workflow=workflow, node_name=name, node_name_en=english, court_code="Hall of Two Truths",
                node_order=order, node_type="TRIAL", approver_type="SYSTEM", status="PENDING",
            )
        nodes = [{"node_name": name, "name_en": english, "node_order": i} for i, (name, english) in enumerate(old, 1)]
        template = model(state, "WorkflowTemplate").create(
            name="欧西里斯称重流程", civilization="EGYPTIAN", case_type="HEART_WEIGHING", tenant=tenant, nodes_json=nodes,
        )
        model(state, "WorkflowTemplateVersion").create(template=template, number=1, nodes_json=nodes)

    def snapshot(state):
        rows = snapshot_rows(
            model(state, "ApprovalNode").all(), key=lambda n: str(n.node_order),
            fields={"node_name": "node_name", "node_name_en": "node_name_en"}, prefix="node:",
        )
        for name, fields in (
            ("WorkflowTemplate", {"name": "name", "nodes_json": "nodes_json"}),
            ("WorkflowTemplateVersion", {"nodes_json": "nodes_json"}),
            ("ApprovalWorkflow", {"workflow_name": "workflow_name"}),
            ("WorkflowSegment", {"name": "name"}),
        ):
            rows |= snapshot_rows(model(state, name).all(), key=lambda row: "only", fields=fields, prefix=f"{name}:")
        return rows

    def names(state):
        return (
            [n.node_name for n in model(state, "ApprovalNode").order_by("node_order")],
            [n["node_name"] for n in model(state, "WorkflowTemplate").get().nodes_json],
            [n["node_name"] for n in model(state, "WorkflowTemplateVersion").get().nodes_json],
            model(state, "WorkflowTemplate").get().name,
            model(state, "ApprovalWorkflow").get().workflow_name,
            model(state, "WorkflowSegment").get().name,
        )

    def check_forward(state):
        assert names(state) == (new, new, new, *["奥西里斯称重流程"] * 3)

    def check_reverse(state):
        before = [name for name, _english in old]
        assert names(state) == (before, before, before, *["欧西里斯称重流程"] * 3)

    migration_round_trip(
        before=("workflow", "0038_one_template_in_service"),
        after=("workflow", "0039_one_spelling_for_each_deity"),
        seed=seed, snapshot=snapshot, check_forward=check_forward, check_reverse=check_reverse,
    )
