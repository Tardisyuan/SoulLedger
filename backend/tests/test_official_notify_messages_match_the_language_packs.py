"""官员站内通知文案的后端副本与三份语言包的 `official_notify` 逐字一致(理由见 apps/notifications/messages.py)。"""
import json
from pathlib import Path

import pytest

from apps.notifications.messages import CIVILIZATION_NAMES, KIND_BY_TYPE, MESSAGES, SYSTEM_KINDS, VARIANTS
from apps.notifications.models import NotificationType
from apps.scheduler.job_names import JOB_NAMES

#: 主语是官员账号而不是灵魂的通知种类。
ACCOUNT_KINDS = {"password_help_requested", "password_help_requested_moderator"}
#: 主语是另一位官员(管理员代看,`{{by}}`)的种类。
ACTOR_KINDS = {"impersonation_started", "officer_handover_received", "account_role_changed",
               "account_organization_changed", "account_hall_moved", "account_mfa_reset", "account_mfa_required",
               "account_reactivated"}
#: 主语是一条死亡登记(灵魂可能根本没查到,负载又是加密的个人资料):点名它的来源编号。
REGISTRATION_KINDS = {"death_sync_retry_failed"}
#: 主语是一场跨域审判(它的标题)。
CROSS_JUDGMENT_KINDS = {"cross_judgment_joined", "cross_judgment_seated", "cross_judgment_convened",
                        "cross_judgment_concluded", "cross_judgment_concluded_fail", "cross_judgment_cancelled"}
#: 主语是一个定时任务。
TASK_KINDS = {"scheduled_task_failed", "scheduled_task_overdue", "scheduled_task_disabled",
              "scheduled_task_never_runs"}
#: 主语是一个对外地址(Webhook 的主机名);整个系统的发信没有主语。
HOST_KINDS = {"webhook_gave_up"}
#: 没有单独的主语:给灵魂本人的转生申请 / 缩短冷却结果(状态已在句子里),和助手花费上限的提醒。
SUBJECTLESS_KINDS = SYSTEM_KINDS - TASK_KINDS - {"soul_account_provisioning_failed"} | {
    "mail_not_sent", "redis_memory_high", "queue_backlog", "error_rate_high", "outbound_failing",
    "jobs_given_up"}

EGY_PENDING = set(json.loads(
    (Path(__file__).resolve().parents[2] / "frontend" / "src" / "__tests__" / "support" / "egyPendingKeys.json")
    .read_text(encoding="utf-8")
))

PACKS = Path(__file__).resolve().parents[2] / "packages" / "core" / "messages"


@pytest.mark.parametrize("locale", ["zh-Hans", "en", "egy"])
def test_backend_copy_equals_the_language_pack(locale):
    pack = json.loads((PACKS / f"{locale}.json").read_text(encoding="utf-8"))
    assert pack["official_notify"] == MESSAGES[locale]
    # 选站通知里的 `{{realm}}` 按语言换成文明名(`render` 读 `realm_civ`),那份名字也是语言包的副本。
    assert pack["souls"]["civilizations"] == CIVILIZATION_NAMES[locale]
    # 定时任务通知里的 `{{task}}` 也按语言换成任务名(`scheduler.services._notify`)。
    assert pack["scheduler"]["jobs"] == JOB_NAMES[locale]


def test_every_localized_type_is_a_real_type_with_text_in_every_locale():
    assert set(KIND_BY_TYPE) <= set(NotificationType.values)
    for locale, pack in MESSAGES.items():
        variants = set().union(*VARIANTS.values())
        expected = set(KIND_BY_TYPE.values()) | variants | SYSTEM_KINDS
        if locale == "egy":  # egy may lack exactly the kinds Design has not worded yet (egyPendingKeys.json)
            # The pending file lists leaf keys (`official_notify.<kind>.title`), as the jest parity test reads it.
            expected -= {k for k in expected if f"official_notify.{k}.title" in EGY_PENDING}
        assert set(pack) == expected, locale
        for kind, entry in pack.items():
            # 每条都点名主语 —— 灵魂,或(登录页「忘记密码」)官员账号;各自的其余占位符与发送方给的
            # params 对上(egy 与 zh 同键一致由前端测试守)。
            subject = (
                "{{by}}" if kind in ACTOR_KINDS else "{{username}}" if kind in ACCOUNT_KINDS
                else "{{reference}}" if kind in REGISTRATION_KINDS else "{{title}}" if kind in CROSS_JUDGMENT_KINDS
                else "{{task}}" if kind in TASK_KINDS else "{{host}}" if kind in HOST_KINDS else "{{soul}}"
            )
            assert entry["title"] and (kind in SUBJECTLESS_KINDS or subject in entry["body"]), (locale, kind)
        assert "{{count}}" in pack["dispatch_return_blocked"]["body"], locale
        for kind in ("sentence_node_active", "sentence_node_done", "sentence_node_waiting", "sentence_node_refused"):
            assert "{{order}}" in pack[kind]["body"] and "{{tenant}}" in pack[kind]["body"], (locale, kind)
