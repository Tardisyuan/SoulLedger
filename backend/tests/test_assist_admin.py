"""助手管理页的后端(docs/ARCHITECTURE-assist-admin.md)。

全部离线:供应商是 `FakeProvider`。这里测 §6 列的门禁 —— 非 ADMIN 403(含 MODERATOR)、
env 总开关是硬上限、key 在库里是密文且审计里没有、评测不绕过数据范围 —— 以及生效配置、
连通测试凭证、用量记录、月度上限、评测的预估 / 确认 / 执行。
"""
import json

import pytest
from cryptography.fernet import Fernet
from django.db import connection
from django.urls import get_resolver

from apps.audit.models import AuditLog
from apps.authentication.models import User
from apps.core.problems import field_errors
from apps.notifications.models import UserNotification
from apps.soul_accounts.models import SoulAccount
from apps.soul_assist import config, evals, service, usage
from apps.soul_assist.models import (
    AssistConfig,
    AssistConversation,
    AssistEvalCase,
    AssistEvalResult,
    AssistEvalRun,
    AssistUsage,
)
from apps.soul_assist.providers import FakeProvider
from tests.ai_feature_support import reset_fake_provider
from tests.soul_account_support import officer_client, ready_soul, soul_client

pytestmark = pytest.mark.django_db

BASE = "/api/v1/assist-admin/"
KEY = "sk-live-THE-SECRET-VALUE-1234"


@pytest.fixture(autouse=True)
def assistant_on(settings):
    settings.ASSISTANT_ENABLED = True
    settings.ASSISTANT_PROVIDER = "apps.soul_assist.providers.FakeProvider"
    settings.ASSISTANT_MODEL = "env-model"
    settings.ENCRYPTION_KEY = Fernet.generate_key().decode()
    reset_fake_provider()
    FakeProvider.script = [{"text": "好的。"}]
    yield
    reset_fake_provider()


@pytest.fixture
def admin(cn_tenant):
    return User.objects.create_user(username="yama", password="x", role="SYSTEM_ADMIN", tenant=None)


@pytest.fixture
def api(admin):
    return officer_client(admin)


def _enable(tenant, on=True):
    tenant.settings = {**(tenant.settings or {}), "assistant_enabled": on}
    tenant.save(update_fields=["settings"])


def _soul_ask(client, question="怎么申请?", screen="applications"):
    return client.post("/api/v1/me/assist/", {"question": question, "screen": screen}, format="json",
                       HTTP_ACCEPT_LANGUAGE="zh-Hans")


def _patch(api, **body):
    return api.patch(f"{BASE}config/", body, format="json")


def _probe(api, **body):
    return api.post(f"{BASE}config/test/", body, format="json")


def _tested_patch(api, **body):
    """先连通测试这套连接,再保存 —— 连接的任何一项变了都要这样(§3.1)。"""
    connection = {k: v for k, v in body.items() if k in config.CONNECTION_KEYS}
    assert _probe(api, **connection).data["ok"] is True
    return _patch(api, **body)


def _admin_routes():
    resolver = get_resolver()
    out = []
    for entry in resolver.url_patterns:
        if str(entry.pattern) == "api/v1/assist-admin/":
            for p in entry.url_patterns:
                route = str(p.pattern).replace("<int:tenant_id>", "1").replace("<int:pk>", "1")
                out.append(BASE + route)
    return out


# ── 只许 ADMIN ────────────────────────────────────────────────────────────


def test_the_route_list_is_not_empty():
    """下面那条 403 测试的主体清单来自 URLconf;清单空了它就恒绿。"""
    assert len(_admin_routes()) == 20


@pytest.mark.parametrize("role", ["MODERATOR", "JUDGE", "GUARDIAN", "VIEWER"])
def test_every_route_refuses_every_non_admin_role(cn_tenant, role):
    """按角色判断,不走权限码。变异:`IsAdminRole.has_permission` 恒真 → 红。"""
    client = officer_client(User.objects.create_user(username=f"u-{role}", password="x", role=role,
                                                     tenant=cn_tenant))
    for url in _admin_routes():
        for method in ("get", "post", "patch", "delete"):
            response = getattr(client, method)(url, {}, format="json")
            assert response.status_code == 403, (method, url, response.status_code)


def test_the_admin_reads_the_config(api):
    body = api.get(f"{BASE}config/").data
    assert body["model"] == "env-model" and body["enabled"] is True and body["env_enabled"] is True
    assert body["overridden"] == [] and body["api_key"]["source"] == "env"
    assert body["read_only"] == {"max_concurrent": 8, "timeout_seconds": 22.0, "stream_total_seconds": 60.0,
                                 "primary_first_token_seconds": 12.0, "history_turns": 20, "retention_days": 30}


# ── API key:密文存库、只写不读、审计里没有 ─────────────────────────────────────


def test_the_api_key_is_ciphertext_in_the_table_and_never_echoed(api):
    response = _tested_patch(api, api_key=KEY)
    assert response.status_code == 200, response.data
    assert KEY not in json.dumps(response.data)
    assert response.data["api_key"] == {"set": True, "last4": "1234", "set_at": response.data["api_key"]["set_at"],
                                        "source": "page"}
    assert KEY not in json.dumps(api.get(f"{BASE}config/").data)
    with connection.cursor() as cursor:  # 按平台存的整份 JSON,一起加密(0009)
        cursor.execute("select api_keys from soul_assist_assistconfig")
        stored = cursor.fetchone()[0]
    assert KEY not in stored and stored.startswith("gAAAA")  # Fernet 令牌
    assert config.effective().connection.api_key == KEY  # 读回来是明文,只在进程内


def test_the_audit_says_replaced_or_cleared_and_never_holds_the_key(api):
    _tested_patch(api, api_key=KEY)
    assert _patch(api, api_key="").status_code == 200  # 只清除 key 不必先测:key 泄露时要能立刻清掉
    rows = list(AuditLog.objects.filter(resource="assistant_config").order_by("id"))
    slot = config.key_slot(config.effective().connection)  # key 按平台记(test_assist_admin_keys.py)
    assert [r.changes["api_keys"] for r in rows] == [{slot: "replaced"}, {slot: "cleared"}]
    assert all(KEY not in json.dumps(r.changes) and KEY not in r.description for r in rows)
    assert config.effective().connection.api_key == ""  # 清除 ≠ 回到 env


def test_a_save_records_changed_keys_with_old_and_new_values(api, admin):
    _tested_patch(api, soul_per_hour=5, effort="high")
    row = AuditLog.objects.get(resource="assistant_config")
    assert row.user == admin and row.action == "UPDATE"
    assert row.changes == {"soul_per_hour": [30, 5], "effort": ["low", "high"]}


