"""GET /api/v1/ledger/journal/ — 功过总账的四柱与流水(apps/ledger/journal.py)。

四柱必须自己平:旧管 + 新收 − 开除 = 实在,且每一柱都只数本租户、只数
MERIT / DEMERIT、只数原值。下面每一条都先造出会让它错的那一行。
"""
import datetime as dt

import pytest

from apps.souls.models import Soul, SoulState
from apps.souls.record_models import RecordType, SoulRecord
from tests import sentence_plan_support as plan

URL = "/api/v1/ledger/journal/"
UTC = dt.UTC


def _record(soul, kind, weight, when, *, category="OTHER", description="x"):
    rec = SoulRecord.objects.create(
        soul=soul, record_type=kind, weight=weight, category=category, description=description,
    )
    SoulRecord.all_objects.filter(pk=rec.pk).update(recorded_at=when)
    return rec


def _grant(role_name, *codenames):
    from apps.perm.models import Permission, Role, RolePermission

    role, _ = Role.objects.get_or_create(name=role_name, defaults={"display_name": role_name})
    for codename in codenames:
        permission, _ = Permission.objects.get_or_create(
            codename=codename, defaults={"name": codename, "category": codename.split(".")[0]}
        )
        RolePermission.objects.get_or_create(role=role, permission=permission)


def _login(client, user, *codenames):
    """A real caller: role grants in the DB and a `tenant_code` claim — the
    shape tests/test_judgment_evidence_and_draft.py uses. `force_authenticate`
    sets no tenant, which would test the fail-closed branch instead."""
    from rest_framework_simplejwt.tokens import RefreshToken

    _grant(user.role, *codenames)
    token = RefreshToken.for_user(user)
    if user.tenant_id:  # the hall-less ADMIN carries no hall
        token["tenant_code"] = user.tenant.code
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token.access_token}")
    return client


@pytest.fixture
def cn():
    return plan.tenant("CN_DIYU")


@pytest.fixture
def souls(db, cn):
    a = Soul.objects.create(name="甲", tenant=cn, current_state=SoulState.ALIVE)
    b = Soul.objects.create(name="乙", tenant=cn, current_state=SoulState.ALIVE)
    # May: opening material. June: the period. July: must not leak in. Months are the hall's (UTC+8, user 2027-01-01).
    _record(a, RecordType.MERIT, 30, dt.datetime(2026, 5, 10, tzinfo=UTC))
    _record(a, RecordType.DEMERIT, 12, dt.datetime(2026, 5, 11, tzinfo=UTC))
    _record(a, RecordType.MERIT, 40, dt.datetime(2026, 6, 1, 0, 0, tzinfo=UTC), category="CHARITY")
    _record(b, RecordType.DEMERIT, 25, dt.datetime(2026, 6, 15, 8, 30, tzinfo=UTC), category="DECEPTION")
    _record(b, RecordType.MERIT, 5, dt.datetime(2026, 6, 30, 15, 59, tzinfo=UTC), category="CHARITY")
    # Evidence rows have no direction and are not in the ledger.
    _record(b, RecordType.JUDGMENT, 99, dt.datetime(2026, 6, 16, tzinfo=UTC))
    _record(a, RecordType.MERIT, 77, dt.datetime(2026, 6, 30, 16, 0, tzinfo=UTC))
    return a, b


