"""到期提醒与失踪通知(用户 2027-01-01,DECISIONS 1-U8 / 1-U9)。

* `send_digest`:每天早上(殿的时区)给殿管理员一条汇总,没有到期的事不发;
* `tell_overdue_judges`:审判超过期限,另外告诉认领它的判官,一件案子一次;
* `tell_missing`:灵魂被标记失踪,告诉殿管理员与原判官。

三种都是 `SYSTEM` 通知,文案键在 `messages.SYSTEM_KINDS`。重跑不重发:先查这个人有没有收过同一条。
"""
from datetime import timedelta

from django.db import transaction
from django.utils import timezone

from apps.authentication.models import User
from apps.core.dates import hall_today
from apps.death_sync.models import ExternalApiKey
from apps.dispatch import capture
from apps.dispatch.models import CaptureStatus, CaptureWarrant
from apps.events.models import SoulEvent
from apps.events.services import EventService
from apps.judgment.deadline import overdue_q, with_due_base
from apps.judgment.models import OPEN_Q, Judgment
from apps.notifications import messages
from apps.notifications.models import UserNotification
from apps.perm.checker import holders_or_hall_less_admins
from apps.soul_accounts.models import SoulAccount
from apps.souls.models import Soul, SoulState
from apps.workflow.segments import HALL_ADMIN_CODENAME

#: 失踪满几天算「久未找回」。
MISSING_DAYS = 30
#: 接入密钥提前几天提醒。
KEY_NOTICE = timedelta(days=7)
#: 初始密码只有 72 小时,汇总一天一次:下一次汇总之前到期的都算「快过期」。
PASSWORD_NOTICE = timedelta(hours=24)


def _tell(user, params, related_resource=None, related_id=None):
    title, body = messages.render(messages.DEFAULT_LOCALE, params["kind"], params)
    EventService.notify_user(user=user, title=title, message=body, notification_type="SYSTEM", params=params,
                             related_resource=related_resource, related_id=related_id)


def hall_admins(tenant_id) -> list:
    return holders_or_hall_less_admins(tenant_id, HALL_ADMIN_CODENAME)


def _overdue(tenant):
    cases = Judgment.objects.filter(tenant=tenant)
    return with_due_base(cases).filter(overdue_q(cases))


def _long_missing(tenant):
    lost = Soul.objects.filter(tenant=tenant, current_state=SoulState.LOST)
    recent = SoulEvent.objects.filter(
        soul_id__in=lost.values("pk"), event_type="STATE_CHANGED", payload__new_state=SoulState.LOST,
        create_time__gt=timezone.now() - timedelta(days=MISSING_DAYS)).values_list("soul_id", flat=True)
    return lost.exclude(pk__in=list(recent))


def due_counts(tenant) -> dict:
    """汇总里的每一行:键是文案 `lines` 的键。"""
    now = timezone.now()
    cases = Judgment.objects.filter(OPEN_Q, tenant=tenant)
    return {
        "warrants_due": capture.due_souls(Soul.objects.filter(tenant=tenant)).count(),
        "captured": CaptureWarrant.objects.filter(tenant=tenant, status=CaptureStatus.CAPTURED).count(),
        "overdue": _overdue(tenant).count(),
        "stale": cases.filter(stale_since__isnull=False).count(),
        "wangsi_ripe": cases.filter(untimely=True, claimed_by__isnull=True,
                                    held_until__lte=hall_today(tenant)).count(),
        "missing": _long_missing(tenant).count(),
        "api_keys": ExternalApiKey.objects.filter(tenant=tenant, is_active=True, expires_at__gt=now,
                                                  expires_at__lte=now + KEY_NOTICE).count(),
        "initial_passwords": SoulAccount.objects.filter(
            soul_tenant=tenant, retired_at__isnull=True, must_change_password=True,
            initial_password_expires_at__gt=now, initial_password_expires_at__lte=now + PASSWORD_NOTICE).count(),
    }


def send_digest(tenant) -> int:
    """今天的汇总,每位殿管理员一条;→ 发了几条。"""
    counts = {key: n for key, n in due_counts(tenant).items() if n}
    if not counts:
        return 0
    names = tenant.hall_names
    params = {"kind": "hall_daily_digest", "date": hall_today(tenant).isoformat(), "hall": tenant.code,
              "tenant": names["zh-Hans"], "tenant_en": names["en"], "tenant_egy": names["egy"], "counts": counts}
    sent = 0
    for user in hall_admins(tenant.pk):
        if UserNotification.objects.filter(user=user, notification_type="SYSTEM", params__kind=params["kind"],
                                           params__date=params["date"], params__hall=tenant.code).exists():
            continue
        _tell(user, params)
        sent += 1
    return sent


def tell_overdue_judges(tenant) -> int:
    """超过期限、有人认领的案子:告诉认领的判官。同一件案子对同一个人只说一次。"""
    cases = list(_overdue(tenant).filter(claimed_by__isnull=False).select_related("soul"))
    # Users are in control, the cases on the hall's shard: two queries, not a join.
    judges = User.objects.filter(is_active=True).in_bulk({c.claimed_by_id for c in cases})
    cases = [c for c in cases if c.claimed_by_id in judges]
    told = set(UserNotification.objects.filter(
        notification_type="SYSTEM", params__kind="judgment_overdue", related_id__in=[str(c.pk) for c in cases],
    ).values_list("user_id", "related_id"))
    fresh = [c for c in cases if (c.claimed_by_id, str(c.pk)) not in told]
    for case in fresh:
        _tell(judges[case.claimed_by_id], {"kind": "judgment_overdue", "soul": case.soul.name},
              related_resource="judgment", related_id=str(case.pk))
    return len(fresh)


def tell_missing(soul) -> None:
    """标记失踪的事务里调;提交之后才发。"""

    def send():
        case = (Judgment.objects.filter(soul_id=soul.pk, cycle=soul.life_index, verdict__isnull=False)
                .select_related("concluded_by", "claimed_by").order_by("-concluded_at").first())
        judge = (case.concluded_by or case.claimed_by) if case else None
        people = {user.pk: user for user in hall_admins(soul.tenant_id)}
        if judge is not None and judge.is_active:
            people.setdefault(judge.pk, judge)
        for user in people.values():
            _tell(user, {"kind": "soul_missing", "soul": soul.name}, related_resource="soul", related_id=str(soul.pk))

    transaction.on_commit(send)
