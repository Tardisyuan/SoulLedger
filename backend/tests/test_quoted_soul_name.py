"""A case and a flow carry their soul's name, a flow its hall, kept in step (apps/souls/quoted.py)."""
import importlib
from types import SimpleNamespace

import pytest
from django.apps import apps
from django.db import connection, connections

from apps.core.shard_reads import QUOTED, quoted_lookup
from apps.judgment.models import Judgment
from apps.souls.models import Soul
from apps.souls.quoted import requote
from apps.tenants.models import Tenant
from apps.workflow.models import ApprovalWorkflow
from tests.shard_support import sharded
from tests.test_control_locks_in_a_write_cut_hall import world  # noqa: F401
from tests.test_sharded_writes import _in_hall

pytestmark = pytest.mark.django_db


@pytest.fixture
def case():
    hall = Tenant.objects.get_or_create(code="CN_DIYU", defaults={"display_name": "Diyu"})[0]
    soul = Soul.objects.create(name="旧名", tenant=hall)
    judgment = Judgment.objects.create(soul=soul, tenant=hall, civilization="CHINESE")
    flow = ApprovalWorkflow.objects.create(soul=soul, judgment=judgment, tenant=hall, workflow_name="流程")
    return soul, judgment, flow


def _quoted(judgment, flow):
    judgment.refresh_from_db()
    flow.refresh_from_db()
    return judgment.quoted_name, flow.quoted_name, flow.quoted_hall


def test_written_when_opened_and_rewritten_when_the_soul_is_renamed_or_moves(case):
    soul, judgment, flow = case
    assert _quoted(judgment, flow) == ("旧名", "旧名", "CN_DIYU")
    soul.name = "新名"
    soul.save()
    assert _quoted(judgment, flow) == ("新名", "新名", "CN_DIYU")
    soul.tenant = Tenant.objects.create(code="CN_OTHER", display_name="Other")
    soul.owner_org = None
    soul.save(update_fields=["tenant", "owner_org"])
    assert _quoted(judgment, flow) == ("新名", "新名", "CN_OTHER")


def test_another_souls_rows_and_an_unrelated_save_are_left_alone(case):
    soul, judgment, flow = case
    Judgment.objects.filter(pk=judgment.pk).update(quoted_name="标记")
    Soul.objects.create(name="别人", tenant=soul.tenant).save()
    soul.soup_taken_at = None
    soul.save(update_fields=["soup_taken_at"])
    assert _quoted(judgment, flow)[0] == "标记"


def test_requote_repairs_what_differs_and_then_writes_nothing(case):
    _, judgment, flow = case
    Judgment.objects.filter(pk=judgment.pk).update(quoted_name="")
    ApprovalWorkflow.objects.filter(pk=flow.pk).update(quoted_hall="X")
    assert requote() == 2
    assert _quoted(judgment, flow) == ("旧名", "旧名", "CN_DIYU")
    assert requote() == 0


@pytest.mark.parametrize("module", ["judgment.migrations.0064_judgment_quoted_name",
                                    "workflow.migrations.0041_workflow_quoted_name"])
def test_the_migration_fills_rows_written_before_it(case, module):
    _, judgment, flow = case
    Judgment.objects.filter(pk=judgment.pk).update(quoted_name="")
    ApprovalWorkflow.objects.filter(pk=flow.pk).update(quoted_name="", quoted_hall="")
    importlib.import_module(f"apps.{module}").fill(apps, SimpleNamespace(connection=connection))
    judgment_name, flow_name, hall = _quoted(judgment, flow)
    assert (judgment_name == "旧名") if module.startswith("judgment") else (flow_name, hall) == ("旧名", "CN_DIYU")


def test_every_quoted_path_and_column_exists_and_only_those_lookups_are_rewritten():
    for label, paths in QUOTED.items():
        model = apps.get_model(label)
        for path, column in paths.items():
            model._meta.get_field(column)
            model.objects.filter(**{path: "x"}).exists()
            assert quoted_lookup(model, f"{path}__icontains") == f"{column}__icontains"
        assert quoted_lookup(model, "soul__birth_name") is None
        assert quoted_lookup(model, "soul__name_x") is None


def test_no_answer_carries_the_columns():
    """They are for searching: a name on a case is the soul's own, under the soul's field permissions."""
    from pathlib import Path

    schema = (Path(__file__).resolve().parents[2] / "packages/core/openapi/schema.yml").read_text()
    assert "quoted_name" not in schema and "quoted_hall" not in schema


@sharded
def test_a_flow_on_another_shard_follows_the_soul_and_is_found_without_reading_souls(
        world, django_capture_on_commit_callbacks):  # noqa: F811
    """Mutation: drop `requote_after_commit` from `_on_soul_save` -> the Greek row keeps the old name, red."""
    from django.test.utils import CaptureQueriesContext

    from apps.core.shard_reads import crossing_q
    from apps.core.sharding import alias_for_civilization

    home, away = (alias_for_civilization(c) for c in ("CHINESE", "GREEK"))
    with _in_hall(world["CHINESE"]):
        soul = Soul.objects.create(name="旧名", tenant=world["CHINESE"])
    with _in_hall(world["GREEK"]):
        flow = ApprovalWorkflow.objects.create(soul=soul, tenant=world["GREEK"], workflow_name="流程")
    rows = ApprovalWorkflow._base_manager.using(away).filter(pk=flow.pk)
    assert rows.values_list("quoted_name", "quoted_hall").get() == ("旧名", world["CHINESE"].code)

    with django_capture_on_commit_callbacks(using=home, execute=True), _in_hall(world["CHINESE"]):
        soul.name = "新名"
        soul.save(update_fields=["name"])
    assert rows.values_list("quoted_name", flat=True).get() == "新名"

    with CaptureQueriesContext(connection) as control, CaptureQueriesContext(connections[home]) as chinese:
        by_name = crossing_q(ApprovalWorkflow, "soul__name__icontains", "新名")
        by_hall = crossing_q(ApprovalWorkflow, "soul__tenant__code", world["CHINESE"].code)
    assert len(control) == len(chinese) == 0
    assert rows.filter(by_name & by_hall).exists()