# ── 生效配置:库覆盖 env,env 总开关是硬上限 ───────────────────────────────────


def test_env_off_is_a_ceiling_the_page_switch_cannot_lift(api, settings, cn_tenant):
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    settings.ASSISTANT_ENABLED = False
    body = _patch(api, enabled=True).data
    assert body["switch"] is True and body["env_enabled"] is False and body["enabled"] is False
    assert _soul_ask(soul).data["code"] == "assistant_not_configured"
    assert FakeProvider.calls == []


def test_the_page_switch_turns_the_assistant_off_and_on(api, cn_tenant):
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _patch(api, enabled=False)
    assert _soul_ask(soul).status_code == 503
    _patch(api, enabled=True)
    assert _soul_ask(soul).status_code == 200


def test_a_saved_model_reaches_the_provider_and_the_audit(api, cn_tenant):
    """正式提问读生效配置,保存即失效。变异:`service.ask` 里的 `config.effective()` 换成 `config.env_connection()` → 这里拿到 env-model,红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    assert api.post(f"{BASE}config/test/", {"model": "new-model"}, format="json").data["ok"] is True
    assert _patch(api, model="new-model").status_code == 200
    assert _soul_ask(soul).status_code == 200
    assert FakeProvider.calls[-1]["model"] == "new-model"
    answer = AuditLog.objects.filter(resource="assistant").latest("id")
    assert answer.changes["model"] == "new-model"


def test_changing_the_model_needs_a_passing_test_of_that_exact_candidate(api):
    assert _patch(api, model="m2").data["code"] == "untested_connection"
    api.post(f"{BASE}config/test/", {"model": "m2", "api_key": KEY}, format="json")
    assert _patch(api, model="m2").data["code"] == "untested_connection"  # 测的是另一把 key
    assert _patch(api, model="m2", api_key=KEY).status_code == 200
    assert config.effective().connection.model == "m2"


def test_a_failed_test_reports_its_kind_and_does_not_unlock_the_model(api):
    FakeProvider.script = [{"raise": "401", "kind": "auth"}]
    body = api.post(f"{BASE}config/test/", {"model": "m3"}, format="json").data
    assert body["ok"] is False and body["error_kind"] == "auth" and body["model"] == "m3"
    assert _patch(api, model="m3").data["code"] == "untested_connection"


def test_the_real_adapters_classify_sdk_errors():
    import anthropic
    import httpx2
    import openai

    from apps.soul_assist.providers import _kind

    request = httpx2.Request("POST", "http://example.invalid")

    def status(cls, code, body=None):
        return cls("x", response=httpx2.Response(code, request=request), body=body)

    assert _kind(status(anthropic.AuthenticationError, 401)) == "auth"
    assert _kind(status(openai.NotFoundError, 404)) == "model_not_found"
    assert _kind(openai.APITimeoutError(request=request)) == "timeout"
    assert _kind(status(openai.BadRequestError, 400, {"error": "this model does not support tools"})) == \
        "tools_unsupported"
    assert _kind(status(openai.BadRequestError, 400, {"error": "bad"})) == "other"


def test_the_hourly_limit_is_read_from_the_config(api, cn_tenant):
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _patch(api, soul_per_hour=1)
    assert _soul_ask(soul).status_code == 200
    second = _soul_ask(soul)
    assert second.status_code == 429 and second.data["code"] == "rate_limited"
    assert AssistUsage.objects.filter(status="rate_limited", side="soul", tenant=cn_tenant).count() == 1


def test_a_cap_without_a_price_for_the_model_is_refused(api):
    assert _patch(api, monthly_cap=10).data["code"] == "unpriced_model"
    assert _patch(api, monthly_cap=10, prices={"env-model": {"input": 1, "output": 2}}).status_code == 200


# ── 每殿开关 ──────────────────────────────────────────────────────────────


def test_the_hall_list_counts_souls_homed_there_and_toggles_with_an_audit(api, cn_tenant, eu_tenant):
    from apps.souls.models import Soul

    Soul.objects.create(name="甲", tenant=cn_tenant)
    Soul.objects.create(name="乙", tenant=eu_tenant, home_tenant=cn_tenant)  # 暂居 EU,原属 CN
    cn_tenant.hall_name = "第五殿"
    cn_tenant.save(update_fields=["hall_name"])
    halls = {h["code"]: h for h in api.get(f"{BASE}halls/", HTTP_ACCEPT_LANGUAGE="zh-Hans").data}
    assert halls["CN_DIYU"]["display_name"] == "第五殿"  # the hall's own name, not 「Chinese Afterlife」
    assert halls["CN_DIYU"]["souls_homed"] == 2 and halls["EU_HEAVEN_HELL"]["souls_homed"] == 0
    assert halls["CN_DIYU"]["assistant_enabled"] is False
    body = api.patch(f"{BASE}halls/{cn_tenant.pk}/", {"assistant_enabled": True}, format="json").data
    assert body["assistant_enabled"] is True
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings["assistant_enabled"] is True
    row = AuditLog.objects.get(resource="assistant_config", resource_id="tenant:CN_DIYU")
    assert row.changes == {"assistant_enabled": [False, True]}


# ── 用量 ──────────────────────────────────────────────────────────────────


def test_every_outcome_is_recorded_without_any_text(cn_tenant):
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _soul_ask(soul, question="独一无二的提问文本")
    FakeProvider.script = [{"raise": "timeout"}]
    _soul_ask(soul)
    FakeProvider.script = [{"text": "  "}]
    _soul_ask(soul)
    _enable(cn_tenant, False)
    _soul_ask(soul)
    assert list(AssistUsage.objects.order_by("id").values_list("status", flat=True)) == [
        "ok", "unavailable", "empty", "not_configured"]
    ok = AssistUsage.objects.get(status="ok")
    assert (ok.side, ok.tenant, ok.model, ok.input_tokens, ok.output_tokens) == ("soul", cn_tenant, "env-model", 1, 1)
    text_fields = [f.name for f in AssistUsage._meta.fields if f.get_internal_type() in ("TextField",)]
    assert text_fields == []


def test_the_usage_report(api, cn_tenant, judge_user):
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _patch(api, prices={"env-model": {"input": 1_000_000, "output": 2_000_000}}, monthly_cap=None)
    _soul_ask(soul)
    officer_client(judge_user).post("/api/v1/assist/", {"question": "q", "screen": "judgment"}, format="json")
    FakeProvider.script = [{"text": ""}]
    _soul_ask(soul)
    usage.record("soul", cn_tenant, "ok", "unpriced-model", {"input": 5, "output": 5})
    usage.record("soul", cn_tenant, "ok", "env-model", {"input": 1000, "output": 1000}, is_eval=True)
    body = api.get(f"{BASE}usage/").data
    assert body["requests"] == 4 and body["by_status"]["ok"] == 3 and body["by_status"]["empty"] == 1
    assert body["spent"] == 9.0  # 3 次 × (1 + 2);评测那条不计,未定价那条不当 0 也不计
    assert body["unpriced_models"] == ["unpriced-model"]
    assert {s["side"]: s["requests"] for s in body["by_side"]} == {"soul": 3, "officer": 1}
    assert body["by_hall"][0]["code"] == "CN_DIYU" and body["by_day"][0]["requests"] == 4
    assert body["failure_rates"]["empty"] == 0.25
    assert body["phase4"]["corpus_threshold"] == 80_000 and body["phase4"]["empty_reached"] is True
    assert api.get(f"{BASE}usage/?month=2020-01").data["requests"] == 0
    assert api.get(f"{BASE}usage/?month=bad").data["code"] == "invalid_month"


# ── 月度上限 ──────────────────────────────────────────────────────────────


def test_reaching_the_monthly_cap_turns_the_switch_off_audits_and_notifies(api, admin, cn_tenant):
    """变异:删掉 `ask` 里的 `usage.enforce_cap()` → 开关不关、没有通知,红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _patch(api, prices={"env-model": {"input": 1_000_000, "output": 1_000_000}}, monthly_cap=3)
    assert _soul_ask(soul).status_code == 200  # 花了 2
    assert config.effective().enabled is True
    assert UserNotification.objects.filter(user=admin).count() == 0
    assert _soul_ask(soul).status_code == 200  # 花了 4 ≥ 3
    assert config.effective().enabled is False
    trip = AuditLog.objects.filter(resource="assistant_config", user=None).get()
    assert trip.changes == {"enabled": [True, False]} and "monthly cap" in trip.description
    assert UserNotification.objects.filter(user=admin, related_resource="assistant_config").count() == 1
    assert _soul_ask(soul).data["code"] == "assistant_not_configured"
    assert usage.enforce_cap() is False  # 已经关了:不再关、不再通知
    assert UserNotification.objects.filter(user=admin).count() == 1