@pytest.mark.django_db
class TestPillars:
    def test_the_four_pillars_balance_and_count_only_the_month(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06"}).json()
        assert (body["opening"], body["received"], body["disbursed"], body["closing"]) == (18, 45, 25, 38)
        assert body["opening"] + body["received"] - body["disbursed"] == body["closing"]
        assert (body["record_count"], body["soul_count"], body["count"]) == (3, 2, 3)

    def test_rows_are_newest_first_with_the_halls_day_and_no_evidence_rows(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        rows = api_client.get(URL, {"month": "2026-06"}).json()["results"]
        assert [(r["weight"], r["day"]) for r in rows] == [(5, "2026-06-30"), (25, "2026-06-15"), (40, "2026-06-01")]
        assert {r["record_type"] for r in rows} == {"MERIT", "DEMERIT"}
        assert rows[1]["soul_name"] == "乙" and rows[1]["soul_id"] == str(souls[1].pk)

    def test_categories_split_merit_from_demerit(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        cats = api_client.get(URL, {"month": "2026-06"}).json()["categories"]
        assert cats == [
            {"category": "CHARITY", "merit": 45, "demerit": 0},
            {"category": "DECEPTION", "merit": 0, "demerit": 25},
        ]

    def test_a_filter_narrows_every_pillar_not_only_the_rows(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06", "category": "CHARITY"}).json()
        assert (body["opening"], body["received"], body["disbursed"], body["closing"]) == (0, 45, 0, 45)
        assert body["count"] == 2

    def test_an_empty_month_is_zeros_with_the_opening_carried(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-08"}).json()
        assert (body["opening"], body["received"], body["disbursed"], body["closing"]) == (115, 0, 0, 115)
        assert body["results"] == [] and body["categories"] == []


@pytest.mark.django_db
class TestScope:
    def test_another_tenants_records_are_invisible(self, api_client, judge_user, souls):
        eg = plan.tenant("EG_DUAT")
        other = Soul.objects.create(name="外", tenant=eg, current_state=SoulState.ALIVE)
        _record(other, RecordType.MERIT, 50, dt.datetime(2026, 6, 2, tzinfo=UTC))
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06"}).json()
        assert body["received"] == 45
        assert "外" not in {r["soul_name"] for r in body["results"]}

    def test_a_deleted_souls_records_are_not_counted(self, api_client, judge_user, souls):
        Soul.all_objects.filter(pk=souls[1].pk).update(is_deleted=True)
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06"}).json()
        assert (body["received"], body["disbursed"]) == (40, 0)

    def test_anonymous_is_refused(self, api_client, souls):
        assert api_client.get(URL, {"month": "2026-06"}).status_code in (401, 403)


@pytest.mark.django_db
class TestParameters:
    @pytest.mark.parametrize("month", ["2026-13", "2026-6", "june", "2026-00"])
    def test_a_malformed_month_is_a_400_naming_the_field(self, api_client, judge_user, month):
        _login(api_client, judge_user, "ledger.read")
        response = api_client.get(URL, {"month": month})
        assert response.status_code == 400
        assert response.json()["field"] == "month"

    @pytest.mark.parametrize(("key", "value"), [("page", "0"), ("page", "x"), ("category", "NOPE")])
    def test_other_bad_parameters_are_400(self, api_client, judge_user, key, value):
        _login(api_client, judge_user, "ledger.read")
        response = api_client.get(URL, {"month": "2026-06", key: value})
        assert response.status_code == 400
        assert response.json()["field"] == key

    def test_december_rolls_into_the_next_year(self, api_client, judge_user, cn):
        soul = Soul.objects.create(name="岁末", tenant=cn, current_state=SoulState.ALIVE)
        _record(soul, RecordType.MERIT, 3, dt.datetime(2026, 12, 31, 15, 0, tzinfo=UTC))
        _record(soul, RecordType.MERIT, 4, dt.datetime(2026, 12, 31, 16, 0, tzinfo=UTC))
        _login(api_client, judge_user, "ledger.read")
        assert api_client.get(URL, {"month": "2026-12"}).json()["received"] == 3

    def test_the_second_page_continues_the_first(self, api_client, judge_user, cn):
        soul = Soul.objects.create(name="多", tenant=cn, current_state=SoulState.ALIVE)
        for i in range(23):
            _record(soul, RecordType.MERIT, 1, dt.datetime(2026, 6, 1, i % 24, tzinfo=UTC) + dt.timedelta(days=i))
        _login(api_client, judge_user, "ledger.read")
        first = api_client.get(URL, {"month": "2026-06"}).json()
        second = api_client.get(URL, {"month": "2026-06", "page": "2"}).json()
        assert (len(first["results"]), len(second["results"]), first["count"]) == (20, 3, 23)
        assert not {r["id"] for r in first["results"]} & {r["id"] for r in second["results"]}



@pytest.mark.django_db
class TestWholeMonth:
    """`all=1`:B10 的总账不分页,前端一次请求取整月。超上限明确 400,不截断。"""

    def _many(self, cn, n):
        soul = Soul.objects.create(name="多", tenant=cn, current_state=SoulState.ALIVE)
        for i in range(n):
            _record(soul, RecordType.MERIT, 1, dt.datetime(2026, 6, 1, tzinfo=UTC) + dt.timedelta(hours=i))

    def test_the_whole_month_comes_in_one_response(self, api_client, judge_user, cn):
        self._many(cn, 23)
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06", "all": "1", "page": "2"}).json()
        assert (len(body["results"]), body["count"], body["page"], body["page_size"]) == (23, 23, 1, 23)
        assert len({r["id"] for r in body["results"]}) == 23
        assert body["received"] == sum(r["weight"] for r in body["results"])

    def test_another_tenants_rows_stay_out_of_the_whole_month(self, api_client, judge_user, souls):
        other = Soul.objects.create(name="外", tenant=plan.tenant("EG_DUAT"), current_state=SoulState.ALIVE)
        _record(other, RecordType.MERIT, 50, dt.datetime(2026, 6, 2, tzinfo=UTC))
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06", "all": "true"}).json()
        assert body["count"] == 3
        assert "外" not in {r["soul_name"] for r in body["results"]}

    def test_without_ledger_read_the_whole_month_is_refused(self, api_client, django_user_model, cn, souls):
        clerk = django_user_model.objects.create(username="clerk-wm", role="LEDGERLESS_WM", tenant=cn)
        _login(api_client, clerk)
        assert api_client.get(URL, {"month": "2026-06", "all": "1"}).status_code == 403

    def test_over_the_limit_is_a_400_not_a_truncated_month(self, api_client, judge_user, cn, monkeypatch):
        from apps.ledger import journal

        monkeypatch.setattr(journal, "WHOLE_MONTH_MAX", 5)
        self._many(cn, 6)
        _login(api_client, judge_user, "ledger.read")
        resp = api_client.get(URL, {"month": "2026-06", "all": "1"})
        assert resp.status_code == 400
        assert (resp.json()["code"], resp.json()["field"]) == ("month_too_large", "all")
        assert "results" not in resp.json()
        # 正好在上限上仍给全量。
        monkeypatch.setattr(journal, "WHOLE_MONTH_MAX", 6)
        assert len(api_client.get(URL, {"month": "2026-06", "all": "1"}).json()["results"]) == 6


@pytest.mark.django_db
class TestSearch:
    """「灵魂姓名或 ID」收窄的是整张账,不只是流水:四柱、类目与行数同一组筛选。"""

    def test_a_name_search_narrows_every_pillar_and_the_books_still_balance(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06", "search": "乙"}).json()
        # 乙: nothing before June; June +5 / −25. 甲's May opening (18) must not survive.
        assert (body["opening"], body["received"], body["disbursed"], body["closing"]) == (0, 5, 25, -20)
        assert body["opening"] + body["received"] - body["disbursed"] == body["closing"]
        assert (body["record_count"], body["soul_count"]) == (2, 1)
        assert {r["soul_name"] for r in body["results"]} == {"乙"}
        assert body["categories"] == [
            {"category": "CHARITY", "merit": 5, "demerit": 0},
            {"category": "DECEPTION", "merit": 0, "demerit": 25},
        ]

    def test_an_id_search_matches_that_soul_only(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06", "search": str(souls[0].pk)}).json()
        assert (body["opening"], body["received"], body["disbursed"]) == (18, 40, 0)
        assert {r["soul_id"] for r in body["results"]} == {str(souls[0].pk)}

    def test_a_search_matching_nobody_is_an_empty_balanced_book(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        body = api_client.get(URL, {"month": "2026-06", "search": "丙"}).json()
        assert (body["opening"], body["received"], body["disbursed"], body["closing"], body["count"]) == (0, 0, 0, 0, 0)


EXPORT = "/api/v1/ledger/journal/export/"


def _csv(response):
    import csv
    import io

    return list(csv.reader(io.StringIO(response.content.decode("utf-8-sig"))))


@pytest.mark.django_db
class TestExport:
    def test_the_file_holds_the_same_rows_the_pillars_sum(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        response = api_client.get(EXPORT, {"month": "2026-06"})
        assert response.status_code == 200
        assert response["Content-Type"].startswith("text/csv")
        header, *rows = _csv(response)
        assert header[-2:] == ["Merit", "Demerit"]
        body = api_client.get(URL, {"month": "2026-06"}).json()
        assert sum(int(r[-2] or 0) for r in rows) == body["received"]
        assert sum(int(r[-1] or 0) for r in rows) == body["disbursed"]
        assert len(rows) == body["record_count"]

    def test_filters_apply_to_the_file(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06", "search": "甲"}))
        assert [r[3] for r in rows] == ["甲"]
        _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06", "category": "DECEPTION"}))
        assert [r[-1] for r in rows] == ["25"]

    def test_another_tenants_rows_are_not_in_the_file(self, api_client, judge_user, souls):
        eg = plan.tenant("EG_DUAT")
        other = Soul.objects.create(name="外", tenant=eg, current_state=SoulState.ALIVE)
        _record(other, RecordType.MERIT, 50, dt.datetime(2026, 6, 2, tzinfo=UTC))
        _login(api_client, judge_user, "ledger.read")
        _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06"}))
        assert "外" not in {r[3] for r in rows}
        assert len(rows) == 3

    def test_an_admin_file_crosses_halls_exactly_as_the_screen_does(self, api_client, admin_user, souls):
        # 用户决定:ADMIN 导出跨殿,与屏幕一致。文件与屏幕同取自 `journal_records`,
        # 所以别殿的行既在四柱里,也在文件里;非 ADMIN 的文件里没有(上一条)。
        eg = plan.tenant("EG_DUAT")
        other = Soul.objects.create(name="外", tenant=eg, current_state=SoulState.ALIVE)
        _record(other, RecordType.MERIT, 50, dt.datetime(2026, 6, 2, tzinfo=UTC), category="CHARITY")
        _login(api_client, admin_user, "ledger.read")
        _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06"}))
        assert "外" in {r[3] for r in rows}
        assert len(rows) == 5  # no hall: the month is UTC's, so 甲's row of 1 July in the hall is still June here
        body = api_client.get(URL, {"month": "2026-06"}).json()
        assert len(rows) == body["record_count"]
        assert sum(int(r[-2] or 0) for r in rows) == body["received"]
        _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06", "category": "CHARITY"}))
        assert sorted(r[3] for r in rows) == ["乙", "外", "甲"]

    @pytest.mark.parametrize("hall, zh, en", [
        ("EU_HEAVEN_HELL", "代祷", "Intercession"), ("CN_DIYU", "超度回向", "Dedication of merit"),
    ])
    def test_a_dedication_is_named_as_the_souls_hall_names_it(self, api_client, admin_user, hall, zh, en):
        soul = Soul.objects.create(name="某", tenant=plan.tenant(hall), current_state=SoulState.JUDGING)
        _record(soul, RecordType.MERIT, 5, dt.datetime(2026, 6, 3, tzinfo=UTC), category="DEDICATION")
        _login(api_client, admin_user, "ledger.read")
        for locale, word in (("zh-Hans", zh), ("en", en)):
            _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06"}, HTTP_ACCEPT_LANGUAGE=locale))
            [row] = [r for r in rows if r[3] == "某"]  # the month holds the other tests' souls too
            assert row[5] == word
        [shown] = [r for r in api_client.get(URL, {"month": "2026-06"}).json()["results"] if r["category"] == "DEDICATION"]
        assert (shown["category"], shown["civilization"]) == ("DEDICATION", soul.civilization)

    def test_a_formula_in_a_name_or_description_is_neutralised(self, api_client, judge_user, cn):
        soul = Soul.objects.create(name='=HYPERLINK("http://evil","x")', tenant=cn, current_state=SoulState.ALIVE)
        _record(soul, RecordType.MERIT, 1, dt.datetime(2026, 6, 3, tzinfo=UTC), description="@SUM(A1)")
        _record(soul, RecordType.DEMERIT, 1, dt.datetime(2026, 6, 4, tzinfo=UTC), description="+1", category="GREED")
        _record(soul, RecordType.DEMERIT, 1, dt.datetime(2026, 6, 5, tzinfo=UTC), description="-2", category="GREED")
        _login(api_client, judge_user, "ledger.read")
        _, *rows = _csv(api_client.get(EXPORT, {"month": "2026-06"}))
        cells = [c for r in rows for c in (r[3], r[6])]
        assert all(c[:1] not in "=+-@" for c in cells if c), cells
        assert {"'@SUM(A1)", "'+1", "'-2"} <= set(cells)

    def test_without_ledger_export_the_export_is_refused(self, api_client, django_user_model, cn, souls):
        # A custom role with no grants at all: the codename gate, not a role literal, refuses it.
        # The file is `ledger.export` since 2026-10-29 (user item 3); reading the journal is not enough.
        from apps.perm.cache import invalidate_all_permissions

        clerk = django_user_model.objects.create(username="clerk", role="LEDGERLESS", tenant=cn)
        _login(api_client, clerk)
        assert api_client.get(EXPORT, {"month": "2026-06"}).status_code == 403
        _grant("LEDGERLESS", "ledger.read")
        invalidate_all_permissions()
        assert api_client.get(URL, {"month": "2026-06"}).status_code == 200
        assert api_client.get(EXPORT, {"month": "2026-06"}).status_code == 403
        _grant("LEDGERLESS", "ledger.export")
        invalidate_all_permissions()
        assert api_client.get(EXPORT, {"month": "2026-06"}).status_code == 200

    def test_a_bad_month_is_a_400_not_a_file(self, api_client, judge_user, souls):
        _login(api_client, judge_user, "ledger.read")
        response = api_client.get(EXPORT, {"month": "2026-13"})
        assert response.status_code == 400 and response.json()["field"] == "month"


@pytest.mark.django_db
def test_rows_follow_the_data_scope_and_the_totals_stay_the_halls(api_client, judge_user, souls):
    """rbac-scope 第 10 条(本批只做一半):明细行与导出只给数据范围里的灵魂,不回显范围外的灵魂名;
    四柱、计数仍是本殿全部(数据范围的大改在后续批次)。"""
    from tests.data_scope_support import org, scope

    a, b = souls
    mine = org(a.tenant, "本司")
    Soul.objects.filter(pk=a.pk).update(owner_org=mine)
    Soul.objects.filter(pk=b.pk).update(owner_org=org(a.tenant, "他司"))
    judge_user.organization = mine
    judge_user.save(update_fields=["organization"])
    _login(api_client, judge_user, "ledger.read")
    assert api_client.get(URL, {"month": "2026-06"}).json()["totals_whole_hall"] is False  # 未配范围:不注明
    scope("JUDGE", "ORG")
    body = api_client.get(URL, {"month": "2026-06"}).json()
    assert body["totals_whole_hall"] is True  # 页面据此注明「合计为全殿」(用户 2026-10-29)
    assert {r["soul_name"] for r in body["results"]} == {"甲"}  # 乙不在范围里
    assert body["count"] == 1
    assert (body["record_count"], body["soul_count"]) == (3, 2)  # 合计照旧是本殿
    assert (body["opening"], body["received"], body["disbursed"], body["closing"]) == (18, 45, 25, 38)
    exported = api_client.get(EXPORT, {"month": "2026-06"}).content.decode()
    assert "甲" in exported and "乙" not in exported


@pytest.mark.django_db
def test_the_cited_article_is_the_snapshot_code_on_the_page_and_in_the_csv(api_client, judge_user, souls):
    """The form writes `statute_snapshot`; the old text column stays empty. Both readers used only the old column, so
    every record that cites an article showed none (walk of 2026-12-30)."""
    cited = _record(souls[0], RecordType.DEMERIT, 5, dt.datetime(2026, 6, 3, tzinfo=UTC), description="cited")
    old = _record(souls[0], RecordType.DEMERIT, 5, dt.datetime(2026, 6, 3, tzinfo=UTC), description="old")
    SoulRecord.all_objects.filter(pk=cited.pk).update(statute_snapshot={"code": "CN-12"}, statute_clause="")
    SoulRecord.all_objects.filter(pk=old.pk).update(statute_snapshot=None, statute_clause="旧条文")
    _login(api_client, judge_user, "ledger.read")
    page = str(api_client.get(URL, {"month": "2026-06"}).json())
    file = api_client.get(EXPORT, {"month": "2026-06"}).content.decode()
    for body in (page, file):
        assert "CN-12" in body and "旧条文" in body
