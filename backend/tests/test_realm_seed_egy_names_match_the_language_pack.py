"""种子里每个界域的 `name_egy` 等于 egy 语言包的 `realms.names.<code>`。

界域名的 egy 显示有两条来源：界域页读语言包 `realms.names`,处置与账本读数据库的
`Realm.name_egy`(`get_localized_name`)。两边曾各写一套 —— 2026-09-19 实测 43 个界域里
15 个对不上(`DuatEntry` 对 `Sebkhet Duat`、十殿只写王号等),同一界域在两个页面叫两个名字。
语言包是 egy 词表定稿的落地处，种子跟它走。注意是 `names`(全名),不是 `codes`(短名)。
"""
import io
import json
from importlib import import_module
from pathlib import Path

import pytest
from django.apps import apps as registry
from django.core.management import call_command

from apps.actors.mythology.realms import CHINESE_REALMS, EGYPTIAN_REALMS, EUROPEAN_REALMS, GREEK_REALMS
from tests.migration_schema_editor import SCHEMA_EDITOR

PACK = Path(__file__).resolve().parents[2] / "packages" / "core" / "messages" / "egy.json"


def test_every_seeded_realm_name_egy_is_the_language_pack_name():
    names = json.loads(PACK.read_text(encoding="utf-8"))["realms"]["names"]
    seeded = [row for table in (CHINESE_REALMS, EUROPEAN_REALMS, GREEK_REALMS, EGYPTIAN_REALMS) for row in table]
    assert len(seeded) > 40  # 不是空扫
    # A realm whose egy name Design has not given yet (egyPendingKeys.json) is seeded with a blank name_egy,
    # never an invented one; the pack has no key for it.
    pending = {
        key.removeprefix("realms.names.")
        for key in json.loads((PACK.parents[3] / "frontend" / "src" / "__tests__" / "support" / "egyPendingKeys.json")
                              .read_text(encoding="utf-8"))
        if key.startswith("realms.names.")
    }
    expected = {row[0]: ("" if row[0] in pending else names.get(row[0])) for row in seeded}
    mismatched = {row[0]: (row[4], expected[row[0]]) for row in seeded if row[4] != expected[row[0]]}
    assert mismatched == {}


@pytest.mark.django_db
def test_the_section_ten_rename_moves_only_rows_still_holding_the_old_name():
    """realms/0023:已有库里的行跟着 egy 第十节改名;有人手改过的不覆盖;倒回去还原。
    变异:去掉 `name_egy=old` 条件 → 手改过的名字被覆盖,红。"""
    from apps.realms.models import Realm

    mig = import_module("apps.realms.migrations.0023_egy_names_section_ten")
    call_command("seed_mythology", stdout=io.StringIO(), stderr=io.StringIO())
    names = json.loads(PACK.read_text(encoding="utf-8"))["realms"]["names"]
    # realms/0032 renamed EU_PLATO_MEADOW to GR_PLATO_MEADOW; 0023 still names the old code, which no seeded
    # row carries any more, so it is checked against the pack under its new code and left out of the snapshot.
    renamed = {"EU_PLATO_MEADOW": "GR_PLATO_MEADOW"}
    assert {code: pair[1] for code, pair in mig.RENAMES.items()} == {
        code: names[renamed.get(code, code)] for code in mig.RENAMES
    }
    live = [code for code in mig.RENAMES if code not in renamed]
    new = {code: mig.RENAMES[code][1] for code in live}
    old = {code: mig.RENAMES[code][0] for code in live}

    def snap():
        return dict(Realm.all_objects.filter(realm_code__in=live).values_list("realm_code", "name_egy"))

    assert snap() == new
    mig.backwards(registry, SCHEMA_EDITOR)
    assert snap() == old
    Realm.all_objects.filter(realm_code="EU_HELL_2ND").update(name_egy="手改过的名字")
    mig.forwards(registry, SCHEMA_EDITOR)
    assert snap() == {**new, "EU_HELL_2ND": "手改过的名字"}


def test_the_greek_meadow_has_one_chinese_name():
    """短名、全名、语言包两处是同一个词(复验 2027-01-01 R2-M13)。"""
    zh = json.loads(PACK.with_name("zh-Hans.json").read_text(encoding="utf-8"))["realms"]
    row = next(row for row in GREEK_REALMS if row[0] == "GR_PLATO_MEADOW")
    assert {row[1], row[2], zh["names"][row[0]], zh["codes"][row[0]]} == {"岔路口的草地"}


@pytest.mark.django_db
def test_the_meadow_rename_leaves_a_hand_edited_row_alone():
    from apps.realms.models import Realm

    mig = import_module("apps.realms.migrations.0042_greek_meadow_one_name")
    call_command("seed_mythology", stdout=io.StringIO(), stderr=io.StringIO())
    row = Realm.all_objects.filter(realm_code=mig.CODE)
    mig.backwards(registry, SCHEMA_EDITOR)
    assert set(row.values_list("name_local", flat=True)) == {mig.OLD}
    mig.forwards(registry, SCHEMA_EDITOR)
    assert set(row.values_list("name_local", flat=True)) == {mig.NEW}
    row.update(name_local="手改过的名字")
    mig.forwards(registry, SCHEMA_EDITOR)
    assert set(row.values_list("name_local", flat=True)) == {"手改过的名字"}