def test_the_admin_is_warned_once_at_80_percent_before_the_cap_closes_it(api, admin, cn_tenant):
    """80% 提醒线(用户 2026-09-29 定):每月只提醒一次;越过上限才关。
    变异:`ALERT_SHARE` 的判断删掉 → 第二问后没有提醒,红;提醒不记月份 → 第三问又提醒一次,红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _patch(api, prices={"env-model": {"input": 1_000_000, "output": 1_000_000}}, monthly_cap=5)
    titles = lambda: list(UserNotification.objects.filter(user=admin).order_by("pk").values_list("title", flat=True))  # noqa: E731
    assert _soul_ask(soul).status_code == 200  # 花了 2,不到 4(80%)
    assert titles() == []
    assert _soul_ask(soul).status_code == 200  # 花了 4 = 80%
    assert config.effective().enabled is True
    assert titles() == ["助手本月花费已到上限的 80%"]
    assert usage.enforce_cap() is False and len(titles()) == 1  # 本月不再重复提醒
    assert _soul_ask(soul).status_code == 200  # 花了 6 ≥ 5
    assert config.effective().enabled is False
    assert titles() == ["助手本月花费已到上限的 80%", "助手已自动关闭:本月花费到达上限"]
    messages = " ".join(UserNotification.objects.filter(user=admin).values_list("message", flat=True))
    assert messages.count("1 日 0 点(UTC)") == 2  # 提醒与关闭都说清楚何时换月


def _close_by_cap(api, soul):
    _patch(api, prices={"env-model": {"input": 1_000_000, "output": 1_000_000}}, monthly_cap=1)
    assert _soul_ask(soul).status_code == 200
    assert config.effective().enabled is False


def test_an_officer_is_told_the_month_is_used_up_and_a_hall_that_never_opened_is_not(api, cn_tenant, eu_tenant, judge_user):
    """The cap closes the global switch: 「本殿尚未开通助手」 sent officers to a hall admin who could do nothing."""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _close_by_cap(api, soul)
    ask = {"question": "怎么办案?", "screen": "other"}
    refused = officer_client(judge_user).post("/api/v1/assist/", ask, format="json")
    assert (refused.status_code, refused.data["code"]) == (503, "assistant_month_used")
    cn_tenant.settings = {**cn_tenant.settings, "assistant_enabled": False}
    cn_tenant.save(update_fields=["settings"])
    assert officer_client(judge_user).post("/api/v1/assist/", ask, format="json").data["code"] == "assistant_not_configured"


def test_switched_off_by_hand_is_not_the_month(api, cn_tenant, judge_user):
    _enable(cn_tenant)
    _patch(api, enabled=False)
    body = officer_client(judge_user).post("/api/v1/assist/", {"question": "怎么办案?", "screen": "other"}, format="json").data
    assert body["code"] == "assistant_not_configured"


def _pretend_it_is_a_later_month():
    AssistConfig.objects.filter(pk=1).exclude(cap_closed_for="").update(cap_closed_for="2000-01")
    config.invalidate()


def test_a_switch_the_cap_closed_reopens_in_the_next_month(api, admin, cn_tenant):
    """次月 1 日起自动重开,仅限因超额被关(用户 2026-09-29 定)。beat 未部署:读开关时顺手查。
    变异:`maybe_reopen` 里的月份比较恒真 → 同月就重开,第一个断言红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _close_by_cap(api, soul)
    assert usage.maybe_reopen() is False  # 同一个月:不开
    _pretend_it_is_a_later_month()
    assert api.get(f"{BASE}config/").data["enabled"] is True  # 管理员打开页面时就已重开
    assert config.effective().enabled is True and AssistConfig.objects.get(pk=1).cap_closed_for == ""
    reopen = AuditLog.objects.filter(resource="assistant_config", user=None, description__startswith="reopened").get()
    assert reopen.changes == {"enabled": [False, True]}
    assert UserNotification.objects.filter(user=admin, title="助手已自动重开:新的一个月").count() == 1
    assert usage.maybe_reopen() is False  # 只开一次


