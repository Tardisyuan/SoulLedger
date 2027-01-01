"""An export file is in the language of the screen it was taken from (用户 2027-01-01, D10)."""
import csv
import io
import json
import re
from pathlib import Path

import pytest

from apps.actors.models import Actor
from apps.authentication.models import User
from apps.core import export_labels
from apps.judgment.models import Judgment, Verdict
from apps.souls.models import Soul, SoulState
from tests.conftest import sign_in

PACKS = Path(__file__).resolve().parents[2] / "packages" / "core" / "messages"
SOULS = "/api/v1/souls/export/"
CASES = "/api/v1/judgment/export/"


def _pack(locale):
    return json.loads((PACKS / f"{locale}.json").read_text(encoding="utf-8"))


def _at(pack, key):
    for part in key.split("."):
        pack = pack[part]
    return pack


@pytest.mark.parametrize("which, locale", [(0, "zh-Hans"), (1, "en")])
def test_the_words_are_the_language_packs(which, locale):
    pack = _pack(locale)
    for group, words in [*export_labels.ENUMS.values(), *export_labels.STATUSES.values()]:
        theirs = {k.upper(): v for k, v in _at(pack, group).items() if isinstance(v, str)}
        assert {k: v[which] for k, v in words.items()} == theirs, group
    for words in [*export_labels.SINGLES.values(), export_labels.PURGATORY_BY_CIVILIZATION,
                  export_labels.CATEGORIES_BY_CIVILIZATION]:
        for *said, key in words.values():
            assert said[which] == _at(pack, key), key


def _file(client, url, locale):
    response = client.get(url, HTTP_ACCEPT_LANGUAGE=locale)
    assert response.status_code == 200, response.content
    text = response.content.decode("utf-8")
    assert text.startswith("\ufeff")  # without it Excel reads the names as mojibake
    header, *rows = csv.reader(io.StringIO(text.removeprefix("\ufeff")))
    return [dict(zip(header, row, strict=True)) for row in rows]


@pytest.fixture
def client(api_client, cn_admin_user, cn_tenant):
    soul = Soul.objects.create(name="张三", tenant=cn_tenant, current_state=SoulState.JUDGING)
    Judgment.objects.create(soul=soul, civilization=soul.civilization, court="第一殿", tenant=cn_tenant,
                            verdict=Verdict.PURGATORY, is_final=False)
    return sign_in(api_client, cn_admin_user)


@pytest.mark.django_db
def test_headings_and_enums_follow_the_screen(client):
    [row] = _file(client, SOULS, "zh-Hans")
    assert (row["名称"], row["文明"], row["状态"]) == ("张三", "中国", "审判中")
    [row] = _file(client, CASES, "zh-Hans")
    assert (row["裁决"], row["已定案"]) == ("存疑", "否")
    for locale in ("en", "egy"):  # egy has no words of its own here: English, never Chinese
        [row] = _file(client, SOULS, locale)
        assert (row["Name"], row["Civilization"], row["State"]) == ("张三", "Chinese", "Judging")
        [row] = _file(client, CASES, locale)
        assert (row["Verdict"], row["Final"]) == ("Unresolved", "No")


@pytest.mark.django_db
def test_a_hall_is_named_not_coded(client, cn_tenant):
    rows = _file(client, "/api/v1/users/export_csv/", "zh-Hans")
    assert {row["殿"] for row in rows} == {cn_tenant.hall_name_in("zh-Hans")} != {cn_tenant.code}


def test_the_courts_are_the_screens_table():
    source = (PACKS.parent / "src" / "domain" / "courts.ts").read_text(encoding="utf-8")
    theirs = {slug: set(re.findall(r'"([^"]+)"', spellings)) for slug, spellings in
              re.findall(r'^  (\w+): \{ en: "[^"]+", spellings: \[([^\]]+)\]', source, re.M)}
    assert {slug: set(words) for slug, words in export_labels.COURTS.items()} == theirs
    for which, locale in enumerate(("zh-Hans", "en")):
        assert {slug: words[which] for slug, words in export_labels.COURTS.items()} == _at(_pack(locale), "workflow.court")
    assert export_labels.court("本殿自定", "en") == "本殿自定"


@pytest.mark.django_db
def test_the_judge_and_the_court_are_in_the_readers_language(api_client, cn_admin_user, cn_tenant):
    """R1-N5, and 「天堂」 beside the screens' 「天国」 (R2-M13)."""
    king = Actor.objects.create(name="转轮王", name_zh="转轮王", name_en="King Zhuanlun", civilization="CHINESE",
                                role="JUDGE", tenant=cn_tenant)
    clerk = User.objects.create_user(username="clerk", display_name="崔某", role="JUDGE", tenant=cn_tenant)
    for name, court, signed in (("甲", "第十殿", {"judge": king}), ("乙", "天堂", {"concluded_by": clerk})):
        soul = Soul.objects.create(name=name, tenant=cn_tenant, current_state=SoulState.JUDGING)
        Judgment.objects.create(soul=soul, civilization=soul.civilization, court=court, tenant=cn_tenant, **signed)
    client = sign_in(api_client, cn_admin_user)
    en = {row["Soul"]: (row["Judge"], row["Court"]) for row in _file(client, CASES, "en")}
    assert en == {"甲": ("King Zhuanlun", "Tenth Court"), "乙": ("崔某", "Heaven")}
    zh = {row["灵魂"]: (row["判官"], row["法庭"]) for row in _file(client, CASES, "zh-Hans")}
    assert zh == {"甲": ("转轮王", "第十殿"), "乙": ("崔某", "天国")}


def test_purgatory_is_said_the_way_the_civilization_says_it():
    def said(civilization):
        return export_labels.cell("PURGATORY", column="Verdict", resource="judgment", locale="zh-Hans",
                                  civilization=civilization)
    assert [said(c) for c in ("CHINESE", "EUROPEAN", "EGYPTIAN", "GREEK")] == ["存疑", "炼狱", "天平摇摆", "普通"]
