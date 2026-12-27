"""menus/0040(2026-12-28):`/tenants` 与 `/ledger` 的菜单名跟页面标题一致;管理员改过的名字不动;反向放回旧名。"""
import importlib

import pytest
from django.apps import apps as django_apps

from apps.menus.models import Menu
from tests.migration_schema_editor import SCHEMA_EDITOR
from tests.perm_support import seeded_menus

mod = importlib.import_module("apps.menus.migrations.0040_one_name_per_page")


@pytest.mark.django_db
def test_an_edited_name_is_left_alone_and_the_reverse_restores():
    Menu.all_objects.all().delete()
    seeded_menus()
    assert {m.path: (m.name, m.name_en) for m in Menu.objects.filter(path__in=mod.RENAMES)} == {
        path: new for path, (_old, new) in mod.RENAMES.items()
    }
    mod.backward(django_apps, SCHEMA_EDITOR)
    Menu.all_objects.filter(path="/ledger").update(name="我殿的账")
    mod.forward(django_apps, SCHEMA_EDITOR)
    assert Menu.objects.get(path="/ledger").name == "我殿的账"
    assert Menu.objects.get(path="/tenants").name == "殿司管理"


def _snapshot(apps):
    from tests.migration_roundtrip import snapshot_rows

    return snapshot_rows(
        apps.get_model("menus", "Menu").all_objects.filter(path__in=mod.RENAMES, is_deleted=False),
        key=lambda m: m.path, fields={"name": "name", "name_en": "name_en"},
    )


def test_0040_round_trip(migration_round_trip):
    def seed(apps):
        rows = apps.get_model("menus", "Menu").all_objects
        rows.filter(path__in=mod.RENAMES).delete()
        for path, ((name, name_en), _new) in mod.RENAMES.items():
            rows.create(path=path, name=name, name_en=name_en, menu_type="MENU", roles=[], is_active=True, visible=True)

    def check_forward(apps):
        assert _snapshot(apps)["/tenants"]["name"] == "殿司管理"
        assert _snapshot(apps)["/ledger"] == {"name": "功过总账", "name_en": "Merit & Demerit Journal"}

    migration_round_trip(
        before=("menus", "0039_bare_ids_across_databases"), after=("menus", "0040_one_name_per_page"),
        seed=seed, snapshot=_snapshot, check_forward=check_forward,
    )