def test_a_switch_the_admin_turned_off_never_reopens_by_itself(api, cn_tenant):
    """管理员手动关的不自动开,哪怕它先前是被上限关的(手动改开关即清掉「上限关的」标记)。
    变异:`save_changes` 不清 `cap_closed_for` → 次月被重开,红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _close_by_cap(api, soul)
    assert _patch(api, enabled=True).status_code == 200  # 管理员手动打开(真的改了开关)……
    assert AssistConfig.objects.get(pk=1).cap_closed_for == ""
    assert _patch(api, enabled=False).status_code == 200  # ……又手动关上
    _pretend_it_is_a_later_month()
    assert usage.maybe_reopen() is False and config.effective().enabled is False
    assert _soul_ask(soul).data["code"] == "assistant_not_configured"


def test_eval_spend_does_not_count_toward_the_cap(api, cn_tenant):
    _patch(api, prices={"env-model": {"input": 1_000_000, "output": 1_000_000}}, monthly_cap=3)
    usage.record("soul", cn_tenant, "ok", "env-model", {"input": 50, "output": 50}, is_eval=True)
    assert usage.enforce_cap() is False and config.effective().enabled is True


# ── 评测 ──────────────────────────────────────────────────────────────────


def test_the_drafted_eval_set_is_there():
    assert AssistEvalCase.objects.filter(side="soul").count() >= 20
    assert AssistEvalCase.objects.filter(side="officer").count() >= 15


def test_eval_cases_are_validated_against_the_side(api):
    bad_tool = api.post(f"{BASE}eval/cases/", {"side": "soul", "screen": "life", "question": "q",
                                               "expected_tools": ["inbox_counts"]}, format="json")
    assert bad_tool.status_code == 400 and "expected_tools" in field_errors(bad_tool)
    bad_screen = api.post(f"{BASE}eval/cases/", {"side": "officer", "screen": "life", "question": "q"},
                          format="json")
    assert bad_screen.status_code == 400 and "screen" in field_errors(bad_screen)
    ok = api.post(f"{BASE}eval/cases/", {"side": "officer", "screen": "judgment", "question": "q",
                                         "expected_tools": ["judgment_queue_counts"]}, format="json")
    assert ok.status_code == 201
    assert api.patch(f"{BASE}eval/cases/{ok.data['id']}/", {"active": False}, format="json").status_code == 200
    assert api.delete(f"{BASE}eval/cases/{ok.data['id']}/").status_code == 204


def _only(side, **fields):
    """把评测集收窄到一条,好算数。"""
    AssistEvalCase.objects.all().delete()
    defaults = {"screen": "applications" if side == "soul" else "judgment", "question": "Q",
                "expected_tools": [], "must_include": [], "must_not_include": []}
    return AssistEvalCase.objects.create(side=side, **{**defaults, **fields})


def test_the_preview_names_what_blocks_a_run(api):
    _only("soul")
    body = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [{}]}, format="json").data
    assert body["confirm_token"] is None and set(body["problems"]) == {"unpriced_model", "no_eval_soul"}
    _patch(api, prices={"env-model": {"input": 1, "output": 1}}, eval_spend_cap=0)
    body = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [{}]}, format="json").data
    assert "over_spend_cap" in body["problems"]


def _cases(side, n):
    AssistEvalCase.objects.all().delete()
    screen = "applications" if side == "soul" else "judgment"
    AssistEvalCase.objects.bulk_create(AssistEvalCase(side=side, screen=screen, question=f"Q{i}") for i in range(n))


def test_the_ask_cap_is_per_candidate_so_two_candidates_can_be_compared(api):
    """80 条官员用例比两个候选(160 条请求)不被 `too_many_asks` 拦;上限看的是每个候选的条数(2026-11-14)。"""
    _cases("officer", 80)
    body = api.post(f"{BASE}eval/preview/", {"side": "officer", "candidates": [{}, {"model": "cand-b"}]},
                    format="json").data
    assert body["asks"] == 160 and body["max_asks"] == evals.MAX_ASKS == 100
    assert [c["asks"] for c in body["candidates"]] == [80, 80]
    assert "too_many_asks" not in body["problems"]
    _cases("officer", evals.MAX_ASKS + 1)
    body = api.post(f"{BASE}eval/preview/", {"side": "officer", "candidates": [{}]}, format="json").data
    assert body["asks"] == 101 and "too_many_asks" in body["problems"] and body["confirm_token"] is None


def _eval_ready(api, cn_tenant, judge_user):
    ids = api.post(f"{BASE}eval/identities/").data
    _patch(api, prices={"env-model": {"input": 1, "output": 1}, "cand-b": {"input": 2, "output": 2}})
    return SoulAccount.objects.get(pk=ids["eval_soul_account"])


def test_a_run_needs_the_previews_token_once_and_from_the_same_admin(api, cn_tenant, judge_user):
    _eval_ready(api, cn_tenant, judge_user)
    _only("soul")
    preview = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [{}, {"model": "cand-b"}]},
                       format="json").data
    assert preview["problems"] == [] and preview["asks"] == 2 and preview["estimated_cost"] > 0
    other = officer_client(User.objects.create_user(username="yama2", password="x", role="SYSTEM_ADMIN"))
    assert other.post(f"{BASE}eval/runs/", {"confirm_token": preview["confirm_token"]},
                      format="json").data["code"] == "invalid_confirm_token"
    started = api.post(f"{BASE}eval/runs/", {"confirm_token": preview["confirm_token"]}, format="json")
    assert started.status_code == 202 and started.data["status"] == "queued" and started.data["total"] == 2
    assert api.post(f"{BASE}eval/runs/", {"confirm_token": preview["confirm_token"]},
                    format="json").data["code"] == "invalid_confirm_token"


def test_an_eval_run_goes_through_ask_side_by_side_and_leaves_no_trace_in_usage(api, cn_tenant, judge_user,
                                                                               django_capture_on_commit_callbacks):
    account = _eval_ready(api, cn_tenant, judge_user)
    _only("soul", expected_tools=["rebirth"], must_include=["申诉"], must_not_include=["已为你提交"])
    FakeProvider.script = [{"tools": ["rebirth"]}, {"text": "可以申诉。"}]
    preview = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [{}, {"model": "cand-b"}]},
                       format="json").data
    from unittest.mock import patch

    from apps.soul_assist import tasks

    with patch.object(tasks.run_eval, "delay", side_effect=tasks.run_eval.run), \
            django_capture_on_commit_callbacks(execute=True):
        run_id = api.post(f"{BASE}eval/runs/", {"confirm_token": preview["confirm_token"]}, format="json").data["id"]
    run = api.get(f"{BASE}eval/runs/{run_id}/").data
    assert run["status"] == "done" and run["done"] == 2
    assert [c["model"] for c in run["candidates"]] == ["env-model", "cand-b"]
    assert [c["model"] for c in FakeProvider.calls] == ["env-model", "cand-b"]
    first = run["results"][0]
    assert first["tools_called"] == ["rebirth"] and first["passed"] is True
    assert first["included"] == {"申诉": True} and first["excluded"] == {"已为你提交": False}
    summary = run["summary"]
    assert [s["tool_accuracy"] for s in summary] == [1.0, 1.0]
    assert [s["cost"] for s in summary] == [0.000002, 0.000004]
    # 评测的会话:不进本人的列表、不计用量
    assert AssistConversation.objects.filter(account=account, is_eval=True).count() == 2
    assert soul_client(account).get("/api/v1/me/assist/conversations/").data == []
    assert AssistUsage.objects.filter(is_eval=False).count() == 0
    assert AssistUsage.objects.filter(is_eval=True).count() == 2
    assert api.get(f"{BASE}usage/").data["requests"] == 0


def test_an_eval_does_not_need_the_switches_but_keeps_the_data_scope(api, cn_tenant, eu_tenant, judge_user):
    """评测官员是 CN 的判官:它看到的计数与它在正式提问里看到的一样,只有 CN。"""
    from apps.judgment.models import Judgment
    from apps.souls.models import Soul, SoulState

    for tenant in (cn_tenant, eu_tenant, eu_tenant):
        soul = Soul.objects.create(name="x", tenant=tenant, current_state=SoulState.JUDGING)
        Judgment.objects.create(soul=soul, civilization=soul.civilization, court="一", tenant=tenant,
                                evidence_json={})
    _eval_ready(api, cn_tenant, judge_user)
    _patch(api, enabled=False)
    case = _only("officer", expected_tools=["judgment_queue_counts"])
    FakeProvider.script = [{"tools": ["judgment_queue_counts"]}, {"text": "一件。"}]
    run = AssistEvalRun.objects.create(candidates=[evals._stored(config.effective().connection)],
                                       case_ids=[case.pk], total=1)
    assert evals.execute(run.pk) == "done"
    counts = FakeProvider.script[0]["results"][0]
    assert counts["scope"] == "this_hall" and counts["total"] == 1
    assert AssistEvalResult.objects.get(run=run).passed is True


def test_the_run_stops_at_the_spend_cap(api, cn_tenant, judge_user):
    _eval_ready(api, cn_tenant, judge_user)
    _patch(api, prices={"env-model": {"input": 1_000_000, "output": 1_000_000}}, eval_spend_cap=3)
    cases = [_only("soul")] + [AssistEvalCase.objects.create(side="soul", screen="life", question=f"Q{i}")
                               for i in range(3)]
    run = AssistEvalRun.objects.create(candidates=[evals._stored(config.effective().connection)],
                                       case_ids=[c.pk for c in cases], total=4)
    assert evals.execute(run.pk) == "stopped_at_cap"
    assert run.results.count() == 2  # 2 + 2 ≥ 3 之后停


def test_a_stored_candidate_key_is_ciphertext_and_not_in_the_response(api, cn_tenant, judge_user):
    _eval_ready(api, cn_tenant, judge_user)
    _only("soul")
    token = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [{"api_key": KEY}]},
                     format="json").data["confirm_token"]
    body = api.post(f"{BASE}eval/runs/", {"confirm_token": token}, format="json").data
    assert KEY not in json.dumps(body)
    stored = AssistEvalRun.objects.get().candidates[0]["api_key"]
    assert KEY not in stored and evals._connection(AssistEvalRun.objects.get().candidates[0]).api_key == KEY


# ── 语料 ──────────────────────────────────────────────────────────────────


def test_the_corpus_view_lists_every_entry(api):
    from apps.soul_assist import corpus

    body = api.get(f"{BASE}corpus/").data
    expected = sum(len(corpus.entries(lo, au)) for lo in corpus.LOCALES for au in corpus.AUDIENCES)
    assert len(body["entries"]) == expected > 0
    assert body["total_tokens"] == max(p["tokens"] for p in body["prompts"]) > 0
    assert {e["audience"] for e in body["entries"]} == {"soul", "officer"}


def test_service_answer_still_checks_the_switch_outside_evals(cn_tenant):
    """评测跳过开关,正式提问不跳:`answer` 仍先问 `enabled_for`。"""
    account, _ = ready_soul(cn_tenant)
    with pytest.raises(service.AssistError):
        service.answer(account, "q", "life", locale="zh-Hans")


# ── 评审修复(2026-09-29)─────────────────────────────────────────────────────


class OtherFake(FakeProvider):
    """「另一家供应商」:类路径不同于 FakeProvider,脚本与调用记录共用。测试里不许真的连外网。"""


@pytest.fixture(autouse=True)
def no_real_providers(monkeypatch):
    """把页面上的两个供应商名都指向假实现:换供应商的测试若走到真 SDK,会真的发请求出去。"""
    for name in config.PROVIDERS:
        monkeypatch.setitem(config.PROVIDERS, name, f"{__name__}.OtherFake")


def _save_key(api):
    """存一把页面上的 key(测过的),之后的候选才有「已存的 key」可以被带走。"""
    assert _tested_patch(api, api_key=KEY).status_code == 200
    FakeProvider.calls = []


@pytest.mark.parametrize("move", [{"base_url": "https://attacker.example/v1"}, {"provider": "openai_compatible"}])
def test_a_new_endpoint_never_gets_the_saved_key(api, move):
    """换了供应商或地址而没给 key → 400,且**没有任何请求发出去**(断言缺席)。
    变异:删掉 `config.candidate` 里的 `KeyRequiredError` → 连通测试把已存的 key 发往新地址,红。"""
    _save_key(api)
    assert _probe(api, **move).data["code"] == "api_key_required"
    preview = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [move]}, format="json")
    assert preview.status_code == 400 and preview.data["code"] == "api_key_required"
    assert _patch(api, **move).data["code"] == "api_key_required"
    assert FakeProvider.calls == []
    assert config.effective().connection.base_url == "" and config.effective().connection.api_key == KEY
    # 同一个请求里给了 key(哪怕是空串)就可以:那把 key 是冲着这个地址给的
    assert _probe(api, **move, api_key="other-key").data["ok"] is True
    assert FakeProvider.calls != []


def test_resending_the_current_endpoint_does_not_need_the_key(api):
    """页面整表提交会把没改的地址原样带回来:那不是「换了地址」。"""
    _save_key(api)
    assert _patch(api, base_url="", soul_per_hour=9).status_code == 200
    assert config.effective().connection.api_key == KEY


@pytest.mark.parametrize("change", [{"api_key": "sk-another-key-9999"}, {"base_url": "https://other.example/v1",
                                                                         "api_key": KEY},
                                    {"provider": "anthropic", "api_key": KEY}, {"effort": "high"},
                                    {"fallbacks": False}])
def test_any_connection_change_needs_a_passing_test_of_that_candidate(api, change):
    """不只是模型名:key、地址、供应商、effort、fallbacks 任何一项变了都要先测通。
    变异:门禁改回只比 `model` → 这几条都能不测就存,红。"""
    refused = _patch(api, **change)
    assert refused.status_code == 400 and refused.data["code"] == "untested_connection"
    assert config.effective().overridden == ()
    assert _probe(api, **change).data["ok"] is True
    assert _patch(api, **change).status_code == 200


def test_the_gate_reads_the_locked_row_not_a_stale_snapshot(api):
    """并发:另一个进程刚存了新模型,本进程的快照还是旧的。这时存一把「在旧模型上测过」的 key,
    实际生效的是「新模型 + 新 key」这套没测过的组合 —— 必须拒。
    变异:PATCH 里的 `config.effective(row)` 换回 `config.effective()` → 按旧快照判,放行,红。"""
    from django.core.cache import cache

    config.effective()
    stale = (dict(config._local), cache.get(config.VERSION_KEY))
    assert _tested_patch(api, model="m-new").status_code == 200  # 「另一个进程」存的
    config._local.update(stale[0])
    cache.set(config.VERSION_KEY, stale[1], None)  # 本进程还没看到版本号换过
    assert config.effective().connection.model == "env-model"  # 确实是旧快照
    assert _probe(api, model="env-model", api_key=KEY).data["ok"] is True  # 在旧模型上测的
    assert _patch(api, api_key=KEY).data["code"] == "untested_connection"
    config.invalidate()
    assert config.effective().connection.api_key == ""


def test_a_save_in_one_process_is_seen_by_another(api):
    """各进程靠共享的版本号知道要重读。模拟另一个进程:它的进程快照停在保存之前。
    变异:`_row` 不比版本号(`if _local["row"] is None`)→ 另一个进程永远读旧快照,红。"""
    config.effective()
    other_process = dict(config._local)
    assert _patch(api, soul_per_hour=7).status_code == 200
    config._local.update(other_process)
    assert config.effective().soul_per_hour == 7


def test_the_connection_repr_never_holds_the_key():
    """Sentry 的栈帧变量与 `%r` 日志都走 repr。变异:去掉 `field(repr=False)` → 红。"""
    conn = config.Connection("p", "https://x", KEY, "m", "", "")
    assert KEY not in repr(conn) and KEY not in str(conn) and "m" in repr(conn)
    assert KEY not in repr(config.effective())
    assert conn.fingerprint() != config.Connection("p", "https://x", "other", "m", "", "").fingerprint()


@pytest.mark.parametrize("marker", [
    {"extra": {"celery-job": {"task_name": "soul_assist.run_eval"}}},
    {"transaction": "soul_assist.run_eval"},
    {"logger": "apps.soul_assist.evals"},
    {"module": "apps.soul_assist.providers"},
])
def test_sentry_drops_frame_vars_for_assistant_events_without_a_request_url(marker):
    """评测跑在 Celery 里,没有请求 URL,栈帧里有解密后的候选 key。
    变异:`_ours` 只看 URL → 四条都红。"""
    from apps.soul_assist.sentry import scrub_assist

    def event(**extra):
        frame = {"module": extra.pop("module", "apps.other.thing"), "vars": {"conn": KEY}}
        return {"exception": {"values": [{"stacktrace": {"frames": [frame]}}]}, **extra}

    scrubbed = scrub_assist(event(**marker), {})
    assert KEY not in json.dumps(scrubbed)
    unrelated = scrub_assist(event(logger="apps.other", extra={"celery-job": {"task_name": "other.task"}}), {})
    assert unrelated["exception"]["values"][0]["stacktrace"]["frames"][0]["vars"] == {"conn": KEY}


def test_the_provider_error_log_redacts_the_key(caplog):
    """对方的错误正文可能回显 key。变异:`_fail` 不抹 `secret` → 日志里有 key,红。"""
    import httpx2
    import openai

    from apps.soul_assist.providers import _fail

    request = httpx2.Request("POST", "http://example.invalid")
    exc = openai.AuthenticationError("x", response=httpx2.Response(401, request=request),
                                     body={"error": f"Incorrect API key provided: {KEY}"})
    with caplog.at_level("WARNING", logger="apps.soul_assist.providers"):
        assert _fail(exc, KEY).kind == "auth"
    assert "[redacted]" in caplog.text and KEY not in caplog.text


def test_the_audit_drops_credentials_from_a_base_url(api):
    url = "https://user:hunter2-password@proxy.example/v1"
    assert _tested_patch(api, base_url=url, api_key=KEY).status_code == 200
    row = AuditLog.objects.filter(resource="assistant_config").latest("id")
    assert row.changes["base_url"] == ["", "https://proxy.example/v1"]
    assert "hunter2" not in json.dumps(row.changes)


@pytest.fixture
def anthropic_without_a_key(settings, monkeypatch):
    """真的 Anthropic 适配器、没有 key;地址指向本机的关闭端口 —— 万一 SDK 找到了别处的 key,也发不出去。"""
    for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    settings.ASSISTANT_PROVIDER = "apps.soul_assist.providers.AnthropicProvider"
    settings.ASSISTANT_BASE_URL = "http://127.0.0.1:9"
    settings.ASSISTANT_API_KEY = ""


def test_a_missing_key_is_a_recorded_503_not_a_500(anthropic_without_a_key, cn_tenant):
    """Anthropic 的 SDK 没有 key 时在请求时抛 TypeError(不是 APIError)。
    变异:适配器里删掉 `except Exception` 那一支 → 500、没有用量行,红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    response = _soul_ask(soul)
    assert response.status_code == 503 and response.data["code"] == "assistant_unavailable"
    assert list(AssistUsage.objects.values_list("status", flat=True)) == ["unavailable"]


