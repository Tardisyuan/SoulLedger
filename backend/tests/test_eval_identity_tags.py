"""评测官员在用户管理里显示并带 `is_eval_identity`;评测灵魂在灵魂接口里没有 —— 列表、导出、统计、
按 id 打开都没有(用户 2026-12-31 改了 2026-09-29 的「列表里显示」)。

真的只有配置行上那个官员是 true;普通官员是 false(断言缺席)。id 一次请求只查一次,不随行数增加。
"""
import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.authentication.models import User
from apps.soul_accounts.models import SoulAccount
from apps.souls.models import Soul, SoulState
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db


@pytest.fixture
def api(cn_tenant):
    return officer_client(User.objects.create_user(username="yama", password="x", role="SYSTEM_ADMIN", tenant=None))


@pytest.fixture
def ids(api):
    body = api.post("/api/v1/assist-admin/eval/identities/").data
    return SoulAccount.objects.get(pk=body["eval_soul_account"]).soul_id, body["eval_officer"]


def _rows(response):
    assert response.status_code == 200, response.data
    return response.data.get("results", response.data)


def test_the_eval_soul_is_in_no_list_export_or_total_and_does_not_open_by_id(api, cn_tenant, cn_admin_user, ids):
    """变异:`without_eval_soul` 原样返回 → 列表、导出、总簿、详情四处各红。"""
    soul_id, _ = ids
    eval_soul = Soul.all_objects.get(pk=soul_id)
    normal = Soul.objects.create(name="普通亡魂", tenant=cn_tenant, current_state=SoulState.JUDGING)
    rows = _rows(api.get("/api/v1/souls/", {"page_size": 100}))
    assert [r["id"] for r in rows] == [str(normal.pk)]
    text = lambda r: (b"".join(r.streaming_content) if r.streaming else r.content).decode("utf-8-sig")  # noqa: E731
    hall = officer_client(cn_admin_user)  # 总簿导出按殿出,没有殿的系统管理员导出是空表
    for url in ("/api/v1/souls/export/", "/api/v1/ledger/stats/export/"):
        body = text(hall.get(url))
        assert "普通亡魂" in body and eval_soul.name not in body, url
    overview = api.get("/api/v1/ledger/stats/overview/").data
    assert overview["total_souls"] == 1, overview
    for path in ("", "karma/", "records/", "path/"):
        assert api.get(f"/api/v1/souls/{soul_id}/{path}").status_code == 404, path
    assert api.patch(f"/api/v1/souls/{soul_id}/", {"name": "改名"}, format="json").status_code == 404
    assert api.get(f"/api/v1/souls/{normal.pk}/").status_code == 200


def test_the_user_list_tags_the_eval_officer_and_only_it(api, cn_tenant, ids, judge_user):
    _, officer_id = ids
    flags = {row["id"]: row["is_eval_identity"] for row in _rows(api.get("/api/v1/users/", {"page_size": 100}))}
    assert flags[officer_id] is True
    assert flags[judge_user.pk] is False
    assert [k for k, v in flags.items() if v] == [officer_id]
    assert api.get(f"/api/v1/users/{officer_id}/").data["is_eval_identity"] is True


def test_without_eval_identities_nothing_is_tagged(api, cn_tenant, judge_user):
    Soul.objects.create(name="普通亡魂", tenant=cn_tenant, current_state=SoulState.JUDGING)
    assert len(_rows(api.get("/api/v1/souls/"))) == 1
    assert not any(r["is_eval_identity"] for r in _rows(api.get("/api/v1/users/")))


def test_the_eval_soul_lookup_does_not_grow_with_the_rows(api, cn_tenant, ids):
    """筛掉评测灵魂:一次请求只查一次配置行,不随行数增加。"""
    for i in range(5):
        Soul.objects.create(name=f"亡魂{i}", tenant=cn_tenant, current_state=SoulState.JUDGING)
    from apps.soul_assist.models import AssistConfig

    table = AssistConfig._meta.db_table
    with CaptureQueriesContext(connection) as queries:
        rows = _rows(api.get("/api/v1/souls/", {"page_size": 100}))
    assert len(rows) == 5
    lookups = [q["sql"] for q in queries.captured_queries if f'FROM "{table}"' in q["sql"]]
    assert len(lookups) == 1, lookups
