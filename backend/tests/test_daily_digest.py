"""每日到期汇总(用户 2027-01-01,DECISIONS 1-U9):殿管理员一天一条,没有到期的不发;审判超期另外告诉认领的判官。"""
from datetime import timedelta

import pytest
from django.utils import timezone

from apps.death_sync.models import ExternalApiKey
from apps.events.models import SoulEvent
from apps.judgment.models import Judgment
from apps.notifications import messages, reminders
from apps.notifications.models import UserNotification
from apps.notifications.tasks import daily_digest_for_tenant
from apps.scheduler.registry import get
from apps.souls.models import Soul, SoulState
from tests.soul_account_support import dead_soul, provision_with_password

pytestmark = pytest.mark.django_db

DIGEST = {"params__kind": "hall_daily_digest"}


def _case(tenant, name, **columns):
    case = Judgment.objects.create(tenant=tenant, soul=dead_soul(tenant, name=name), civilization="CHINESE")
    if columns:
        Judgment.objects.filter(pk=case.pk).update(**columns)
    return case


def _overdue(tenant, name, judge=None):
    long_ago = timezone.now() - timedelta(days=tenant.judgment_deadline_days + 1)
    return _case(tenant, name, claimable_since=long_ago, claimed_by=judge)


def test_nothing_due_sends_nothing(cn_tenant, cn_admin_user):
    assert not any(reminders.due_counts(cn_tenant).values())
    assert daily_digest_for_tenant(str(cn_tenant.pk))["digests"] == 0
    assert not UserNotification.objects.filter(**DIGEST).exists()


def test_one_digest_a_day_for_the_hall_admin_only(cn_tenant, eu_tenant, cn_admin_user, eu_admin_user, judge_user):
    _overdue(cn_tenant, "甲")
    daily_digest_for_tenant(str(cn_tenant.pk))
    daily_digest_for_tenant(str(cn_tenant.pk))
    daily_digest_for_tenant(str(eu_tenant.pk))
    rows = UserNotification.objects.filter(**DIGEST)
    assert rows.filter(user=cn_admin_user).count() == 1
    assert not rows.filter(user__in=[judge_user, eu_admin_user]).exists()
    row = rows.get(user=cn_admin_user)
    assert row.params["counts"] == {"overdue": 1}
    assert "审判超过期限 1 件" in row.message and "接入密钥" not in row.message
    assert "Judgments past their deadline: 1" in messages.render("en", "hall_daily_digest", row.params)[1]


def test_what_each_line_counts(cn_tenant):
    now = timezone.now()
    _case(cn_tenant, "滞留", stale_since=now)
    _case(cn_tenant, "枉死", untimely=True, held_until=(now - timedelta(days=2)).date())
    _case(cn_tenant, "枉死未到", untimely=True, held_until=(now + timedelta(days=9)).date())
    for days in (3, 30, -1):
        ExternalApiKey.objects.create(tenant=cn_tenant, name=f"钥{days}", system_type="HOSPITAL",
                                      key_hash=f"{days:064d}", key_prefix="k", expires_at=now + timedelta(days=days))
    soon, _ = provision_with_password(dead_soul(cn_tenant, name="密码快过期"))
    type(soon).objects.filter(pk=soon.pk).update(initial_password_expires_at=now + timedelta(hours=5))
    provision_with_password(dead_soul(cn_tenant, name="密码刚发"))

    counts = reminders.due_counts(cn_tenant)
    assert (counts["stale"], counts["wangsi_ripe"], counts["api_keys"], counts["initial_passwords"]) == (1, 1, 1, 1)


def test_missing_counts_only_after_thirty_days(cn_tenant):
    soul = Soul.objects.create(name="走失", tenant=cn_tenant, current_state=SoulState.DISPOSED)
    assert soul.transition_to(SoulState.LOST, "途中走失")
    assert reminders.due_counts(cn_tenant)["missing"] == 0
    SoulEvent.objects.filter(soul=soul).update(create_time=timezone.now() - timedelta(days=31))
    assert reminders.due_counts(cn_tenant)["missing"] == 1


def test_the_judge_who_claimed_an_overdue_case_is_told_once(cn_tenant, judge_user, cn_admin_user):
    case = _overdue(cn_tenant, "甲", judge=judge_user)
    _overdue(cn_tenant, "没人认领")
    _case(cn_tenant, "没到期", claimed_by=judge_user)
    for _ in range(2):
        daily_digest_for_tenant(str(cn_tenant.pk))
    row = UserNotification.objects.get(params__kind="judgment_overdue")
    assert (row.user_id, row.related_resource, row.related_id) == (judge_user.pk, "judgment", str(case.pk))
    assert "甲" in row.message


def test_it_runs_in_the_morning_of_the_hall():
    spec = get("notifications.daily_digest_for_tenant")
    assert spec.hall_time and spec.cron == "0 8 * * *"