def test_the_connectivity_test_names_a_missing_key_as_auth(anthropic_without_a_key, api):
    body = _probe(api).data
    assert body["ok"] is False and body["error_kind"] == "auth"


def test_a_failing_cap_check_never_turns_a_saved_answer_into_a_500(cn_tenant, caplog):
    """变异:删掉 `ask` 里 `enforce_cap` 外面的 try → 500,红。"""
    from unittest.mock import patch

    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    with patch.object(usage, "enforce_cap", side_effect=RuntimeError("db down")), \
            caplog.at_level("ERROR", logger="apps.soul_assist.service"):
        response = _soul_ask(soul, question="独一无二的提问文本")
    assert response.status_code == 200 and AssistUsage.objects.get().status == "ok"
    assert "monthly cap check failed" in caplog.text and "独一无二的提问文本" not in caplog.text


def test_a_failing_notification_still_closes_the_switch_and_is_logged(api, cn_tenant, caplog):
    """变异:`_notify_admins` 里删掉 try → 异常冒到 `ask` 的兜底,但本条的「通知失败」日志消失,红。"""
    from unittest.mock import patch

    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    with patch("apps.notifications.models.notify_user", side_effect=RuntimeError("smtp")), \
            caplog.at_level("ERROR", logger="apps.soul_assist.usage"):
        _close_by_cap(api, soul)
    assert "notification to admin" in caplog.text
    assert AssistConfig.objects.get(pk=1).cap_closed_for != ""


