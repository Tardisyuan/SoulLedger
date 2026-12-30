"""律条检索简繁互通(apps/judgment/script_variants.py):简体查得到繁体条文,繁体查得到简体条文。"""
import re
from pathlib import Path

import pytest

from apps.judgment.models import Statute, StatuteCorpus
from apps.judgment.script_variants import PAIRS, pattern
from tests import sentence_plan_support as sp
from tests.soul_account_support import officer_client

CORE = Path(__file__).resolve().parents[2] / "packages" / "core" / "src" / "domain" / "scriptVariants.ts"


@pytest.mark.django_db
@pytest.mark.parametrize("term, found", [
    ("杀盗", {"T"}), ("殺盜", {"T"}), ("财物", {"S"}), ("財物", {"S"}),
    ("发", {"T", "S"}), ("無此字樣", set()), ("text (a", {"S"}),
])
def test_either_script_finds_both(term, found):
    hall = sp.tenant("CN_DIYU")
    Statute.objects.all().delete()
    for ordinal, (code, text) in enumerate((("T", "殺盜邪淫,頭髮"), ("S", "侵吞财物,发心")), start=1):
        Statute.objects.create(tenant=hall, civilization="CHINESE", corpus=StatuteCorpus.values[0], code=code,
                               ordinal=ordinal, title_zh=code, title_en=code, text_zh=text, text_en="text (a) b" if code == "S" else "",
                               source="测试")
    client = officer_client(sp.officer("reader", "JUDGE", hall))
    rows = client.get("/api/v1/judgment/statutes/", {"search": term}).data["results"]
    assert {r["code"] for r in rows} == found


def test_the_pattern_matches_each_form_and_nothing_else():
    assert re.fullmatch(pattern("后裡"), "後里") and not re.fullmatch(pattern("后"), "前")
    assert pattern("a.b") == re.escape("a.b")


def test_the_browser_folds_with_the_same_table():
    """语料页在浏览器里筛:两份表不一致,同一个词在全局搜索与语料页就会查出不同的条文。"""
    source = CORE.read_text(encoding="utf-8")
    table = source[source.index("const PAIRS ="):source.index("const SIMPLIFIED")]
    assert "".join(re.findall(r'"([^"]*)"', table)) == PAIRS
    assert len(PAIRS) % 2 == 0 and len(set(PAIRS[::2])) == len(PAIRS) // 2
