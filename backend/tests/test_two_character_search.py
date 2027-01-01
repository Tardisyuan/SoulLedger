"""A name of two characters is found by index and answers the same as before (apps/core/bigrams.py)."""
import importlib

import pytest
from django.db import connection
from django.db.models import Q

from apps.core import bigrams
from apps.souls.filters import SoulFilter
from apps.souls.models import Soul
from apps.tenants.models import Tenant

souls_migration = importlib.import_module("apps.souls.migrations.0065_two_character_search")
postgresql = pytest.mark.skipif(connection.vendor != "postgresql", reason="the function and GIN are PostgreSQL's")


def test_the_index_covers_exactly_the_searched_columns():
    assert list(souls_migration.COLUMNS) == list(SoulFilter.search_fields)


@pytest.mark.django_db
def test_every_kind_of_term_finds_what_icontains_finds():
    hall = Tenant.objects.create(code="BIGRAM", display_name="B")
    rows = [("张三", "", "", ""), ("李张三", "", "", ""), ("三张", "", "", ""), ("Ab", "", "", ""), ("xaBx", "", "", ""),
            ("张", "三", "", ""), ("无名", "", "酆都", ""), ("无名", "", "", "生前张三之友"), ("a_b", "", "", ""),
            ("a%", "", "", ""), ("ß", "", "", ""), ("一", "", "", "")]
    for name, birth, origin, text in rows:
        Soul.objects.create(name=name, birth_name=birth, origin_location=origin, description=text, tenant=hall)
    souls = Soul.objects.filter(tenant=hall)
    for term in ("张三", "三张", "ab", "AB", "酆都", "a%", "_b", "%三", "张", "一", "ß", "张三之", "没有", "x ", " 张", "a-"):
        plain = Q()
        for field in SoulFilter.search_fields:
            plain |= Q(**{f"{field}__icontains": term})
        compact = term.replace(" ", "").replace("-", "").upper()
        if compact:
            plain |= Q(soul_code__icontains=compact)
        found = SoulFilter({"search": term}, queryset=souls).qs
        # The form field strips the term, as it always did.
        expected = souls.filter(plain) if term == term.strip() else SoulFilter({"search": term.strip()}, queryset=souls).qs
        assert set(found.values_list("pk", flat=True)) == set(expected.values_list("pk", flat=True)), term


@postgresql
@pytest.mark.django_db
@pytest.mark.parametrize("model, columns, index", [
    (Soul, SoulFilter.search_fields, "souls_soul_bigrams"),
    ("authentication.User", ["display_name"], "authentication_user_display_name_bigrams"),
])
def test_the_query_uses_the_index(model, columns, index):
    from django.apps import apps

    model = apps.get_model(model) if isinstance(model, str) else model
    with connection.cursor() as cursor:
        cursor.execute("SET LOCAL enable_seqscan = off")
        sql, params = model._base_manager.filter(bigrams.holds(columns, "张三")).order_by().values("pk").query.sql_with_params()
        cursor.execute("EXPLAIN " + sql, params)
        plan = "\n".join(r[0] for r in cursor.fetchall())
    assert index in plan, plan