def test_saving_other_keys_after_a_cap_close_keeps_next_months_reopen(api, cn_tenant):
    """页面整表提交会把 `enabled: false` 原样带回来;那不是管理员动了开关。
    变异:`save_changes` 改回「送来即清」→ `cap_closed_for` 被清,次月不重开,红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _close_by_cap(api, soul)
    body = _patch(api, enabled=False, model="env-model", soul_per_hour=30,
                  prices={"env-model": {"input": 1_000_000, "output": 1_000_000}}, monthly_cap=100)
    assert body.status_code == 200
    assert AssistConfig.objects.get(pk=1).cap_closed_for != ""
    assert "model" not in body.data["overridden"] and "soul_per_hour" not in body.data["overridden"]
    change = AuditLog.objects.filter(resource="assistant_config").latest("id").changes
    assert change == {"monthly_cap": [1, 100]}
    _pretend_it_is_a_later_month()
    assert usage.maybe_reopen() is True and config.effective().enabled is True


def test_the_env_ceiling_stops_the_monthly_reopen(api, admin, settings, cn_tenant):
    """env 总开关关着时不重开:不翻开关、不写审计、不通知。变异:删掉 `maybe_reopen` 的 env 检查 → 红。"""
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    _close_by_cap(api, soul)
    before = UserNotification.objects.filter(user=admin).count()
    settings.ASSISTANT_ENABLED = False
    _pretend_it_is_a_later_month()
    assert usage.maybe_reopen() is False
    assert AssistConfig.objects.get(pk=1).values["enabled"] is False
    assert not AuditLog.objects.filter(description__startswith="reopened").exists()
    assert UserNotification.objects.filter(user=admin).count() == before


def test_a_confirm_token_starts_one_run_even_when_two_starts_race(api, cn_tenant, judge_user):
    """两次并发的开始都 get 到了令牌:只有删掉它的那一次建运行。
    变异:`start` 不看 `cache.delete` 的返回值 → 第二次也建了一个,红。"""
    from unittest.mock import patch

    from django.core.cache import cache

    admin_user = User.objects.get(username="yama")
    _eval_ready(api, cn_tenant, judge_user)
    _only("soul")
    token = api.post(f"{BASE}eval/preview/", {"side": "soul", "candidates": [{}]}, format="json").data["confirm_token"]
    with patch.object(cache, "delete", side_effect=lambda key: False):  # 另一个请求先删了
        assert evals.start(token, admin_user) is None
    assert AssistEvalRun.objects.count() == 0
    assert evals.start(token, admin_user) is not None
    assert evals.start(token, admin_user) is None
    assert AssistEvalRun.objects.count() == 1


def test_a_run_delivered_twice_is_executed_once(api, cn_tenant, judge_user):
    """变异:`execute` 改回先读后改(不看 update 的行数)→ 第二次投递在 running 上又跑一遍,红。"""
    _eval_ready(api, cn_tenant, judge_user)
    case = _only("soul")
    run = AssistEvalRun.objects.create(candidates=[evals._stored(config.effective().connection)],
                                       case_ids=[case.pk], total=1)
    AssistEvalRun.objects.filter(pk=run.pk).update(status="running")  # 另一个 worker 已认领
    assert evals.execute(run.pk) is None and run.results.count() == 0
    AssistEvalRun.objects.filter(pk=run.pk).update(status="queued")
    assert evals.execute(run.pk) == "done"
    assert evals.execute(run.pk) is None and run.results.count() == 1


def test_a_stale_run_is_marked_failed_when_the_list_is_read(api):
    from datetime import timedelta

    from django.utils import timezone

    old = AssistEvalRun.objects.create(status="running", total=1)
    fresh = AssistEvalRun.objects.create(status="running", total=1)
    AssistEvalRun.objects.filter(pk=old.pk).update(created_at=timezone.now() - timedelta(hours=2))
    statuses = {r["id"]: r["status"] for r in api.get(f"{BASE}eval/runs/").data}
    assert statuses == {old.pk: "failed", fresh.pk: "running"}
    assert evals.execute(old.pk) is None  # 判死的不会被捡回来


def test_an_eval_stops_when_the_models_price_is_gone(api, cn_tenant, judge_user):
    """价目表里这个模型中途没了:花费未知 → 按到上限停,不按 0 一直花。变异:改回 `cost or 0` → 三条全跑,红。"""
    _eval_ready(api, cn_tenant, judge_user)
    cases = [_only("soul")] + [AssistEvalCase.objects.create(side="soul", screen="life", question=f"Q{i}")
                               for i in range(2)]
    conn = config.Connection(config.effective().connection.provider, "", "", "no-longer-priced", "", "")
    run = AssistEvalRun.objects.create(candidates=[evals._stored(conn)], case_ids=[c.pk for c in cases], total=3)
    assert evals.execute(run.pk) == "stopped_at_cap"
    assert run.results.count() == 1


def test_every_outcome_including_busy_and_rate_limited_is_recorded(api, settings, cn_tenant):
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    settings.ASSISTANT_MAX_CONCURRENT = 0
    assert _soul_ask(soul).status_code == 429
    settings.ASSISTANT_MAX_CONCURRENT = 8
    _patch(api, soul_per_hour=2)
    _soul_ask(soul)
    assert _soul_ask(soul).data["code"] == "rate_limited"
    assert list(AssistUsage.objects.order_by("id").values_list("status", flat=True)) == [
        "busy", "ok", "rate_limited"]


@pytest.mark.parametrize("method", ["get", "post", "patch", "delete"])
def test_a_soul_token_is_refused_on_every_route(cn_tenant, method):
    _, soul = ready_soul(cn_tenant)
    for url in _admin_routes():
        response = getattr(soul, method)(url, {}, format="json")
        assert response.status_code == 403, (method, url, response.status_code)


class BrokenClient(FakeProvider):
    """建客户端就失败的适配器(`_unexpected` 把 SDK 构造时的异常翻成 ProviderError)。"""

    def __init__(self, client=None, conn=None):
        from apps.soul_assist.providers import ProviderError

        raise ProviderError("TypeError", "auth")


def test_a_client_that_cannot_be_built_is_a_recorded_503(settings, cn_tenant, api):
    """变异:`service._ask` 里把 `get_provider` 挪回 try 之外 → 500、没有用量行,红。"""
    settings.ASSISTANT_PROVIDER = f"{__name__}.BrokenClient"
    _enable(cn_tenant)
    _, soul = ready_soul(cn_tenant)
    assert _soul_ask(soul).status_code == 503
    assert list(AssistUsage.objects.values_list("status", flat=True)) == ["unavailable"]
    assert _probe(api).data["error_kind"] == "auth"


def test_credentials_in_the_base_url_are_never_echoed_and_a_resent_form_keeps_them(api):
    """地址里的 `user:pass@` 与 key 一样只写不读;页面整表回传的是去敏形式,那不算「换了地址」。
    变异:`_config_body` 不去敏 → 响应里有 `u:p@`,红;`unredact` 不还原 → 回传被当成换地址、要求重填 key,红。"""
    secret_url = "https://u:p@proxy.example/v1"
    assert _tested_patch(api, base_url=secret_url, api_key=KEY).status_code == 200
    shown = api.get(f"{BASE}config/").data["base_url"]
    assert shown == "https://proxy.example/v1" and "u:p" not in json.dumps(api.get(f"{BASE}config/").data)
    resent = _patch(api, base_url=shown, soul_per_hour=9)
    assert resent.status_code == 200, resent.data
    conn = config.effective().connection
    assert conn.base_url == secret_url and conn.api_key == KEY
    assert _probe(api, base_url=shown).data["ok"] is True  # 不要求重填 key:没换地址


def test_a_cleared_key_does_not_fall_back_to_the_process_environment(monkeypatch):
    """管理员清掉 key 之后,Anthropic 的 SDK 不能回退去读 ANTHROPIC_API_KEY。
    变异:构造客户端时交 `api_key or None` → SDK 读到环境变量里的 key,红。"""
    from apps.soul_assist.config import Connection
    from apps.soul_assist.providers import AnthropicProvider, ProviderError

    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-from-the-environment")
    conn = Connection(provider="apps.soul_assist.providers.AnthropicProvider", base_url="", api_key="",
                      model="m", effort="", fallbacks="")
    with pytest.raises(ProviderError) as refused:
        AnthropicProvider(conn=conn)
    assert refused.value.kind == "auth"


# ── 评测身份:灵魂一个、官员一个,只由系统创建(用户 2026-09-29 定)──────────────


def test_the_eval_identities_are_made_once_and_are_the_ones_the_run_uses(api, cn_tenant, admin):
    """变异:`ensure` 每次都新建 → 第二次 id 不同,红;官员建成 ADMIN → 角色断言红;
    忘了 `set_unusable_password` → 密码断言红。"""
    from django.contrib.auth.hashers import is_password_usable

    first = api.post(f"{BASE}eval/identities/")
    assert first.status_code == 200
    second = api.post(f"{BASE}eval/identities/")
    assert (second.data["eval_soul_account"], second.data["eval_officer"]) == (
        first.data["eval_soul_account"], first.data["eval_officer"])
    assert User.objects.filter(username="assist-eval-officer").count() == 1
    account = SoulAccount.objects.select_related("user", "soul").get(pk=first.data["eval_soul_account"])
    officer = User.objects.get(pk=first.data["eval_officer"])
    assert officer.role == "JUDGE" and officer.role != "ADMIN" and officer.tenant == cn_tenant
    assert not is_password_usable(officer.password) and not is_password_usable(account.user.password)
    assert account.must_change_password is False and account.soul.tenant == cn_tenant
    assert account.soul.current_state == "REINCARNATING"
    from apps.soul_accounts.models import InitialCredential

    assert not InitialCredential.objects.filter(account=account).exists()
    body = api.get(f"{BASE}config/").data
    assert body["eval_soul_account"] == str(account.pk) and body["eval_officer"] == officer.pk
    assert body["month_rolls_over_at"] == usage.ROLLOVER_TEXT
    created = AuditLog.objects.filter(resource="assistant_config", description="assistant eval identities created")
    assert created.count() == 1 and created.get().user == admin  # 第二次没缺什么,不再写审计


def test_only_an_admin_can_make_eval_identities(cn_tenant, judge_user):
    _, soul = ready_soul(cn_tenant)
    assert officer_client(judge_user).post(f"{BASE}eval/identities/").status_code == 403
    assert soul.post(f"{BASE}eval/identities/").status_code == 403
    assert not User.objects.filter(username="assist-eval-officer").exists()


def test_patch_cannot_set_the_eval_identities(api, judge_user):
    """变异:序列化器里的 `validate` 删掉 → 200 且被忽略,红。"""
    for body in ({"eval_officer": judge_user.pk}, {"eval_soul_account": None}):
        res = api.patch(f"{BASE}config/", body, format="json")
        assert res.status_code == 400 and set(field_errors(res)) == set(body)
    assert AssistConfig.objects.filter(pk=1, eval_officer__isnull=False).count() == 0


def test_a_deleted_or_deactivated_eval_identity_blocks_the_preview_and_is_recreated(api, cn_tenant):
    """变异:`live_*` 只看 id 不看是否在用 → 停用后预估不报缺,红。"""
    ids = api.post(f"{BASE}eval/identities/").data
    _patch(api, prices={"env-model": {"input": 1, "output": 1}})
    AssistEvalCase.objects.all().delete()
    AssistEvalCase.objects.create(side="soul", screen="applications", question="Q")
    AssistEvalCase.objects.create(side="officer", screen="judgment", question="Q")
    ask = lambda: api.post(f"{BASE}eval/preview/", {"side": "both", "candidates": [{}]}, format="json").data  # noqa: E731
    assert ask()["problems"] == []
    User.objects.filter(pk=ids["eval_officer"]).update(is_active=False)
    SoulAccount.objects.filter(pk=ids["eval_soul_account"]).update(retired_at="2026-01-01T00:00:00Z")
    assert ask()["problems"] == ["no_eval_officer", "no_eval_soul"]
    again = api.post(f"{BASE}eval/identities/").data
    assert again["eval_officer"] == ids["eval_officer"]  # 同名官员复活,不是撞用户名
    assert again["eval_soul_account"] != ids["eval_soul_account"]
    assert User.objects.get(pk=again["eval_officer"]).is_active and ask()["problems"] == []
